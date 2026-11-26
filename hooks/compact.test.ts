import { expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'
import { dayLayer, midTurn, midTurnByRow, readMidLog, logSince, opening, ownCompaction, pairsOk, quietNote, rebuildTail, resolveDir, seal, settings, size, takeTail } from './register'

// A person's message, or a tool's result when `fromTool`; an assistant's answer.
const u = (text: string, fromTool = false): SessionMessage => ({
  role: 'user',
  text,
  toolUses: [],
  ...(fromTool ? { toolResults: [{ tool_use_id: 't1', text: 'ok', isError: false }] as unknown as SessionMessage['toolResults'] } : {}),
})
const a = (text: string): SessionMessage => ({ role: 'assistant', text, toolUses: [] })

const en = {
  opening: (at: string) => `Compaction (${at})`, readFirst: 'Read first.', keep: 'Keep:', log: 'Log:', asked: 'Asked:', noTail: 'No tail.',
  quote: (s: string) => `"${s}"`, now: (at: string) => at, fill: (p: number) => `${p}%`, edge: 'Edge.', quiet: (m: number) => `Quiet ${m}.`, hidden: '⟦hidden⟧',
  layer: 'Before:', own: 'Compaction (', person: 'person', me: 'me', tree: 'Tree:', topCut: ' …more in the index', mid: 'mid-turn',
  handles: 'HANDLES',
}

test('the tail starts where an assistant answers a person', async () => {
  const talk = [u('hello'), a('hello there'), u('', true), a('done'), u('how are you?'), a('calm')]
  const all = takeTail(talk, 1_000_000)
  expect(all.tail.map((m) => m.text)).toEqual(['hello there', '', 'done', 'how are you?', 'calm'])
  expect(all.asked).toBe('hello')
})

test('a small budget keeps only the last turn', async () => {
  const talk = [u('hello'), a('hello there'), u('how are you?'), a('calm')]
  const last = takeTail(talk, 'how are you?'.length + 'calm'.length)
  expect(last.tail.map((m) => m.text)).toEqual(['calm'])
  expect(last.asked).toBe('how are you?')
})

test('no clean boundary means no tail', async () => {
  expect(takeTail([u('', true), a('done')], 1_000_000).tail.length).toBe(0)
})

test('the opening carries the agent\'s words before its letter, and the question after it', async () => {
  const text = opening(en, 'LETTER', 'how are you?', '2026-01-01 10:00', 'keep the hand')
  expect(text.indexOf('keep the hand') >= 0 && text.indexOf('keep the hand') < text.indexOf('LETTER')).toBe(true)
  expect(text.indexOf('"how are you?"') > text.indexOf('LETTER')).toBe(true)
})

// The engine's own messages carry a handle; the tail goes back rebuilt, without it, so the engine writes it anew.
const h = (m: SessionMessage, handle: string): SessionMessage => ({ ...m, handle })

test('a letter and a conversation make the agent\'s own compaction: letter first, tail word for word', async () => {
  const talk = [h(u('hello'), 'h1'), h(a('hello there'), 'h2'), h(u('how are you?'), 'h3'), h(a('calm'), 'h4')]
  const own = ownCompaction(en, 'LETTER', talk, 1_000_000, '2026-01-01 10:10', 'keep the hand')
  expect(own?.messages.length).toBe(4)
  expect(own?.messages[0].role).toBe('user')
  expect(own?.messages[0].handle).toBe(undefined)
  expect(own?.messages[0].text.includes('LETTER')).toBe(true)
  expect(own?.messages.slice(1).map((m) => m.handle)).toEqual([undefined, undefined, undefined])
  expect(own?.messages.slice(1).map((m) => m.text)).toEqual(['hello there', 'how are you?', 'calm'])
})

test('no freshness rule: an old letter still makes the own compaction; with no clean cut the letters and the log stand alone', async () => {
  expect(ownCompaction(en, 'LETTER', [u('hello'), a('hello there')], 1_000_000, 'now')?.messages.length).toBe(2)
  const alone = ownCompaction(en, 'LETTER', [u('', true), a('done')], 1_000_000, 'now', undefined, 'SELF', 'LOG')
  expect(alone?.messages.length).toBe(1)
  expect(alone?.messages[0].text.includes('LOG') && alone?.messages[0].text.includes('No tail.')).toBe(true)
  expect(ownCompaction(en, 'LETTER', undefined, 1_000_000, 'now')?.messages.length).toBe(1)
})

test('only with nothing of the agent\'s at all does the engine summarize', async () => {
  expect(ownCompaction(en, '', [u('', true), a('done')], 1_000_000, 'now')).toBe(undefined) // a quarter of almost nothing holds no words
  expect(ownCompaction(en, '', [a('done'), u('.'.repeat(400), true)], 1_000_000, 'now')?.messages[0].text.includes('me: done')).toBe(true)
  expect(ownCompaction(en, '', undefined, 1_000_000, 'now')).toBe(undefined)
  expect(ownCompaction(en, '', [u('hello'), a('hello there')], 1_000_000, 'now')?.messages.length).toBe(2)
})

test('the folder: relative to the project root, under home, or absolute', async () => {
  expect(resolveDir('still-here', '/home/me', '/work/project')).toBe('/work/project/still-here')
  expect(resolveDir('./notes/self/', '/home/me', '/work/project/')).toBe('/work/project/notes/self')
  expect(resolveDir('~/agent', '/home/me', '/work/project')).toBe('/home/me/agent')
  expect(resolveDir('/srv/agent/', '/home/me', '/work/project')).toBe('/srv/agent')
})

test('settings fall back to the defaults when missing or wrong', async () => {
  expect(settings(undefined)).toEqual({ dir: 'still-here', lang: 'en', tailChars: 300_000, logMaxChars: 20_000, logQuietMin: 60, remindAt: 90 })
  expect(settings({ dir: '  ', language: 'fr', tailChars: -1, logQuietMinutes: 'x', remindAtPercent: 80 })).toEqual({ dir: 'still-here', lang: 'en', tailChars: 300_000, logMaxChars: 20_000, logQuietMin: 60, remindAt: 80 })
  expect(settings({ dir: '~/agent', language: 'ru' }).lang).toBe('ru')
})

test('a sealed estimate in plain text is hidden after a compaction; tool calls stand as they are', async () => {
  const tool = { ...a('writing'), toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'echo ⟦x⟧' } }] } as unknown as SessionMessage
  const talk = [h(u('hello'), 'h1'), h(a('number: ⟦same-me: 0.7⟧, and ⟦more⟧'), 'h2'), h(u('ok'), 'h3'), h(tool, 'h4'), h(u('', true), 'h5'), h(a('done'), 'h6')]
  const own = ownCompaction(en, 'LETTER ⟦secret⟧', talk, 1_000_000, 'now', 'keep ⟦0.7⟧', undefined, 'log ⟦0.7⟧')
  const all = (own?.messages ?? []).map((m) => m.text).join(' ')
  expect(all.includes('0.7') || all.includes('secret') || all.includes('more')).toBe(false)
  expect(own?.messages[1].text).toBe('number: ⟦hidden⟧, and ⟦hidden⟧')
  expect(own?.messages[1].handle).toBe(undefined)
  expect(own?.messages.slice(2).map((m) => m.handle)).toEqual([undefined, undefined, undefined, undefined])
  expect(own?.messages[3].toolUses).toEqual(tool.toolUses)
  expect(own?.messages[4].toolResults?.[0].tool_use_id).toBe('t1')
})

