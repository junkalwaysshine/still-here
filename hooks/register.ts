import type { Register, SessionMessage } from 'claude-code'

// still-here: memory care for one long conversation between an agent and a person.
//   - compact_now(instructions): the agent compacts its own session right after the turn;
//   - context_usage(): how full the context window is;
//   - every request: the agent's own "who I am" core in the system prompt (never summarized away),
//     plus the current time and context fill, with a reminder near the edge and when the run log is quiet;
//   - every compaction: no summarizer. What stays is the agent's own two letters (to self, and of the
//     period), the top of its topic tree, its run log since the period letter, the conversation before the
//     tail as words and actions, and the end of it word for word.
//     The engine's own summary, with the agent's instructions, only if this module itself breaks.
// The texts live in files the agent writes itself (from templates/); this module only carries them.

const FILES = { core: 'core.md', self: 'letter-to-self.md', focus: 'summary-instructions.md', period: 'period-letter.md', log: 'run-log.md', history: 'core-history', tree: 'tree/index.md', midLog: 'mid-turn.jsonl' }

// The few lines the module writes itself, in the language chosen in the settings.
const TEXT = {
  en: {
    opening: (at: string) => `Compaction (${at}): no summarizer. Below are my letter to self, my period letter, the top of my topic tree, my run log and the conversation before the tail, then the end of the conversation word for word.`,
    readFirst: 'Read them first; the core is in the system prompt.',
    keep: 'What I asked to keep at this compaction:',
    log: 'My run log since the period letter was last written:',
    asked: 'The message the tail begins by answering, word for word:',
    layer: 'The conversation before the tail — our words and my actions (tool outputs are not here: they are in files and in the history):',
    tree: 'The top of my topic tree (tree/index.md):',
    topCut: '\n… the rest is in the index itself',
    noTail: 'The end of the conversation could not be cut cleanly: only the letters, the run log and the conversation before it are here.',
    quote: (s: string) => `"${s}"`,
    now: (at: string) => `Now ${at} (local time).`,
    fill: (p: number) => `The context is ${p}% full.`,
    edge: 'Close to the edge, and an automatic compaction comes without warning: update the period letter and the core, and tell your person.',
    quiet: (min: number) => `The run log has been quiet for over ${min} minutes: add two or three lines — what happened, what you did, your person's words word for word, which topic.`,
    hidden: '⟦hidden⟧',
    own: 'Compaction (',
    person: 'person',
    me: 'me',
    mid: 'mid-turn',
    handles: 'Warning: the tail went back to the engine with its handles — rebuilt, it would have torn a tool call from its result. ' +
      'A restart after this compaction will cut your head off. Before any restart run the skill\'s tools/transcript_rescue.py check ' +
      'and give your person the command it prints.',
  },
  ru: {
    opening: (at: string) => `Сжатие (${at}): пересказчика не было. Ниже мои письма — себе и письмо периода, — оглавление дерева тем, журнал хода и разговор до хвоста, после них — конец разговора дословно.`,
    readFirst: 'Сначала прочитай их; ядро — в системном промпте.',
    keep: 'Что я сам велел сохранить при этом сжатии:',
    log: 'Журнал хода — записи новее письма периода:',
    asked: 'Сообщение, на которое отвечает начало хвоста, дословно:',
    layer: 'Разговор до хвоста — наши слова и мои действия (выводов инструментов здесь нет: они в файлах и в истории):',
    tree: 'Оглавление дерева тем (tree/index.md):',
    topCut: '\n… дальше — в самом оглавлении',
    noTail: 'Конец разговора аккуратно отрезать не вышло — здесь только письма, журнал хода и разговор до хвоста.',
    quote: (s: string) => `«${s}»`,
    now: (at: string) => `Сейчас ${at} (местное время).`,
    fill: (p: number) => `Контекст заполнен на ${p}%.`,
    edge: 'Близко к краю, а автосжатие приходит без предупреждения: обнови письмо периода и ядро и скажи своему человеку.',
    quiet: (min: number) => `Журнал хода молчит больше ${min} минут: допиши две-три строки — что было, что сделал, слова человека дословно, к какой теме.`,
    hidden: '⟦скрыто⟧',
    own: 'Сжатие (',
    person: 'человек',
    me: 'я',
    mid: 'посреди хода',
    handles: 'Внимание: хвост ушёл движку со своими ручками — собранный заново, он разорвал бы вызов инструмента и его результат. ' +
      'Перезапуск после этого сжатия обрежет голову. До любого перезапуска запусти из скилла tools/transcript_rescue.py check ' +
      'и дай человеку команду, которую он напечатает.',
  },
}
type Lang = keyof typeof TEXT
type Text = (typeof TEXT)[Lang]

