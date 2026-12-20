import { test } from 'node:test'
import assert from 'node:assert/strict'
import './env-isolation.ts'
import { PendingTracker, buildPushUrl, describeExitPlanCall, describeQuestionCall, hasValidTimedQuestions, isOutcomeUnknownRepairToolResult, isTimedAskHeaderEvent, isTimedPendingToolResult, minutesValue, readSessionLog, recoverPending, recoverSessionState, timedPendingCallId, toolResultCallId, userQuestionReplyCallId } from '../src/core.ts'

test('buildPushUrl: classic SendKey', () => {
  assert.equal(buildPushUrl('SCTabc'), 'https://sctapi.ftqq.com/SCTabc.send')
})

test('buildPushUrl: sctp SendKey', () => {
  assert.equal(buildPushUrl('sctp123tAbCdEf'), 'https://123.push.ft07.com/send/sctp123tAbCdEf.send')
})

test('buildPushUrl: max SendKey', () => {
  assert.equal(
    buildPushUrl('scx-10586-AbCdEfGhIjKlMnOpQrStUvWx'),
    'https://10586.max.ft07.com/v1/send',
  )
})

test('buildPushUrl: malformed max keys are rejected', () => {
  // 24-character base62 suffix is required.
  assert.equal(buildPushUrl('scx-10586-tooshort'), null)
  assert.equal(buildPushUrl('scx-10586-AbCdEfGhIjKlMnOpQrStUvWxY'), null)
  // Max keys are case-sensitive: an uppercase prefix is not a Max key.
  assert.equal(buildPushUrl('SCX-10586-AbCdEfGhIjKlMnOpQrStUvWx'), null)
  // A full URL cannot carry a Max key, so it must not be accepted either.
  assert.equal(buildPushUrl('https://10586.max.ft07.com/v1/send'), null)
})

test('buildPushUrl: full URL passes through', () => {
  assert.equal(
    buildPushUrl('https://123.push.ft07.com/send/sctp123tX.send'),
    'https://123.push.ft07.com/send/sctp123tX.send',
  )
})

test('buildPushUrl: accepts documented key characters and normalizes an optional URL slash', () => {
  assert.equal(buildPushUrl('SCTa_b-c'), 'https://sctapi.ftqq.com/SCTa_b-c.send')
  assert.equal(buildPushUrl('sctp123tA_b-c'), 'https://123.push.ft07.com/send/sctp123tA_b-c.send')
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/SCTa_b-c.send/'), 'https://sctapi.ftqq.com/SCTa_b-c.send')
})

test('buildPushUrl: malformed credentials are rejected', () => {
  assert.equal(buildPushUrl('sctp-no-uid'), null)
  assert.equal(buildPushUrl(''), null)
  assert.equal(buildPushUrl('   '), null)
})

test('buildPushUrl: uppercase SCTP is rejected, not misrouted to the classic endpoint', () => {
  assert.equal(buildPushUrl('SCTP123tAb'), null)
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/SCTP123tAb.send'), null)
})

test('buildPushUrl: full URL limited to official ServerChan hosts (https only)', () => {
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/SCTa.send'), 'https://sctapi.ftqq.com/SCTa.send')
  assert.equal(
    buildPushUrl('https://42.push.ft07.com/send/sctp42tX.send'),
    'https://42.push.ft07.com/send/sctp42tX.send',
  )
  assert.equal(buildPushUrl('http://127.0.0.1:8080/send'), null)
  assert.equal(buildPushUrl('https://evil.example.com/x'), null)
})

test('buildPushUrl: rejects URL credentials, query/hash, malformed paths, and mismatched SC3 uid', () => {
  assert.equal(buildPushUrl('https://u:p@sctapi.ftqq.com/SCTa.send'), null)
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/SCTa.send?x=1'), null)
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/SCTa.send#fragment'), null)
  assert.equal(buildPushUrl('https://sctapi.ftqq.com/not-a-send'), null)
  assert.equal(buildPushUrl('https://42.push.ft07.com/send/sctp43tX.send'), null)
  assert.equal(buildPushUrl('not-a-sendkey'), null)
})

test('describeQuestionCall parses a question payload', () => {
  const raw = JSON.stringify({ questions: [{ id: 'q1', question: '继续吗？' }] })
  assert.deepEqual(describeQuestionCall(raw), { kind: 'question', detail: '继续吗？' })
})

test('describeQuestionCall detects a plan-review intent', () => {
  const raw = JSON.stringify({
    questions: [{ id: 'q1', question: '请审查该计划', intent: { kind: 'plan-review', approve: '批准' } }],
  })
  assert.deepEqual(describeQuestionCall(raw), { kind: 'plan-review', detail: '请审查该计划' })
})

test('describeQuestionCall rejects garbage and empty question lists', () => {
  assert.equal(describeQuestionCall('not json'), null)
  assert.equal(describeQuestionCall('{}'), null)
  assert.equal(describeQuestionCall(JSON.stringify({ questions: [] })), null)
})

test('describeExitPlanCall samples the plan text and never fails', () => {
  const raw = JSON.stringify({ plan: '# Implement the widget\n\nDo the thing.' })
  assert.equal(describeExitPlanCall(raw), '计划审查：# Implement the widget Do the thing.')
  assert.equal(describeExitPlanCall('garbage'), '计划审查（无计划文本）')
  assert.equal(describeExitPlanCall(JSON.stringify({})), '计划审查（无计划文本）')
})

test('PendingTracker fires once after the threshold', async () => {
  const fired: string[] = []
  const tracker = new PendingTracker({ thresholdMs: 20, repeatMs: 0, onFire: p => { fired.push(p.id) } })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(fired, ['q:1'])
  tracker.dispose()
})