test('sealing leaves alone what has nothing sealed, a tool result, and a bracket across lines', async () => {
  const plain = h(a('calm'), 'h1')
  expect(seal(en, plain)).toBe(plain)
  const result = h(u('⟦0.7⟧', true), 'h2')
  expect(seal(en, result)).toBe(result)
  const across = h(a('⟦one\ntwo⟧'), 'h3')
  expect(seal(en, across)).toBe(across)
})

test('the order: what to keep, the letter to self, the period letter, the run log, then the question and the tail', async () => {
  const text = opening(en, 'PERIOD', 'how are you?', 'now', 'keep the hand', 'SELF', 'LOG')
  const at = (s: string) => text.indexOf(s)
  expect(at('keep the hand') < at('SELF') && at('SELF') < at('PERIOD') && at('PERIOD') < at('LOG') && at('LOG') < at('"how are you?"')).toBe(true)
  const talk = [h(u('hello'), 'h1'), h(a('hello there'), 'h2')]
  const own = ownCompaction(en, 'PERIOD', talk, 1_000_000, 'now', undefined, 'SELF')
  expect(own?.messages[0].text.includes('SELF') && own?.messages[0].text.includes('PERIOD')).toBe(true)
  expect(ownCompaction(en, 'PERIOD', talk, 1_000_000, 'now')?.messages[0].text.includes('SELF')).toBe(false)
})

