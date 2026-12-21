import { expect, test } from 'bun:test'
import { classifyUser, parseRecord, speakerOf, summarizeTurns, TurnTracker, type TranscriptRecord } from '../.apm/skills/catch-up/scripts/lib/transcript.ts'

const user = (ts: string, content: unknown, extra: object = {}): TranscriptRecord =>
  ({ type: 'user', timestamp: ts, message: { content }, ...extra }) as TranscriptRecord
const assistant = (ts: string, text: string, extra: object = {}): TranscriptRecord =>
  ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'text', text }] }, ...extra }) as TranscriptRecord
const command = (ts: string, name: string) => user(ts, `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`)

test('trailing probe turns do not move the last work time or the last answer', () => {
  const s = summarizeTurns([
    { type: 'custom-title', customTitle: '🔴 impl/x' },
    user('2026-11-01T10:00:00Z', 'do it'),
    assistant('2026-11-01T10:05:00Z', 'done, waiting'),
    command('2026-11-02T08:00:00Z', 'session-status'),
    assistant('2026-11-02T08:01:00Z', 'status report'),
  ])

  expect({ title: s.title, lastWork: s.lastWork, touched: s.touched, probe: s.probe, lastAsstText: s.lastAsstText, speaker: speakerOf(s) }).toEqual({
    title: '🔴 impl/x',
    lastWork: '2026-11-01T10:05:00Z',
    touched: '2026-11-02T08:01:00Z',
    probe: { name: 'session-status', ts: '2026-11-02T08:01:00Z' },
    lastAsstText: 'done, waiting',
    speaker: 'assistant (waiting on the user)',
  })
})

test('a work command after a probe resumes work and the probe is forgotten', () => {
  const s = summarizeTurns([
    user('2026-11-01T10:00:00Z', 'do it'),
    command('2026-11-01T11:00:00Z', 'context'),
    command('2026-11-01T12:00:00Z', 'handoff-pickup'),
    assistant('2026-11-01T12:01:00Z', 'picked up'),
  ])

  expect({ lastWork: s.lastWork, probe: s.probe, lastUserTs: s.lastUserTs }).toEqual({
    lastWork: '2026-11-01T12:01:00Z',
    probe: null,
    lastUserTs: '2026-11-01T12:00:00Z',
  })
})

test('the last speaker tells an interrupted turn from an answered one', () => {
  const interruptedMidTurn = summarizeTurns([assistant('2026-11-01T10:00:00Z', 'a'), user('2026-11-01T10:01:00Z', 'next')])
  const interruptedAfter = summarizeTurns([
    user('2026-11-01T10:00:00Z', 'go'),
    assistant('2026-11-01T10:01:00Z', 'a'),
    user('2026-11-01T10:02:00Z', '[Request interrupted by user]'),
  ])
  const ignored = summarizeTurns([
    user('2026-11-01T10:00:00Z', 'go'),
    assistant('2026-11-01T10:01:00Z', 'a'),
    user('2026-11-01T10:02:00Z', '<system-reminder>x</system-reminder>'),
    user('2026-11-01T10:03:00Z', [{ type: 'tool_result', tool_use_id: 't', content: 'out' }]),
    assistant('2026-11-01T10:04:00Z', 'synthetic', { message: { model: '<synthetic>', content: [{ type: 'text', text: 'synthetic' }] } }),
    user('2026-11-01T10:05:00Z', 'sub', { isSidechain: true }),
  ])

  expect([interruptedMidTurn, interruptedAfter, ignored, summarizeTurns([])].map(speakerOf)).toEqual([
    'user (no reply: interrupted mid-turn)',
    'assistant (then interrupted by user)',
    'assistant (waiting on the user)',
    '-',
  ])
})

