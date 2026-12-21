import { expect, test } from 'bun:test'
import { speakerOf, summarizeTurns, TurnTracker, type TranscriptRecord } from '../.apm/skills/catch-up/scripts/lib/transcript.ts'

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

test('a task notification starts a service turn: the reply and tool calls after it are not work until the owner speaks again', () => {
  const tracker = new TurnTracker(new Set())
  const records = [
    user('2026-11-01T10:00:00Z', 'do it'),
    assistant('2026-11-01T10:01:00Z', 'done'),
    user('2026-11-01T11:00:00Z', '<task-notification>agent finished</task-notification>'),
    assistant('2026-11-01T11:01:00Z', 'The agent reports success.'),
    { type: 'assistant', timestamp: '2026-11-01T11:02:00Z', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } } as TranscriptRecord,
    user('2026-11-01T11:03:00Z', [{ type: 'tool_result', tool_use_id: 't', content: 'out' }]),
    user('2026-11-01T11:04:00Z', '<system-reminder>x</system-reminder>'),
    assistant('2026-11-01T11:05:00Z', 'still the notification turn'),
    user('2026-11-01T12:00:00Z', 'next'),
    assistant('2026-11-01T12:01:00Z', 'ok'),
  ]
  const work = records.map((r) => tracker.add(r))
  const s = tracker.summary()

  expect(work).toEqual([true, true, false, false, false, false, false, false, true, true])
  expect({ lastWork: s.lastWork, lastAsstText: s.lastAsstText }).toEqual({ lastWork: '2026-11-01T12:01:00Z', lastAsstText: 'ok' })
  expect(summarizeTurns(records.slice(0, 8)).lastWork).toBe('2026-11-01T10:01:00Z')
})