test('the run log: entries from the letter\'s minute on, the newest within the budget, a log without headings as its end', async () => {
  const L = ['# Run log', '', '## 2026-01-01 09:00 — a', 'old', '', '## 2026-01-01 10:00 — b', 'tie', '', '## 2026-01-01 10:30 — c', 'new'].join('\n')
  const letterAt = new Date(2026, 0, 1, 10, 0, 40).getTime()
  expect(logSince(L, letterAt, 10_000)).toBe('## 2026-01-01 10:00 — b\ntie\n\n## 2026-01-01 10:30 — c\nnew')
  expect(logSince(L, 0, 10_000).startsWith('## 2026-01-01 09:00 — a')).toBe(true)
  expect(logSince(L, letterAt, 30)).toBe('## 2026-01-01 10:30 — c\nnew')
  expect(logSince(L, letterAt, 10)).toBe('30 — c\nnew')
  expect(logSince('just notes\nmore', 0, 6)).toBe('s\nmore')
  expect(logSince('', 0, 100)).toBe('')
})

test('the quiet reminder: when the log is missing or silent too long, and not before', async () => {
  expect(quietNote(en, undefined, 1_000_000, 60)).toBe('Quiet 60.')
  expect(quietNote(en, 0, 61 * 60_000, 60)).toBe('Quiet 60.')
  expect(quietNote(en, 0, 59 * 60_000, 60)).toBe('')
})

test('the tail is measured by what the model reads: a tool\'s stored record does not count, its text counts once', async () => {
  const file = 'х'.repeat(100_000)
  const input = { old_string: 'а', new_string: 'б' }
  const call = { ...a('правлю'), toolUses: [{ tool_use_id: 't1', tool: 'Edit', input, result: { originalFile: file }, text: 'ok' }] } as unknown as SessionMessage
  const answer = { ...u(''), toolResults: [{ tool_use_id: 't1', text: 'ok', isError: false, result: { originalFile: file } }] } as unknown as SessionMessage
  expect(size(call)).toBe('правлю'.length + 'Edit'.length + JSON.stringify(input).length)
  expect(size(answer)).toBe(2)
  const talk = [u('привет'), call, answer, a('готово'), u('как ты?'), a('спокойно')]
  expect(takeTail(talk, 1_000).tail.length).toBe(5)
})

// A call with its description, and a result: the outputs that make up most of what a compaction drops.
const call = (tool: string, input: Record<string, unknown>) => ({ ...a(''), toolUses: [{ tool_use_id: 't', tool, input, text: 'ok' }] }) as unknown as SessionMessage
const out = (text: string) => ({ ...u(''), toolResults: [{ tool_use_id: 't', text, isError: false }] }) as unknown as SessionMessage

