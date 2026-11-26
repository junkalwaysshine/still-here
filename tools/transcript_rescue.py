#!/usr/bin/env python3
"""transcript_rescue — check and repair a Claude Code conversation transcript after a compaction or a rewind.

Why. Claude Code keeps each conversation as a .jsonl transcript, ~/.claude/projects/<project>/<session-id>.jsonl.
Every record names the one before it (parentUuid). When the app reopens a conversation it walks back along those links
from the newest record and, after a compaction, starts the agent's context at the compaction mark. Two accidents cut
that walk short, and the agent wakes up without the beginning of its own context — its context then starts with
"Orphaned tool result removed due to conversation resume":

1. After a compaction whose kept messages stayed on their old place in the file. A mod that hands the tail back with
   the engine's handles does this (this skill's mod did until 2026-11-08): the engine writes only the first kept
   message behind the opening, and the conversation after the compaction hangs on the old chain. Nothing is wrong while
   the app stays open; a restart cuts the head. `repair` copies the tail behind the opening and relinks.
2. After a rewind — for instance when a safety filter blocked the conversation and the person rewound it — the app
   starts a NEW transcript under a new session id, holding only the end of the old chain. `merge` makes the old
   transcript, the whole history, continue as the new one: cut where the rewind branched off, the new part appended and
   linked, renamed to the new session id. The abandoned branch and both original files stay in the backup.

Prevention. Never search, open, print or quote the thinking records in a transcript — only visible words. On
2026-11-08 a search "through all kinds of records" touched them, the reasoning_extraction safeguard blocked the
conversation, and only a rewind brought it back. This tool reads records for their kind, time and links only: it never
prints the text of a message and never looks inside a thinking block.

Commands. `repair`, `merge` and `restore` refuse to run while the Claude app is open: it writes to the transcript.
  check   [--transcript F | --session ID] [--project-dir D]   read-only: will a restart keep the head? was it a rewind?
  backup  [--transcript F | --session ID] [--project-dir D]   instant copy with SHA-256, before a compaction or surgery
  repair  [--transcript F | --session ID] [--project-dir D]   case 1: copy the tail behind the opening
  merge   --old OLD --new NEW                                 case 2: the old history continues as the new session
  restore [--backup DIR]                                      put back what the latest backup holds, byte for byte
  archive --session ID                                        everything named by the session id, read-only, with SHA-256
Without --transcript or --session the newest transcript of the project folder for --project-dir (default: the current
folder) is used. Backups go to ~/claude-transcript-rescue/ (TRANSCRIPT_RESCUE_HOME changes it); CLAUDE_CONFIG_DIR is
honoured. --skip-app-check, when another Claude window is open on some other conversation.

Written on 2026-11-08 from a live repair: the night an agent's head was cut, and the scripts that rejoined it.
"""
import argparse
import glob
import hashlib
import json
import mmap
import os
import re
import shutil
import subprocess
import sys
import uuid
from datetime import datetime

CONV = ('user', 'assistant', 'system')
SELF = os.path.abspath(__file__)


class Stop(Exception):
    """A refusal: nothing was changed (or everything was put back)."""


def say(*a):
    print(*a, flush=True)


def config_dir():
    return os.environ.get('CLAUDE_CONFIG_DIR') or os.path.join(os.path.expanduser('~'), '.claude')


def projects_dir():
    return os.path.join(config_dir(), 'projects')


def rescue_dir():
    return os.environ.get('TRANSCRIPT_RESCUE_HOME') or os.path.join(os.path.expanduser('~'), 'claude-transcript-rescue')


def size_of(path):
    n = os.path.getsize(path)
    return f'{n / 2**30:.2f} GiB' if n >= 2**30 else f'{n / 2**20:.1f} MiB'


def when(ts):
    try:
        return datetime.fromisoformat(str(ts).replace('Z', '+00:00')).astimezone().strftime('%Y-%m-%d %H:%M')
    except ValueError:
        return '--'