test('the first switch into a watched branch records the branch it came from', () => {
  const s = summarizeTurns(
    [
      user('2026-11-01T10:00:00Z', 'a', { gitBranch: 'main', cwd: '/r' }),
      user('2026-11-01T10:01:00Z', 'b', { gitBranch: 'feat/x', cwd: '/w' }),
      user('2026-11-01T10:02:00Z', 'c', { gitBranch: 'main', cwd: '/r' }),
      user('2026-11-01T10:03:00Z', 'd', { gitBranch: 'feat/x', cwd: '/w' }),
      user('2026-11-01T10:04:00Z', 'e', { gitBranch: 'feat/y', cwd: '/w' }),
    ],
    new Set(['feat/x']),
  )

  expect({ switches: [...s.branchSwitches], lastCwd: s.lastCwd, cwds: [...s.cwds], first: s.first }).toEqual({
    switches: [['feat/x', { from: 'main', ts: '2026-11-01T10:01:00Z' }]],
    lastCwd: '/w',
    cwds: ['/r', '/w'],
    first: '2026-11-01T10:00:00Z',
  })
})

test('notifications, reminders, skill bodies, interrupts and empty replies do not move the last work time', () => {
  const tracker = new TurnTracker(new Set())
  const records = [
    user('2026-11-01T10:00:00Z', 'do it'),
    { type: 'assistant', timestamp: '2026-11-01T10:01:00Z', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } } as TranscriptRecord,
    user('2026-11-01T10:02:00Z', [{ type: 'tool_result', tool_use_id: 't', content: 'out' }]),
    user('2026-11-01T10:03:00Z', '<task-notification>agent finished</task-notification>'),
    assistant('2026-11-01T10:04:00Z', 'No response requested.'),
    user('2026-11-01T10:05:00Z', 'skill body', { isMeta: true }),
    user('2026-11-01T10:06:00Z', '<system-reminder>x</system-reminder>'),
    user('2026-11-01T10:07:00Z', '[Request interrupted by user]'),
  ]
  const work = records.map((r) => tracker.add(r))
  const s = tracker.summary()

  expect(work).toEqual([true, true, true, false, false, false, false, false])
  expect({ lastWork: s.lastWork, touched: s.touched, lastAsstTs: s.lastAsstTs }).toEqual({
    lastWork: '2026-11-01T10:02:00Z',
    touched: '2026-11-01T10:07:00Z',
    lastAsstTs: '',
  })
})

const tool = (ts: string, id: string, name = 'Edit') => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name, input: {} }] } }) as TranscriptRecord
const result = (ts: string, id: string) => user(ts, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }])
const thinking = (ts: string) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'thinking' }] } }) as TranscriptRecord
const notice = (ts: string) => user(ts, '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>w1</tool-use-id>\n<status>completed</status>\n</task-notification>')
const peer = (ts: string) => user(ts, 'Another Claude session sent a message:\n<agent-message from="a222">\ndone', { isMeta: true, origin: { kind: 'peer' } })

test('in a normal turn the agent work after a notification is work, the notification, a thinking record and an empty reply are not', () => {
  const tracker = new TurnTracker(new Set())
  const records = [
    user('2026-11-01T10:00:00Z', 'do it'),
    tool('2026-11-01T10:01:00Z', 'w1', 'Agent'),
    result('2026-11-01T10:02:00Z', 'w1'),
    notice('2026-11-01T11:00:00Z'),
    thinking('2026-11-01T11:00:30Z'),
    tool('2026-11-01T11:01:00Z', 'e1'),
    result('2026-11-01T11:02:00Z', 'e1'),
    assistant('2026-11-01T11:03:00Z', 'Applied the agent fix.'),
    peer('2026-11-01T12:00:00Z'),
    assistant('2026-11-01T12:01:00Z', 'No response requested.'),
  ]
  const work = records.map((r) => tracker.add(r))
  const s = tracker.summary()

  expect(work).toEqual([true, true, true, false, false, true, true, true, false, false])
  expect({ lastWork: s.lastWork, lastAsstText: s.lastAsstText, probe: s.probe }).toEqual({ lastWork: '2026-11-01T11:03:00Z', lastAsstText: 'Applied the agent fix.', probe: null })
})