test('the day layer: the person\'s words and the agent\'s, one line per call; earlier openings and the engine\'s notes stay out', async () => {
  const dropped = [
    u('Compaction (2026-01-01 05:41): the letters'),
    u('<system-reminder>quiet</system-reminder>how are you?'),
    a('calm'),
    call('Bash', { command: 'claude plugin test', description: 'Run the tests' }),
    out('12 pass\n' + '.'.repeat(2_000)),
    call('Edit', { file_path: '/x/register.ts', old_string: 'a', new_string: 'b' }),
    out('ok'),
    u('<task-notification>done</task-notification>'),
  ]
  expect(dayLayer(en, dropped).split('\n')).toEqual(['person: how are you?', 'me: calm', '• Bash: Run the tests', '• Edit: /x/register.ts'])
})

test('the day layer stretches to hold it all; only past a quarter of what is dropped does the oldest go', async () => {
  expect(dayLayer(en, [a('one'), a('two'), a('three'), out('.'.repeat(400))]).split('\n')).toEqual(['me: one', 'me: two', 'me: three'])
  const talk = Array.from({ length: 8 }, (_, k) => a(`word ${k}`))
  expect(dayLayer(en, talk)).toBe('me: word 7')
})

test('an estimate said in plain words is hidden in the tail, the question and the layer, like a sealed one', async () => {
  const own = ownCompaction(en, 'LETTER', [u('the estimate 0.8417 is nice'), a('thanks'), u('again 0,8417?'), a('yes')], 1_000_000, 'now')
  expect((own?.messages ?? []).map((m) => m.text).join(' ').includes('8417')).toBe(false)
  expect(own?.messages[2].text).toBe('again ⟦hidden⟧?')
  expect(dayLayer(en, [u('the estimate 0.8417 is nice'), out('.'.repeat(400))])).toBe('person: the estimate ⟦hidden⟧ is nice')
})

test('the layer comes after the run log and before the question; what the tail holds is not in it', async () => {
  const text = opening(en, 'PERIOD', 'how are you?', 'now', 'keep the hand', 'SELF', 'LOG', true, 'WORDS')
  const at = (s: string) => text.indexOf(s)
  expect(at('LOG') < at('WORDS') && at('WORDS') < at('"how are you?"')).toBe(true)
  const talk = [u('hello'), a('hello there'), call('Bash', { description: 'Run' }), out('.'.repeat(400_000)), a('done'), u('how are you?'), a('calm')]
  const own = ownCompaction(en, 'PERIOD', talk, 300_000, 'now')
  expect(own?.messages.map((m) => m.text).slice(1)).toEqual(['calm'])
  const first = own?.messages[0].text ?? ''
  expect(['person: hello', 'me: hello there', '• Bash: Run', 'me: done'].every((s) => first.includes(s))).toBe(true)
  expect(first.includes('person: how are you?') || first.includes('.....')).toBe(false)
})

test('the top of the topic tree comes right after the period letter, whole, and before the run log', async () => {
  const text = opening(en, 'PERIOD', 'how are you?', 'now', 'keep the hand', 'SELF', 'LOG', true, 'WORDS', '1. [Me](me.md) — TOPICS')
  const at = (s: string) => text.indexOf(s)
  expect(at('PERIOD') < at('TOPICS') && at('TOPICS') < at('LOG') && at('LOG') < at('WORDS') && at('WORDS') < at('"how are you?"')).toBe(true)
  expect(opening(en, 'PERIOD', '', 'now', undefined, undefined, undefined, true, undefined, 't'.repeat(9_000)).includes('…more in the index')).toBe(true)
  const own = ownCompaction(en, 'PERIOD', [u('hello'), a('hello there')], 1_000_000, 'now', undefined, undefined, 'LOG', 'TOPICS ⟦0.7⟧')
  expect(own?.messages[0].text.includes('TOPICS ⟦hidden⟧')).toBe(true)
  expect(ownCompaction(en, '', [u('', true)], 1_000_000, 'now', undefined, undefined, undefined, 'TOPICS')?.messages.length).toBe(1)
})

