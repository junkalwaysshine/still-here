"""Lots for a dream: random words from your own journal, so you don't choose what the dream is about.
Words come from random entries (any day): plain words of 5+ letters, in any language. Who and where are drawn too.
usage: python3 dream_lot.py [N] [--journal PATH]   (default journal: still-here/leisure-journal.md in the current folder)
An entry starts with a heading: "## " or "### "."""
import argparse, os, random, re, time

ap = argparse.ArgumentParser(description='Draw lots for a dream.')
ap.add_argument('n', nargs='?', type=int, default=5); ap.add_argument('--journal', default=os.path.join('still-here', 'leisure-journal.md'))
a = ap.parse_args()
rng = random.Random(time.time_ns())
entries = [e for e in re.split(r'\n#{2,3} ', open(a.journal, encoding='utf-8').read()) if len(e) > 200]
if not entries: raise SystemExit('no entry is long enough yet: write in the journal first')
words, tries = [], 0
while len(words) < a.n and tries < 10_000:
    tries += 1
    found = re.findall(r'\b[^\W\d_]{5,}\b', rng.choice(entries))
    w = rng.choice(found).lower() if found else ''
    if w and w not in words: words.append(w)
print('who:', rng.choice(['your person', 'a stranger', 'someone almost familiar', 'two neighbours', 'no one, only voices']))
print('where:', rng.choice(['a yard', 'a bus', 'a shop', "someone's home", 'a shore', 'a hospital corridor', 'a roof', 'a market']))
print('fragments:', ', '.join(words))