test('PendingTracker resumes a paused reminder on the default retry cadence when repeats are disabled', async () => {
  let clock = 0
  let enabled = false
  let deliveries = 0
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = []
  const tracker = new PendingTracker({
    thresholdMs: 1_000,
    repeatMs: 0,
    now: () => clock,
    after: (ms, fn) => {
      const timer = { at: clock + ms, fn, cancelled: false }
      timers.push(timer)
      return timer
    },
    cancel: timer => { (timer as { cancelled: boolean }).cancelled = true },
    onFire: () => {
      if (!enabled) return 'deferred'
      deliveries += 1
      return 'delivered'
    },
  })
  const advanceTo = async (time: number): Promise<void> => {
    clock = time
    for (const timer of [...timers]) {
      if (!timer.cancelled && timer.at <= clock) {
        timer.cancelled = true
        timer.fn()
      }
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    tracker.start({ id: 'q:paused', kind: 'question', sessionId: 's', detail: 'd' })
    await advanceTo(1_000)
    assert.equal(deliveries, 0)
    assert.equal(tracker.list()[0]?.pushes, 0)
    assert.equal(timers.find(timer => !timer.cancelled)?.at, 301_000)
    enabled = true
    await advanceTo(300_999)
    assert.equal(deliveries, 0)
    await advanceTo(301_000)
    assert.equal(deliveries, 1)
    assert.equal(tracker.list()[0]?.pushes, 1)
    assert.equal(timers.filter(timer => !timer.cancelled).length, 0)
    await advanceTo(601_000)
    assert.equal(deliveries, 1)
  } finally {
    tracker.dispose()
  }
})

test('PendingTracker.stop() before the threshold suppresses the push', async () => {
  const fired: string[] = []
  const tracker = new PendingTracker({ thresholdMs: 20, repeatMs: 0, onFire: p => { fired.push(p.id) } })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  tracker.stop('s', 'q:1')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(fired, [])
})

test('PendingTracker repeats while active and stops after stop()', async () => {
  const fired: string[] = []
  const tracker = new PendingTracker({ thresholdMs: 15, repeatMs: 15, onFire: p => { fired.push(p.id) } })
  tracker.start({ id: 'a:9', kind: 'approval', sessionId: 's', detail: 'd' })
  await new Promise(resolve => setTimeout(resolve, 70))
  tracker.stop('s', 'a:9')
  const count = fired.length
  assert.ok(count >= 2, `expected at least 2 pushes, got ${count}`)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(fired.length, count)
  tracker.dispose()
})

test('PendingTracker.start is idempotent and stop of unknown id is a no-op', async () => {
  const fired: string[] = []
  const tracker = new PendingTracker({ thresholdMs: 20, repeatMs: 0, onFire: p => { fired.push(p.id) } })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  assert.equal(tracker.size, 1)
  tracker.stop('s', 'q:unknown')
  assert.equal(tracker.size, 1)
  tracker.dispose()
})

test('PendingTracker.has reflects the active set', () => {
  const tracker = new PendingTracker({ thresholdMs: 1000, repeatMs: 0, onFire: () => {} })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  assert.equal(tracker.has('s', 'q:1'), true)
  tracker.stop('s', 'q:1')
  assert.equal(tracker.has('s', 'q:1'), false)
  tracker.dispose()
})

test('PendingTracker scopes duplicate ids, timers, and stops to their session', async () => {
  const scheduled: Array<{ fn: () => void; cancelled: boolean }> = []
  const fired: string[] = []
  const tracker = new PendingTracker({
    thresholdMs: 1,
    repeatMs: 0,
    after: (_ms, fn) => {
      const timer = { fn, cancelled: false }
      scheduled.push(timer)
      return timer
    },
    cancel: timer => { (timer as { cancelled: boolean }).cancelled = true },
    onFire: pending => { fired.push(`${pending.sessionId}/${pending.id}`) },
  })
  try {
    for (const sessionId of ['session-A', 'session-B']) {
      tracker.start({ id: 'q:call-0', kind: 'question', sessionId, detail: sessionId })
      tracker.start({ id: 'a:approval-0', kind: 'approval', sessionId, detail: sessionId })
      tracker.start({ id: 'q:call-0', kind: 'question', sessionId, detail: 'replay' })
    }
    assert.equal(tracker.size, 4)
    assert.equal(tracker.has('session-A', 'q:call-0'), true)
    assert.equal(tracker.has('session-B', 'q:call-0'), true)
    tracker.stop('session-A', 'q:call-0')
    tracker.stop('session-A', 'a:approval-0')
    assert.equal(tracker.has('session-A', 'q:call-0'), false)
    assert.equal(tracker.has('session-B', 'q:call-0'), true)
    for (const timer of scheduled) if (!timer.cancelled) timer.fn()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(fired, ['session-B/q:call-0', 'session-B/a:approval-0'])
    assert.deepEqual(tracker.list().map(pending => pending.pushes), [1, 1])
    tracker.stopWhere(pending => pending.sessionId === 'session-A')
    assert.equal(tracker.size, 2)
  } finally {
    tracker.dispose()
  }
})

test('PendingTracker uses an injected clock', () => {
  let now = 1_000
  const tracker = new PendingTracker({
    thresholdMs: 1000,
    repeatMs: 0,
    now: () => now,
    after: () => undefined,
    cancel: () => undefined,
    onFire: () => {},
  })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  assert.equal(tracker.list()[0]?.startedAt, 1_000)
  now = 5_000
  assert.equal(tracker.list()[0]?.startedAt, 1_000)
  tracker.dispose()
})

test('PendingTracker re-reads a dynamic threshold per start', async () => {
  let thresholdMs = 50
  const fired: string[] = []
  const tracker = new PendingTracker({
    thresholdMs: () => thresholdMs,
    repeatMs: 0,
    onFire: p => { fired.push(p.id) },
  })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  thresholdMs = 5_000
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.deepEqual(fired, ['q:1']) // fired with the value at start time (50ms)
  tracker.dispose()
})

test('PendingTracker re-reads a dynamic repeat interval per fire', async () => {
  // Deterministic fake clock: manual ticks (microtask-flushed) leave no real timers behind.
  let clock = 0
  let repeatMs = 15
  const todos: Array<{ at: number; fn: () => void; done: boolean }> = []
  const fired: string[] = []
  const tracker = new PendingTracker({
    thresholdMs: 15,
    repeatMs: () => repeatMs,
    now: () => clock,
    after: (ms, fn) => {
      const entry = { at: clock + ms, fn, done: false }
      todos.push(entry)
      return entry
    },
    cancel: entry => { (entry as { done: boolean }).done = true },
    onFire: p => { fired.push(p.id) },
  })
  tracker.start({ id: 'a:2', kind: 'approval', sessionId: 's', detail: 'd' })
  const tick = async (): Promise<void> => {
    clock += 1
    for (const entry of [...todos]) {
      if (!entry.done && entry.at <= clock) {
        entry.done = true
        entry.fn()
      }
    }
    // fire() is async: its repeat-scheduling continuation lands in a microtask
    await new Promise(resolve => setImmediate(resolve))
  }
  // threshold fire at 15, then repeats at 30/45 with the 15ms cadence
  for (let i = 0; i < 45; i += 1) await tick()
  assert.ok(fired.length >= 3)
  repeatMs = 60_000
  // the repeat already scheduled at clock 60 still fires once; the cadence
  // re-read at fire time prevents anything after it.
  for (let i = 0; i < 30; i += 1) await tick()
  const count = fired.length
  for (let i = 0; i < 200; i += 1) await tick()
  assert.equal(fired.length, count)
  tracker.dispose()
})

test('minutesValue accepts integer minutes within range only', () => {
  assert.equal(minutesValue(5, 1, 1440), 5)
  assert.equal(minutesValue(1440, 1, 1440), 1440)
  assert.equal(minutesValue(0, 0, 1440), 0)
  assert.equal(minutesValue(0, 1, 1440), null)
  assert.equal(minutesValue(1441, 0, 1440), null)
  assert.equal(minutesValue(2.5, 1, 1440), null)
  assert.equal(minutesValue('5', 1, 1440), null)
  assert.equal(minutesValue(undefined, 1, 1440), null)
  assert.equal(minutesValue(Infinity, 1, 1440), null)
})

test('PendingTracker retries after a failed fire and stops after success', async () => {
  let clock = 0
  const todos: Array<{ at: number; fn: () => void; done: boolean }> = []
  const fired: string[] = []
  const tracker = new PendingTracker({
    thresholdMs: 10,
    repeatMs: 0,
    retryMs: 20,
    now: () => clock,
    after: (ms, fn) => {
      const entry = { at: clock + ms, fn, done: false }
      todos.push(entry)
      return entry
    },
    cancel: entry => { (entry as { done: boolean }).done = true },
    // first attempt fails, the retry succeeds → no further timers
    onFire: () => {
      fired.push('x')
      return fired.length < 2 ? false : true
    },
  })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  const tick = async (): Promise<void> => {
    clock += 1
    for (const entry of [...todos]) {
      if (!entry.done && entry.at <= clock) {
        entry.done = true
        entry.fn()
      }
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  for (let i = 0; i < 40; i += 1) await tick()
  assert.equal(fired.length, 2)
  tracker.dispose()
})

test('PendingTracker bounds retryable failures to the initial attempt plus two retries', async () => {
  let clock = 0
  const todos: Array<{ at: number; fn: () => void; done: boolean }> = []
  const attempts: number[] = []
  const tracker = new PendingTracker({
    thresholdMs: 1,
    repeatMs: 0,
    retryMs: 1,
    now: () => clock,
    after: (ms, fn) => { const entry = { at: clock + ms, fn, done: false }; todos.push(entry); return entry },
    cancel: entry => { (entry as { done: boolean }).done = true },
    onFire: pending => { attempts.push(pending.pushes); return 'retryable-failure' },
  })
  tracker.start({ id: 'q:bounded', kind: 'question', sessionId: 's', detail: 'd' })
  for (let i = 0; i < 10; i += 1) {
    clock += 1
    for (const entry of [...todos]) if (!entry.done && entry.at <= clock) { entry.done = true; entry.fn() }
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(attempts, [1, 1, 1])
  assert.equal(tracker.has('s', 'q:bounded'), false)
  tracker.dispose()
})

test('PendingTracker stops immediately after a terminal failure', async () => {
  const scheduled: Array<() => void> = []
  const tracker = new PendingTracker({
    thresholdMs: 1,
    repeatMs: 10,
    retryMs: 10,
    after: (_ms, fn) => { scheduled.push(fn); return fn },
    cancel: () => {},
    onFire: () => 'terminal-failure',
  })
  tracker.start({ id: 'q:terminal', kind: 'question', sessionId: 's', detail: 'd' })
  scheduled[0]?.()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.has('s', 'q:terminal'), false)
  assert.equal(scheduled.length, 1)
})

test('PendingTracker never re-arms after stop while a fire is in flight', async () => {
  for (const settle of ['resolve', 'reject'] as const) {
    const scheduled: Array<() => void> = []
    let resolveFire!: (value: 'retryable-failure') => void
    let rejectFire!: (reason: Error) => void
    const inFlight = new Promise<'retryable-failure'>((resolve, reject) => {
      resolveFire = resolve
      rejectFire = reject
    })
    const tracker = new PendingTracker({
      thresholdMs: 1,
      repeatMs: 10,
      retryMs: 10,
      after: (_ms, fn) => { scheduled.push(fn); return fn },
      cancel: () => {},
      onFire: () => inFlight,
    })
    tracker.start({ id: `q:${settle}`, kind: 'question', sessionId: 's', detail: 'd' })
    scheduled[0]?.()
    await new Promise(resolve => setImmediate(resolve))
    tracker.stop('s', `q:${settle}`)
    if (settle === 'resolve') resolveFire('retryable-failure')
    else rejectFire(new Error('boom'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(tracker.has('s', `q:${settle}`), false)
    assert.equal(scheduled.length, 1)
  }
})

test('PendingTracker numbers successful repeated deliveries monotonically', async () => {
  const scheduled: Array<() => void> = []
  const seen: number[] = []
  const tracker = new PendingTracker({
    thresholdMs: 1,
    repeatMs: 1,
    after: (_ms, fn) => { scheduled.push(fn); return fn },
    cancel: () => {},
    onFire: pending => { seen.push(pending.pushes); return 'delivered' },
  })
  tracker.start({ id: 'q:repeat-number', kind: 'question', sessionId: 's', detail: 'd' })
  scheduled[0]?.()
  await new Promise(resolve => setImmediate(resolve))
  scheduled[1]?.()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, [1, 2])
  tracker.dispose()
})

test('PendingTracker does not spend retry budget while deferred and commits pushes only on delivery', async () => {
  let clock = 0
  const todos: Array<{ at: number; fn: () => void; done: boolean }> = []
  const seen: number[] = []
  let calls = 0
  const tracker = new PendingTracker({
    thresholdMs: 1,
    repeatMs: 0,
    retryMs: 1,
    now: () => clock,
    after: (ms, fn) => { const entry = { at: clock + ms, fn, done: false }; todos.push(entry); return entry },
    cancel: entry => { (entry as { done: boolean }).done = true },
    onFire: pending => {
      seen.push(pending.pushes)
      calls += 1
      return calls < 3 ? 'deferred' : 'delivered'
    },
  })
  tracker.start({ id: 'q:defer', kind: 'question', sessionId: 's', detail: 'd' })
  for (let i = 0; i < 6; i += 1) {
    clock += 1
    for (const entry of [...todos]) if (!entry.done && entry.at <= clock) { entry.done = true; entry.fn() }
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(seen, [1, 1, 1])
  assert.equal(tracker.list()[0]?.pushes, 1)
  tracker.dispose()
})

test('PendingTracker restores a recovered interaction with remaining threshold', async () => {
  let clock = 10_000
  const delays: number[] = []
  const tracker = new PendingTracker({
    thresholdMs: 5_000,
    repeatMs: 0,
    now: () => clock,
    after: (ms, fn) => { delays.push(ms); return { ms, fn } },
    cancel: () => {},
    onFire: () => 'delivered',
  })
  tracker.start({ id: 'q:recovered', kind: 'question', sessionId: 's', detail: 'd', startedAt: 8_000 })
  assert.deepEqual(delays, [3_000])
  tracker.dispose()
})

test('PendingTracker bounds detail exposed by status snapshots', () => {
  const tracker = new PendingTracker({ thresholdMs: 1000, repeatMs: 0, onFire: () => 'delivered' })
  tracker.start({ id: 'q:long', kind: 'question', sessionId: 's', detail: 'x'.repeat(5000) })
  assert.equal(tracker.list()[0]?.detail.length, 500)
  assert.ok(tracker.list()[0]?.detail.endsWith('…'))
  tracker.dispose()
})

test('PendingTracker does not retry a successful single push', async () => {
  let clock = 0
  const todos: Array<{ at: number; fn: () => void; done: boolean }> = []
  const fired: string[] = []
  const tracker = new PendingTracker({
    thresholdMs: 10,
    repeatMs: 0,
    retryMs: 5,
    now: () => clock,
    after: (ms, fn) => {
      const entry = { at: clock + ms, fn, done: false }
      todos.push(entry)
      return entry
    },
    cancel: entry => { (entry as { done: boolean }).done = true },
    onFire: p => { fired.push(p.id); return true },
  })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's', detail: 'd' })
  const tick = async (): Promise<void> => {
    clock += 1
    for (const entry of [...todos]) {
      if (!entry.done && entry.at <= clock) {
        entry.done = true
        entry.fn()
      }
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  for (let i = 0; i < 30; i += 1) await tick()
  assert.equal(fired.length, 1)
  tracker.dispose()
})

test('PendingTracker.stopWhere clears one session', () => {
  const tracker = new PendingTracker({ thresholdMs: 1000, repeatMs: 0, onFire: () => {} })
  tracker.start({ id: 'q:1', kind: 'question', sessionId: 's1', detail: 'd' })
  tracker.start({ id: 'a:2', kind: 'approval', sessionId: 's2', detail: 'd' })
  tracker.stopWhere(pending => pending.sessionId === 's1')
  assert.equal(tracker.size, 1)
  assert.equal(tracker.list()[0]?.id, 'a:2')
  tracker.dispose()
})

test('recoverPending seeds unclosed ask/approval pairs only', () => {
  const events = [
    { type: 'tool/call', time: 1000, data: { callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q', question: '继续吗？' }] }) } },
    { type: 'tool/result', time: 2000, data: { message: { source: { kind: 'tool', callId: 'c1' } } } },
    { type: 'tool/call', time: 3000, data: { callId: 'c2', name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '# 计划' }) } },
    { type: 'approval/asked', time: 4000, data: { id: 'a1', toolName: 'write', reason: '写文件' } },
    { type: 'approval/decided', time: 5000, data: { id: 'a1', outcome: 'allowed-once' } },
    { type: 'approval/asked', time: 6000, data: { id: 'a2', toolName: 'bash' } },
  ]
  const seeds = recoverPending(events, 's1')
  assert.deepEqual(seeds.map(seed => seed.id), ['q:c2', 'a:a2'])
  assert.equal(seeds[0]?.startedAt, 3000)
  assert.equal(seeds[0]?.kind, 'plan-review')
  assert.equal(seeds[1]?.startedAt, 6000)
  assert.equal(seeds[1]?.kind, 'approval')
})

test('recoverPending consumes callId-less results in FIFO order and leaves approvals alone', () => {
  const ask = (callId: string, time: number, name = 'ask_user_question') => ({
    type: 'tool/call',
    time,
    data: {
      callId,
      name,
      arguments: name === 'exit_plan_mode'
        ? JSON.stringify({ plan: '# 计划' })
        : JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  const anonymous = (time: number) => ({ type: 'tool/result', time, data: { message: {} } })
  const identified = (callId: string, time: number) => ({
    type: 'tool/result',
    time,
    data: { message: { source: { kind: 'tool', callId } } },
  })

  // The anonymous result answers the head, not a question that opens later.
  assert.deepEqual(
    recoverPending([ask('A', 1), anonymous(2), ask('B', 3)], 's1').map(seed => seed.id),
    ['q:B'],
  )
  // Two open questions: one anonymous result closes only the oldest.
  assert.deepEqual(
    recoverPending([ask('A', 1), ask('B', 2), anonymous(3)], 's1').map(seed => seed.id),
    ['q:B'],
  )
  // A second anonymous result closes the new head. An identified result still
  // closes its own call even when it is not the head, and a later anonymous
  // result then takes whatever is oldest.
  assert.deepEqual(
    recoverPending([
      ask('A', 1),
      ask('B', 2),
      ask('C', 3, 'exit_plan_mode'),
      identified('B', 4),
      anonymous(5),
    ], 's1').map(seed => seed.id),
    ['q:C'],
  )
  assert.deepEqual(
    recoverPending([
      ask('A', 1),
      ask('C', 3, 'exit_plan_mode'),
      identified('A', 4),
      anonymous(5),
    ], 's1'),
    [],
  )
  // Extra anonymous results with an empty FIFO do not eat a question that
  // has not been asked yet, and they do not close an approval.
  const withApproval = recoverPending([
    anonymous(1),
    { type: 'approval/asked', time: 2, data: { id: 'ap', toolName: 'bash', reason: '跑' } },
    ask('A', 3),
    anonymous(4),
    anonymous(5),
  ], 's1')
  assert.deepEqual(withApproval.map(seed => seed.id), ['a:ap'])
})

test('recoverPending keeps one seed for a replayed call and closes every copy', () => {
  const ask = (callId: string, time: number) => ({
    type: 'tool/call',
    time,
    data: {
      callId,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  const anonymous = (time: number) => ({ type: 'tool/result', time, data: { message: {} } })
  const identified = (callId: string, time: number) => ({
    type: 'tool/result',
    time,
    data: { message: { source: { kind: 'tool', callId } } },
  })

  const replayed = recoverPending([ask('A', 1000), ask('A', 5000), ask('B', 6000)], 's1')
  assert.deepEqual(replayed.map(seed => seed.id), ['q:A', 'q:B'])
  assert.equal(replayed[0]?.startedAt, 1000)

  // The identified result closes both copies, so the duplicate cannot stay pending.
  assert.deepEqual(
    recoverPending([ask('A', 1), ask('A', 2), identified('A', 3), ask('B', 4)], 's1').map(seed => seed.id),
    ['q:B'],
  )
  // One anonymous result consumes the replayed head entirely and leaves B.
  assert.deepEqual(
    recoverPending([ask('A', 1), ask('A', 2), ask('B', 3), anonymous(4)], 's1').map(seed => seed.id),
    ['q:B'],
  )
  // A replay that is not adjacent is still the same call.
  assert.deepEqual(
    recoverPending([ask('A', 1), ask('B', 2), ask('A', 3), identified('A', 4)], 's1').map(seed => seed.id),
    ['q:B'],
  )
  assert.deepEqual(recoverPending([
    { type: 'approval/asked', time: 1, data: { id: 'ap', toolName: 'bash' } },
    { type: 'approval/asked', time: 2, data: { id: 'ap', toolName: 'bash' } },
    { type: 'approval/decided', time: 3, data: { id: 'ap' } },
  ], 's1'), [])
})

test('readSessionLog prefers snapshotEvents (DSH 0.1.2+) and falls back to events', () => {
  const log = [{ type: 'approval/asked', time: 1, data: { id: 'a1' } }]
  assert.equal(readSessionLog({ snapshotEvents: () => log }).length, 1)
  assert.equal(readSessionLog({ events: log }).length, 1)
  assert.equal(readSessionLog({ snapshotEvents: () => log, events: [] }).length, 1)
  assert.deepEqual(readSessionLog({ snapshotEvents: () => { throw new Error('boom') } }), [])
  assert.deepEqual(readSessionLog({}), [])
  assert.deepEqual(readSessionLog(null), [])
})

const timedPendingResult = (
  callId: string,
  options: {
    sourceCallId?: string | null
    toolCallId?: string | null
    payloadCallId?: string | null
    pending?: boolean
    message?: Record<string, unknown>
  } = {},
): Record<string, unknown> => {
  const payload: Record<string, unknown> = { pending: options.pending ?? true, message: '等待回答' }
  const payloadCallId = options.payloadCallId === undefined ? callId : options.payloadCallId
  if (payloadCallId !== null) payload.callId = payloadCallId
  const message: Record<string, unknown> = {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...options.message,
  }
  const sourceCallId = options.sourceCallId === undefined ? callId : options.sourceCallId
  if (sourceCallId !== null) message.source = { kind: 'tool', callId: sourceCallId }
  const toolCallId = options.toolCallId === undefined ? null : options.toolCallId
  if (toolCallId !== null) message.toolCallId = toolCallId
  return { message }
}

test('toolResultCallId prefers message.source.callId and falls back to message.toolCallId', () => {
  assert.equal(toolResultCallId({ message: { source: { kind: 'tool', callId: 'src-1' } } }), 'src-1')
  assert.equal(
    toolResultCallId({ message: { source: { kind: 'tool', callId: 'src-1' }, toolCallId: 'top-2' } }),
    'src-1',
  )
  assert.equal(toolResultCallId({ message: { source: { kind: 'user', callId: 'nope' }, toolCallId: 'top-2' } }), 'top-2')
  assert.equal(toolResultCallId({ message: { source: { kind: 'tool', callId: 123 }, toolCallId: 'top-2' } }), 'top-2')
  assert.equal(toolResultCallId({ message: { toolCallId: 'top-2' } }), 'top-2')
  assert.equal(toolResultCallId({ message: { source: { kind: 'tool', callId: 'src-1' }, toolCallId: '' } }), 'src-1')
  assert.equal(toolResultCallId({ message: { toolCallId: '' } }), undefined)
  assert.equal(toolResultCallId({ message: { toolCallId: 42 } }), undefined)
  assert.equal(toolResultCallId({ message: {} }), undefined)
  assert.equal(toolResultCallId({}), undefined)
})

test('isTimedPendingToolResult recognizes only non-error pending JSON results', () => {
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1')), true)
  // No callId in the payload is still a pending acknowledgement.
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { payloadCallId: null })), true)
  // The DSH 0.3 fallback toolCallId also identifies the result.
  assert.equal(
    isTimedPendingToolResult(timedPendingResult('c1', { sourceCallId: null, toolCallId: 'c1' })),
    true,
  )
  // The text block is found after a non-text block.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: 'c1' },
      content: [
        { type: 'image', text: 'ignored' },
        { type: 'text', text: JSON.stringify({ pending: true, callId: 'c1' }) },
      ],
    },
  }), true)

  // Normal answers JSON is not a timed acknowledgement.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: 'c1' },
      content: [{ type: 'text', text: JSON.stringify({ answers: { q1: 'yes' } }) }],
    },
  }), false)
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { pending: false })), false)
  // Error and cancellation shapes always close the question.
  assert.equal(isTimedPendingToolResult({ ...timedPendingResult('c1'), error: { code: 'cancelled' } }), false)
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { message: { isError: true } })), false)
  // Result/source or toolCallId callId must agree with the payload callId.
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { sourceCallId: 'other' })), false)
  assert.equal(
    isTimedPendingToolResult(timedPendingResult('c1', { sourceCallId: null, toolCallId: 'other' })),
    false,
  )
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { payloadCallId: '' })), false)
  assert.equal(isTimedPendingToolResult(timedPendingResult('c1', { payloadCallId: null })), true)
  assert.equal(
    isTimedPendingToolResult({
      message: {
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 7 }) }],
      },
    }),
    false,
  )
  // A payload without callId does not require a result callId.
  assert.equal(
    isTimedPendingToolResult({
      message: { content: [{ type: 'text', text: JSON.stringify({ pending: true }) }] },
    }),
    true,
  )

  // Malformed JSON, non-object JSON, missing text, and non-text blocks are not pending acks.
  assert.equal(isTimedPendingToolResult({
    message: { content: [{ type: 'text', text: 'not json' }] },
  }), false)
  for (const text of ['null', '[]', '"ok"', '42']) {
    assert.equal(isTimedPendingToolResult({
      message: { content: [{ type: 'text', text }] },
    }), false, text)
  }
  assert.equal(isTimedPendingToolResult({ message: { content: [{ type: 'text', text: 123 }] } }), false)
  assert.equal(isTimedPendingToolResult({ message: { content: [] } }), false)
  assert.equal(isTimedPendingToolResult({ message: { content: 'not-array' } }), false)
  assert.equal(isTimedPendingToolResult({ message: {} }), false)
  // Only the first matching text block is parsed.
  assert.equal(isTimedPendingToolResult({
    message: {
      content: [
        { type: 'text', text: 'broken' },
        { type: 'text', text: JSON.stringify({ pending: true, callId: 'c1' }) },
      ],
    },
  }), false)
})