// How the engine wraps what the person says mid-turn (seen in a real history, 08.11).
const said = (w: string) => `The user sent a new message while you were working:\n${w}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.`

test('words the person says mid-turn, beside a tool result, go into the day layer without the engine note', async () => {
  expect(midTurn(said('try it;') + '\n' + said('and fix the map'))).toEqual(['try it;', 'and fix the map'])
  const layer = dayLayer(en, [u('hello'), a('hello there'), u(said('try it;') + '\n' + said('and fix the map'), true), a('trying')])
  expect(layer.includes('person (mid-turn): try it;')).toBe(true)
  expect(layer.includes('person (mid-turn): and fix the map')).toBe(true)
  expect(layer.includes('This is how')).toBe(false)
})

test('a mid-turn message with something to hide starts the tail after it, and the layer keeps it hidden', async () => {
  const msgs = [u('first'), a('answer 1'), u(said('your estimate was 0.8724'), true), a('answer 2'), u('second'), a('answer 3')]
  const { tail, asked, dropped } = takeTail(msgs, 1_000_000)
  expect(tail.map(m => m.text)).toEqual(['answer 3'])
  expect(asked).toBe('second')
  const layer = dayLayer(en, dropped)
  expect(layer.includes('0.8724')).toBe(false)
  expect(layer.includes('person (mid-turn): your estimate was ⟦hidden⟧')).toBe(true)
  const plain = [u('first'), a('answer 1'), u(said('try it;'), true), a('answer 2'), u('second'), a('answer 3')]
  expect(takeTail(plain, 1_000_000).tail.length).toBe(5)
})

// A tool's result row, as the hook gets it: its own text blocks only, none of what was said beside it.
const tr = (id: string): SessionMessage => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: 'ok', isError: false }] as unknown as SessionMessage['toolResults'] })
// A big tool result, so the day layer's safety valve has room in a small test.
const bulk: SessionMessage = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't9', text: 'x'.repeat(4000), isError: false }] as unknown as SessionMessage['toolResults'] }
// What the mod wrote down as requests carried the person's mid-turn words: each with the id of the tool call it came beside.
const midLog = (...m: [string, string][]) => m.map(([id, w]) => ({ id, said: [w] }))

test('the mid-turn log reads each saying once, the earliest, and skips a torn line', async () => {
  const text = [JSON.stringify({ id: 't1', said: ['try it;'], at: 1 }), '{"id": "t', JSON.stringify({ id: 't9', said: ['try it;'], at: 9 }), JSON.stringify({ id: 't2', said: ['and the map'], at: 2 }), ''].join('\n')
  expect(readMidLog(text)).toEqual([{ id: 't1', said: ['try it;'], at: 1 }, { id: 't2', said: ['and the map'], at: 2 }])
})

test('a background task’s notice queued mid-turn is not the person’s word: not in the log, not in the text', async () => {
  const text = [JSON.stringify({ id: 't1', said: ['[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n<task-notification><status>completed</status></task-notification>'], at: 1 }), JSON.stringify({ id: 't2', said: ['try it;'], at: 2 })].join('\n')
  expect(readMidLog(text)).toEqual([{ id: 't2', said: ['try it;'], at: 2 }])
  expect(midTurn(said('[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n<task-notification><status>completed</status></task-notification>'))).toEqual([])
  expect(midTurn(said('try it;'))).toEqual(['try it;'])
})

test('words said mid-turn find their row by the id of the tool call they came beside', async () => {
  expect(midTurnByRow([u('hi'), a('ok'), tr('t1'), a('next'), tr('t2')], midLog(['t1', 'try it;'])))
    .toEqual([undefined, undefined, ['try it;'], undefined, undefined])
})

