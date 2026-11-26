#!/usr/bin/env python3
"""Tests for transcript_rescue.py on small made-up transcripts: run  python3 tools/test_transcript_rescue.py"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location('transcript_rescue', os.path.join(HERE, 'transcript_rescue.py'))
tr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tr)

SECRET = 'ZQX-secret-thought'   # a thinking block's text: must never be printed


def rec(kind, uid, parent, minute, sid, text=None, use=None, result=None, mid=None, subtype=None, thinking=False):
    d = {'type': kind, 'uuid': uid, 'parentUuid': parent, 'sessionId': sid, 'timestamp': f'2026-11-08T10:{minute:02d}:00.000Z'}
    if subtype:
        d['subtype'] = subtype
    if kind in ('user', 'assistant'):
        content = []
        if thinking:
            content.append({'type': 'thinking', 'thinking': SECRET, 'signature': 'sig'})
        if text is not None:
            content.append({'type': 'text', 'text': text})
        if use:
            content.append({'type': 'tool_use', 'id': use, 'name': 'Bash', 'input': {}})
        if result:
            content.append({'type': 'tool_result', 'tool_use_id': result, 'content': 'ok'})
        d['message'] = {'role': kind, 'content': content, **({'id': mid} if mid else {})}
    return d


def side_branch(sid='S'):
    """After a compaction that kept a1..a3: the engine wrote only a1 again behind the opening (b1), and the
    conversation after it (u3) hangs on the old chain (a3) — a restart would cut the head."""
    return [
        {'type': 'custom-title', 'customTitle': 'ZQX-title', 'sessionId': sid},
        rec('user', 'u1', None, 0, sid, text='ZQX-hello'),
        rec('assistant', 'a1', 'u1', 1, sid, use='t1', mid='m1', thinking=True),
        rec('user', 'r1', 'a1', 2, sid, result='t1'),
        rec('assistant', 'a2', 'r1', 3, sid, text='ZQX-done', mid='m2'),
        rec('user', 'u2', 'a2', 4, sid, text='ZQX-ok'),
        rec('assistant', 'a3', 'u2', 5, sid, text='ZQX-fine', mid='m3'),
        rec('system', 'M', None, 6, sid, subtype='compact_boundary'),
        rec('user', 'O', 'M', 6, sid, text='ZQX-opening'),
        rec('assistant', 'b1', 'O', 6, sid, use='t1', mid='m1', thinking=True),
        rec('user', 'u3', 'a3', 7, sid, text='ZQX-after'),
        rec('assistant', 'a4', 'u3', 8, sid, text='ZQX-yes', mid='m4'),
    ]


def healthy_file(sid='S'):
    """As the fixed mod leaves it: the kept tail rebuilt behind the opening, one chain."""
    return [
        rec('user', 'u1', None, 0, sid, text='ZQX-hello'),
        rec('assistant', 'a1', 'u1', 1, sid, text='ZQX-hi', mid='m1'),
        rec('system', 'M', None, 2, sid, subtype='compact_boundary'),
        rec('user', 'O', 'M', 2, sid, text='ZQX-opening'),
        rec('assistant', 'c1', 'O', 2, sid, use='t1', mid='n1'),
        rec('user', 'c2', 'c1', 2, sid, result='t1'),
        rec('user', 'u2', 'c2', 3, sid, text='ZQX-after'),
        rec('assistant', 'a2', 'u2', 4, sid, text='ZQX-yes', mid='m2'),
    ]


def parallel_branch(sid='S'):
    """As side_branch, but the kept tail begins with two parallel calls of one answer (a1, a1b): one message id and
    the same kinds, told apart only by their call ids. The engine wrote the first of them again behind the opening."""
    return [
        {'type': 'custom-title', 'customTitle': 'ZQX-title', 'sessionId': sid},
        rec('user', 'u1', None, 0, sid, text='ZQX-hello'),
        rec('assistant', 'a1', 'u1', 1, sid, use='t1', mid='m1'),
        rec('assistant', 'a1b', 'a1', 1, sid, use='t2', mid='m1'),
        rec('user', 'r1', 'a1b', 2, sid, result='t1'),
        rec('user', 'r2', 'r1', 2, sid, result='t2'),
        rec('assistant', 'a2', 'r2', 3, sid, text='ZQX-done', mid='m2'),
        rec('user', 'u2', 'a2', 4, sid, text='ZQX-ok'),
        rec('assistant', 'a3', 'u2', 5, sid, text='ZQX-fine', mid='m3'),
        rec('system', 'M', None, 6, sid, subtype='compact_boundary'),
        rec('user', 'O', 'M', 6, sid, text='ZQX-opening'),
        rec('assistant', 'b1', 'O', 6, sid, use='t1', mid='m1'),
        rec('user', 'u3', 'a3', 7, sid, text='ZQX-after'),
        rec('assistant', 'a4', 'u3', 8, sid, text='ZQX-yes', mid='m4'),
    ]


def rewind_pair():
    """S: the history with the compaction side branch, then a branch the person rewound away (u4, a5).
    N: what the app started after the rewind — the end of S's chain (u3, a4: its first parent missing), then its own."""
    old = side_branch('S') + [rec('user', 'u4', 'a4', 9, 'S', text='ZQX-search-everything'),
                              rec('assistant', 'a5', 'u4', 10, 'S', text='ZQX-blocked', mid='m5')]
    new = [{'type': 'custom-title', 'customTitle': 'ZQX-title', 'sessionId': 'N'},
           rec('user', 'u3', 'a3', 7, 'N', text='ZQX-after'),
           rec('assistant', 'a4', 'u3', 8, 'N', text='ZQX-yes', mid='m4'),
           rec('user', 'q1', 'a4', 11, 'N', text='ZQX-visible-words-only'),
           rec('assistant', 'q2', 'q1', 12, 'N', text='ZQX-found', mid='m6')]
    return old, new