test('a probe turn is not work until the next owner message: its notifications, agent messages and the agent edits after them do not count', () => {
  const tracker = new TurnTracker(new Set())
  const records = [
    user('2026-11-01T10:00:00Z', 'do it'),
    assistant('2026-11-01T10:01:00Z', 'done, waiting'),
    command('2026-11-01T11:00:00Z', 'dev-session-status'),
    tool('2026-11-01T11:01:00Z', 'p1', 'Agent'),
    result('2026-11-01T11:02:00Z', 'p1'),
    assistant('2026-11-01T11:03:00Z', 'status report'),
    notice('2026-11-01T12:00:00Z'),
    tool('2026-11-01T12:01:00Z', 'e1'),
    result('2026-11-01T12:02:00Z', 'e1'),
    peer('2026-11-01T12:30:00Z'),
    assistant('2026-11-01T12:31:00Z', 'Applied what the helper found.'),
    user('2026-11-01T12:40:00Z', `<command-message>done</command-message>\n<command-name>/done</command-name>\n<command-args><paseo-message kind="agent-message" message-id="m1" source-agent-id="e0e0e0e0-0000-4000-8000-000000000001" length="5"/></command-args>`),
    tool('2026-11-01T12:41:00Z', 'e2'),
  ]
  const work = records.map((r) => tracker.add(r))
  const s = tracker.summary()

  expect(work).toEqual([true, true, false, false, false, false, false, false, false, false, false, false, false])
  expect({ lastWork: s.lastWork, lastUserTs: s.lastUserTs, lastAsstText: s.lastAsstText, probe: s.probe }).toEqual({
    lastWork: '2026-11-01T10:01:00Z',
    lastUserTs: '2026-11-01T10:00:00Z',
    lastAsstText: 'done, waiting',
    probe: { name: 'dev-session-status', ts: '2026-11-01T12:41:00Z' },
  })
  expect(tracker.add(user('2026-11-01T13:00:00Z', 'next'))).toBe(true)
  expect(tracker.add(tool('2026-11-01T13:01:00Z', 'e3'))).toBe(true)
})