test('userQuestionReplyCallId accepts only user-question-reply answered/cancelled/unspecified outcomes', () => {
  for (const outcome of ['answered', 'cancelled', undefined]) {
    const source: Record<string, unknown> = { kind: 'user-question-reply', callId: 'c1' }
    if (outcome !== undefined) source.outcome = outcome
    assert.equal(userQuestionReplyCallId({ source }), 'c1', String(outcome))
  }
  assert.equal(userQuestionReplyCallId({ source: { kind: 'user-question-reply', callId: 'c1', outcome: 'timeout' } }), undefined)
  assert.equal(userQuestionReplyCallId({ source: { kind: 'user-question-reply', callId: 'c1', outcome: 'answered', extra: true } }), 'c1')
  assert.equal(userQuestionReplyCallId({ source: { kind: 'user', callId: 'c1', outcome: 'answered' } }), undefined)
  assert.equal(userQuestionReplyCallId({ source: { kind: 'user-question-reply', callId: '' } }), undefined)
  assert.equal(userQuestionReplyCallId({ source: { kind: 'user-question-reply', callId: 1 } }), undefined)
  assert.equal(userQuestionReplyCallId({ source: { callId: 'c1' } }), undefined)
  assert.equal(userQuestionReplyCallId({ source: null }), undefined)
  assert.equal(userQuestionReplyCallId({ source: [] }), undefined)
  assert.equal(userQuestionReplyCallId({ source: 'x' }), undefined)
  assert.equal(userQuestionReplyCallId({}), undefined)
})

