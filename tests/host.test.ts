/**
 * Host-side unit coverage: encrypted settings store (round-trip, atomic patch
 * validation, clear semantics), loopback/CSRF guards, and the ServerChan
 * pusher (form-urlencoded request, success/code checks, failure redaction).
 */
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import './env-isolation.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getGlobalDispatcher, MockAgent } from 'undici'
import { apply, StoreError, SettingsStore, guardLoopback, guardWrite, guardOwner, pushDesp, sendPush, type Config, type EffectiveSettings } from '../src/index.ts'
import { postPendingAction } from '../src/client/api.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'scw-test-'))
}

test('registered status and config handlers expose only safe fields, never storage paths', async () => {
  const dir = tempDir()
  assert.equal(isAbsolute(dir), true)
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const routes = new Map<string, Handler>()
  const cleanups: Array<() => void> = []
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    on() {},
    get() { return undefined },
    effect(callback: () => void | (() => void)) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject(_services: string[], callback: (context: unknown) => void) { callback(ctx) },
    webServer: {
      register(route: { path: string; handler: Handler }) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  try {
    apply(ctx as unknown as Parameters<typeof apply>[0], { enabled: false, stateDir: dir })
    const configKeys = [
      'ok', 'enabled', 'thresholdMinutes', 'repeatMinutes', 'title', 'webUrl',
      'proxy', 'credentialConfigured', 'hasStoredKey',
    ]
    for (const [path, method] of [
      ['/serverchan-watchdog/status', 'GET'],
      ['/serverchan-watchdog/config', 'GET'],
      ['/serverchan-watchdog/config', 'POST'],
    ]) {
      const handler = routes.get(path)
      assert.ok(handler, `apply registered ${path}`)
      const req = Readable.from(method === 'POST' ? [Buffer.from('{"thresholdMinutes":7}')] : [])
      Object.assign(req, {
        method,
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
      })
      let status = 0
      let raw = ''
      const res = {
        writeHead(code: number) { status = code },
        end(body: string) { raw = body },
      } as unknown as ServerResponse
      await handler(req as unknown as IncomingMessage, res)
      assert.equal(status, 200, `${method} ${path}`)
      const body = JSON.parse(raw) as Record<string, unknown>
      const expectedKeys = path.endsWith('/status') ? [...configKeys, 'pending', 'ignored'] : configKeys
      assert.deepEqual(Object.keys(body).sort(), [...expectedKeys].sort(), `${method} ${path} whitelist`)
      assert.equal(Object.hasOwn(body, 'stateDir'), false)
      assert.equal(raw.includes(JSON.stringify(dir).slice(1, -1)), false)
      assert.equal(raw.includes(basename(dir)), false)
      assert.equal(body['thresholdMinutes'], method === 'POST' ? 7 : 5)
      assert.equal(body['credentialConfigured'], false)
    }
    // The custom host directory still holds the saved settings internally.
    assert.equal(new SettingsStore(dir).thresholdMinutes, 7)
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
    assert.ok(basename(dir).startsWith('scw-test-'))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore round-trips the encrypted sendkey and numeric fields', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    assert.equal(store.hasStoredKey, false)
    store.update({
      sendkey: 'SCTabc123',
      thresholdMinutes: 7,
      repeatMinutes: 3,
      proxy: 'http://127.0.0.1:7897',
    })
    const again = new SettingsStore(dir)
    assert.equal(again.sendkey, 'SCTabc123')
    assert.equal(again.hasStoredKey, true)
    assert.equal(again.thresholdMinutes, 7)
    assert.equal(again.repeatMinutes, 3)
    assert.equal(again.proxy, 'http://127.0.0.1:7897')
    // The SendKey never lands in plaintext on disk.
    const raw = readFileSync(join(dir, 'state.json'), 'utf8')
    assert.ok(!raw.includes('SCTabc123'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore rejects invalid patches atomically', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    store.update({ thresholdMinutes: 5 })
    assert.throws(() => store.update({ thresholdMinutes: 9999 }), StoreError)
    assert.throws(() => store.update({ repeatMinutes: -1 }), StoreError)
    assert.throws(() => store.update({ proxy: 'ftp://x' }), StoreError)
    assert.throws(() => store.update({ proxy: 'http://u:p@x' }), StoreError)
    assert.throws(() => store.update({ proxy: 'http://proxy.local/path' }), StoreError)
    assert.throws(() => store.update({ proxy: 'http://proxy.local/?token=secret' }), StoreError)
    assert.throws(() => store.update({ proxy: 'http://proxy.local/#fragment' }), StoreError)
    assert.throws(() => store.update({ sendkey: 'https://evil.example.com/k' }), StoreError)
    // The accepted value survived every rejected patch.
    assert.equal(store.thresholdMinutes, 5)
    // Empty-string clears; undefined keeps.
    store.update({ proxy: '' })
    assert.equal(store.proxy, '')
    store.update({ webUrl: 'http://192.168.1.10:3080' })
    assert.equal(store.webUrl, 'http://192.168.1.10:3080')
    // Any dsh:// URL collapses to the one URL the desktop client reacts to.
    store.update({ webUrl: 'dsh://open/' })
    assert.equal(store.webUrl, 'dsh://open')
    store.update({ webUrl: 'DSH://some/route?x=1' })
    assert.equal(store.webUrl, 'dsh://open')
    // Empty webUrl now persists "push without a link" instead of falling back.
    store.update({ webUrl: '' })
    assert.equal(store.webUrl, '')
    assert.equal(store.noLink, true)
    assert.throws(() => store.update({ webUrl: 'ftp://x' }), StoreError)
    assert.throws(() => store.update({ webUrl: 'javascript:alert(1)' }), StoreError)
    assert.throws(() => store.update({ webUrl: 'file:///C:/Windows' }), StoreError)
    // The accepted no-link choice survived every rejected patch.
    assert.equal(store.noLink, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('webUrl: no-link choice persists, and a concrete value clears it', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    store.update({ webUrl: '' })
    const again = new SettingsStore(dir)
    assert.equal(again.webUrl, '')
    assert.equal(again.noLink, true)
    again.update({ webUrl: 'http://192.168.1.10:3080' })
    const third = new SettingsStore(dir)
    assert.equal(third.webUrl, 'http://192.168.1.10:3080')
    assert.equal(third.noLink, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore keeps the master switch unset until the page writes it', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    // Unset (not false) so the bundle-patch Config still wins until the user
    // touches the switch; `store.enabled ?? config.enabled` relies on it.
    assert.equal(store.enabled, undefined)
    store.update({ enabled: false })
    const again = new SettingsStore(dir)
    assert.equal(again.enabled, false)
    again.update({ enabled: true })
    const third = new SettingsStore(dir)
    assert.equal(third.enabled, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore bounds the push title and clears it back to the default', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    assert.equal(store.title, '')
    store.update({ title: '  需要确认  ' })
    assert.equal(store.title, '需要确认')
    // Exactly at the cap is kept; one character over is rejected.
    const max = '字'.repeat(32)
    store.update({ title: max })
    assert.equal(store.title, max)
    assert.throws(() => store.update({ title: '字'.repeat(33) }), StoreError)
    assert.equal(store.title, max)
    // Trimming to empty removes the override rather than storing ''.
    store.update({ title: '   ' })
    assert.equal(store.title, '')
    const again = new SettingsStore(dir)
    assert.equal(again.title, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const despPending = {
  id: 'q:call-1',
  kind: 'question' as const,
  sessionId: 'sess-1',
  detail: '需要确认',
  startedAt: Date.now() - 6 * 60_000,
  pushes: 1,
}

const despEff: EffectiveSettings = {
  enabled: true,
  thresholdMinutes: 5,
  repeatMinutes: 0,
  title: 'DSH 等待人工确认',
  webUrl: '',
  proxy: '',
}

const despConfig: Config = {}

test('pushDesp labels the link by scheme and omits it when no link is set', () => {
  const desktop = pushDesp(despPending, despConfig, { ...despEff, webUrl: 'dsh://open' })
  assert.ok(desktop.includes('[打开 Harness 桌面端](dsh://open)'))
  const web = pushDesp(despPending, despConfig, { ...despEff, webUrl: 'http://192.168.1.10:3080' })
  assert.ok(web.includes('[打开 Harness (Web)](http://192.168.1.10:3080)'))
  const none = pushDesp(despPending, despConfig, { ...despEff, webUrl: '' })
  assert.ok(!none.includes('👉'))
  assert.ok(!none.includes('打开 Harness'))
})

function fakeReq(remoteAddress: string | undefined, headers: Record<string, string>): IncomingMessage {
  return { socket: { remoteAddress }, headers } as unknown as IncomingMessage
}

const fakeRes = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse

/** sendPush's fetch implementation parameter, so stubs match exactly. */
type FetchImpl = NonNullable<Parameters<typeof sendPush>[4]>
const asFetch = (stub: (url: string, init?: RequestInit) => Promise<Response>): FetchImpl => stub as unknown as FetchImpl

test('guardLoopback normalizes IPv4-mapped IPv6 and rejects LAN peers', () => {
  assert.equal(guardLoopback(fakeReq('127.0.0.1', { host: '127.0.0.1:3080' }), fakeRes), true)
  assert.equal(guardLoopback(fakeReq('::1', { host: '[::1]:3080' }), fakeRes), true)
  assert.equal(guardLoopback(fakeReq('::ffff:127.0.0.1', { host: 'localhost:3080' }), fakeRes), true)
  assert.equal(guardLoopback(fakeReq('::FFFF:127.0.0.1', { host: '127.0.0.1' }), fakeRes), true)
  assert.equal(guardLoopback(fakeReq('192.168.1.5', {}), fakeRes), false)
  assert.equal(guardLoopback(fakeReq(undefined, {}), fakeRes), false)
  assert.equal(guardLoopback(fakeReq('127.0.0.1', { host: 'evil.example' }), fakeRes), false)
  assert.equal(guardLoopback(fakeReq('127.0.0.1', {}), fakeRes), false)
})

function responseCapture(): { res: ServerResponse; status: () => number; json: () => Record<string, unknown> } {
  let status = 0
  let raw = ''
  const res = {
    writeHead(code: number) { status = code },
    end(payload?: string) { raw = payload ?? '' },
  } as unknown as ServerResponse
  return {
    res,
    status: () => status,
    json: () => raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>,
  }
}

test('guardOwner allows absent peers and only owner principals', () => {
  const forbidden = { ok: false, error: 'forbidden', message: 'owner access required' }
  assert.equal(guardOwner(undefined, fakeRes), true)
  const owner = responseCapture()
  assert.equal(guardOwner({ principal: { kind: 'owner' } }, owner.res), true)
  assert.equal(owner.status(), 0)

  for (const peer of [
    { principal: { kind: 'share-viewer', shareId: 'share-1' } },
    null,
    {},
    { principal: null },
    { principal: {} },
    { principal: { kind: 'guest' } },
    { principal: { kind: 'OWNER' } },
    [],
    'owner',
    { principal: [] },
  ]) {
    const denied = responseCapture()
    assert.equal(guardOwner(peer, denied.res), false, JSON.stringify(peer))
    assert.equal(denied.status(), 403, JSON.stringify(peer))
    assert.deepEqual(denied.json(), forbidden, JSON.stringify(peer))
  }
})

test('guardWrite requires loopback + JSON + same-origin Host match', () => {
  assert.equal(guardWrite(
    fakeReq('127.0.0.1', { 'content-type': 'application/json', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' }),
    fakeRes,
  ), true)
  // Same Host/Origin on a rebinding domain is still refused.
  assert.equal(guardWrite(
    fakeReq('127.0.0.1', { 'content-type': 'application/json', origin: 'http://evil.example', host: 'evil.example' }),
    fakeRes,
  ), false)
  // Mismatched Origin (local page on another port) is refused.
  assert.equal(guardWrite(
    fakeReq('127.0.0.1', { 'content-type': 'application/json', origin: 'http://localhost:9999', host: '127.0.0.1:3080' }),
    fakeRes,
  ), false)
  // Empty Origin is allowed for CLI tooling.
  assert.equal(guardWrite(
    fakeReq('127.0.0.1', { 'content-type': 'application/json', host: '127.0.0.1:3080' }),
    fakeRes,
  ), true)
  // Non-loopback peer refused even with JSON body.
  assert.equal(guardWrite(fakeReq('192.168.1.5', { 'content-type': 'application/json' }), fakeRes), false)
  // Wrong content type refused.
  assert.equal(guardWrite(fakeReq('127.0.0.1', { 'content-type': 'text/plain', host: '127.0.0.1:3080' }), fakeRes), false)
})

test('sendPush posts form-urlencoded and accepts code 0', async () => {
  const holder: { current: { url: string; init: RequestInit } | null } = { current: null }
  const fetchStub = asFetch(async (url: string, init?: RequestInit) => {
    holder.current = { url, init: init ?? {} }
    return new Response(JSON.stringify({ code: 0, message: 'ok' }), { status: 200 })
  })
  const result = await sendPush(
    'https://sctapi.ftqq.com/K.send', '', '标题', '正文', fetchStub,
  )
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'delivered')
  assert.equal(holder.current?.url, 'https://sctapi.ftqq.com/K.send')
  assert.equal(holder.current?.init.method, 'POST')
  assert.equal(holder.current?.init.redirect, 'manual')
  assert.equal(
    (holder.current?.init.headers as Record<string, string>)['content-type'],
    'application/x-www-form-urlencoded',
  )
  const body = new URLSearchParams(String(holder.current?.init.body))
  assert.equal(body.get('title'), '标题')
  assert.equal(body.get('desp'), '正文')
})

test('sendPush posts JSON with a Bearer header for a max SendKey', async () => {
  const holder: { current: { url: string; init: RequestInit } | null } = { current: null }
  const fetchStub = asFetch(async (url: string, init?: RequestInit) => {
    holder.current = { url, init: init ?? {} }
    return new Response(JSON.stringify({ pushid: '401', message_id: '401' }), { status: 200 })
  })
  const key = 'scx-10586-AbCdEfGhIjKlMnOpQrStUvWx'
  const result = await sendPush(
    'https://10586.max.ft07.com/v1/send', '', '标题', '正文', fetchStub, key,
  )
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'delivered')
  const headers = holder.current?.init.headers as Record<string, string>
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers.authorization, `Bearer ${key}`)
  const body = JSON.parse(String(holder.current?.init.body)) as { title: string; desp: string }
  assert.equal(body.title, '标题')
  assert.equal(body.desp, '正文')
})

test('sendPush treats a 200 with a non-object body as a terminal failure', async () => {
  for (const body of ['null', '"ok"', '[]']) {
    const fetchStub = asFetch(async () => new Response(body, { status: 200 }))
    // Both endpoints must reject it without throwing into the retry path.
    for (const [url, credential] of [
      ['https://sctapi.ftqq.com/K.send', ''],
      ['https://10586.max.ft07.com/v1/send', 'scx-10586-AbCdEfGhIjKlMnOpQrStUvWx'],
    ] as const) {
      const result = await sendPush(url, '', 't', 'd', fetchStub, credential)
      assert.equal(result.ok, false, `${body} @ ${url}`)
      assert.equal(result.message, 'unexpected response body', `${body} @ ${url}`)
      assert.equal(result.outcome, 'terminal-failure', `${body} @ ${url}`)
    }
  }
})

test('sendPush requires a valid message ID in a Max 200 response', async () => {
  const responses = [
    { payload: { code: 'invalid_key' }, outcome: 'terminal-failure' },
    { payload: { pushid: null }, outcome: 'terminal-failure' },
    { payload: { message_id: '' }, outcome: 'terminal-failure' },
    { payload: { pushid: false, message_id: 401 }, outcome: 'terminal-failure' },
    { payload: { message_id: 'invalid' }, outcome: 'terminal-failure' },
    { payload: { pushid: '401' }, outcome: 'delivered' },
    { payload: { message_id: '402' }, outcome: 'delivered' },
  ]
  for (const { payload, outcome } of responses) {
    const fetchStub = asFetch(async () => new Response(JSON.stringify(payload), { status: 200 }))
    const result = await sendPush(
      'https://10586.max.ft07.com/v1/send', '', 't', 'd', fetchStub, 'scx-10586-AbCdEfGhIjKlMnOpQrStUvWx',
    )
    assert.equal(result.outcome, outcome, JSON.stringify(payload))
    assert.equal(result.ok, outcome === 'delivered', JSON.stringify(payload))
  }
})

test('sendPush reports failures without leaking the URL/key', async () => {
  const throwing = asFetch(async () => {
    throw new Error('https://sctapi.ftqq.com/SECRET.send boom')
  })
  const result = await sendPush('https://sctapi.ftqq.com/SECRET.send', '', 't', 'd', throwing)
  assert.equal(result.ok, false)
  assert.equal(result.message, 'network-failed')
  assert.equal(result.outcome, 'retryable-failure')
  assert.ok(!result.message.includes('SECRET'))
})

test('sendPush recognizes both Node timeout error names', async () => {
  for (const name of ['AbortError', 'TimeoutError']) {
    const throwing = asFetch(async () => { const error = new Error('secret'); error.name = name; throw error })
    const result = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', throwing)
    assert.equal(result.message, 'timeout')
    assert.equal(result.outcome, 'retryable-failure')
  }
})

test('sendPush treats non-zero server code and non-200 status as failure', async () => {
  const badCode = asFetch(async () => new Response(JSON.stringify({ code: 40001 }), { status: 200 }))
  const codeResult = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', badCode)
  assert.equal(codeResult.ok, false)
  assert.equal(codeResult.message, 'server code indicates failure')
  assert.equal(codeResult.outcome, 'terminal-failure')

  const badStatus = asFetch(async () => new Response('forbidden', { status: 403 }))
  const statusResult = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', badStatus)
  assert.equal(statusResult.ok, false)
  assert.equal(statusResult.message, 'HTTP 403')
  assert.equal(statusResult.outcome, 'terminal-failure')
})

test('SettingsStore persists dismissals across restarts without touching the credential', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    store.update({ sendkey: 'SCTabc123', thresholdMinutes: 8 })
    store.ignore({
      id: 'q:stuck',
      kind: 'question',
      sessionId: 'sess-1',
      detail: '  继续吗？  ',
      startedAt: 10,
      ignoredAt: 20,
    })
    const again = new SettingsStore(dir)
    assert.equal(again.sendkey, 'SCTabc123')
    assert.equal(again.thresholdMinutes, 8)
    assert.equal(again.isIgnored('sess-1', 'q:stuck'), true)
    assert.equal(again.ignored()[0]?.detail, '继续吗？')
    again.update({ thresholdMinutes: 9 })
    assert.equal(again.thresholdMinutes, 9)
    assert.equal(again.isIgnored('sess-1', 'q:stuck'), true)
    const restored = again.restore('sess-1', 'q:stuck')
    assert.equal(restored?.id, 'q:stuck')
    assert.equal(again.isIgnored('sess-1', 'q:stuck'), false)
    assert.deepEqual(again.ignored(), [])
    const raw = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { ignored?: unknown, thresholdMinutes?: number }
    assert.equal(raw.ignored, undefined)
    assert.equal(raw.thresholdMinutes, 9)
    assert.equal(again.restore('sess-1', 'q:stuck'), undefined)
    assert.throws(() => again.ignore({
      id: 'not-an-id',
      kind: 'question',
      sessionId: 'sess-1',
      detail: 'x',
      startedAt: 1,
      ignoredAt: 2,
    }), StoreError)
    assert.equal(again.thresholdMinutes, 9)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore drops malformed dismissals, refuses a 51st, and prunes closed sessions', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      thresholdMinutes: 6,
      ignored: [
        { id: 'q:ok', kind: 'question', sessionId: 's1', detail: 'hi', startedAt: 1, ignoredAt: 2 },
        { id: 'q:ok', kind: 'question', sessionId: 's1', detail: 'newer', startedAt: 1, ignoredAt: 9 },
        { id: 'a:bad-kind', kind: 'question', sessionId: 's1', detail: 'x', startedAt: 1, ignoredAt: 3 },
        { id: 'nope', kind: 'approval', sessionId: 's1', detail: 'x', startedAt: 1, ignoredAt: 4 },
        null,
      ],
    }))
    const loaded = new SettingsStore(dir)
    assert.equal(loaded.thresholdMinutes, 6)
    assert.deepEqual(loaded.ignored().map(item => item.detail), ['newer'])
    loaded.update({ repeatMinutes: 2 })
    const cleaned = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { ignored?: Array<{ id: string }> }
    assert.deepEqual(cleaned.ignored?.map(item => item.id), ['q:ok'])
    assert.equal(loaded.restore('s1', 'q:ok')?.detail, 'newer')

    for (let index = 0; index < 50; index += 1) {
      loaded.ignore({
        id: `q:id-${index}`,
        kind: 'question',
        sessionId: 's1',
        detail: 'd',
        startedAt: index,
        ignoredAt: index,
      })
    }
    assert.equal(loaded.ignored().length, 50)
    const beforeOverflow = readFileSync(join(dir, 'state.json'), 'utf8')
    assert.throws(() => loaded.ignore({
      id: 'q:overflow',
      kind: 'question',
      sessionId: 's1',
      detail: 'overflow',
      startedAt: 1,
      ignoredAt: 10_000,
    }), (error: unknown) => {
      assert.ok(error instanceof StoreError)
      assert.equal(error.code, 'ignored-full')
      return true
    })
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), beforeOverflow)
    assert.equal(loaded.isIgnored('s1', 'q:id-0'), true)
    assert.equal(loaded.isIgnored('s1', 'q:overflow'), false)
    assert.throws(() => loaded.ignore({
      id: 'q:id-0',
      kind: 'question',
      sessionId: 's2',
      detail: 'same id, new session',
      startedAt: 1,
      ignoredAt: 10_000,
    }), (error: unknown) => error instanceof StoreError && error.code === 'ignored-full')
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), beforeOverflow)
    // Replacing an existing id does not grow the list and is still allowed.
    loaded.ignore({
      id: 'q:id-0',
      kind: 'question',
      sessionId: 's1',
      detail: 'refreshed',
      startedAt: 1,
      ignoredAt: 10_000,
    })
    assert.equal(loaded.ignored().length, 50)
    assert.equal(loaded.ignored().find(item => item.id === 'q:id-0')?.detail, 'refreshed')
    loaded.retainOpen('s1', new Set())
    assert.deepEqual(loaded.ignored(), [])

    loaded.ignore({ id: 'q:keep', kind: 'question', sessionId: 's1', detail: 'keep', startedAt: 1, ignoredAt: 100 })
    loaded.ignore({ id: 'q:drop', kind: 'plan-review', sessionId: 's1', detail: 'drop', startedAt: 1, ignoredAt: 101 })
    loaded.ignore({ id: 'a:other', kind: 'approval', sessionId: 's2', detail: 'other', startedAt: 1, ignoredAt: 102 })
    loaded.retainOpen('s1', new Set(['q:keep']))
    assert.deepEqual(loaded.ignored().map(item => item.id).sort(), ['a:other', 'q:keep'])
    loaded.forget('s2', 'a:missing')
    assert.equal(loaded.isIgnored('s2', 'a:other'), true)
    loaded.forget('s2', 'a:other')
    assert.deepEqual(loaded.ignored().map(item => item.id), ['q:keep'])
    // An empty dismissal set must not rewrite the file just to prune.
    const before = readFileSync(join(dir, 'state.json'), 'utf8')
    loaded.retainOpen('s9', new Set())
    loaded.forget('s9', 'q:absent')
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SettingsStore keeps every stored dismissal when the file is already over the cap', () => {
  const dir = tempDir()
  try {
    new SettingsStore(dir)
    const ignored = Array.from({ length: 51 }, (_, index) => ({
      id: `q:kept-${index}`,
      kind: 'question',
      sessionId: 's1',
      detail: 'd',
      startedAt: index,
      ignoredAt: index,
    }))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, ignored }))
    const loaded = new SettingsStore(dir)
    assert.equal(loaded.ignored().length, 51)
    assert.equal(loaded.isIgnored('s1', 'q:kept-0'), true)
    assert.equal(loaded.isIgnored('s1', 'q:kept-50'), true)
    assert.throws(() => loaded.ignore({
      id: 'q:one-more',
      kind: 'question',
      sessionId: 's1',
      detail: 'd',
      startedAt: 1,
      ignoredAt: 99,
    }), (error: unknown) => {
      assert.ok(error instanceof StoreError)
      assert.equal(error.code, 'ignored-full')
      return true
    })
    assert.equal(loaded.ignored().length, 51)
    assert.equal(loaded.isIgnored('s1', 'q:kept-0'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendPush classifies upstream 5xx as retryable but rate limits as terminal', async () => {
  const serverError = asFetch(async () => new Response('temporarily unavailable', { status: 503 }))
  const serverResult = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', serverError)
  assert.equal(serverResult.outcome, 'retryable-failure')

  const rateLimited = asFetch(async () => new Response('too many requests', { status: 429 }))
  const rateResult = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', rateLimited)
  assert.equal(rateResult.outcome, 'terminal-failure')

  const redirect = asFetch(async () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } }))
  const redirectResult = await sendPush('https://sctapi.ftqq.com/K.send', '', 't', 'd', redirect)
  assert.equal(redirectResult.outcome, 'terminal-failure')
})

type RouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void>

interface RegisteredRoute {
  kind?: unknown
  path: string
  auth?: unknown
  handler: RouteHandler
}

interface HostMount {
  routes: Map<string, RouteHandler>
  registrations: RegisteredRoute[]
  warnings: string[]
  emit: (name: string, ...args: unknown[]) => void
  cleanup: () => void
}

function mountHost(stateDir: string, options: { sessions?: { list(): unknown[] } } = {}): HostMount {
  const routes = new Map<string, RouteHandler>()
  const registrations: RegisteredRoute[] = []
  const warnings: string[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const cleanups: Array<() => void> = []
  const ctx = {
    logger: () => ({
      info() {},
      warn(...args: unknown[]) { warnings.push(args.map(String).join(' ')) },
    }),
    on(name: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
    },
    get(name: string) { return name === 'sessions' ? options.sessions : undefined },
    effect(callback: () => void | (() => void)) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    inject(_services: string[], callback: (context: unknown) => void) { callback(ctx) },
    webServer: {
      register(route: RegisteredRoute) {
        registrations.push(route)
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
  }
  apply(ctx as unknown as Parameters<typeof apply>[0], { stateDir })
  return {
    routes,
    registrations,
    warnings,
    emit(name, ...args) {
      for (const fn of listeners.get(name) ?? []) fn(...args)
    },
    cleanup() {
      for (const fn of cleanups.splice(0).reverse()) fn()
    },
  }
}

async function callRoute(
  routes: Map<string, RouteHandler>,
  path: string,
  method: string,
  body?: string,
  remoteAddress = '127.0.0.1',
  peer?: unknown,
): Promise<{ status: number, json: Record<string, unknown> }> {
  const handler = routes.get(path)
  assert.ok(handler, path)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  Object.assign(req, {
    method,
    socket: { remoteAddress },
    headers: {
      host: '127.0.0.1:3080',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
  })
  let status = 0
  let raw = ''
  const res = {
    writeHead(code: number) { status = code },
    end(payload?: string) { raw = payload ?? '' },
  } as unknown as ServerResponse
  await handler(req as unknown as IncomingMessage, res, peer)
  return { status, json: raw === '' ? {} : JSON.parse(raw) as Record<string, unknown> }
}

function idsOf(value: unknown): string[] {
  assert.ok(Array.isArray(value))
  return value.map(item => {
    assert.equal(typeof item, 'object')
    assert.ok(item !== null)
    const id = (item as { id?: unknown }).id
    assert.equal(typeof id, 'string')
    return id as string
  })
}

const flushTimers = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })

function identitiesOf(value: unknown): Array<[string, string]> {
  assert.ok(Array.isArray(value))
  return value.map(item => {
    assert.ok(item !== null && typeof item === 'object')
    const row = item as { sessionId: string, id: string }
    assert.equal(typeof row.sessionId, 'string')
    assert.equal(typeof row.id, 'string')
    return [row.sessionId, row.id] as [string, string]
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

for (const kind of ['question', 'approval'] as const) {
  test(`session identity isolates concurrent ${kind} ids, ignores, recovery, and restores`, async () => {
    const dir = tempDir()
    const mounts: HostMount[] = []
    const id = kind === 'question' ? 'q:call-0' : 'a:approval-0'
    const ask = kind === 'question'
      ? { type: 'tool/call', time: Date.now(), data: { callId: 'call-0', name: 'ask_user_question', arguments: '{"questions":[{"question":"continue?"}]}' } }
      : { type: 'approval/asked', time: Date.now(), data: { id: 'approval-0', toolName: 'bash', reason: 'continue?' } }
    const sessions = ['session-A', 'session-B'].map(sessionId => ({ id: sessionId, snapshotEvents: () => [ask] }))
    try {
      const first = mountHost(dir)
      mounts.push(first)
      for (const session of sessions) first.emit('session/created', session)
      let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(identitiesOf(status.json['pending']), [['session-A', id], ['session-B', id]])

      for (const session of sessions) {
        const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id }))
        assert.equal(ignored.status, 200)
        assert.equal(identitiesOf(ignored.json['ignored']).some(([sessionId]) => sessionId === session.id), true)
        if (session.id === 'session-A') assert.deepEqual(identitiesOf(ignored.json['pending']), [['session-B', id]])
      }
      first.cleanup()

      const second = mountHost(dir)
      mounts.push(second)
      for (const session of sessions) second.emit('session/created', session)
      status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(identitiesOf(status.json['pending']), [])
      assert.deepEqual(identitiesOf(status.json['ignored']), [['session-A', id], ['session-B', id]])

      const restoredA = await callRoute(second.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session-A', id, restore: true }))
      assert.equal(restoredA.status, 200)
      assert.deepEqual(identitiesOf(restoredA.json['pending']), [['session-A', id]])
      assert.deepEqual(identitiesOf(restoredA.json['ignored']), [['session-B', id]])
      const restoredB = await callRoute(second.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session-B', id, restore: true }))
      assert.equal(restoredB.status, 200)
      assert.deepEqual(identitiesOf(restoredB.json['pending']), [['session-A', id], ['session-B', id]])
      assert.deepEqual(identitiesOf(restoredB.json['ignored']), [])

      second.emit('session/event', sessions[1], kind === 'question'
        ? { type: 'tool/result', data: { message: { source: { kind: 'tool', callId: 'call-0' } } } }
        : { type: 'approval/decided', data: { id: 'approval-0' } })
      status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(identitiesOf(status.json['pending']), [['session-A', id]])
    } finally {
      for (const mount of mounts.reverse()) mount.cleanup()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

for (const completion of ['identified', 'anonymous', 'approval'] as const) {
  test(`session identity keeps a disposed session's ignore when a new session has the same ${completion} id`, async () => {
    const dir = tempDir()
    const mount = mountHost(dir)
    const sessions = ['session-A', 'session-B'].map(id => ({ id, snapshotEvents: () => [] }))
    const approval = completion === 'approval'
    const id = approval ? 'a:approval-0' : 'q:call-0'
    const ask = approval
      ? { type: 'approval/asked', data: { id: 'approval-0', toolName: 'bash', reason: 'continue?' } }
      : { type: 'tool/call', data: { callId: 'call-0', name: 'ask_user_question', arguments: '{"questions":[{"question":"continue?"}]}' } }
    try {
      mount.emit('session/created', sessions[0])
      mount.emit('session/event', sessions[0], ask)
      const ignored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session-A', id }))
      assert.equal(ignored.status, 200)
      mount.emit('session/disposed', sessions[0])
      mount.emit('session/created', sessions[1])
      mount.emit('session/event', sessions[1], ask)
      let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(identitiesOf(status.json['pending']), [['session-B', id]])
      assert.deepEqual(identitiesOf(status.json['ignored']), [['session-A', id]])

      mount.emit('session/event', sessions[1], approval
        ? { type: 'approval/decided', data: { id: 'approval-0' } }
        : { type: 'tool/result', data: { message: completion === 'anonymous' ? {} : { source: { kind: 'tool', callId: 'call-0' } } } })
      status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(identitiesOf(status.json['pending']), [])
      assert.deepEqual(identitiesOf(status.json['ignored']), [['session-A', id]])
      const restored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session-A', id, restore: true }))
      assert.equal(restored.status, 200)
      assert.deepEqual(identitiesOf(restored.json['pending']), [])
      assert.deepEqual(identitiesOf(restored.json['ignored']), [])
    } finally {
      mount.cleanup()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('SettingsStore session identity preserves v1 dismissals and deduplicates only matching pairs', () => {
  const dir = tempDir()
  try {
    const store = new SettingsStore(dir)
    store.update({ sendkey: 'SCTtestIdentity', thresholdMinutes: 8, repeatMinutes: 2, title: 'custom', proxy: 'http://127.0.0.1:7897', webUrl: '' })
    const before = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      ...before,
      ignored: [
        { sessionId: 'session-A', id: 'q:call-0', kind: 'question', detail: 'older', startedAt: 1, ignoredAt: 2 },
        { sessionId: 'session-B', id: 'q:call-0', kind: 'question', detail: 'other', startedAt: 3, ignoredAt: 4 },
        { sessionId: 'session-A', id: 'q:call-0', kind: 'question', detail: 'newer', startedAt: 1, ignoredAt: 5 },
      ],
    }))
    const loaded = new SettingsStore(dir)
    assert.deepEqual(identitiesOf(loaded.ignored()), [['session-A', 'q:call-0'], ['session-B', 'q:call-0']])
    loaded.update({ thresholdMinutes: 9 })
    assert.equal(loaded.sendkey, 'SCTtestIdentity')
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>
    for (const key of ['version', 'sendkeyCipher', 'repeatMinutes', 'title', 'proxy', 'noLink']) assert.deepEqual(saved[key], before[key], key)
    assert.equal(loaded.restore('session-A', 'q:call-0')?.detail, 'newer')
    assert.equal(loaded.isIgnored('session-B', 'q:call-0'), true)
    loaded.forget('session-A', 'q:call-0')
    assert.equal(loaded.isIgnored('session-B', 'q:call-0'), true)
    assert.equal(new SettingsStore(dir).isIgnored('session-B', 'q:call-0'), true)
    loaded.forget('session-B', 'q:call-0')
    assert.deepEqual(loaded.ignored(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the client pending action targets the requested session when ids match', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const originalFetch = globalThis.fetch
  const ask = { type: 'tool/call', data: { callId: 'call-0', name: 'ask_user_question', arguments: '{"questions":[{"question":"continue?"}]}' } }
  const sessions = ['session-A', 'session-B'].map(id => ({ id, snapshotEvents: () => [] }))
  try {
    for (const session of sessions) {
      mount.emit('session/created', session)
      mount.emit('session/event', session, ask)
    }
    globalThis.fetch = async (path, init) => {
      assert.equal(path, '/serverchan-watchdog/ignore')
      assert.equal(init?.method, 'POST')
      const result = await callRoute(mount.routes, String(path), 'POST', String(init?.body))
      return new Response(JSON.stringify(result.json), { status: result.status })
    }
    const ignored = await postPendingAction('session-B', 'q:call-0', false)
    assert.equal(ignored.ok, true)
    assert.deepEqual(identitiesOf(ignored.pending), [['session-A', 'q:call-0']])
    assert.deepEqual(identitiesOf(ignored.ignored), [['session-B', 'q:call-0']])
    const wrongSession = await postPendingAction('session-A', 'q:call-0', true)
    assert.equal(wrongSession.ok, false)
    assert.equal(wrongSession.error, 'not-ignored')
    const restored = await postPendingAction('session-B', 'q:call-0', true)
    assert.equal(restored.ok, true)
    assert.deepEqual(identitiesOf(restored.pending), [['session-A', 'q:call-0'], ['session-B', 'q:call-0']])
    assert.deepEqual(identitiesOf(restored.ignored), [])
  } finally {
    globalThis.fetch = originalFetch
    mount.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an ignored confirmation is not re-armed after restart and can be restored', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const startedAt = Date.now() - 100 * 60 * 60 * 1000
  const openCall = {
    type: 'tool/call',
    time: startedAt,
    data: {
      callId: 'stuck-call',
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: '还在等我吗？' }] }),
    },
  }
  let events: Array<Record<string, unknown>> = [openCall]
  const session = { id: 'sess-stuck', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.equal(status.status, 200)
    assert.deepEqual(idsOf(status.json['pending']), ['q:stuck-call'])
    assert.deepEqual(idsOf(status.json['ignored']), [])

    const ignored = await callRoute(
      first.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:stuck-call' }),
    )
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), [])
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:stuck-call'])
    const ignoredRow = (ignored.json['ignored'] as Array<{ detail?: unknown, startedAt?: unknown }>)[0]
    assert.equal(ignoredRow?.detail, '还在等我吗？')
    assert.equal(ignoredRow?.startedAt, startedAt)
    assert.equal(JSON.stringify(ignored.json).includes(dir), false)

    const saved = await callRoute(
      first.routes,
      '/serverchan-watchdog/config',
      'POST',
      JSON.stringify({ thresholdMinutes: 9 }),
    )
    assert.equal(saved.status, 200)
    assert.equal(saved.json['thresholdMinutes'], 9)
    assert.equal(Object.hasOwn(saved.json, 'ignored'), false)
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:stuck-call'), true)
    assert.ok(readFileSync(join(dir, 'state.json'), 'utf8').includes('q:stuck-call'))

    await flushTimers()
    status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])

    // Shutdown disposes the session but must keep the dismissal on disk.
    first.emit('session/disposed', session)
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:stuck-call'), true)
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:stuck-call'])
    assert.equal((status.json['ignored'] as Array<{ startedAt?: unknown }>)[0]?.startedAt, startedAt)

    // A failed or empty log read must not wipe the dismissal.
    events = []
    second.emit('session/created', session)
    second.emit('session/created', { id: 'sess-stuck', snapshotEvents: () => { throw new Error('boom') } })
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:stuck-call'), true)

    const restored = await callRoute(
      second.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:stuck-call', restore: true }),
    )
    assert.equal(restored.status, 200)
    assert.deepEqual(idsOf(restored.json['ignored']), [])
    assert.deepEqual(idsOf(restored.json['pending']), ['q:stuck-call'])
    assert.equal((restored.json['pending'] as Array<{ startedAt?: unknown }>)[0]?.startedAt, startedAt)

    second.emit('session/event', session, {
      type: 'tool/result',
      data: { message: { source: { kind: 'tool', callId: 'stuck-call' } } },
    })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])

    // The pair can be dismissed again, then a later boot whose log shows it
    // closed drops the record instead of reminding.
    second.emit('session/event', session, openCall)
    const dismissedAgain = await callRoute(
      second.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:stuck-call' }),
    )
    assert.equal(dismissedAgain.status, 200)
    second.cleanup()

    events = [
      openCall,
      {
        type: 'tool/result',
        time: startedAt + 1,
        data: { message: { source: { kind: 'tool', callId: 'stuck-call' } } },
      },
    ]
    const third = mountHost(dir)
    mounts.push(third)
    third.emit('session/created', session)
    status = await callRoute(third.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a callId-less result consumes an ignored question and leaves the next one alerting', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-live', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string, question: string): void => {
    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId,
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question }] }),
      },
    })
  }
  const anonymousResult = (): void => {
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
  }
  try {
    mount.emit('session/created', session)
    ask('A', '先回答这个')
    ask('B', '再回答这个')
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:A', 'q:B'])

    const ignored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:A' }))
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:A'])

    // Replays of the dismissed call must not stack extra placeholders.
    ask('A', '先回答这个')
    ask('A', '先回答这个')
    anonymousResult()
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    // B is still watched, so its threshold timer is still armed.
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:A'), false)

    anonymousResult()
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restoring an ignored question keeps its FIFO place ahead of the next question', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-restore-fifo', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string): void => {
    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId,
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: callId }] }),
      },
    })
  }
  try {
    mount.emit('session/created', session)
    ask('A')
    ask('B')
    const ignored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:A' }))
    assert.deepEqual(idsOf(ignored.json['pending']), ['q:B'])
    const restored = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:A', restore: true }),
    )
    assert.deepEqual(idsOf(restored.json['pending']).sort(), ['q:A', 'q:B'])
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery folds anonymous results already in the log before keeping ignores', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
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
  let events: Array<Record<string, unknown>> = [ask('A', 1), ask('B', 2), ask('C', 3)]
  const session = { id: 'sess-anon-recover', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    for (const id of ['q:A', 'q:C']) {
      const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id }))
      assert.equal(ignored.status, 200, id)
    }
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']).sort(), ['q:A', 'q:C'])
    first.cleanup()

    // The anonymous result was persisted before this process saw it. It
    // answers A, the ignored FIFO head, so A must not come back as a tombstone.
    events = [ask('A', 1), ask('B', 2), ask('C', 3), anonymous(4)]
    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:C'])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:A'), false)

    // The next anonymous result belongs to B. A stale tombstone for A would
    // swallow it and leave B alerting.
    second.emit('session/event', session, anonymous(5))
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:C'])

    second.emit('session/event', session, anonymous(6))
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery does not re-arm a question an anonymous log result already closed', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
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
  let events: Array<Record<string, unknown>> = [ask('A', 1), ask('B', 2)]
  const session = { id: 'sess-anon-live', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:B' }))
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), ['q:A'])
    first.cleanup()

    // A was not ignored and the log's anonymous result already answered it.
    // B stays ignored. A must not be pending, and the next live anonymous
    // result must clear B rather than a phantom copy of A.
    events = [ask('A', 1), ask('B', 2), anonymous(3)]
    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    let status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:B'])

    second.emit('session/event', session, anonymous(4))
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a replayed call is one ask on the live FIFO, ignored or not', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-replay', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string): void => {
    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId,
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: callId }] }),
      },
    })
  }
  const anonymous = (): void => {
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
  }
  try {
    mount.emit('session/created', session)
    ask('A')
    ask('A')
    ask('B')
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:A', 'q:B'])

    mount.emit('session/event', session, {
      type: 'tool/result',
      data: { message: { source: { kind: 'tool', callId: 'A' } } },
    })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    // A leftover copy of A would swallow this and leave B alerting.
    anonymous()
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])

    ask('C')
    ask('C')
    const ignored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:C' }))
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), [])
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:C'])
    ask('C')
    ask('D')
    anonymous()
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:D'])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery closes every copy of a replayed call, including an ignored one', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const ask = (callId: string, time: number) => ({
    type: 'tool/call',
    time,
    data: {
      callId,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  const identified = (callId: string, time: number) => ({
    type: 'tool/result',
    time,
    data: { message: { source: { kind: 'tool', callId } } },
  })
  let events: Array<Record<string, unknown>> = [ask('A', 1), ask('A', 2), ask('B', 3)]
  const session = { id: 'sess-replay-recover', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:A', 'q:B'])
    const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:A' }))
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), ['q:B'])
    first.cleanup()

    events = [ask('A', 1), ask('A', 2), identified('A', 3), ask('B', 4)]
    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:A'), false)
    second.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery keeps an ignored question ahead of the next one in the FIFO', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const events = [
    {
      type: 'tool/call',
      time: 1_000,
      data: {
        callId: 'A',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '先回答这个' }] }),
      },
    },
    {
      type: 'tool/call',
      time: 2_000,
      data: {
        callId: 'B',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '再回答这个' }] }),
      },
    },
  ]
  const session = { id: 'sess-recover-fifo', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:A' }))
    assert.deepEqual(idsOf(ignored.json['pending']), ['q:B'])
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    let status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:A'])
    second.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:B'])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:A'), false)
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an ignored approval stays dismissed across restart until it is decided', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const startedAt = 1_700_000_000_000
  const session = {
    id: 'sess-ap',
    snapshotEvents: () => [{
      type: 'approval/asked',
      time: startedAt,
      data: { id: 'ap-1', toolName: 'bash', reason: '跑一下命令' },
    }],
  }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['a:ap-1'])
    const ignored = await callRoute(first.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'a:ap-1' }))
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), [])
    assert.equal((ignored.json['ignored'] as Array<{ kind?: unknown }>)[0]?.kind, 'approval')
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['a:ap-1'])

    const restored = await callRoute(
      second.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'a:ap-1', restore: true }),
    )
    assert.deepEqual(idsOf(restored.json['pending']), ['a:ap-1'])
    assert.deepEqual(idsOf(restored.json['ignored']), [])
    second.emit('session/event', session, { type: 'approval/decided', data: { id: 'ap-1' } })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restoring after the session is gone drops the dismissal without starting a reminder', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const startedAt = Date.now() - 60 * 60 * 1000
  const session = {
    id: 'sess-gone',
    snapshotEvents: () => [{
      type: 'tool/call',
      time: startedAt,
      data: {
        callId: 'gone',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '已经结束了' }] }),
      },
    }],
  }
  try {
    mount.emit('session/created', session)
    const ignored = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:gone' }))
    assert.equal(ignored.status, 200)
    mount.emit('session/disposed', session)
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:gone'), true)
    const restored = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:gone', restore: true }),
    )
    assert.equal(restored.status, 200)
    assert.deepEqual(idsOf(restored.json['pending']), [])
    assert.deepEqual(idsOf(restored.json['ignored']), [])
    await flushTimers()
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:gone'), false)
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a full ignore list refuses the next dismissal and still watches it after restart', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const startedAt = Date.now()
  const events = Array.from({ length: 51 }, (_, index) => ({
    type: 'tool/call',
    time: startedAt + index,
    data: {
      callId: `c${index}`,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: `问题 ${index}` }] }),
    },
  }))
  const session = { id: 'sess-cap', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.equal(idsOf(status.json['pending']).length, 51)

    for (let index = 0; index < 50; index += 1) {
      const ignored = await callRoute(
        first.routes,
        '/serverchan-watchdog/ignore',
        'POST',
        JSON.stringify({ sessionId: session.id, id: `q:c${index}` }),
      )
      assert.equal(ignored.status, 200, `ignore q:c${index}`)
    }
    status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:c50'])
    assert.equal(idsOf(status.json['ignored']).length, 50)
    assert.equal(idsOf(status.json['ignored']).includes('q:c0'), true)

    const rejected = await callRoute(
      first.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:c50' }),
    )
    assert.equal(rejected.status, 400)
    assert.equal(rejected.json['error'], 'ignored-full')
    status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    // The refused row is still tracked, so its reminder timer is still armed.
    assert.deepEqual(idsOf(status.json['pending']), ['q:c50'])
    assert.equal(idsOf(status.json['ignored']).length, 50)
    assert.equal(idsOf(status.json['ignored']).includes('q:c50'), false)
    assert.equal(idsOf(status.json['ignored']).includes('q:c0'), true)
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:c50'])
    assert.equal(idsOf(status.json['ignored']).length, 50)
    assert.equal(idsOf(status.json['ignored']).includes('q:c0'), true)
    assert.equal(idsOf(status.json['ignored']).includes('q:c50'), false)
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:c50'), false)
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the ignore route rejects bad ids, unknown rows, and non-loopback peers', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  try {
    const missing = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session', id: 'q:missing' }))
    assert.equal(missing.status, 404)
    assert.equal(missing.json['error'], 'not-pending')

    const bad = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: 'session', id: 'q:bad\nid' }))
    assert.equal(bad.status, 400)
    assert.equal(bad.json['error'], 'invalid-id')

    for (const sessionId of [undefined, null, 123, '', '   ', 'bad\nsession', 'x'.repeat(1025)]) {
      for (const restore of [false, true]) {
        const invalid = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId, id: 'q:missing', restore }))
        assert.equal(invalid.status, 400)
        assert.equal(invalid.json['error'], 'invalid-id')
      }
    }

    const restore = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: 'session', id: 'q:missing', restore: true }),
    )
    assert.equal(restore.status, 404)
    assert.equal(restore.json['error'], 'not-ignored')

    const remote = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: 'session', id: 'q:missing' }),
      '192.168.1.5',
    )
    assert.equal(remote.status, 403)

    const method = await callRoute(mount.routes, '/serverchan-watchdog/ignore', 'GET')
    assert.equal(method.status, 405)
  } finally {
    mount.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('all watchdog routes reject non-owner peers before any side effect', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTownergate.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTownergate', thresholdMinutes: 5, repeatMinutes: 0 })
  const mount = mountHost(dir)
  const viewer = { principal: { kind: 'share-viewer', shareId: 's1' } }
  const owner = { principal: { kind: 'owner' } }
  const forbidden = { ok: false, error: 'forbidden', message: 'owner access required' }
  const session = { id: 'sess-owner-gate', snapshotEvents: () => [] as unknown[] }
  try {
    mount.emit('session/created', session)
    mount.emit('session/event', session, askCallEvent('owner-gate-1'))
    mount.emit('session/event', session, askCallEvent('owner-gate-2'))

    // The owner ignores one confirmation; the other stays pending.
    const ignoredByOwner = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-1' }),
      '127.0.0.1',
      owner,
    )
    assert.equal(ignoredByOwner.status, 200)
    assert.deepEqual(idsOf(ignoredByOwner.json['pending']), ['q:owner-gate-2'])
    assert.deepEqual(idsOf(ignoredByOwner.json['ignored']), ['q:owner-gate-1'])
    const storedBefore = readFileSync(join(dir, 'state.json'), 'utf8')

    // A non-owner is refused with the structured body on every route and
    // method, before method checks, body parsing, or any side effect.
    for (const [path, method, body] of [
      ['/serverchan-watchdog/status', 'GET', undefined],
      ['/serverchan-watchdog/status', 'POST', '{}'],
      ['/serverchan-watchdog/config', 'GET', undefined],
      ['/serverchan-watchdog/config', 'POST', JSON.stringify({ thresholdMinutes: 99 })],
      ['/serverchan-watchdog/test', 'POST', '{}'],
      ['/serverchan-watchdog/test', 'GET', undefined],
      ['/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-2' })],
      ['/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-1', restore: true })],
    ] as Array<[string, string, string | undefined]>) {
      const result = await callRoute(mount.routes, path, method, body, '127.0.0.1', viewer)
      assert.equal(result.status, 403, `${method} ${path}`)
      assert.deepEqual(result.json, forbidden, `${method} ${path}`)
    }
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), storedBefore)
    assert.equal(new SettingsStore(dir).thresholdMinutes, 5)
    assert.equal(pushes.length, 0)
    const afterDenied = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET', undefined, '127.0.0.1', owner)
    assert.deepEqual(idsOf(afterDenied.json['pending']), ['q:owner-gate-2'])
    assert.deepEqual(idsOf(afterDenied.json['ignored']), ['q:owner-gate-1'])

    // The owner passes all four routes.
    const ownerStatus = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET', undefined, '127.0.0.1', owner)
    assert.equal(ownerStatus.status, 200)
    assert.equal(ownerStatus.json['ok'], true)
    const ownerConfigGet = await callRoute(mount.routes, '/serverchan-watchdog/config', 'GET', undefined, '127.0.0.1', owner)
    assert.equal(ownerConfigGet.status, 200)
    assert.equal(ownerConfigGet.json['ok'], true)
    const ownerConfigPost = await callRoute(
      mount.routes,
      '/serverchan-watchdog/config',
      'POST',
      JSON.stringify({ thresholdMinutes: 8 }),
      '127.0.0.1',
      owner,
    )
    assert.equal(ownerConfigPost.status, 200)
    assert.equal(ownerConfigPost.json['thresholdMinutes'], 8)
    const ownerTest = await callRoute(mount.routes, '/serverchan-watchdog/test', 'POST', '{}', '127.0.0.1', owner)
    assert.equal(ownerTest.status, 200)
    assert.equal(ownerTest.json['ok'], true)
    assert.equal(pushes.length, 1)
    const ownerIgnore = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-2' }),
      '127.0.0.1',
      owner,
    )
    assert.equal(ownerIgnore.status, 200)
    assert.deepEqual(idsOf(ownerIgnore.json['ignored']).sort(), ['q:owner-gate-1', 'q:owner-gate-2'])
    const ownerRestore = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-1', restore: true }),
      '127.0.0.1',
      owner,
    )
    assert.equal(ownerRestore.status, 200)
    assert.deepEqual(idsOf(ownerRestore.json['ignored']), ['q:owner-gate-2'])
    assert.deepEqual(idsOf(ownerRestore.json['pending']), ['q:owner-gate-1'])

    // Older hosts that pass no Peer remain compatible on every route.
    for (const [path, method, body] of [
      ['/serverchan-watchdog/status', 'GET', undefined],
      ['/serverchan-watchdog/config', 'GET', undefined],
      ['/serverchan-watchdog/config', 'POST', JSON.stringify({ thresholdMinutes: 9 })],
      ['/serverchan-watchdog/test', 'POST', '{}'],
      ['/serverchan-watchdog/ignore', 'POST', JSON.stringify({ sessionId: session.id, id: 'q:owner-gate-2', restore: true })],
    ] as Array<[string, string, string | undefined]>) {
      const result = await callRoute(mount.routes, path, method, body)
      assert.equal(result.status, 200, `${method} ${path}`)
    }
    assert.equal(pushes.length, 2)
  } finally {
    mount.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

const flushImmediates = async (rounds = 20): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const waitForImmediates = async (predicate: () => boolean, rounds = 200): Promise<void> => {
  for (let index = 0; index < rounds && !predicate(); index += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const waitForDelayed = async (predicate: () => boolean, rounds = 300): Promise<void> => {
  for (let index = 0; index < rounds && !predicate(); index += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const timedPendingData = (callId: string): Record<string, unknown> => ({
  message: {
    source: { kind: 'tool', callId },
    content: [{
      type: 'text',
      text: JSON.stringify({ pending: true, callId, message: '问题仍等待回答' }),
    }],
  },
})

const userQuestionReply = (callId: string, outcome?: string): Record<string, unknown> => ({
  type: 'user/message',
  data: {
    source: {
      kind: 'user-question-reply',
      callId,
      ...(outcome === undefined ? {} : { outcome }),
    },
  },
})

const timedHeaderEvent = (): Record<string, unknown> => ({
  type: 'request/header',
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

const legacyHeaderEvent = (): Record<string, unknown> => ({
  type: 'request/header',
  data: {
    header: {
      tools: [
        { name: 'ask_user_question', parameters: { properties: { questions: { type: 'array' } } } },
      ],
    },
  },
})

const askCallEvent = (
  callId: string,
  options: { name?: string; questions?: unknown[] } = {},
): Record<string, unknown> => ({
  type: 'tool/call',
  data: {
    callId,
    name: options.name ?? 'ask_user_question',
    arguments: options.name === 'exit_plan_mode'
      ? JSON.stringify({ plan: `计划 ${callId}` })
      : JSON.stringify({ questions: options.questions ?? [{ id: callId, question: callId }] }),
  },
})

const outcomeUnknownRepairData = (
  callId: string,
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
  if (sourceCallId !== null) message.source = { kind: 'tool', callId: sourceCallId }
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

test('all watchdog routes declare auth required and keep loopback and write guards', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  try {
    const expected = [
      '/serverchan-watchdog/status',
      '/serverchan-watchdog/config',
      '/serverchan-watchdog/test',
      '/serverchan-watchdog/ignore',
    ]
    assert.equal(mount.registrations.length, 4)
    for (const route of mount.registrations) {
      assert.equal(route.kind, 'exact', route.path)
      assert.equal(route.auth, 'required', route.path)
      assert.ok(expected.includes(route.path), route.path)
    }
    assert.deepEqual(mount.registrations.map(route => route.path).sort(), [...expected].sort())

    for (const path of ['/serverchan-watchdog/status', '/serverchan-watchdog/config']) {
      const remote = await callRoute(mount.routes, path, 'GET', undefined, '192.168.1.5')
      assert.equal(remote.status, 403, path)
    }
    for (const path of ['/serverchan-watchdog/config', '/serverchan-watchdog/test', '/serverchan-watchdog/ignore']) {
      const remote = await callRoute(mount.routes, path, 'POST', '{}', '192.168.1.5')
      assert.equal(remote.status, 403, `${path} remote`)
      // Loopback writes without a JSON content type are still refused by guardWrite.
      const wrongType = await callRoute(mount.routes, path, 'POST')
      assert.equal(wrongType.status, 415, `${path} content-type`)
    }
    const wrongMethod = await callRoute(mount.routes, '/serverchan-watchdog/status', 'POST', '{}')
    assert.equal(wrongMethod.status, 405)
    const testWrongMethod = await callRoute(mount.routes, '/serverchan-watchdog/test', 'GET')
    assert.equal(testWrongMethod.status, 405)
  } finally {
    mount.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session/created never throws or vetoes creation when recovery fails', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  try {
    // Log read failure (a throwing events getter escapes readSessionLog's snapshot guard).
    const logThrowSession = Object.defineProperty({ id: 'sess-read-throw' }, 'events', {
      get() { throw new Error('secret-token-should-not-log') },
    })
    assert.doesNotThrow(() => {
      mount.emit('session/created', logThrowSession)
    })
    assert.ok(mount.warnings.some(line => line.includes('recovery skipped for session sess-read-throw')))
    assert.equal(mount.warnings.some(line => line.includes('secret-token-should-not-log')), false)

    // Session property access failure inside the listener itself.
    const throwingSession = Object.defineProperty({}, 'id', {
      get() { throw new Error('secret-id-should-not-log') },
    })
    assert.doesNotThrow(() => mount.emit('session/created', throwingSession))
    assert.ok(mount.warnings.some(line => line.includes('session setup skipped for session unknown')))
    assert.equal(mount.warnings.some(line => line.includes('secret-id-should-not-log')), false)

    // Store write failure inside retainOpen (temp path is a directory).
    new SettingsStore(dir).ignore({
      id: 'q:stale',
      kind: 'question',
      sessionId: 'sess-write-fail',
      detail: 'stale',
      startedAt: 1,
      ignoredAt: 2,
    })
    // Refresh the mounted store's in-memory dismissal set, then make its
    // atomic temp-file write fail.
    assert.equal((await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')).status, 200)
    mkdirSync(join(dir, `state.json.tmp-${process.pid}`))
    const openCall = {
      type: 'tool/call',
      time: Date.now(),
      data: {
        callId: 'fresh',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '新问题' }] }),
      },
    }
    assert.doesNotThrow(() => {
      mount.emit('session/created', {
        id: 'sess-write-fail',
        snapshotEvents: () => [openCall],
      })
    })
    assert.ok(mount.warnings.some(line => line.includes('recovery skipped for session sess-write-fail')))
    assert.equal(new SettingsStore(dir).isIgnored('sess-write-fail', 'q:stale'), true)
  } finally {
    mount.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live timed question alert survives pending result and stops on user-question-reply', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTtimedlive.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTtimedlive', thresholdMinutes: 1, repeatMinutes: 1 })
  const mount = mountHost(dir)
  const session = { id: 'sess-timed-live', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string): Record<string, unknown> => ({
    type: 'tool/call',
    data: {
      callId,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  const baseNow = Date.now()
  try {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
    mount.emit('session/created', session)
    mount.emit('session/event', session, ask('timed-1'))
    mount.emit('session/event', session, { type: 'tool/result', data: timedPendingData('timed-1') })

    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-1'])

    // An anonymous result for another question must not consume the timed one.
    mount.emit('session/event', session, ask('other-1'))
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-1'])

    mock.timers.tick(59_999)
    await flushImmediates()
    assert.equal(pushes.length, 0)

    mock.timers.tick(1)
    await waitForImmediates(() => pushes.length === 1)
    await flushImmediates()
    assert.equal(pushes.length, 1)
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-1'])
    assert.equal((status.json['pending'] as Array<{ pushes?: unknown }>)[0]?.pushes, 1)

    // Reply closes tracking before the repeat interval elapses.
    mount.emit('session/event', session, userQuestionReply('timed-1', 'answered'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])

    mock.timers.tick(120_000)
    await flushImmediates()
    assert.equal(pushes.length, 1)
  } finally {
    mount.cleanup()
    mock.timers.reset()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('timed question replies with cancelled, error results, and session/disposed stop tracking', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-timed-close', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string): Record<string, unknown> => ({
    type: 'tool/call',
    data: {
      callId,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  const pending = (callId: string): void => {
    mount.emit('session/event', session, ask(callId))
    mount.emit('session/event', session, { type: 'tool/result', data: timedPendingData(callId) })
  }
  const pendingIds = async (): Promise<string[]> => {
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    return idsOf(status.json['pending'])
  }
  try {
    mount.emit('session/created', session)

    pending('cancelled-1')
    assert.deepEqual(await pendingIds(), ['q:cancelled-1'])
    mount.emit('session/event', session, userQuestionReply('cancelled-1', 'cancelled'))
    assert.deepEqual(await pendingIds(), [])

    pending('is-error-1')
    assert.deepEqual(await pendingIds(), ['q:is-error-1'])
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: {
        message: {
          source: { kind: 'tool', callId: 'is-error-1' },
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: 'is-error-1' }) }],
        },
      },
    })
    assert.deepEqual(await pendingIds(), [])

    pending('data-error-1')
    assert.deepEqual(await pendingIds(), ['q:data-error-1'])
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: { ...timedPendingData('data-error-1'), error: { code: 'cancelled' } },
    })
    assert.deepEqual(await pendingIds(), [])

    pending('dispose-1')
    assert.deepEqual(await pendingIds(), ['q:dispose-1'])
    mount.emit('session/disposed', session)
    assert.deepEqual(await pendingIds(), [])

    // Legacy blocking mode: an ordinary non-pending result stops immediately.
    mount.emit('session/event', session, ask('legacy-1'))
    assert.deepEqual(await pendingIds(), ['q:legacy-1'])
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: {
        message: {
          source: { kind: 'tool', callId: 'legacy-1' },
          content: [{ type: 'text', text: JSON.stringify({ answers: { q1: 'yes' } }) }],
        },
      },
    })
    assert.deepEqual(await pendingIds(), [])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('user-question-reply clears an ignored timed question dismissal', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-timed-ignore', snapshotEvents: () => [] as unknown[] }
  try {
    mount.emit('session/created', session)
    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId: 'timed-ignore',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '忽略后再回答' }] }),
      },
    })
    mount.emit('session/event', session, { type: 'tool/result', data: timedPendingData('timed-ignore') })
    const ignored = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:timed-ignore' }),
    )
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:timed-ignore'])
    assert.deepEqual(idsOf(ignored.json['pending']), [])

    mount.emit('session/event', session, userQuestionReply('timed-ignore', 'answered'))
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:timed-ignore'), false)
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart recovery alerts for a timed pending question and skips replied ones', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTtimedrecover.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTtimedrecover', thresholdMinutes: 1, repeatMinutes: 0 })
  const startedAt = Date.now() - 10 * 60_000
  const ask = {
    type: 'tool/call',
    time: startedAt,
    data: {
      callId: 'timed-recover',
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: '重启后还在等吗？' }] }),
    },
  }
  const timedResult = { type: 'tool/result', time: startedAt + 1_000, data: timedPendingData('timed-recover') }
  let events: Array<Record<string, unknown>> = [ask, timedResult]
  const session = { id: 'sess-timed-recover', snapshotEvents: () => events }
  const mounts: HostMount[] = []
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recover'])

    await waitForDelayed(() => pushes.length === 1)
    await waitForDelayed(() => pushes.length >= 1, 5)
    assert.equal(pushes.length, 1)
    status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recover'])
    assert.equal((status.json['pending'] as Array<{ pushes?: unknown }>)[0]?.pushes, 1)
    first.cleanup()

    for (const outcome of ['answered', 'cancelled', undefined] as const) {
      events = [
        ask,
        timedResult,
        userQuestionReply('timed-recover', outcome),
      ]
      const next = mountHost(dir)
      mounts.push(next)
      next.emit('session/created', session)
      await waitForDelayed(() => false, 5)
      status = await callRoute(next.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(idsOf(status.json['pending']), [], String(outcome))
      assert.equal(pushes.length, 1, String(outcome))
      next.cleanup()
    }
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovered timed question stays outside the anonymous FIFO and status omits continued', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const startedAt = Date.now()
  const events = [
    {
      type: 'tool/call',
      time: startedAt,
      data: {
        callId: 'timed-recovered',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '恢复后仍等待' }] }),
      },
    },
    { type: 'tool/result', time: startedAt + 1, data: timedPendingData('timed-recovered') },
  ]
  const session = { id: 'sess-recovered-continued', snapshotEvents: () => events }
  try {
    mount.emit('session/created', session)
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recovered'])
    const recoveredRow = (status.json['pending'] as Array<Record<string, unknown>>)[0]
    assert.ok(recoveredRow !== undefined)
    assert.equal(Object.hasOwn(recoveredRow, 'continued'), false)

    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId: 'fresh-1',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '新问题' }] }),
      },
    })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recovered', 'q:fresh-1'])

    // The anonymous result closes the new ordinary question, not the recovered timed one.
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recovered'])
    const remainingRow = (status.json['pending'] as Array<Record<string, unknown>>)[0]
    assert.ok(remainingRow !== undefined)
    assert.equal(Object.hasOwn(remainingRow, 'continued'), false)

    // A second anonymous result still leaves the timed question alone.
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-recovered'])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live payload-only timed pending result is protected from anonymous results', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-payload-only', snapshotEvents: () => [] as unknown[] }
  const ask = (callId: string): Record<string, unknown> => ({
    type: 'tool/call',
    data: {
      callId,
      name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ question: callId }] }),
    },
  })
  try {
    mount.emit('session/created', session)
    mount.emit('session/event', session, ask('timed-payload'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: {
        message: {
          content: [{
            type: 'text',
            text: JSON.stringify({ pending: true, callId: 'timed-payload', message: '仅 payload 带 callId' }),
          }],
        },
      },
    })
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-payload'])

    mount.emit('session/event', session, ask('sibling-payload'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-payload', 'q:sibling-payload'])
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-payload'])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restoring an ignored timed question does not put it back in the anonymous FIFO', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-restore-continued', snapshotEvents: () => [] as unknown[] }
  try {
    mount.emit('session/created', session)
    mount.emit('session/event', session, {
      type: 'tool/call',
      data: {
        callId: 'timed-restore',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '忽略再恢复' }] }),
      },
    })
    mount.emit('session/event', session, { type: 'tool/result', data: timedPendingData('timed-restore') })

    const ignored = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:timed-restore' }),
    )
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), [])
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:timed-restore'])

    const restored = await callRoute(
      mount.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:timed-restore', restore: true }),
    )
    assert.equal(restored.status, 200)
    assert.deepEqual(idsOf(restored.json['pending']), ['q:timed-restore'])
    assert.deepEqual(idsOf(restored.json['ignored']), [])

    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-restore'])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart recovery restores an ignored timed question without anonymous FIFO protection loss', async () => {
  const dir = tempDir()
  const mounts: HostMount[] = []
  const startedAt = Date.now()
  const events = [
    {
      type: 'tool/call',
      time: startedAt,
      data: {
        callId: 'timed-restart-restore',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '重启后恢复的定时问题' }] }),
      },
    },
    { type: 'tool/result', time: startedAt + 1, data: timedPendingData('timed-restart-restore') },
  ]
  const session = { id: 'sess-restart-continued', snapshotEvents: () => events }
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    const ignored = await callRoute(
      first.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:timed-restart-restore' }),
    )
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:timed-restart-restore'])
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    let status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:timed-restart-restore'])

    const restored = await callRoute(
      second.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:timed-restart-restore', restore: true }),
    )
    assert.equal(restored.status, 200)
    assert.deepEqual(idsOf(restored.json['pending']), ['q:timed-restart-restore'])
    assert.deepEqual(idsOf(restored.json['ignored']), [])

    second.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:timed-restart-restore'])
    await flushTimers()
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session/created skips non-string or throwing ids and still recovers later sessions', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const normalSession = { id: 'sess-normal-after-bad', snapshotEvents: () => [] as unknown[] }
  try {
    assert.doesNotThrow(() => {
      mount.emit('session/created', { id: Symbol('bad'), snapshotEvents: () => [] })
    })
    assert.doesNotThrow(() => {
      mount.emit('session/created', Object.defineProperty({ snapshotEvents: () => [] }, 'id', {
        get() { throw new Error('secret-id-getter') },
      }))
    })
    assert.doesNotThrow(() => {
      mount.emit('session/created', {
        id: { toString() { throw new Error('secret-id-tostring') } },
        snapshotEvents: () => [],
      })
    })
    assert.ok(mount.warnings.filter(line => line.includes('session setup skipped for session unknown')).length >= 3)
    assert.equal(mount.warnings.some(line => line.includes('secret-id')), false)

    mount.emit('session/created', normalSession)
    mount.emit('session/event', normalSession, {
      type: 'tool/call',
      data: {
        callId: 'normal-after-bad',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '正常会话' }] }),
      },
    })
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:normal-after-bad'])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startup sessions list skips bad session ids and recovers the remaining sessions', async () => {
  const dir = tempDir()
  const normalSession = {
    id: 'sess-list-normal',
    snapshotEvents: () => [{
      type: 'tool/call',
      time: Date.now(),
      data: {
        callId: 'list-normal',
        name: 'ask_user_question',
        arguments: JSON.stringify({ questions: [{ question: '启动列表恢复' }] }),
      },
    }],
  }
  const badGetter = Object.defineProperty({ snapshotEvents: () => [] }, 'id', {
    get() { throw new Error('secret-list-getter') },
  })
  const badToString = {
    id: { toString() { throw new Error('secret-list-tostring') } },
    snapshotEvents: () => [],
  }
  let mount: HostMount | undefined
  try {
    assert.doesNotThrow(() => {
      mount = mountHost(dir, {
        sessions: {
          list: () => [
            { id: Symbol('bad-list'), snapshotEvents: () => [] },
            badGetter,
            badToString,
            normalSession,
          ],
        },
      })
    })
    assert.ok(mount !== undefined)
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:list-normal'])
    assert.ok(mount.warnings.filter(line => line.includes('recovery skipped for session unknown')).length >= 3)
    assert.equal(mount.warnings.some(line => line.includes('secret-list')), false)
    await flushTimers()
  } finally {
    mount?.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart recovery keeps a repaired timed ask pending, alerts, and closes on reply', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTrepairrecover.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTrepairrecover', thresholdMinutes: 1, repeatMinutes: 0 })
  const startedAt = Date.now() - 10 * 60_000
  const ask = { ...askCallEvent('repaired-recover'), time: startedAt }
  const repair = {
    type: 'tool/result',
    time: startedAt + 1_000,
    data: outcomeUnknownRepairData('repaired-recover'),
  }
  const baseEvents: Array<Record<string, unknown>> = [timedHeaderEvent(), ask, repair]
  let events = baseEvents
  const session = { id: 'sess-repair-recover', snapshotEvents: () => events }
  const mounts: HostMount[] = []
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    let status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:repaired-recover'])
    const row = (status.json['pending'] as Array<Record<string, unknown>>)[0]
    assert.ok(row !== undefined)
    assert.equal(Object.hasOwn(row, 'continued'), false)

    await waitForDelayed(() => pushes.length === 1)
    await waitForDelayed(() => pushes.length >= 1, 5)
    assert.equal(pushes.length, 1)

    // Anonymous results must not close the repaired timed question.
    first.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    first.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(first.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:repaired-recover'])
    first.cleanup()

    for (const outcome of ['answered', 'cancelled', undefined] as const) {
      events = [...baseEvents, userQuestionReply('repaired-recover', outcome)]
      const next = mountHost(dir)
      mounts.push(next)
      next.emit('session/created', session)
      await waitForDelayed(() => false, 5)
      status = await callRoute(next.routes, '/serverchan-watchdog/status', 'GET')
      assert.deepEqual(idsOf(status.json['pending']), [], String(outcome))
      assert.equal(pushes.length, 1, String(outcome))
      next.cleanup()
    }
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovered timed ask stays pending when the repair arrives live after restart', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTrepairrecoverlive.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTrepairrecoverlive', thresholdMinutes: 1, repeatMinutes: 0 })
  const startedAt = Date.now() - 10 * 60_000
  const events = [
    timedHeaderEvent(),
    { ...askCallEvent('repaired-live-recover'), time: startedAt },
  ]
  const session = { id: 'sess-repair-recover-live', snapshotEvents: () => events }
  const mount = mountHost(dir)
  try {
    mount.emit('session/created', session)
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:repaired-live-recover'])

    await waitForDelayed(() => pushes.length === 1)
    await waitForDelayed(() => pushes.length >= 1, 5)
    assert.equal(pushes.length, 1)

    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('repaired-live-recover'),
    })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:repaired-live-recover'])
    const row = (status.json['pending'] as Array<Record<string, unknown>>)[0]
    assert.ok(row !== undefined)
    assert.equal(Object.hasOwn(row, 'continued'), false)

    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:repaired-live-recover'])

    mount.emit('session/event', session, userQuestionReply('repaired-live-recover', 'answered'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live TOOL_OUTCOME_UNKNOWN keeps only tracked timed ordinary asks open', async () => {
  const dir = tempDir()
  const mount = mountHost(dir)
  const session = { id: 'sess-repair-live', snapshotEvents: () => [] as unknown[] }
  const pendingIds = async (): Promise<string[]> => {
    const status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    return idsOf(status.json['pending'])
  }
  try {
    mount.emit('session/created', session)
    mount.emit('session/event', session, timedHeaderEvent())
    mount.emit('session/event', session, askCallEvent('timed-repair'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('timed-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // The continued timed ask is detached from the anonymous FIFO.
    mount.emit('session/event', session, askCallEvent('sibling'))
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // A legacy ask closes immediately on the repair.
    mount.emit('session/event', session, legacyHeaderEvent())
    mount.emit('session/event', session, askCallEvent('legacy-repair'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('legacy-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // A legacy ask replayed after switching to timed is not upgraded to timed.
    mount.emit('session/event', session, legacyHeaderEvent())
    mount.emit('session/event', session, askCallEvent('legacy-replay'))
    mount.emit('session/event', session, timedHeaderEvent())
    mount.emit('session/event', session, askCallEvent('legacy-replay'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('legacy-replay'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // Replaying a tracked timed ask after switching to legacy keeps it timed.
    mount.emit('session/event', session, legacyHeaderEvent())
    mount.emit('session/event', session, askCallEvent('timed-repair'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('timed-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // exit_plan_mode and plan-review intent under the timed schema close normally.
    mount.emit('session/event', session, timedHeaderEvent())
    mount.emit('session/event', session, askCallEvent('exit-repair', { name: 'exit_plan_mode' }))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('exit-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    mount.emit('session/event', session, askCallEvent('plan-repair', {
      questions: [{ id: 'plan', question: '计划审查', intent: { kind: 'plan-review' } }],
    }))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('plan-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // The call is logged before argument validation. Malformed questions may
    // be watched briefly, but a crash repair cannot keep them open.
    for (const questions of [
      [{ question: 'Missing id' }],
      [{ id: 'first', question: 'Valid first question' }, { id: 'second' }],
    ]) {
      const callId = `invalid-${questions.length}`
      mount.emit('session/event', session, askCallEvent(callId, { questions }))
      assert.deepEqual(await pendingIds(), ['q:timed-repair', `q:${callId}`])
      mount.emit('session/event', session, {
        type: 'tool/result',
        data: outcomeUnknownRepairData(callId),
      })
      assert.deepEqual(await pendingIds(), ['q:timed-repair'])
    }

    // PTC sub-calls have no native tool/call and are not watched by this seam.
    mount.emit('session/event', session, { ...askCallEvent('ptc-repair'), type: 'tool/ptc-dispatch' })
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('ptc-repair'),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    // TOOL_NOT_STARTED and ordinary errors/cancellations close a timed ask.
    mount.emit('session/event', session, askCallEvent('not-started'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('not-started', { code: 'TOOL_NOT_STARTED' }),
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    mount.emit('session/event', session, askCallEvent('cancelled-repair'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: {
        error: { name: 'AbortError', code: 'ABORTED' },
        message: { isError: true, source: { kind: 'tool', callId: 'cancelled-repair' } },
      },
    })
    assert.deepEqual(await pendingIds(), ['q:timed-repair'])

    mount.emit('session/event', session, userQuestionReply('timed-repair', 'answered'))
    assert.deepEqual(await pendingIds(), [])
    await flushTimers()
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live continued replay does not requeue a timed pending ask into the anonymous FIFO', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTreplaypending.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTreplaypending', thresholdMinutes: 1, repeatMinutes: 0 })
  const baseNow = Date.now()
  let mount: HostMount | undefined
  try {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
    mount = mountHost(dir)
    const session = { id: 'sess-replay-pending', snapshotEvents: () => [] as unknown[] }
    mount.emit('session/created', session)
    mount.emit('session/event', session, timedHeaderEvent())
    mount.emit('session/event', session, askCallEvent('replay-pending'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: timedPendingData('replay-pending'),
    })

    mock.timers.tick(10_000)
    // Replay while continued: no new FIFO slot and no timer reset.
    mount.emit('session/event', session, askCallEvent('replay-pending'))
    mount.emit('session/event', session, askCallEvent('ordinary-after'))
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:replay-pending'])

    // Consecutive anonymous results also leave the continued question alone.
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:replay-pending'])

    mock.timers.tick(49_999)
    await flushImmediates()
    assert.equal(pushes.length, 0)
    mock.timers.tick(1)
    await waitForImmediates(() => pushes.length === 1)
    await flushImmediates()
    assert.equal(pushes.length, 1)

    mount.emit('session/event', session, userQuestionReply('replay-pending', 'answered'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
  } finally {
    mount?.cleanup()
    mock.timers.reset()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live continued replay does not requeue a TOOL_OUTCOME_UNKNOWN repaired ask', async () => {
  const dir = tempDir()
  const dispatcher = getGlobalDispatcher()
  assert.ok(dispatcher instanceof MockAgent)
  const pushes: string[] = []
  dispatcher.get('https://sctapi.ftqq.com').intercept({
    path: '/SCTreplayrepair.send',
    method: 'POST',
  }).reply(200, () => {
    pushes.push('push')
    return JSON.stringify({ code: 0 })
  }).persist()
  new SettingsStore(dir).update({ sendkey: 'SCTreplayrepair', thresholdMinutes: 1, repeatMinutes: 0 })
  const baseNow = Date.now()
  let mount: HostMount | undefined
  try {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: baseNow })
    mount = mountHost(dir)
    const session = { id: 'sess-replay-repair', snapshotEvents: () => [] as unknown[] }
    mount.emit('session/created', session)
    mount.emit('session/event', session, timedHeaderEvent())
    mount.emit('session/event', session, askCallEvent('replay-repair'))
    mount.emit('session/event', session, {
      type: 'tool/result',
      data: outcomeUnknownRepairData('replay-repair'),
    })

    mock.timers.tick(10_000)
    mount.emit('session/event', session, askCallEvent('replay-repair'))
    mount.emit('session/event', session, askCallEvent('ordinary-after'))
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:replay-repair'])

    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:replay-repair'])

    mock.timers.tick(49_999)
    await flushImmediates()
    assert.equal(pushes.length, 0)
    mock.timers.tick(1)
    await waitForImmediates(() => pushes.length === 1)
    await flushImmediates()
    assert.equal(pushes.length, 1)

    mount.emit('session/event', session, userQuestionReply('replay-repair', 'cancelled'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
  } finally {
    mount?.cleanup()
    mock.timers.reset()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart recovery keeps a continued question through replay and anonymous results', async () => {
  const dir = tempDir()
  const startedAt = Date.now()
  const events = [
    timedHeaderEvent(),
    { ...askCallEvent('recover-replay'), time: startedAt },
    { type: 'tool/result', time: startedAt + 1, data: outcomeUnknownRepairData('recover-replay') },
  ]
  const session = { id: 'sess-recover-replay', snapshotEvents: () => events }
  const mount = mountHost(dir)
  try {
    mount.emit('session/created', session)
    let status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:recover-replay'])

    mount.emit('session/event', session, askCallEvent('recover-replay'))
    mount.emit('session/event', session, askCallEvent('new-ordinary'))
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:recover-replay'])

    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    mount.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), ['q:recover-replay'])

    mount.emit('session/event', session, userQuestionReply('recover-replay', 'answered'))
    status = await callRoute(mount.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
  } finally {
    mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart recovery keeps an ignored continued question through replay and anonymous results', async () => {
  const dir = tempDir()
  const startedAt = Date.now()
  const events = [
    timedHeaderEvent(),
    { ...askCallEvent('recover-ignored'), time: startedAt },
    { type: 'tool/result', time: startedAt + 1, data: outcomeUnknownRepairData('recover-ignored') },
  ]
  const session = { id: 'sess-recover-ignored', snapshotEvents: () => events }
  const mounts: HostMount[] = []
  try {
    const first = mountHost(dir)
    mounts.push(first)
    first.emit('session/created', session)
    const ignored = await callRoute(
      first.routes,
      '/serverchan-watchdog/ignore',
      'POST',
      JSON.stringify({ sessionId: session.id, id: 'q:recover-ignored' }),
    )
    assert.equal(ignored.status, 200)
    assert.deepEqual(idsOf(ignored.json['pending']), [])
    assert.deepEqual(idsOf(ignored.json['ignored']), ['q:recover-ignored'])
    first.cleanup()

    const second = mountHost(dir)
    mounts.push(second)
    second.emit('session/created', session)
    let status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:recover-ignored'])

    second.emit('session/event', session, askCallEvent('recover-ignored'))
    second.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    second.emit('session/event', session, { type: 'tool/result', data: { message: {} } })
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), ['q:recover-ignored'])

    second.emit('session/event', session, userQuestionReply('recover-ignored', 'answered'))
    status = await callRoute(second.routes, '/serverchan-watchdog/status', 'GET')
    assert.deepEqual(idsOf(status.json['pending']), [])
    assert.deepEqual(idsOf(status.json['ignored']), [])
    assert.equal(new SettingsStore(dir).isIgnored(session.id, 'q:recover-ignored'), false)
  } finally {
    for (const mount of mounts.reverse()) mount.cleanup()
    await flushTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})
