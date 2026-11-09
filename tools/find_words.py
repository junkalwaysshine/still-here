"""Find exact words in the conversation history: after a compaction, quotes beat summaries.
usage: python3 find_words.py WORD [user|assistant|all] [--history PATH]
By default the history is the newest conversation of the current project folder, so run it from the project root.
Messages a person sends while the agent is mid-turn are stored as attachments; they count as theirs.
Text sealed in ⟦…⟧ is shown as ⟦hidden⟧ and is not searched."""
import argparse, glob, json, os, re, sys
from datetime import datetime

SEALED = re.compile(r'⟦[^⟦⟧\n]{0,200}⟧')


def history(path):
    if path: return path
    if os.environ.get('STILL_HERE_HISTORY'): return os.environ['STILL_HERE_HISTORY']
    folder = os.path.expanduser('~/.claude/projects/' + re.sub(r'[^A-Za-z0-9]', '-', os.getcwd()))
    files = sorted(glob.glob(os.path.join(folder, '*.jsonl')), key=os.path.getmtime)
    if not files: sys.exit(f'no conversation found in {folder}; pass --history PATH')
    return files[-1]


ap = argparse.ArgumentParser(description='Find exact words in the conversation history.')
ap.add_argument('word'); ap.add_argument('who', nargs='?', default='user', choices=['user', 'assistant', 'all']); ap.add_argument('--history')
a = ap.parse_args(); word = a.word.lower()
for line in open(history(a.history), encoding='utf-8'):
    try: d = json.loads(line)
    except ValueError: continue
    att = d.get('attachment') or {}
    if d.get('type') == 'attachment' and att.get('type') == 'queued_command': kind, c = 'user', att.get('prompt')
    elif d.get('type') in ('user', 'assistant'): kind, c = d['type'], d.get('message', {}).get('content')
    else: continue
    if a.who != 'all' and kind != a.who: continue
    t = SEALED.sub('⟦hidden⟧', c if isinstance(c, str) else ' '.join(x.get('text', '') for x in c or [] if isinstance(x, dict)))
    if word in t.lower() and 'task-notification' not in t:
        ts = d.get('timestamp')
        when = datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone().strftime('%d.%m %H:%M') if ts else '?'
        i = t.lower().find(word); print(f'[{kind} {when}] …{t[max(0, i - 300):i + 300]}…\n---')