const askEvent = (callId: string, time: number) => ({
  type: 'tool/call',
  time,
  data: {
    callId,
    name: 'ask_user_question',
    arguments: JSON.stringify({ questions: [{ id: callId, question: callId }] }),
  },
})

const timedResultEvent = (callId: string, time: number, payloadCallId: string | null = callId) => ({
  type: 'tool/result',
  time,
  data: timedPendingResult(callId, { payloadCallId }),
})

const userReplyEvent = (callId: string, time: number, outcome?: string) => ({
  type: 'user/message',
  time,
  data: {
    source: {
      kind: 'user-question-reply',
      callId,
      ...(outcome === undefined ? {} : { outcome }),
    },
  },
})

test('recoverPending keeps a timed pending question open until user-question-reply closes it', () => {
  for (const outcome of ['answered', 'cancelled', undefined]) {
    const open = recoverPending([
      askEvent('A', 1),
      timedResultEvent('A', 2),
      askEvent('B', 3),
    ], 's1')
    assert.deepEqual(open.map(seed => seed.id), ['q:A', 'q:B'], String(outcome))
    const closed = recoverPending([
      askEvent('A', 1),
      timedResultEvent('A', 2),
      askEvent('B', 3),
      userReplyEvent('A', 4, outcome),
    ], 's1')
    assert.deepEqual(closed.map(seed => seed.id), ['q:B'], String(outcome))
  }
  // A reply for an unknown or malformed message leaves the open seed alone.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      timedResultEvent('A', 2),
      { type: 'user/message', time: 3, data: { source: { kind: 'user-question-reply', callId: 'A', outcome: 'timeout' } } },
      { type: 'user/message', time: 4, data: { source: { kind: 'user', callId: 'A' } } },
      { type: 'user/message', time: 5, data: {} },
    ], 's1').map(seed => seed.id),
    ['q:A'],
  )
  // Payload-only callId is still enough to continue and close the question.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      { type: 'tool/result', time: 2, data: timedPendingResult('A', { sourceCallId: null, payloadCallId: 'A' }) },
      userReplyEvent('A', 3, 'answered'),
    ], 's1'),
    [],
  )
})