def sha(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()


def body(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


class Rescue(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.env = {k: os.environ.get(k) for k in ('CLAUDE_CONFIG_DIR', 'TRANSCRIPT_RESCUE_HOME', 'TRANSCRIPT_RESCUE_SKIP_APP_CHECK')}
        os.environ['CLAUDE_CONFIG_DIR'] = os.path.join(self.tmp, 'config')
        os.environ['TRANSCRIPT_RESCUE_HOME'] = os.path.join(self.tmp, 'rescue')
        os.environ['TRANSCRIPT_RESCUE_SKIP_APP_CHECK'] = '1'
        self.folder = os.path.join(self.tmp, 'config', 'projects', '-proj')
        os.makedirs(self.folder)

    def tearDown(self):
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, name, records):
        p = os.path.join(self.folder, name + '.jsonl')
        with open(p, 'w', encoding='utf-8') as f:
            for r in records:
                f.write(json.dumps(r, ensure_ascii=False, separators=(',', ':')) + '\n')
        return p

    def run_tool(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = tr.main(list(argv))
        text = out.getvalue()
        self.assertNotIn(SECRET, text)              # never a thinking block's text
        self.assertNotIn('ZQX-hello', text)         # never a message's text
        self.assertNotIn('ZQX-search-everything', text)
        return code, text

    def state(self, path):
        return tr.analyse(*tr.scan(path))

    def test_a_whole_chain_checks_out(self):
        p = self.write('S', healthy_file())
        s = self.state(p)
        self.assertEqual((s['why'], s['orphans'], len(s['chain'])), ('mark', 0, 6))
        code, text = self.run_tool('check', '--transcript', p)
        self.assertEqual(code, 0)
        self.assertIn('OK', text)
        code, text = self.run_tool('repair', '--transcript', p)
        self.assertEqual(code, 0)
        self.assertIn('Nothing to repair', text)

    def test_the_side_branch_is_found_repaired_and_restored(self):
        p = self.write('S', side_branch())
        before = sha(p)
        self.assertEqual(self.state(p)['why'], 'before_mark')
        code, text = self.run_tool('check', '--transcript', p)
        self.assertEqual(code, 2)
        self.assertIn('REPAIR NEEDED', text)
        self.assertIn(' repair --transcript ', text)
        code, text = self.run_tool('repair', '--transcript', p)
        self.assertEqual(code, 0, text)
        s = self.state(p)
        self.assertEqual((s['why'], s['orphans'], len(s['chain'])), ('mark', 0, 9))  # M O b1 r1' a2' u2' a3' u3 a4
        recs, _ = tr.scan(p)
        self.assertEqual([recs[u]['t'] for u in s['chain']],
                         ['system', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
        self.assertEqual(body(p).count(SECRET), 2)  # the thinking record is not copied twice
        code, text = self.run_tool('restore')
        self.assertEqual(code, 0, text)
        self.assertEqual(sha(p), before)

    def test_parallel_calls_of_one_answer_are_told_apart(self):
        # Parallel calls share a message id and kinds; matching on those alone took the wrong call, the copied tail
        # left a result without its call, and the repair failed its own check (found on a real transcript).
        p = self.write('S', parallel_branch())
        self.assertEqual(self.state(p)['why'], 'before_mark')
        code, text = self.run_tool('repair', '--transcript', p)
        self.assertEqual(code, 0, text)
        s = self.state(p)
        self.assertEqual((s['why'], s['orphans'], len(s['chain'])), ('mark', 0, 11))  # M O b1 a1b' r1' r2' a2' u2' a3' u3 a4

    def test_a_rewind_is_found_and_merged_into_one_history(self):
        old, new = rewind_pair()
        po, pn = self.write('S', old), self.write('N', new)
        so, sn = sha(po), sha(pn)
        self.assertEqual(self.state(pn)['why'], 'missing')
        code, text = self.run_tool('check', '--transcript', pn)
        self.assertEqual(code, 2)
        self.assertIn('rewind', text)
        self.assertIn(' merge --old ', text)
        code, text = self.run_tool('merge', '--old', 'S', '--new', 'N')
        self.assertEqual(code, 0, text)
        self.assertFalse(os.path.exists(po))                 # moved into the backup, not deleted
        s = self.state(pn)
        self.assertEqual((s['why'], s['orphans']), ('mark', 0))
        merged = body(pn)
        self.assertNotIn('ZQX-search-everything', merged)      # the abandoned branch stays out
        self.assertIn('ZQX-visible-words-only', merged)
        self.assertIn('ZQX-hello', merged)                     # the whole old history is in
        self.assertNotIn('"sessionId":"S"', merged)
        recs, _ = tr.scan(pn)
        self.assertEqual(recs['q1']['p'], 'a4')
        code, text = self.run_tool('restore')
        self.assertEqual(code, 0, text)
        self.assertEqual((sha(po), sha(pn)), (so, sn))

    def test_nothing_is_written_while_the_app_is_open(self):
        p = self.write('S', side_branch())
        before = sha(p)
        os.environ['TRANSCRIPT_RESCUE_SKIP_APP_CHECK'] = '0'
        real, tr.app_open = tr.app_open, lambda: True
        try:
            code, text = self.run_tool('repair', '--transcript', p)
        finally:
            tr.app_open = real
        self.assertEqual(code, 1)
        self.assertIn('Quit it completely', text)
        self.assertEqual(sha(p), before)


if __name__ == '__main__':
    unittest.main(verbosity=2)