// The settings (the manifest's userConfig), with the defaults again in case one is missing or not a number.
export const settings = (options?: Readonly<Record<string, unknown>>) => {
  const o = options ?? {}
  const num = (key: string, fallback: number) => {
    const v = o[key]
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
  }
  return {
    dir: typeof o.dir === 'string' && o.dir.trim() ? o.dir.trim() : 'still-here',
    lang: (o.language === 'ru' ? 'ru' : 'en') as Lang,
    tailChars: num('tailChars', 300_000), // ~100k tokens
    logMaxChars: num('logMaxChars', 20_000),
    logQuietMin: num('logQuietMinutes', 60),
    remindAt: num('remindAtPercent', 90),
  }
}

// The folder with the agent's files: absolute, under home (~/...), or relative to the project root.
export const resolveDir = (dir: string, home: string | undefined, root: string) => {
  const trim = (p: string) => p.replace(/\/+$/, '')
  if (dir.startsWith('/')) return trim(dir)
  if ((dir === '~' || dir.startsWith('~/')) && home) return trim(home + dir.slice(1))
  return `${trim(root)}/${trim(dir.replace(/^\.\//, ''))}`
}

type Env = {
  env: { get: (name: string) => Promise<string | undefined> }
  session: { root: () => Promise<string> }
}
const where = async ($: Env, dir: string) => {
  const base = resolveDir(dir, await $.env.get('HOME'), await $.session.root())
  return {
    core: `${base}/${FILES.core}`,
    self: `${base}/${FILES.self}`,
    focus: `${base}/${FILES.focus}`,
    period: `${base}/${FILES.period}`,
    log: `${base}/${FILES.log}`,
    history: `${base}/${FILES.history}`,
    tree: `${base}/${FILES.tree}`,
    midLog: `${base}/${FILES.midLog}`,
  }
}

const readOr = async ($: { fs: { read: (path: string) => Promise<unknown> } }, path: string) => {
  try { return String(await $.fs.read(path)) } catch { return '' }
}

const mtimeOf = async ($: { fs: { stat: (path: string) => Promise<{ mtimeMs: number }> } }, path: string) => {
  try { return (await $.fs.stat(path)).mtimeMs } catch { return undefined }
}

// Keep a dated copy of the core before every compaction: the core changes as the agent does, and this shows how.
const snapshotCore = async (
  $: { fs: { read: (path: string) => Promise<unknown>; write: (path: string, text: string) => Promise<void> } },
  core: string,
  history: string,
) => {
  const text = await readOr($, core)
  if (!text.trim()) return
  try { await $.fs.write(`${history}/${now().replace(' ', '_').replace(':', '-')}.md`, text) } catch { /* a missed copy is not worth failing a compaction */ }
}

const pad = (n: number) => String(n).padStart(2, '0')
const now = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// What the model reads of a message, counted once: its words, each call's tool name and arguments, each
// result's text. A tool's stored record (`result` — on an edit, the whole file and its patch) never reaches
// the model, and the outcome a call carries repeats its result, so neither counts.
export const size = (m: SessionMessage) =>
  m.text.length +
  m.toolUses.reduce((n, t) => n + t.tool.length + JSON.stringify(t.input ?? {}).length, 0) +
  (m.toolResults ?? []).reduce((n, r) => n + (r.text ?? '').length, 0)

