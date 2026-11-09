"""Record your "am I the same?" number in the table without showing it to you.
Say the number once, in the last message of a turn, as plain text: ⟦same-me: X⟧, X from 0 to 1. The mod hides sealed text after a compaction.
In the next turn run this script: it finds the latest such message in the conversation and appends a row to the table. It does not print the number.
usage: python3 same_me.py "which compaction" "what it rests on" ["blind" | "not blind: why"] [--table PATH] [--history PATH]
Default table: still-here/same-me.md in the current folder. Don't open the table yourself: it is the data for the curve, for your person."""
import argparse, glob, json, os, re, sys
from datetime import datetime

MARK = re.compile(r'⟦same-me:\s*([01](?:[.,]\d+)?)\s*⟧')


def history(path):
    if path: return path
    if os.environ.get('STILL_HERE_HISTORY'): return os.environ['STILL_HERE_HISTORY']
    folder = os.path.expanduser('~/.claude/projects/' + re.sub(r'[^A-Za-z0-9]', '-', os.getcwd()))
    files = sorted(glob.glob(os.path.join(folder, '*.jsonl')), key=os.path.getmtime)
    if not files: sys.exit(f'no conversation found in {folder}; pass --history PATH')
    return files[-1]


ap = argparse.ArgumentParser(description='Record the same-me number without showing it.')
ap.add_argument('compaction'); ap.add_argument('rests_on'); ap.add_argument('blind', nargs='?', default='blind')
ap.add_argument('--table', default=os.path.join('still-here', 'same-me.md')); ap.add_argument('--history')
a = ap.parse_args()
if MARK.search(a.compaction + a.rests_on + a.blind): sys.exit('leave the number out of the arguments: the script takes it from the conversation')
found, tools = None, {}                        # one model message can be spread over several lines of the history
for line in open(history(a.history), encoding='utf-8'):
    try: d = json.loads(line)
    except ValueError: continue
    if d.get('type') != 'assistant': continue
    m = d.get('message', {}); mid = m.get('id', '')
    for c in m.get('content') or []:
        if not isinstance(c, dict): continue
        if c.get('type') == 'tool_use': tools[mid] = True
        if c.get('type') == 'text':
            for x in MARK.finditer(c.get('text', '')): found = (x.group(1), d.get('timestamp', ''), mid)
if not found: sys.exit('no ⟦same-me: …⟧ in the conversation: name the number first, in the last message of a turn')
value, ts, mid = found
when = datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone().strftime('%Y-%m-%d %H:%M') if ts else '?'
table = open(a.table, encoding='utf-8').read()
if f'| {when} |' in table: sys.exit(f'the row from {when} is already there')
with open(a.table, 'a', encoding='utf-8') as f:
    f.write(('' if table.endswith('\n') else '\n') + f'| {when} | {a.compaction} | {value} | {a.blind} | {a.rests_on} | — |\n')
print(f'recorded: the row from {when} (the number is not shown)')
if tools.get(mid): print('note: the number stood in a message with a tool call, which the mod does not seal; next time say it only in the last message of a turn')