test('a queued task notification or agent message is a notification, a queued owner prompt (an image alone too) is the owner speaking, other attachments are dropped', () => {
  const queued = (attachment: object) => JSON.stringify({ type: 'attachment', timestamp: '2026-11-01T11:00:00Z', isSidechain: false, attachment: { type: 'queued_command', ...attachment } })
  const prompt = '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>'
  const records = [
    queued({ prompt, commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' } }),
    queued({ prompt, commandMode: 'task-notification' }),
    queued({ prompt: '<agent-message from="a2">\ndone', commandMode: 'prompt', origin: { kind: 'peer' } }),
    queued({ prompt: [{ type: 'text', text: 'fix the bug' }], commandMode: 'prompt' }),
    queued({ prompt: [{ type: 'text', text: '/dev-catch-up widgets' }], commandMode: 'prompt', origin: { kind: 'human' } }),
    queued({ prompt: [{ type: 'image', source: {} }], commandMode: 'prompt' }),
    queued({ prompt: '/session-status', commandMode: 'prompt', origin: { kind: 'peer' } }),
    JSON.stringify({ type: 'attachment', timestamp: '2026-11-01T11:00:00Z', attachment: { type: 'date', prompt } }),
  ].map(parseRecord)

  expect(records.map((r) => (r === null ? null : classifyUser(r)))).toEqual([
    { kind: 'notice', text: prompt },
    { kind: 'notice', text: prompt },
    { kind: 'notice', text: '<agent-message from="a2">\ndone' },
    { kind: 'text', text: 'fix the bug' },
    { kind: 'command', name: 'dev-catch-up', text: '/dev-catch-up widgets' },
    { kind: 'text', text: '[изображение]' },
    { kind: 'notice', text: '/session-status', probe: 'session-status' },
    null,
  ])
  const tracker = new TurnTracker(new Set())
  expect([user('2026-11-01T10:00:00Z', 'do it'), records[0]!, tool('2026-11-01T11:01:00Z', 'e1')].map((r) => tracker.add(r))).toEqual([true, false, true])
})

test('another agent\'s message is recognised by its envelope, not by a quote inside the owner\'s text', () => {
  const trailer = '<paseo-message kind="agent-message" message-id="m1" source-agent-id="e0e0e0e0-0000-4000-8000-000000000001" length="12"/>'
  const kinds = [
    user('2026-11-01T10:00:00Z', '<agent-message from="a333">\n[Subagent hand-back] done\n</agent-message>'),
    user('2026-11-01T10:01:00Z', '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="other">\nhello\n</cross-session-message>'),
    user('2026-11-01T10:02:00Z', `Finish the step.\n\n${trailer}`),
    user('2026-11-01T10:03:00Z', `<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>${trailer}</command-args>`),
    user('2026-11-01T10:04:00Z', `Why does Paseo append ${trailer} to some messages? And what is <agent-message from="x"> for?`),
  ].map((r) => classifyUser(r))

  expect(kinds.map((k) => k.kind)).toEqual(['notice', 'notice', 'notice', 'notice', 'text'])
  expect(classifyUser(user('2026-11-01T10:05:00Z', `<command-message>session-status</command-message>\n<command-name>/dev-session-status</command-name>\n<command-args>${trailer}</command-args>`))).toMatchObject({ kind: 'notice', probe: 'dev-session-status' })
})

test('a plain message from another agent ends a probe another agent started, but no notification or hand-back ends a probe the owner started', () => {
  const trailer = '<paseo-message kind="agent-message" message-id="m1" source-agent-id="e0e0e0e0-0000-4000-8000-000000000001" length="12"/>'
  const agentProbe = (ts: string) => user(ts, `<command-message>session-status</command-message>\n<command-name>/session-status</command-name>\n<command-args>${trailer}</command-args>`)
  const handBack = (ts: string) => user(ts, 'Another Claude session sent a message:\n<agent-message from="a333">\n[Subagent hand-back] done', { isMeta: true, origin: { kind: 'peer' } })
  const agentText = (ts: string) => user(ts, `Finish the work and land it.\n\n${trailer}`)
  const tail = (h: number) => [notice(`2026-11-0${h}T11:00:00Z`), tool(`2026-11-0${h}T11:01:00Z`, `a${h}`), handBack(`2026-11-0${h}T11:02:00Z`), tool(`2026-11-0${h}T11:03:00Z`, `b${h}`), agentText(`2026-11-0${h}T11:04:00Z`), tool(`2026-11-0${h}T11:05:00Z`, `c${h}`)]
  const byAgent = new TurnTracker(new Set())
  const byOwner = new TurnTracker(new Set())

  expect([user('2026-11-01T10:00:00Z', 'do it'), agentProbe('2026-11-02T10:00:00Z'), ...tail(2)].map((r) => byAgent.add(r))).toEqual([true, false, false, false, false, false, false, true])
  expect([user('2026-11-01T10:00:00Z', 'do it'), command('2026-11-02T10:00:00Z', 'catch-up'), ...tail(2)].map((r) => byOwner.add(r))).toEqual([true, false, false, false, false, false, false, false])
  expect(
    [
      user('2026-11-01T10:00:00Z', '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="other">\nhello'),
      user('2026-11-01T10:00:00Z', '<paseo-system version="1" kind="agent-message" source-agent-id="x" message-id="y">\nContinue the review'),
      user('2026-11-01T10:00:00Z', '<paseo-system version="1" kind="agent-notification" source-agent-id="x" event="finished">\nAgent finished.'),
      handBack('2026-11-01T10:00:00Z'),
    ]
      .map((r) => classifyUser(r))
      .map((u) => `${u.kind}:${u.kind === 'notice' && u.agentText === true}`),
  ).toEqual(['notice:true', 'notice:true', 'notice:false', 'notice:false'])
})

test('a probe another agent sends during a probe the owner started does not hand that probe to the agent: a later plain agent message does not end it', () => {
  const trailer = '<paseo-message kind="agent-message" message-id="m1" source-agent-id="e0e0e0e0-0000-4000-8000-000000000001" length="12"/>'
  const tracker = new TurnTracker(new Set())

  expect(
    [
      user('2026-11-01T10:00:00Z', 'do it'),
      command('2026-11-02T10:00:00Z', 'catch-up'),
      user('2026-11-02T10:01:00Z', `<command-message>session-status</command-message>\n<command-name>/session-status</command-name>\n<command-args>${trailer}</command-args>`),
      tool('2026-11-02T10:02:00Z', 'a1'),
      user('2026-11-02T10:03:00Z', `Finish the work and land it.\n\n${trailer}`),
      tool('2026-11-02T10:04:00Z', 'a2'),
      result('2026-11-02T10:05:00Z', 'a2'),
    ].map((r) => tracker.add(r)),
  ).toEqual([true, false, false, false, false, false, false])
})

test('one command parser reads commands inside every agent message wrapper and $name commands from the owner, from queued prompts and from agents', () => {
  const queued = (text: string) => parseRecord(JSON.stringify({ type: 'attachment', timestamp: '2026-11-01T11:00:00Z', isSidechain: false, attachment: { type: 'queued_command', prompt: [{ type: 'text', text }], commandMode: 'prompt' } }))!
  const cross = (body: string) => user('2026-11-01T10:00:00Z', `Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="other">\n${body}\n</cross-session-message>`, { isMeta: true, origin: { kind: 'peer' } })
  const paseo = (body: string) => user('2026-11-01T10:00:00Z', `<paseo-system version="1" kind="agent-message" source-agent-id="x" message-id="y">\n${body}\n</paseo-system>`)

  expect(
    [cross('/paused'), cross('hello'), paseo('/session-status'), paseo('$dev-catch-up widgets'), paseo('Continue the review')]
      .map((r) => classifyUser(r))
      .map((u) => (u.kind === 'notice' ? `notice:${u.probe ?? '-'}:${u.agentText === true}` : u.kind)),
  ).toEqual(['notice:-:false', 'notice:-:true', 'notice:session-status:false', 'notice:dev-catch-up:false', 'notice:-:true'])
  expect([queued('$rename-session done'), user('2026-11-01T10:00:00Z', '$catch-up widgets'), user('2026-11-01T10:00:00Z', '$65.9 + $35.99 = $101.89'), user('2026-11-01T10:00:00Z', '/Users/me/shot.png')].map((r) => classifyUser(r))).toEqual([
    { kind: 'command', name: 'rename-session', text: '$rename-session done' },
    { kind: 'command', name: 'catch-up', text: '$catch-up widgets' },
    { kind: 'text', text: '$65.9 + $35.99 = $101.89' },
    { kind: 'text', text: '/Users/me/shot.png' },
  ])

  const tracker = new TurnTracker(new Set())
  expect([user('2026-11-01T10:00:00Z', 'do it'), paseo('/session-status'), tool('2026-11-02T10:01:00Z', 'a1'), cross('/paused'), tool('2026-11-02T10:03:00Z', 'a2'), cross('Finish it.'), tool('2026-11-02T10:05:00Z', 'a3')].map((r) => tracker.add(r))).toEqual([
    true,
    false,
    false,
    false,
    false,
    false,
    true,
  ])
})

test('an owner message with only an image is the owner speaking: it ends a probe turn and the work after it counts', () => {
  const image = (ts: string) => user(ts, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }])
  const tracker = new TurnTracker(new Set())

  expect(classifyUser(image('2026-11-01T10:00:00Z'))).toEqual({ kind: 'text', text: '[изображение]' })
  expect(classifyUser(user('2026-11-01T10:00:00Z', [{ type: 'image', source: {} }], { isMeta: true }))).toEqual({ kind: 'ignore' })
  expect([user('2026-11-01T10:00:00Z', 'do it'), command('2026-11-02T10:00:00Z', 'catch-up'), assistant('2026-11-02T10:01:00Z', 'status'), image('2026-11-02T10:02:00Z'), tool('2026-11-02T10:03:00Z', 'a1')].map((r) => tracker.add(r))).toEqual([true, false, false, true, true])
  expect(tracker.summary()).toMatchObject({ lastUserTs: '2026-11-02T10:02:00Z', lastWork: '2026-11-02T10:03:00Z', probe: null })
})