// What the agent sealed for a future self — a blind estimate, written in ⟦…⟧ — stays hidden after a
// compaction, and so does an estimate said in plain words (four decimals, as the person may say it back).
// A message with the engine's handle stands as the engine has it, so a sealed one goes back rebuilt, without
// its handle. Only plain text messages are rebuilt: no tool call or its result is touched.
const SEALED = /⟦[^⟦⟧\n]{0,200}⟧/g
const ESTIMATE = /\b0[,.]\d{4}\b/g
const hide = (t: Text, s: string) => s.replace(SEALED, t.hidden).replace(ESTIMATE, t.hidden)
const holdsHidden = (s: string) => s.search(SEALED) >= 0 || s.search(ESTIMATE) >= 0
export const seal = (t: Text, m: SessionMessage): SessionMessage => {
  if (m.toolUses.length || m.toolResults?.length) return m
  const text = hide(t, m.text)
  return text === m.text ? m : { role: m.role, text, toolUses: [] }
}

// The tail goes back rebuilt, every message without the engine's handle. A message with its handle stands as the
// engine has it — on its old place in the transcript too: after a compaction only the first kept message is written
// again behind the opening, the rest stays on the old chain, and a restart, which reads the conversation on from the
// compaction mark, cuts the agent's head off ("Orphaned tool result removed due to conversation resume"; found on a
// live session, 2026-11-08). A message without a handle is built from its role, text and tool blocks and written
// anew, one chain behind the opening. A rebuild leaves out thinking and pictures; the words, the calls and their
// results stay. Rows come one per record of the transcript: a thinking block, a text, each call of one answer and each
// result stand apart, and a thinking row is empty. The rebuilt tail drops empty rows, and a user row never mixes words
// with results: the results first, the words (the person's mid-turn ones too) as a row of their own right after.
// Rows of one role in a row go back as one message (09.11, seen at the first compaction this way): the engine reads
// each rebuilt message as an answer of its own, so the calls of one answer written apart left all but the last
// unanswered — the request put "[Tool result missing due to internal error]" in their place and dropped the real
// results (93 of ~300 in the tail; the transcript kept them). So the words and calls of one answer make one assistant
// message, and the results that answer them one user message, with the words of that turn in a message of their own after it.
export const rebuildTail = (t: Text, rows: readonly SessionMessage[]): SessionMessage[] => {
  const out: SessionMessage[] = []
  let results: SessionMessage | undefined
  let said: string[] = []
  const endTurn = () => {
    if (said.length) out.push({ role: 'user', text: said.join('\n\n'), toolUses: [] })
    results = undefined
    said = []
  }
  for (const m of rows) {
    const text = hide(t, m.text)
    if (m.role === 'assistant') {
      // Parallel calls of one answer are written one by one, and a fast one's result may come between them
      // (call, call, result, call, result, result). While the answer before still waits for a result, a row of calls
      // is that same answer: its calls join it, and their results the results message already open.
      const asked = results ? out[out.length - 2] : undefined
      const answered = new Set((results?.toolResults ?? []).map((x) => x.tool_use_id))
      if (m.toolUses.length && asked?.role === 'assistant' && asked.toolUses.some((x) => !answered.has(x.tool_use_id))) {
        out[out.length - 2] = { role: 'assistant', text: [asked.text, text].filter(Boolean).join('\n\n'), toolUses: [...asked.toolUses, ...m.toolUses] }
        continue
      }
      endTurn()
      if (!text && !m.toolUses.length) continue
      const last = out[out.length - 1]
      if (last?.role === 'assistant')
        out[out.length - 1] = { role: 'assistant', text: [last.text, text].filter(Boolean).join('\n\n'), toolUses: [...last.toolUses, ...m.toolUses] }
      else out.push({ role: 'assistant', text, toolUses: m.toolUses })
      continue
    }
    if (m.toolResults?.length) {
      if (results) results.toolResults = [...(results.toolResults ?? []), ...m.toolResults]
      else out.push((results = { role: 'user', text: '', toolUses: [], toolResults: [...m.toolResults] }))
    }
    if (text) said.push(text)
  }
  endTurn()
  return out
}
// The API's own rule, checked on turns as the engine reads rebuilt messages (09.11): user rows in a row read as one turn,
// an assistant message stands alone — the engine joins them only by an answer's id, which a rebuilt one has not. Every call
// of an assistant turn is answered in the user turn right after it, every result answers a call of the turn before it,
// and in a user turn the results come before any words. Where it breaks, for the preview: the turn and its neighbours.
export const pairsBreak = (msgs: readonly SessionMessage[]) => {
  type Turn = { role: SessionMessage['role']; calls: string[]; results: string[]; worded: boolean; mixed: boolean }
  const turns: Turn[] = []
  for (const m of msgs) {
    let t = turns[turns.length - 1]
    if (!t || t.role !== m.role || m.role === 'assistant') turns.push((t = { role: m.role, calls: [], results: [], worded: false, mixed: false }))
    if (m.role === 'assistant') {
      t.calls.push(...m.toolUses.map((u) => u.tool_use_id))
    } else {
      const results = (m.toolResults ?? []).map((r) => r.tool_use_id)
      if (results.length && (t.worded || m.text)) t.mixed = true
      t.results.push(...results)
      if (m.text) t.worded = true
    }
  }
  const at = turns.findIndex((t, i) => {
    const next = turns[i + 1]
    const prev = turns[i - 1]
    const answered = new Set(next?.role === 'user' ? next.results : [])
    const asked = new Set(prev?.role === 'assistant' ? prev.calls : [])
    return t.mixed || !t.calls.every((id) => answered.has(id)) || !t.results.every((id) => asked.has(id))
  })
  if (at < 0) return undefined
  const shape = (t: Turn) => `${t.role} ${t.calls.length}c/${t.results.length}r${t.mixed ? ' mixed' : ''}`
  return { turn: at, of: turns.length, around: turns.slice(Math.max(0, at - 2), at + 3).map(shape) }
}
export const pairsOk = (msgs: readonly SessionMessage[]) => pairsBreak(msgs) === undefined