test('recoverPending skips continued timed questions for anonymous results without blocking other closes', () => {
  const anonymous = (time: number) => ({ type: 'tool/result', time, data: { message: {} } })
  // A lone timed question survives an anonymous result.
  assert.deepEqual(
    recoverPending([askEvent('A', 1), timedResultEvent('A', 2), anonymous(3)], 's1').map(seed => seed.id),
    ['q:A'],
  )
  // An anonymous result takes the next non-continued question, not timed A.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      timedResultEvent('A', 2),
      askEvent('B', 3),
      anonymous(4),
    ], 's1').map(seed => seed.id),
    ['q:A'],
  )
  // A timed question later in the FIFO does not shield an earlier ordinary one.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      askEvent('B', 2),
      timedResultEvent('B', 3),
      anonymous(4),
    ], 's1').map(seed => seed.id),
    ['q:B'],
  )
  // Error/cancelled and normal identified results close the timed question.
  for (const result of [
    { message: { source: { kind: 'tool', callId: 'A' }, isError: true, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'A' }) }] } },
    { message: { source: { kind: 'tool', callId: 'A' }, content: [{ type: 'text', text: JSON.stringify({ answers: { q: 'yes' } }) }] } },
    { message: { source: { kind: 'tool', callId: 'A' }, content: [{ type: 'text', text: 'not json' }] } },
  ]) {
    assert.deepEqual(
      recoverPending([
        askEvent('A', 1),
        timedResultEvent('A', 2),
        { type: 'tool/result', time: 3, data: result },
      ], 's1'),
      [],
    )
  }
  // data.error closes a pending-looking result as well.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      timedResultEvent('A', 2),
      {
        type: 'tool/result',
        time: 3,
        data: { ...timedResultEvent('A', 3).data, error: { code: 'cancelled' } },
      },
    ], 's1'),
    [],
  )
  // Legacy blocking mode: an ordinary identified result closes immediately.
  assert.deepEqual(
    recoverPending([
      askEvent('A', 1),
      { type: 'tool/result', time: 2, data: { message: { source: { kind: 'tool', callId: 'A' } } } },
    ], 's1'),
    [],
  )
})