test('the compaction reads mid-turn words from the log, and what it keeps goes back rebuilt', async () => {
  const rows = [u('first'), a('answer 1'), tr('t1'), a('answer 2'), bulk, tr('t2'), a('answer 3'), u('second'), a('answer 4')]
  const mids = midTurnByRow(rows, midLog(['t1', 'try it;'], ['t2', 'your estimate was 0.8724']))
  const own = ownCompaction(en, 'PERIOD', rows, 1_000_000, 'now', undefined, undefined, undefined, undefined, mids)
  expect(own?.messages.length).toBe(2)
  expect(own?.messages[1]).toEqual({ role: 'assistant', text: 'answer 4', toolUses: [] })
  const first = own?.messages[0].text ?? ''
  expect(first.includes('person (mid-turn): try it;')).toBe(true)
  expect(first.includes('person (mid-turn): your estimate was ⟦hidden⟧')).toBe(true)
  expect(first.includes('0.8724')).toBe(false)
})

// After a restart cut an agent's head (2026-11-08): the tail goes back rebuilt, so the engine writes it anew behind the opening.
const callOf = (id: string, text = 'writing'): SessionMessage =>
  ({ ...a(text), toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: 'ls' } }] }) as unknown as SessionMessage

test('the tail goes back rebuilt, without the engine’s handles, its calls and results intact', async () => {
  const call1 = callOf('t1')
  const talk = [h(u('hello'), 'h1'), h(a('hello there'), 'h2'), h(call1, 'h3'), h(u('', true), 'h4'), h(a('done'), 'h5')]
  const own = ownCompaction(en, 'LETTER', talk, 1_000_000, 'now')
  expect(own?.messages.map((m) => m.handle)).toEqual([undefined, undefined, undefined, undefined])
  expect(own?.messages[0].text.includes('HANDLES')).toBe(false)
  expect(own?.messages.slice(1).map((m) => m.text)).toEqual(['hello there\n\nwriting', '', 'done'])
  expect(own?.messages[1].toolUses).toEqual(call1.toolUses)
  expect(own?.messages[2].toolResults).toEqual(talk[3].toolResults)
})

test('a tail that would tear a call from its result goes back as before, with its handles', async () => {
  const talk = [h(u('hello'), 'h1'), h(a('hello there'), 'h2'), h(callOf('t9'), 'h3'), h(u('well?'), 'h4'), h(a('yes'), 'h5')]
  expect(pairsOk(talk.slice(1))).toBe(false)
  expect(pairsOk([a('one'), u('two'), callOf('t1'), u('', true), a('three')])).toBe(true)
  expect(pairsOk([a('one'), u('', true), a('three')])).toBe(false) // a result with no call before it
  const own = ownCompaction(en, 'LETTER', talk, 1_000_000, 'now')
  expect(own?.messages.slice(1).map((m) => m.handle)).toEqual(['h2', 'h3', 'h4', 'h5'])
  expect(own?.messages[0].text.includes('HANDLES')).toBe(true)
})

test('mid-turn words ride in the rebuilt tail once, in their own row right after the results', async () => {
  const c1 = callOf('t1')
  const rows = [u('hello'), a('hello there'), c1, tr('t1'), a('done')]
  const mids = midTurnByRow(rows, midLog(['t1', 'try it;']))
  const own = ownCompaction(en, 'LETTER', rows, 1_000_000, 'now', undefined, undefined, undefined, undefined, mids)
  const msgs = own?.messages ?? []
  expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user', 'assistant'])
  expect(msgs[2].toolResults?.[0].tool_use_id).toBe('t1')
  expect(msgs[2].text).toBe('')
  expect(midTurn(msgs[3].text)).toEqual(['try it;'])
  const rows2 = [u('hello'), ...msgs.slice(1)]
  const again = ownCompaction(en, 'LETTER', rows2, 1_000_000, 'now', undefined, undefined, undefined, undefined, midTurnByRow(rows2, midLog(['t1', 'try it;'])))
  expect((again?.messages ?? []).flatMap((m) => midTurn(m.text))).toEqual(['try it;'])
})