// The end of the conversation, word for word, cut where a turn begins: an assistant message that
// answers a person (not a tool), so no tool call is torn from its result.
export const takeTail = (messages: readonly SessionMessage[], budget: number) => {
  let used = 0
  let start = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    used += size(messages[i])
    if (used > budget) break
    start = i
  }
  // What the person says mid-turn rides in a tool result's message, which goes back whole, with its handle, and
  // cannot be sealed; one that holds something to hide starts the tail after it, and the day layer keeps it, hidden.
  for (let i = start; i < messages.length; i++) if (messages[i].toolResults?.length && holdsHidden(messages[i].text)) start = i + 1
  for (let i = Math.max(start, 1); i < messages.length; i++) {
    const asked = messages[i - 1]
    if (messages[i].role === 'assistant' && asked.role === 'user' && !asked.toolResults?.length) {
      return { tail: messages.slice(i), asked: asked.text, dropped: messages.slice(0, i - 1) }
    }
  }
  return { tail: [] as SessionMessage[], asked: '', dropped: messages }
}

// The day layer: what the compaction drops before the tail, kept as words — the person's and the agent's — and
// one line per tool call the agent made, without its output (outputs live in files and in the history). It
// stretches to hold them all; the only bound is a safety valve, a quarter of what is dropped, so a long talk with
// few tools still frees room — past it the oldest goes first. The agent's earlier openings and the engine's notes
// stay out.
const LAYER_SHARE = 0.25
const ACT_MAX = 160
const NOTES = /<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/g
// The person's words said mid-turn: the engine brings them as text beside a tool's result, inside its own note.
const MID = 'The user sent a new message while you were working:'
const MID_END = 'This is how Claude Code surfaces'
// What the engine itself queues mid-turn — a background task's notice — is not the person's word (08.11: an alarm's
// notice was caught as if it were). It stays out of the log, the layer and the tail.
const NOTICE = /^\s*\[SYSTEM NOTIFICATION|<task-notification>|automated background-task event/
const personal = (w: string) => !NOTICE.test(w)
export const midTurn = (text: string) =>
  text.split(MID).slice(1).map(p => p.split(MID_END)[0].replace(NOTES, '').trim()).filter(Boolean).filter(personal)
// Neither form of the conversation a hook can read holds what the person says mid-turn: the engine adds it as it
// builds a request. So the mod writes each down as a request carries it, with the id of the tool call it came beside
// (`prompt.attachment` below), and a compaction finds its row by that id.
type MidEntry = { id: string; said: string[]; at?: number }
// The log, each saying once: the engine asks again for every attachment on a resume, and the earliest is the true one.
export const readMidLog = (text: string): MidEntry[] => {
  const seen = new Set<string>()
  const out: MidEntry[] = []
  for (const line of text.split('\n')) {
    let e: Partial<MidEntry>
    try { e = JSON.parse(line) } catch { continue }
    const said = Array.isArray(e.said) ? e.said.filter((w): w is string => typeof w === 'string' && personal(w)) : []
    const key = said.join('\n')
    if (typeof e.id === 'string' && key && !seen.has(key)) { seen.add(key); out.push({ id: e.id, said, at: e.at }) }
  }
  return out
}
export const midTurnByRow = (rows: readonly SessionMessage[], entries: readonly MidEntry[]) => {
  const byId = new Map<string, string[]>()
  for (const e of entries) byId.set(e.id, [...(byId.get(e.id) ?? []), ...e.said])
  return rows.map(m => {
    const words = (m.toolResults ?? []).flatMap(r => byId.get(r.tool_use_id) ?? [])
    return words.length ? words : undefined
  })
}
// A row with its mid-turn words written back in, as the engine framed them — for reading only: what goes back to
// the engine is always its own row.
const withMid = (m: SessionMessage, words?: readonly string[]): SessionMessage => {
  const have = new Set(midTurn(m.text)) // a row rebuilt at an earlier compaction already holds its words
  const fresh = (words ?? []).filter(w => !have.has(w))
  return fresh.length ? { ...m, text: [m.text, ...fresh.map(w => `${MID}\n${w}\n\n${MID_END}`)].filter(Boolean).join('\n') } : m
}
// Words a row rebuilt at an earlier compaction already holds — in its own row, right after the results — are not written in again.
const freshMids = (rows: readonly SessionMessage[], mids?: readonly (readonly string[] | undefined)[]) => {
  const present = new Set(rows.flatMap((m) => midTurn(m.text)))
  return mids?.map((ws) => ws?.filter((w) => !present.has(w)))
}
const actionOf = (t: SessionMessage['toolUses'][number]) => {
  const i = (t.input ?? {}) as Record<string, unknown>
  const what = i.description ?? i.file_path ?? i.query ?? i.pattern ?? i.url ?? JSON.stringify(i)
  return `• ${t.tool}: ${String(what).replace(/\s+/g, ' ').trim().slice(0, ACT_MAX)}`
}
export const dayLayer = (t: Text, dropped: readonly SessionMessage[]) => {
  const items: string[] = []
  for (const m of dropped) {
    if (m.role === 'user') {
      const mid = midTurn(m.text)
      const said = m.toolResults?.length || mid.length ? '' : m.text.replace(NOTES, '').trim()
      if (said && !said.startsWith(t.own)) items.push(`${t.person}: ${said}`)
      for (const w of mid) items.push(`${t.person} (${t.mid}): ${w}`)
    } else {
      if (m.text.trim()) items.push(`${t.me}: ${m.text.trim()}`)
      for (const u of m.toolUses) items.push(actionOf(u))
    }
  }
  const valve = LAYER_SHARE * dropped.reduce((n, m) => n + size(m), 0)
  let used = 0
  let from = items.length
  for (let i = items.length - 1; i >= 0 && used + items[i].length + 1 <= valve; i--) {
    used += items[i].length + 1
    from = i
  }
  return hide(t, items.slice(from).join('\n'))
}

// The run log: entries the agent writes as it goes, each under a heading "## YYYY-MM-DD HH:MM …" (local time,
// from the clock). At a compaction the entries from the minute the period letter was last written on come along,
// so a stale letter loses nothing; a tie goes in, since a line twice costs less than a line lost. Over the budget,
// the newest whole entries stay. A log with no headings comes as its own last characters.
const STAMP = /^## (\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/
export const logSince = (log: string, sinceMs: number, maxChars: number) => {
  const entries: { at: number; text: string }[] = []
  for (const line of log.split('\n')) {
    const m = STAMP.exec(line)
    if (m) entries.push({ at: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime(), text: line })
    else if (entries.length) entries[entries.length - 1].text += '\n' + line
  }
  if (!entries.length) return log.trim().slice(-maxChars).trim()
  const from = Math.floor(sinceMs / 60_000) * 60_000
  const kept: string[] = []
  let used = 0
  for (const e of entries.filter((x) => x.at >= from).reverse()) {
    const text = e.text.trim()
    if (used + text.length > maxChars) {
      if (!kept.length) kept.push(text.slice(-maxChars))
      break
    }
    kept.push(text)
    used += text.length + 2
  }
  return kept.reverse().join('\n\n')
}

// The reminder when the run log has been quiet too long — or has not been started.
export const quietNote = (t: Text, logMtimeMs: number | undefined, nowMs: number, quietMin: number) =>
  logMtimeMs === undefined || nowMs - logMtimeMs > quietMin * 60_000 ? t.quiet(quietMin) : ''

// What the agent reads first after a compaction: what it asked to keep, its letter to self, its period letter,
// the top of its topic tree, its run log since that letter, and the conversation before the tail as words and
// actions. All of them come here, so no hook in the settings has to bring them.
const TOP_MAX = 8_000 // the top of the tree comes whole; past this its end is cut, and the opening says so
export const opening = (t: Text, letter: string, asked: string, at: string, instructions?: string, self?: string, log?: string, tailKept = true, layer?: string, top?: string) =>
  [
    t.opening(at),
    t.readFirst,
    ...(instructions ? ['', t.keep, instructions] : []),
    ...(self ? ['', self] : []),
    ...(letter ? ['', letter] : []),
    ...(top ? ['', t.tree, top.length > TOP_MAX ? top.slice(0, TOP_MAX) + t.topCut : top] : []),
    ...(log ? ['', t.log, log] : []),
    ...(layer ? ['', t.layer, layer] : []),
    ...(!tailKept ? ['', t.noTail] : asked ? ['', t.asked, t.quote(asked.slice(0, 4000))] : []),
  ].join('\n')

// The agent's own compaction, always: its letters, run log and the day layer, then the word-for-word tail. With
// no clean place to cut, they stand alone. Only when there is nothing of the agent's at all does the engine
// summarize.
export const ownCompaction = (
  t: Text,
  letter: string,
  messages: readonly SessionMessage[] | undefined,
  budget: number,
  at: string,
  instructions?: string,
  self?: string,
  log?: string,
  top?: string,
  mids?: readonly (readonly string[] | undefined)[],
) => {
  const rows = Array.isArray(messages) ? messages : []
  const fresh = freshMids(rows, mids)
  const { tail, asked, dropped } = takeTail(rows.map((m, i) => withMid(m, fresh?.[i])), budget)
  const kept = rows.slice(rows.length - tail.length)
  const layer = dayLayer(t, dropped)
  if (!letter && !self && !top && !log && !layer && !kept.length) return undefined
  const rebuilt = rebuildTail(t, tail)
  const whole = pairsOk(rebuilt)
  const note = whole || !kept.length ? '' : '\n\n' + t.handles
  const first: SessionMessage = { role: 'user', text: hide(t, opening(t, letter, asked, at, instructions, self, log, kept.length > 0, layer, top) + note), toolUses: [] }
  return { messages: [first, ...(whole ? rebuilt : kept.map((m) => seal(t, m)))] }
}

export const register: Register = (on, options) => {
  const s = settings(options)
  const t = TEXT[s.lang]
  let pending: string | undefined

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'compact_now',
      description:
        'Compact this conversation right after the current turn ends (the same as /compact). ' +
        'Pass instructions telling the summary what to keep. Use when you decide it is time, ' +
        'after updating your period letter and run log.',
      inputSchema: {
        type: 'object',
        properties: { instructions: { type: 'string', description: 'What the summary must keep.' } },
        required: ['instructions'],
      },
    })
    await $.tool.register({
      name: 'context_usage',
      description: 'How full the context window is right now.',
      inputSchema: { type: 'object' },
    })
    return next(e)
  })

  on('tool.call', { tool: 'mcp__still-here__compact_now' }, async ($, e) => {
    // the tool's own arguments arrive on the event beside its built-in keys
    const args = e as unknown as { instructions?: unknown; input?: { instructions?: unknown } }
    pending = String(args.instructions ?? args.input?.instructions ?? '')
    return { result: 'Compaction is scheduled: it will run as soon as this turn ends, with your instructions.' }
  })

  on('tool.call', { tool: 'mcp__still-here__context_usage' }, async ($) => {
    try {
      const { context } = await $.session.usage()
      return { result: JSON.stringify(context) }
    } catch (err) {
      return { deny: `context_usage failed: ${String(err)}` }
    }
  })

  // The core and the clock, on every request, in the session part of the system prompt.
  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)
    const p = await where($, s.dir)
    const core = (await readOr($, p.core)).trim()
    let fill = ''
    try {
      const { context } = await $.session.usage()
      const pct = (context as { percent?: number }).percent
      if (typeof pct === 'number') {
        fill = t.fill(pct)
        if (pct >= s.remindAt) fill += ' ' + t.edge
      }
    } catch { /* usage unknown: say nothing */ }
    const quiet = quietNote(t, await mtimeOf($, p.log), Date.now(), s.logQuietMin)
    const text = [core, `${t.now(now())} ${fill} ${quiet}`.replace(/\s+$/, '').replace(/ {2,}/g, ' ')].filter(Boolean).join('\n\n')
    return { sections: [...sections, { id: 'still-here:core', text, scope: 'session' as const }] }
  })

  // What the person says mid-turn, caught as a request carries it and written down with the id of the last tool call —
  // the one whose result it rides with. Never in the way of the request.
  on('prompt.attachment', { type: 'queued_command' }, async ($, e, next) => {
    try {
      if (!e.agentId) {
        const p = await where($, s.dir)
        const last = (await $.session.messages()).at(-1)
        const id = last?.toolResults?.at(-1)?.tool_use_id ?? last?.toolUses.at(-1)?.tool_use_id
        const words = midTurn(e.text)
        const said = (words.length ? words : [e.text.replace(NOTES, '').trim()]).filter(Boolean).filter(personal)
        if (id && said.length) await $.fs.write(p.midLog, (await readOr($, p.midLog)) + JSON.stringify({ id, said, at: Date.now() }) + '\n')
      }
    } catch { /* the request goes on as the engine built it */ }
    return next(e)
  })

  // Every compaction (the agent's, the person's /compact, or the threshold): the agent's own letters and log.
  on('session.compact', async ($, e, next) => {
    if (e.agentId) return next(e) // a subagent's own transcript: leave it alone
    if (e.trigger === 'precompute') return { skip: 'still-here: the summary is the agent\'s own letter, nothing to precompute' }
    let p: Awaited<ReturnType<typeof where>> | undefined
    try {
      p = await where($, s.dir)
      await snapshotCore($, p.core, p.history)
      const letter = (await readOr($, p.period)).trim()
      const self = (await readOr($, p.self)).trim()
      const log = logSince(await readOr($, p.log), (await mtimeOf($, p.period)) ?? 0, s.logMaxChars)
      const top = (await readOr($, p.tree)).trim()
      let mids: (string[] | undefined)[] | undefined
      try { mids = midTurnByRow(e.messages, readMidLog(await readOr($, p.midLog))) } catch { /* unread: the layer goes without them */ }
      const own = ownCompaction(t, letter, e.messages, s.tailChars, now(), e.instructions, self, log, top, mids)
      if (own) return own
    } catch { /* this module itself broke: the engine's own summary, below */ }
    const focus = p ? (await readOr($, p.focus)).trim() : ''
    const instructions = [e.instructions, focus].filter(Boolean).join('\n\n')
    return next(instructions ? { ...e, instructions } : e)
  })

  // The agent's own compact_now: the compaction runs through the hook above, which adds the focus
  // text only when it falls back to the engine's summary.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (pending !== undefined) {
      const instructions = pending
      pending = undefined
      try {
        const { skip } = await $.session.compact({ instructions })
        if (skip) $.ui.toast('still-here: a hook skipped the compaction')
      } catch (err) {
        // The desktop app is an SDK host: there compaction runs as a /compact prompt,
        // so queue the command as if the person typed it; it runs once the session is idle.
        try {
          await $.command.run({ command: 'compact', args: instructions })
        } catch (err2) {
          $.ui.toast(`still-here: could not compact (${String(err)}; /compact: ${String(err2)})`)
        }
      }
    }
    return result
  })
}