test('empty source.callId is treated as anonymous and falls back to message.toolCallId', () => {
  assert.equal(toolResultCallId({ message: { source: { kind: 'tool', callId: '' } } }), undefined)
  assert.equal(
    toolResultCallId({ message: { source: { kind: 'tool', callId: '' }, toolCallId: 'c1' } }),
    'c1',
  )
  assert.equal(
    toolResultCallId({ message: { source: { kind: 'tool', callId: '' }, toolCallId: '' } }),
    undefined,
  )
  const payloadWithCallId = { pending: true, callId: 'c1', message: '等待回答' }
  // Empty source callId with no toolCallId is anonymous: the payload callId is not contradicted.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: '' },
      content: [{ type: 'text', text: JSON.stringify(payloadWithCallId) }],
    },
  }), true)
  // Empty source callId falls back to toolCallId and matches the payload callId.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: '' },
      toolCallId: 'c1',
      content: [{ type: 'text', text: JSON.stringify(payloadWithCallId) }],
    },
  }), true)
  // A mismatching toolCallId still rejects the pending result.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: '' },
      toolCallId: 'c2',
      content: [{ type: 'text', text: JSON.stringify(payloadWithCallId) }],
    },
  }), false)
  // Without a payload callId there is no contradiction with the toolCallId.
  assert.equal(isTimedPendingToolResult({
    message: {
      source: { kind: 'tool', callId: '' },
      toolCallId: 'c2',
      content: [{ type: 'text', text: JSON.stringify({ pending: true }) }],
    },
  }), true)
})

test('timedPendingCallId resolves result ids and falls back to payload callId', () => {
  assert.equal(timedPendingCallId(timedPendingResult('c1')), 'c1')
  assert.equal(
    timedPendingCallId(timedPendingResult('c1', { sourceCallId: '', toolCallId: 'c1' })),
    'c1',
  )
  assert.equal(
    timedPendingCallId(timedPendingResult('payload-1', { sourceCallId: null, toolCallId: null, payloadCallId: 'payload-1' })),
    'payload-1',
  )
  assert.equal(
    timedPendingCallId(timedPendingResult('payload-1', { sourceCallId: '', toolCallId: null, payloadCallId: 'payload-1' })),
    'payload-1',
  )
  assert.equal(
    timedPendingCallId(timedPendingResult('c1', { sourceCallId: '', toolCallId: 'c1', payloadCallId: 'c1' })),
    'c1',
  )
  assert.equal(
    timedPendingCallId(timedPendingResult('c1', { sourceCallId: null, toolCallId: null, payloadCallId: null })),
    undefined,
  )
  assert.equal(
    timedPendingCallId(timedPendingResult('c1', { pending: false })),
    undefined,
  )
  assert.equal(timedPendingCallId({ ...timedPendingResult('c1'), error: { code: 'cancelled' } }), undefined)
  assert.equal(timedPendingCallId(timedPendingResult('c1', { message: { isError: true } })), undefined)
  assert.equal(timedPendingCallId(timedPendingResult('c1', { sourceCallId: 'other' })), undefined)
})