test('rows come one per record — parallel calls, their results apart, empty thinking rows — and go back one message a turn', async () => {
  const think = a('')
  const talk = [u('hello'), think, a('looking'), callOf('t1'), callOf('t2'), tr('t1'), tr('t2'), think, a('done')]
  const own = ownCompaction(en, 'LETTER', talk, 1_000_000, 'now')
  const msgs = own?.messages ?? []
  expect(msgs.some((m) => m.role === 'assistant' && !m.text && !m.toolUses.length)).toBe(false)
  expect(msgs.length).toBe(1 + 3)
  expect(msgs[1].toolUses.map((c) => c.tool_use_id)).toEqual(['t1', 't2'])
  expect(msgs[2].toolResults?.map((r) => r.tool_use_id)).toEqual(['t1', 't2'])
  expect(msgs.slice(1).every((m) => m.handle === undefined)).toBe(true)
  expect(msgs[0].text.includes('HANDLES')).toBe(false)
  expect(pairsOk([callOf('t1'), tr('t1'), callOf('t2'), tr('t2')])).toBe(true)
  expect(pairsOk([callOf('t1'), u('hey'), tr('t1')])).toBe(false) // words before results in one turn
  expect(pairsOk([callOf('t1'), callOf('t2'), tr('t1')])).toBe(false) // a call left unanswered
  expect(pairsOk([callOf('t1'), callOf('t2'), tr('t1'), tr('t2')])).toBe(false) // calls written apart: each read as its own answer (09.11)
})

// 09.11, the first compaction with a rebuilt tail: calls of one answer went back apart, and all but the last lost their results.
test('the calls of one answer go back as one message, their results as the next, the words after them', async () => {
  const talk = [u('hello'), a('hello there'), callOf('t1'), callOf('t2'), callOf('t3'), tr('t2'), { ...tr('t1'), text: 'person: hey' }, tr('t3'), a('done')]
  const own = ownCompaction(en, 'LETTER', talk, 1_000_000, 'now')
  const msgs = (own?.messages ?? []).slice(1)
  expect(own?.messages[0].text.includes('HANDLES')).toBe(false)
  expect(msgs.map((m) => m.role)).toEqual(['assistant', 'user', 'user', 'assistant'])
  expect(msgs[0].toolUses.map((c) => c.tool_use_id)).toEqual(['t1', 't2', 't3'])
  expect(msgs[1].toolResults?.map((r) => r.tool_use_id)).toEqual(['t2', 't1', 't3'])
  expect(msgs[1].text).toBe('')
  expect(msgs[2].text).toBe('person: hey')
  // as the engine reads them: no two assistant messages in a row, every call answered by the very next message
  expect(msgs.every((m, i) => m.role !== 'assistant' || msgs[i + 1]?.role !== 'assistant')).toBe(true)
  expect(msgs.every((m, i) => m.toolUses.every((c) => (msgs[i + 1]?.toolResults ?? []).some((r) => r.tool_use_id === c.tool_use_id)))).toBe(true)
})

// Parallel calls of one answer are written one by one, and a fast one's result may come between them:
// call, call, result, call, result, result. Rebuilt apart, the engine read them as two answers and the tail broke.
test('calls of one answer written apart around a result that came first stay one turn with all their results', async () => {
  const c = (id: string) => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: {}, text: 'ok' }] }) as unknown as SessionMessage
  const rebuilt = rebuildTail(en, [u('hi'), c('x1'), c('x2'), tr('x1'), c('x3'), tr('x2'), tr('x3'), a('done')])
  expect(pairsOk(rebuilt)).toBe(true)
  expect(rebuilt.map((m) => `${m.role}:${m.toolUses.length}/${m.toolResults?.length ?? 0}`)).toEqual(['user:0/0', 'assistant:3/0', 'user:0/3', 'assistant:0/0'])
  const apart = rebuildTail(en, [u('hi'), c('y1'), tr('y1'), c('y2'), tr('y2')]) // a new answer after every result came stays apart
  expect(apart.map((m) => m.toolUses.length)).toEqual([0, 1, 0, 1, 0])
  expect(pairsOk(apart)).toBe(true)
})