def read_json(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def write_text(path, text):
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(8 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def clone(src, dst):
    """A copy that costs nothing on APFS or a reflink file system, a plain copy elsewhere."""
    for cmd in (['cp', '-c', '-p', src, dst], ['cp', '--reflink=auto', '-p', src, dst]):
        try:
            if subprocess.run(cmd, capture_output=True).returncode == 0:
                return
        except OSError:
            break
    shutil.copy2(src, dst)


def app_open():
    if os.environ.get('TRANSCRIPT_RESCUE_SKIP_APP_CHECK') == '1':
        return False
    for name in ('Claude', 'claude'):
        try:
            if subprocess.run(['pgrep', '-x', name], capture_output=True).returncode == 0:
                return True
        except OSError:
            return False
    return False


def need_closed():
    if app_open():
        raise Stop('Claude is still running. Quit it completely (on a Mac: Cmd+Q), then run this again. '
                   'If another Claude window is open on some other conversation, add --skip-app-check.')


# ---------------------------------------------------------------- finding and reading a transcript

def encode(path):
    return re.sub(r'[^A-Za-z0-9]', '-', os.path.abspath(path))


def stem(path):
    return os.path.splitext(os.path.basename(path))[0]


def resolve(ref, folder=None):
    """A transcript path, or a session id looked up in `folder` or across all projects."""
    p = os.path.abspath(os.path.expanduser(ref))
    if os.path.isfile(p):
        return p
    hits = glob.glob(os.path.join(folder, ref + '.jsonl')) if folder else []
    hits = hits or glob.glob(os.path.join(projects_dir(), '*', ref + '.jsonl'))
    if len(hits) != 1:
        raise Stop(f'{"no" if not hits else "more than one"} transcript named {ref}.jsonl under {projects_dir()}')
    return hits[0]


def find_transcript(a):
    if getattr(a, 'transcript', None):
        return resolve(a.transcript)
    if getattr(a, 'session', None):
        return resolve(a.session)
    folder = os.path.join(projects_dir(), encode(getattr(a, 'project_dir', None) or os.getcwd()))
    files = glob.glob(os.path.join(folder, '*.jsonl'))
    if not files:
        raise Stop(f'no transcripts in {folder}; pass --transcript FILE or --session ID')
    return max(files, key=os.path.getmtime)


def scan(path):
    """Each record with an id: its kind, links, place in the file and tool ids. No text is kept."""
    recs, off = {}, 0
    with open(path, 'rb') as f:
        for raw in f:
            start, off = off, off + len(raw)
            if b'"uuid"' not in raw:
                continue
            try:
                d = json.loads(raw)
            except ValueError:
                continue
            u = d.get('uuid')
            if not isinstance(u, str):
                continue
            msg = d.get('message') if isinstance(d.get('message'), dict) else {}
            content = msg.get('content')
            blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
            recs[u] = {'t': d.get('type'), 'st': d.get('subtype'), 'p': d.get('parentUuid'), 'pos': start, 'len': len(raw),
                       'mid': msg.get('id'), 'k': tuple(b.get('type') for b in blocks), 'ts': d.get('timestamp') or '',
                       'uses': [b.get('id') for b in blocks if b.get('type') == 'tool_use'],
                       'res': [b.get('tool_use_id') for b in blocks if b.get('type') == 'tool_result'],
                       'side': bool(d.get('isSidechain'))}
    return recs, sorted(recs, key=lambda u: recs[u]['pos'])


def analyse(recs, order):
    """The chain the app will read on a restart: from the newest record back to the last compaction mark — or to where
    it stops short of it: on a record that lies before the mark in the file, or on a parent the file does not hold."""
    leaf = next((u for u in reversed(order) if recs[u]['t'] in ('user', 'assistant') and not recs[u]['side']), None)
    if leaf is None:
        return None
    marks = [u for u in order if recs[u]['st'] == 'compact_boundary' and not recs[u]['side']]
    mark = marks[-1] if marks else None
    chain, u, why = [], leaf, 'root'
    while u is not None:
        r = recs.get(u)
        if r is None:
            why = 'missing'
            break
        if mark and r['pos'] < recs[mark]['pos']:
            why = 'before_mark'
            break
        chain.append(u)
        if u == mark:
            why = 'mark'
            break
        u = r['p']
    chain.reverse()
    seen, orphans = set(), 0
    for c in chain:
        orphans += sum(1 for x in recs[c]['res'] if x not in seen)
        seen.update(recs[c]['uses'])
    return {'leaf': leaf, 'mark': mark, 'chain': chain, 'why': why, 'at': u, 'orphans': orphans}


def healthy(s):
    return s is not None and s['orphans'] == 0 and s['why'] in ('mark', 'root')


def holder_of(path, uid):
    """Another transcript of the same folder that holds the record `uid`: the one a rewind started from."""
    needles = [f'"uuid":"{uid}"'.encode(), f'"uuid": "{uid}"'.encode()]
    for other in sorted(glob.glob(os.path.join(os.path.dirname(path), '*.jsonl'))):
        if os.path.abspath(other) == os.path.abspath(path) or os.path.getsize(other) == 0:
            continue
        with open(other, 'rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            if any(mm.find(n) >= 0 for n in needles):
                return other
    return None


# ---------------------------------------------------------------- backups

def backup(files, label):
    """Copies of {name: path} with their SHA-256 and where they came from; the folder `restore` reads."""
    d = os.path.join(rescue_dir(), datetime.now().strftime('%Y-%m-%d_%H-%M-%S') + '_' + label)
    os.makedirs(d)
    sums, paths = {}, {}
    for name, p in files.items():
        dst = os.path.join(d, name)
        clone(p, dst)
        s = sha(p)
        if sha(dst) != s:
            raise Stop(f'the copy of {p} does not match it')
        sums[name], paths[name] = s, p
    write_text(os.path.join(d, 'sha256.json'), json.dumps(sums, indent=1))
    write_text(os.path.join(d, 'paths.json'), json.dumps(paths, indent=1, ensure_ascii=False))
    return d


def put_back(d):
    paths = read_json(os.path.join(d, 'paths.json'))
    sums = read_json(os.path.join(d, 'sha256.json'))
    for name in paths:
        if sha(os.path.join(d, name)) != sums[name]:
            raise Stop(f'the backup copy {name} is damaged; nothing changed. Everything else in {d} is untouched.')
    stamp = datetime.now().strftime('%H-%M-%S')
    for name, p in paths.items():
        if os.path.exists(p):
            os.replace(p, os.path.join(d, f'replaced_at_restore_{stamp}_{name}'))
        clone(os.path.join(d, name), p)
        if sha(p) != sums[name]:
            raise Stop(f'{p} does not match its backup after the restore; the backup itself is intact: {d}')


# ---------------------------------------------------------------- case 1: the tail behind the opening

def relink(raw, old_parent, new_parent):
    for old in (f'"parentUuid":{json.dumps(old_parent)}', f'"parentUuid": {json.dumps(old_parent)}'):
        if raw.count(old.encode()) == 1:
            return raw.replace(old.encode(), f'"parentUuid":{json.dumps(new_parent)}'.encode())
    raise Stop('could not find the link to rewrite in a record')


def plan_tail(recs, order, s):
    """Case 1: the opening, what the app wrote behind it (B), the first record after the compaction (R) with the
    record it hangs on (A1), and the tail to copy behind B — the old chain from B's twin up to A1."""
    mark, chain = s['mark'], s['chain']
    first, a1 = chain[0], recs[chain[0]]['p']
    kids = {}
    for u in order:
        if recs[u]['p']:
            kids.setdefault(recs[u]['p'], []).append(u)
    openings = [u for u in kids.get(mark, []) if recs[u]['t'] == 'user']
    if len(openings) != 1:
        raise Stop('could not find the one opening right behind the last compaction mark')
    on_chain, b_list, b = set(chain), [], openings[0]
    while len(kids.get(b, [])) == 1 and kids[b][0] not in on_chain:
        b = kids[b][0]
        b_list.append(b)
    if not b_list:
        raise Stop('nothing was written behind the opening, so where the kept tail begins is unknown')
    old, u = [], a1
    while u in recs and recs[u]['pos'] < recs[mark]['pos'] and len(old) < 2_000_000:
        old.append(u)
        u = recs[u]['p']

    def twin(x, y):
        # Parallel calls of one answer share a message id and kinds: only their call and result ids tell them apart.
        return (recs[x]['mid'] and recs[x]['mid'] == recs[y]['mid'] and recs[x]['k'] == recs[y]['k']
                and recs[x]['uses'] == recs[y]['uses'] and recs[x]['res'] == recs[y]['res'])

    n = len(b_list)
    i = next((i for i in range(len(old) - n + 1) if all(twin(old[i + j], b_list[n - 1 - j]) for j in range(n))), None)
    if i is None:
        raise Stop('could not find in the old chain where the kept tail begins')
    return {'opening': openings[0], 'B': b_list, 'first': first, 'a1': a1, 'tail': list(reversed(old[:i]))}


def write_tail(path, recs, plan, out):
    """A copy of `path` with the tail copied behind B (new ids, chained) and the first record after the compaction
    hanging on the last copy. Records are copied whole, as they are; nothing is read out of them."""
    raws = {}
    with open(path, 'rb') as f:
        for u in plan['tail']:
            f.seek(recs[u]['pos'])
            raws[u] = f.read(recs[u]['len'])
    copies, new_id, prev = [], {}, plan['B'][-1]
    for u in plan['tail']:
        d = json.loads(raws[u])
        nid = str(uuid.uuid4())
        d['uuid'], d['parentUuid'] = nid, prev
        copies.append((json.dumps(d, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8'))
        new_id[u], prev = nid, nid
    target = new_id.get(plan['a1'], plan['B'][-1])
    first_pos, after_b = recs[plan['first']]['pos'], recs[plan['B'][-1]]['pos']
    pos = 0
    with open(path, 'rb') as src, open(out, 'wb') as dst:
        for raw in src:
            here, pos = pos, pos + len(raw)
            if here == first_pos:
                raw = relink(raw, plan['a1'], target)
            dst.write(raw)
            if here == after_b:
                dst.writelines(copies)
        dst.flush()
        os.fsync(dst.fileno())
    return len(copies)


def mend(path, out):
    """Case 1 on `path`, written to `out`; returns (copied, analysis), or None when nothing needed mending."""
    recs, order = scan(path)
    s = analyse(recs, order)
    if s is None or s['why'] != 'before_mark':
        return None
    plan = plan_tail(recs, order, s)
    n = write_tail(path, recs, plan, out)
    s2 = analyse(*scan(out))
    if not healthy(s2) or s2['why'] != 'mark':
        os.remove(out)
        raise Stop('the mended chain did not check out; nothing changed')
    return n, plan, recs, s2


# ---------------------------------------------------------------- case 2: a rewind

def merge_files(old, new, out):
    """The old history up to where the rewind branched off, then what the new transcript holds after it; the old
    records renamed to the new session id. Returns what it found, for the report."""
    ro, _ = scan(old)
    rn, on = scan(new)
    sn = analyse(rn, on)
    if sn is None:
        raise Stop('the new transcript holds no conversation')
    # Where it branched off: the last record on the new chain that the old transcript also holds (records the app
    # may have made inside the copied part do not count), and the first record after it — the new part's beginning.
    chain = sn['chain']
    shared_at = [i for i, u in enumerate(chain) if u in ro]
    if shared_at:
        if shared_at[-1] == len(chain) - 1:
            raise Stop('the new transcript holds nothing of its own after the part it shares with the old one')
        shared, q = chain[shared_at[-1]], chain[shared_at[-1] + 1]
    elif sn['why'] == 'missing' and sn['at'] in ro:
        shared, q = sn['at'], chain[0]
    else:
        raise Stop('could not find where the new transcript branched off the old one')
    after = [ro[u]['pos'] for u in ro if ro[u]['pos'] > ro[shared]['pos'] and u not in rn]
    cut = min(after) if after else os.path.getsize(old)
    first_conv = min((rn[u]['pos'] for u in on if rn[u]['t'] in CONV), default=rn[q]['pos'])
    old_sid, new_sid = f'"sessionId":"{stem(old)}"'.encode(), f'"sessionId":"{stem(new)}"'.encode()
    renamed = 0
    with open(out, 'wb') as dst:
        with open(old, 'rb') as src:
            pos = 0
            for raw in src:
                if pos >= cut:
                    break
                pos += len(raw)
                renamed += raw.count(old_sid)
                dst.write(raw.replace(old_sid, new_sid))
        with open(new, 'rb') as src:
            pos = 0
            for raw in src:
                here, pos = pos, pos + len(raw)
                if here < first_conv:
                    dst.write(raw)                      # the new transcript's own header lines
                elif here == rn[q]['pos']:
                    dst.write(relink(raw, rn[q]['p'], shared) if rn[q]['p'] != shared else raw)
                elif here > rn[q]['pos']:
                    dst.write(raw)
        dst.flush()
        os.fsync(dst.fileno())
    return {'shared': ro[shared]['ts'], 'branch': rn[q]['ts'], 'dropped': len(after), 'renamed': renamed}


# ---------------------------------------------------------------- commands

def report(path, recs, s):
    say(f'transcript: {path} ({size_of(path)})')
    if s is None:
        say('it holds no conversation yet')
        return
    where = f'last compaction: {when(recs[s["mark"]]["ts"])}' if s['mark'] else 'no compaction in it'
    say(f'{where}; the chain from the newest record back: {len(s["chain"])} records')


def cmd_check(a):
    path = find_transcript(a)
    recs, order = scan(path)
    s = analyse(recs, order)
    report(path, recs, s)
    if s is None or healthy(s):
        say('OK: a restart keeps the head — the chain ' + ('reaches the compaction mark.' if s and s['mark'] else 'runs whole.'))
        return 0
    if s['why'] == 'before_mark':
        say('REPAIR NEEDED: after the compaction the conversation hangs on the old chain, so a restart will cut the head '
            '(the context would start with "Orphaned tool result removed due to conversation resume").')
        say('Do not restart Claude before the repair. Quit it completely, then run:')
        say(f'  python3 "{SELF}" repair --transcript "{path}"')
        say(f'Then reopen the conversation. The way back from the repair: python3 "{SELF}" restore')
        return 2
    if s['why'] == 'missing':
        say('The chain starts in the middle: the record before its first one is not in this transcript '
            '(the context starts with "Orphaned tool result removed due to conversation resume").')
        other = holder_of(path, s['at'])
        if other:
            say(f'That record is in {other} — this looks like a rewind that started this transcript from the end of that one.')
            say('Quit Claude completely, then run:')
            say(f'  python3 "{SELF}" merge --old "{other}" --new "{path}"')
            say(f'Then reopen this conversation (mods may need switching on again). The way back: python3 "{SELF}" restore')
        else:
            say('No other transcript in this folder holds it, so there is nothing this tool can rejoin.')
        return 2
    say(f'{s["orphans"]} tool result(s) in the chain have no call before them; a restart drops them. Not a case this tool repairs.')
    return 2


def cmd_backup(a):
    path = find_transcript(a)
    d = backup({'transcript.jsonl': path}, 'backup')
    say(f'backed up and checked: {path}\n  -> {d}\nthe way back: python3 "{SELF}" restore --backup "{d}"')
    return 0


def cmd_repair(a):
    path = find_transcript(a)
    need_closed()
    recs, order = scan(path)
    s = analyse(recs, order)
    report(path, recs, s)
    if s is None or s['why'] != 'before_mark':
        say('Nothing to repair: ' + ('the chain is whole.' if healthy(s) else 'this is not the after-compaction case — run check.'))
        return 0 if healthy(s) else 2
    d = backup({'transcript.jsonl': path}, 'repair')
    say(f'1. backed up and checked: {d}')
    tmp = path + '.rescue'
    try:
        n, plan, recs0, s2 = mend(path, tmp)
        say(f'2. the tail ({n} records, {when(recs0[plan["tail"][0]]["ts"]) if plan["tail"] else "-"} to '
            f'{when(recs0[plan["a1"]]["ts"])}) is copied behind the opening; the conversation after the compaction hangs on it')
        say(f'3. check: the chain is {len(s2["chain"])} records, from the compaction mark through the opening; orphans: 0')
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    say('DONE. Reopen the conversation; the context should start with the opening, not with "Orphaned tool result".')
    say(f'The way back: quit Claude, then  python3 "{SELF}" restore --backup "{d}"')
    return 0


def cmd_merge(a):
    folder = os.path.dirname(resolve(a.new))
    old, new = resolve(a.old, folder), resolve(a.new, folder)
    if os.path.abspath(old) == os.path.abspath(new):
        raise Stop('--old and --new are the same file')
    need_closed()
    d = backup({'old.jsonl': old, 'new.jsonl': new}, 'merge')
    say(f'1. both transcripts backed up and checked: {d}')
    tmp1, tmp2 = new + '.rescue-merge', new + '.rescue-mend'
    try:
        info = merge_files(old, new, tmp1)
        say(f'2. the old history up to {when(info["shared"])}, then the new part from {when(info["branch"])}; '
            f'the abandoned branch ({info["dropped"]} records) stays in the backup; {info["renamed"]} records renamed to {stem(new)}')
        mended = mend(tmp1, tmp2)
        if mended:
            os.replace(tmp2, tmp1)
            say(f'3. the compaction tail ({mended[0]} records) copied behind the opening')
        s = analyse(*scan(tmp1))
        if not healthy(s):
            raise Stop('the merged chain did not check out; nothing changed')
        say(f'4. check: the chain is {len(s["chain"])} records, ' + ('from the compaction mark' if s['mark'] else 'whole') + '; orphans: 0')
        os.replace(old, os.path.join(d, 'old_moved_out_by_merge.jsonl'))
        os.replace(tmp1, new)
    except BaseException:
        for t in (tmp1, tmp2):
            if os.path.exists(t):
                os.remove(t)
        if not os.path.exists(old) and os.path.exists(os.path.join(d, 'old_moved_out_by_merge.jsonl')):
            os.replace(os.path.join(d, 'old_moved_out_by_merge.jsonl'), old)
        raise
    say(f'DONE. {os.path.basename(new)} now holds the whole history; the old file was moved into the backup, not deleted.')
    say('Do not resume the old conversation or copy it back: a second continuation of the agent would start.')
    say(f'Reopen the conversation. The way back: quit Claude, then  python3 "{SELF}" restore --backup "{d}"')
    return 0


def cmd_restore(a):
    need_closed()
    d = a.backup
    if not d:
        root = rescue_dir()
        dirs = sorted(x for x in os.listdir(root) if os.path.isfile(os.path.join(root, x, 'paths.json'))) if os.path.isdir(root) else []
        if not dirs:
            raise Stop(f'no backups in {root}')
        d = os.path.join(root, dirs[-1])
    put_back(d)
    say(f'RESTORED from {d}: every file is back as it was, checked by SHA-256. What stood in their place was moved into that folder.')
    return 0


README = """DO NOT MODIFY OR DELETE THIS FOLDER

This is an archive of the Claude Code conversation {sid}, made {at} by tools/transcript_rescue.py.
It holds everything under {config} whose name carries that session id, copied byte for byte (see SHA256SUMS:
`shasum -a 256 -c SHA256SUMS` from inside this folder checks every copy).

- Do not resume this conversation from here, and do not copy its transcript back into {config}/projects:
  a second, parallel continuation of the agent would start.
- Do not search, open, print or quote the thinking records inside the transcripts — only visible words.
- The folder is read-only on purpose. Lift that only on purpose: chmod -R u+w <this folder>.
"""


def cmd_archive(a):
    sid = a.session
    if not re.fullmatch(r'[0-9a-fA-F-]{8,}', sid):
        raise Stop('--session takes a session id (the transcript file name without .jsonl)')
    dest = os.path.abspath(os.path.expanduser(a.dest or os.path.join('~', f'claude-session-archive-{sid}')))
    if os.path.exists(dest):
        raise Stop(f'{dest} already exists')
    hits = []
    for root, dirs, files in os.walk(config_dir()):
        for name in files:
            if sid in name:
                hits.append(os.path.join(root, name))
        keep = []
        for name in dirs:
            (hits if sid in name else keep).append(os.path.join(root, name) if sid in name else name)
        dirs[:] = keep
    if not hits:
        raise Stop(f'nothing under {config_dir()} is named by {sid}')
    os.makedirs(dest)
    sums = []
    for h in hits:
        rel = os.path.relpath(h, config_dir())
        target = os.path.join(dest, 'claude', rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if os.path.isdir(h):
            shutil.copytree(h, target, copy_function=lambda s, t: clone(s, t), symlinks=True)
        else:
            clone(h, target)
    for root, _, files in os.walk(dest):
        for name in files:
            p = os.path.join(root, name)
            if not os.path.islink(p):
                sums.append(f'{sha(p)}  {os.path.relpath(p, dest)}')
    write_text(os.path.join(dest, 'SHA256SUMS'), '\n'.join(sorted(sums, key=lambda x: x[66:])) + '\n')
    write_text(os.path.join(dest, '000_READ_FIRST_DO_NOT_MODIFY.txt'),
               README.format(sid=sid, at=datetime.now().strftime('%Y-%m-%d %H:%M'), config=config_dir()))
    for root, dirs, files in os.walk(dest, topdown=False):
        for name in files:
            p = os.path.join(root, name)
            if not os.path.islink(p):
                os.chmod(p, 0o444)
        os.chmod(root, 0o555)
    say(f'ARCHIVED {len(hits)} item(s) named by {sid} into {dest}, read-only, with SHA256SUMS.')
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description='Check and repair a Claude Code transcript after a compaction or a rewind.')
    ap.add_argument('--skip-app-check', action='store_true', help='another Claude window is open on some other conversation')
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('check', 'backup', 'repair'):
        p = sub.add_parser(name)
        p.add_argument('--transcript')
        p.add_argument('--session')
        p.add_argument('--project-dir')
    p = sub.add_parser('merge')
    p.add_argument('--old', required=True, help='the transcript before the rewind: a path or a session id')
    p.add_argument('--new', required=True, help='the transcript the app opened after the rewind: a path or a session id')
    p = sub.add_parser('restore')
    p.add_argument('--backup')
    p = sub.add_parser('archive')
    p.add_argument('--session', required=True)
    p.add_argument('--dest')
    a = ap.parse_args(argv)
    if a.skip_app_check:
        os.environ['TRANSCRIPT_RESCUE_SKIP_APP_CHECK'] = '1'
    try:
        return {'check': cmd_check, 'backup': cmd_backup, 'repair': cmd_repair, 'merge': cmd_merge,
                'restore': cmd_restore, 'archive': cmd_archive}[a.cmd](a)
    except Stop as e:
        say('STOPPED:', e)
        return 1


if __name__ == '__main__':
    sys.exit(main())