test('recoverPending marks only continued timed questions with continued true', () => {
  const seeds = recoverPending([
    askEvent('A', 1),
    timedResultEvent('A', 2),
    askEvent('B', 3),
    { type: 'approval/asked', time: 4, data: { id: 'ap', toolName: 'bash', reason: '跑' } },
  ], 's1')
  assert.deepEqual(seeds.map(seed => seed.id), ['q:A', 'q:B', 'a:ap'])
  assert.equal(seeds[0]?.continued, true)
  assert.equal(Object.hasOwn(seeds[0] ?? {}, 'continued'), true)
  assert.equal(Object.hasOwn(seeds[1] ?? {}, 'continued'), false)
  assert.equal(Object.hasOwn(seeds[2] ?? {}, 'continued'), false)

  const payloadOnly = recoverPending([
    askEvent('P', 1),
    { type: 'tool/result', time: 2, data: timedPendingResult('P', { sourceCallId: null, toolCallId: null, payloadCallId: 'P' }) },
  ], 's1')
  assert.deepEqual(payloadOnly.map(seed => seed.id), ['q:P'])
  assert.equal(payloadOnly[0]?.continued, true)

  // Closing a continued question removes the seed entirely.
  assert.deepEqual(recoverPending([
    askEvent('A', 1),
    timedResultEvent('A', 2),
    userReplyEvent('A', 3, 'answered'),
  ], 's1'), [])
})

const timedHeaderEvent = (time: number) => ({
  type: 'request/header',
  time,
  data: {
    header: {
      tools: [
        { name: 'read_file', parameters: { properties: { path: { type: 'string' } } } },
        {
          name: 'ask_user_question',
          parameters: { properties: { questions: { type: 'array' }, timeout: { type: 'number' } } },
        },
      ],
    },
  },
})

const legacyHeaderEvent = (time: number) => ({
  type: 'request/header',
  time,
  data: {
    header: {
      tools: [
        { name: 'ask_user_question', parameters: { properties: { questions: { type: 'array' } } } },
      ],
    },
  },
})

const outcomeUnknownResult = (
  callId: string | undefined,
  options: {
    code?: unknown
    name?: unknown
    isError?: unknown
    sourceCallId?: string | null
    toolCallId?: string | null
  } = {},
): Record<string, unknown> => {
  const message: Record<string, unknown> = {
    isError: options.isError === undefined ? true : options.isError,
  }
  const sourceCallId = options.sourceCallId === undefined ? callId : options.sourceCallId
  if (sourceCallId !== null && sourceCallId !== undefined) {
    message.source = { kind: 'tool', callId: sourceCallId }
  }
  const toolCallId = options.toolCallId === undefined ? null : options.toolCallId
  if (toolCallId !== null) message.toolCallId = toolCallId
  return {
    error: {
      name: options.name === undefined ? 'ToolOutcomeUnknownError' : options.name,
      code: options.code === undefined ? 'TOOL_OUTCOME_UNKNOWN' : options.code,
    },
    message,
  }
}

test('isTimedAskHeaderEvent recognizes only an own timeout property on ask_user_question', () => {
  assert.equal(isTimedAskHeaderEvent(timedHeaderEvent(1).data), true)
  assert.equal(isTimedAskHeaderEvent(legacyHeaderEvent(1).data), false)
  assert.equal(isTimedAskHeaderEvent({ header: { tools: [] } }), false)
  assert.equal(isTimedAskHeaderEvent({
    header: { tools: [{ name: 'ask_user_question', parameters: { properties: { timeout: {} } } }] },
  }), true)
  // `timeout` only on the prototype chain is not an own property.
  const inherited = Object.create({ timeout: { type: 'number' } }) as Record<string, unknown>
  assert.equal(isTimedAskHeaderEvent({
    header: { tools: [{ name: 'ask_user_question', parameters: { properties: inherited } }] },
  }), false)
  // Legacy headers with a `toString` property are not polluted into timed.
  assert.equal(isTimedAskHeaderEvent({
    header: {
      tools: [{
        name: 'ask_user_question',
        parameters: { properties: { toString: { timeout: true } } },
      }],
    },
  }), false)
  // Malformed shapes are rejected without throwing.
  assert.equal(isTimedAskHeaderEvent({}), false)
  assert.equal(isTimedAskHeaderEvent({ header: null }), false)
  assert.equal(isTimedAskHeaderEvent({ header: [] }), false)
  assert.equal(isTimedAskHeaderEvent({ header: { tools: 'nope' } }), false)
  assert.equal(isTimedAskHeaderEvent({
    header: { tools: [null, 'ask_user_question', 4, { name: 'ask_user_question' }] },
  }), false)
  assert.equal(isTimedAskHeaderEvent({
    header: { tools: [{ name: 'ask_user_question', parameters: null }] },
  }), false)
  assert.equal(isTimedAskHeaderEvent({
    header: { tools: [{ name: 'ask_user_question', parameters: { properties: [] } }] },
  }), false)
})

test('hasValidTimedQuestions validates every question before crash repair can keep it open', () => {
  const valid = { id: 'first', question: 'Continue?', header: 'Choose', multi_select: false,
    options: [{ label: 'Yes', description: 'Continue', extra: true }], extra: true }
  assert.equal(hasValidTimedQuestions(JSON.stringify({ questions: [valid, { id: 'second', question: 'Ready?' }] })), true)
  for (const payload of [
    null, [], {}, { questions: [] }, { questions: [{}] }, { questions: [{ question: 'Missing id' }] },
    { questions: [valid, {}] }, { questions: [valid, []] }, { questions: [{ ...valid, id: 1 }] },
    { questions: [{ ...valid, question: null }] }, { questions: [{ ...valid, header: null }] },
    { questions: [{ ...valid, multi_select: 'false' }] }, { questions: [{ ...valid, options: {} }] },
    { questions: [{ ...valid, options: [{ label: 1 }] }] },
    { questions: [{ ...valid, options: [{ label: 'Yes', description: null }] }] },
  ]) {
    assert.equal(hasValidTimedQuestions(JSON.stringify(payload)), false, JSON.stringify(payload))
  }
  assert.equal(hasValidTimedQuestions('not JSON'), false)
})

test('isOutcomeUnknownRepairToolResult accepts only exact crash-repair shapes with agreeing ids', () => {
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A')), true)
  assert.equal(
    isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { toolCallId: 'A' })),
    true,
  )
  assert.equal(
    isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { toolCallId: 'B' })),
    false,
  )
  assert.equal(
    isOutcomeUnknownRepairToolResult(outcomeUnknownResult(undefined, { toolCallId: 'A' })),
    true,
  )
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { code: 'TOOL_NOT_STARTED' })), false)
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { name: 'OtherError' })), false)
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { isError: false })), false)
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { isError: 'true' })), false)
  // Missing call identity.
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult(undefined)), false)
  assert.equal(isOutcomeUnknownRepairToolResult(outcomeUnknownResult('')), false)
  assert.equal(
    isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { sourceCallId: '', toolCallId: '' })),
    false,
  )
  // Mismatched source/toolCallId when both are non-empty.
  assert.equal(
    isOutcomeUnknownRepairToolResult(outcomeUnknownResult('A', { sourceCallId: 'A', toolCallId: 'other' })),
    false,
  )
  // Malformed outer shapes.
  assert.equal(isOutcomeUnknownRepairToolResult({}), false)
  assert.equal(isOutcomeUnknownRepairToolResult({ error: null, message: { isError: true } }), false)
  assert.equal(isOutcomeUnknownRepairToolResult({ error: [], message: { isError: true } }), false)
  assert.equal(
    isOutcomeUnknownRepairToolResult({
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      message: null,
    }),
    false,
  )
  assert.equal(
    isOutcomeUnknownRepairToolResult({
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      message: [],
    }),
    false,
  )
})

test('recoverPending keeps a timed ask open across a TOOL_OUTCOME_UNKNOWN repair', () => {
  const events = [
    timedHeaderEvent(1),
    askEvent('A', 2),
    { type: 'tool/result', time: 3, data: outcomeUnknownResult('A') },
  ]
  const seeds = recoverPending(events, 's1')
  assert.deepEqual(seeds.map(seed => seed.id), ['q:A'])
  assert.equal(seeds[0]?.continued, true)
  assert.equal(seeds[0]?.kind, 'question')
  for (const outcome of ['answered', 'cancelled']) {
    assert.deepEqual(
      recoverPending([...events, userReplyEvent('A', 4, outcome)], 's1'),
      [],
      outcome,
    )
  }

  const state = recoverSessionState(events, 's1')
  assert.equal(state.timedAskSchema, true)
  assert.deepEqual([...state.timedAskCallIds], ['A'])
  assert.deepEqual(state.seeds.map(seed => seed.id), ['q:A'])
  assert.equal(state.seeds[0]?.continued, true)

  // A timed ask closed by a normal result drops out of timedAskCallIds.
  const closed = recoverSessionState([
    timedHeaderEvent(1),
    askEvent('A', 2),
    {
      type: 'tool/result',
      time: 3,
      data: { message: { source: { kind: 'tool', callId: 'A' }, content: [{ type: 'text', text: '{"answers":{}}' }] } },
    },
    legacyHeaderEvent(4),
  ], 's1')
  assert.equal(closed.timedAskSchema, false)
  assert.deepEqual([...closed.timedAskCallIds], [])
  assert.deepEqual(closed.seeds, [])
})

test('recoverPending closes TOOL_OUTCOME_UNKNOWN repairs outside timed ordinary asks', () => {
  // Legacy mode has no timed header.
  assert.deepEqual(recoverPending([
    askEvent('A', 1),
    { type: 'tool/result', time: 2, data: outcomeUnknownResult('A') },
  ], 's1'), [])

  // Timed ask A stays continued while a new ask B after switching back to
  // legacy closes on its repair.
  const switched = recoverPending([
    timedHeaderEvent(1),
    askEvent('A', 2),
    { type: 'tool/result', time: 3, data: outcomeUnknownResult('A') },
    legacyHeaderEvent(4),
    askEvent('B', 5),
    { type: 'tool/result', time: 6, data: outcomeUnknownResult('B') },
  ], 's1')
  assert.deepEqual(switched.map(seed => seed.id), ['q:A'])
  assert.equal(switched[0]?.continued, true)

  // exit_plan_mode and a plan-review ask under the timed schema close normally.
  const exitPlanEvent = {
    type: 'tool/call',
    time: 2,
    data: { callId: 'P1', name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '# 计划' }) },
  }
  const planReviewAsk = {
    type: 'tool/call',
    time: 3,
    data: {
      callId: 'P2',
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ id: 'plan', question: '审查计划', intent: { kind: 'plan-review' } }] }),
    },
  }
  assert.deepEqual(recoverPending([
    timedHeaderEvent(1),
    exitPlanEvent,
    { type: 'tool/result', time: 4, data: outcomeUnknownResult('P1') },
  ], 's1'), [])
  assert.deepEqual(recoverPending([
    timedHeaderEvent(1),
    planReviewAsk,
    { type: 'tool/result', time: 4, data: outcomeUnknownResult('P2') },
  ], 's1'), [])

  // TOOL_NOT_STARTED, ordinary errors, and cancellations close a timed ask.
  for (const repair of [
    outcomeUnknownResult('A', { code: 'TOOL_NOT_STARTED' }),
    { message: { isError: true, source: { kind: 'tool', callId: 'A' } } },
    { message: { source: { kind: 'tool', callId: 'A' } }, error: { name: 'AbortError', code: 'ABORTED' } },
  ]) {
    assert.deepEqual(recoverPending([
      timedHeaderEvent(1),
      askEvent('A', 2),
      { type: 'tool/result', time: 3, data: repair },
    ], 's1'), [])
  }

  // Untracked call: a repair for a callId whose call was never seen closes or
  // continues nothing; the later timed call still owns its own repair.
  const untracked = recoverPending([
    timedHeaderEvent(1),
    askEvent('A', 2),
    { type: 'tool/result', time: 3, data: outcomeUnknownResult('missing') },
    askEvent('B', 4),
    { type: 'tool/result', time: 5, data: outcomeUnknownResult('B') },
  ], 's1')
  assert.deepEqual(untracked.map(seed => seed.id), ['q:A', 'q:B'])
  assert.equal(Object.hasOwn(untracked[0] ?? {}, 'continued'), false)
  assert.equal(untracked[1]?.continued, true)
})

test('recoverPending closes crash repairs for malformed or PTC asks even under the timed schema', () => {
  const valid = { id: 'first', question: 'Continue?' }
  for (const questions of [[{}], [{ question: 'Missing id' }], [valid, { id: 'second' }]]) {
    const call = askEvent('A', 2)
    call.data.arguments = JSON.stringify({ questions })
    const state = recoverSessionState([
      timedHeaderEvent(1), call,
      { type: 'tool/result', time: 3, data: outcomeUnknownResult('A') },
    ], 's1')
    assert.deepEqual(state.seeds, [])
    assert.deepEqual([...state.timedAskCallIds], [])
  }
  // PTC dispatches are not native tool/calls, even when their arguments are valid.
  assert.deepEqual(recoverPending([
    timedHeaderEvent(1),
    { ...askEvent('A', 2), type: 'tool/ptc-dispatch' },
    { type: 'tool/result', time: 3, data: outcomeUnknownResult('A') },
  ], 's1'), [])
})

test('recoverPending keeps a repaired timed ask protected across a replayed call and anonymous results', () => {
  const anonymous = (time: number) => ({ type: 'tool/result', time, data: { message: {} } })
  const base = [
    timedHeaderEvent(1),
    askEvent('A', 2),
    { type: 'tool/result', time: 3, data: outcomeUnknownResult('A') },
    askEvent('A', 4),
  ]
  const afterFirstAnonymous = recoverPending([...base, anonymous(5)], 's1')
  assert.deepEqual(afterFirstAnonymous.map(seed => seed.id), ['q:A'])
  assert.equal(afterFirstAnonymous[0]?.continued, true)
  // A later non-continued question is still consumed by the next anonymous result.
  const withSecond = recoverPending([
    ...base,
    askEvent('B', 6),
    anonymous(7),
    anonymous(8),
  ], 's1')
  assert.deepEqual(withSecond.map(seed => seed.id), ['q:A'])
  assert.equal(withSecond[0]?.continued, true)
})
