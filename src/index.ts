/**
 * dsh-serverchan-watchdog — host half.
 *
 * Watches the live session-event stream for the two human-interaction seams
 * and pushes a mobile alert through ServerChan when one stays unanswered
 * past a configurable threshold (default 5 minutes):
 *
 *   - `tool/call` of `ask_user_question` → `tool/result`    (问答)
 *   - `tool/call` of `exit_plan_mode`     → `tool/result`    (计划评审)
 *   - `approval/asked`                    → `approval/decided` (工具审批)
 *
 * Detection is host-side over the durable session stream, so it works with no
 * browser connected at all: pending asks are held by the host (api-proxy)
 * regardless of mux subscribers, and approval/decided answers end the watch.
 *
 * Routes (loopback-only; write routes also require JSON + loopback Origin;
 * when the host supplies a caller Peer, its principal must be the owner):
 *   GET  /serverchan-watchdog/status  effective config summary + active pending and ignored lists
 *   GET  /serverchan-watchdog/config  editable settings view (never the key)
 *   POST /serverchan-watchdog/config  { sendkey?, clearKey?, thresholdMinutes?, repeatMinutes?, proxy? }
 *   POST /serverchan-watchdog/ignore  { sessionId, id, restore? } dismiss or restore one pending confirmation
 *   POST /serverchan-watchdog/test    send one test push with current settings
 *
 * The SendKey is encrypted with AES-256-GCM under a per-machine key file in
 * the plugin state dir (same scheme as dsh-fish-tts); it never appears in
 * responses, logs, or the repository. Everything else (threshold, repeat,
 * title, proxy, web URL) is bundle-patch `Config`.
 *
 * @module dsh-serverchan-watchdog
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { fetch as undiciFetch, ProxyAgent } from 'undici'
// Type-only: brings the ctx.webServer merge, the approval/question session
// event members, and the session/event signature into this build.
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-session'
import { PendingTracker, buildPushUrl, describeExitPlanCall, describeQuestionCall, hasValidTimedQuestions, interactionKey, isOutcomeUnknownRepairToolResult, isTimedAskHeaderEvent, isTimedPendingToolResult, minutesValue, readSessionLog, recoverSessionState, timedPendingCallId, toolResultCallId, truncate, userQuestionReplyCallId, type FireOutcome, type PendingInteraction, type PendingKind, type PendingSeed, type SessionEventView } from './core.ts'

export const name = 'serverchan-watchdog'

export interface Config {
  /** Master switch; when false the session stream is not watched. */
  enabled?: boolean
  /** Minutes an ask may stay unanswered before the first push. */
  thresholdMinutes?: number
  /** Minutes between repeat pushes while still pending; 0 = push once only. */
  repeatMinutes?: number
  /** Push title (single line, ≤32 chars per ServerChan). */
  title?: string
  /**
   * Link carried in the push body. '' omits the link line entirely (the
   * default); 'dsh://' values collapse to `dsh://open`, which makes the
   * desktop client raise its primary window.
   */
  webUrl?: string
  /** Optional http(s) proxy for the push request (no userinfo). */
  proxy?: string
  /** Plugin state dir; defaults to $DSH_HOME/serverchan-watchdog. */
  stateDir?: string
}

export const Config: s<Config> = s.object({
  enabled: s.boolean().default(true),
  thresholdMinutes: s.number().min(1).max(1440).default(5),
  repeatMinutes: s.number().min(0).max(1440).default(0),
  title: s.string().default('DSH 等待人工确认'),
  webUrl: s.string().default(''),
  proxy: s.string().default(''),
  stateDir: s.string().default(''),
})

const KIND_LABELS: Record<PendingKind, string> = {
  question: '问答',
  'plan-review': '计划评审',
  approval: '审批',
}

/** Push title used when neither the page nor the bundle Config sets one. */
const DEFAULT_TITLE = 'DSH 等待人工确认'

/** ServerChan truncates a title around 32 characters; the repeat suffix must fit. */
const TITLE_MAX = 32
/** Title budget left for the user's own words once `（第 N 次）` is appended. */
const TITLE_BASE_MAX = 20
/**
 * New dismissals are refused once this many are already stored. Existing
 * records are never dropped to make room: the tracker was already stopped
 * for each of them, so evicting one would leave it unmonitored until the
 * next boot re-armed it. The settings copy states this same limit.
 */
const IGNORED_LIMIT = 50
/** Tracker ids are `q:<callId>` / `a:<approvalId>`; reject anything that cannot be one. */
const PENDING_ID_MAX = 512
const SESSION_ID_MAX = 1024

/** One confirmation the settings page dismissed. Survives restarts in state.json. */
export interface IgnoredInteraction {
  /** Same session-local identity the tracker uses (`q:<callId>` or `a:<approvalId>`). */
  id: string
  kind: PendingKind
  sessionId: string
  detail: string
  /** When the ask was first observed (epoch ms), copied from the pending row. */
  startedAt: number
  /** When the user dismissed it (epoch ms). */
  ignoredAt: number
}

interface CipherBox {
  iv: string
  tag: string
  data: string
}

interface StateFile {
  version: 1
  sendkeyCipher?: CipherBox
  /** Settings-page overrides; everything here beats the bundle-patch Config. */
  enabled?: boolean
  thresholdMinutes?: number
  repeatMinutes?: number
  title?: string
  proxy?: string
  webUrl?: string
  /** The settings page explicitly chose "push without a link" ('' patch). */
  noLink?: boolean
  /** Confirmations the user dismissed; skipped when recovery re-arms watches. */
  ignored?: IgnoredInteraction[]
}

/** Rejected settings patch; `code` maps directly to the API error. */
class StoreError extends Error {
  constructor(
    readonly code: 'invalid-sendkey' | 'invalid-proxy' | 'invalid-minutes' | 'invalid-weburl' | 'invalid-title' | 'invalid-id' | 'ignored-full',
    message: string,
  ) {
    super(message)
    this.name = 'StoreError'
  }
}

/** One settings-page edit patch (undefined keeps, '' clears the field). */
interface StorePatch {
  sendkey?: string
  clearKey?: boolean
  enabled?: boolean
  thresholdMinutes?: number
  repeatMinutes?: number
  title?: string
  proxy?: string
  webUrl?: string
}

/** Effective runtime values: settings-store overrides merged over patch Config. */
export interface EffectiveSettings {
  enabled: boolean
  thresholdMinutes: number
  repeatMinutes: number
  title: string
  webUrl: string
  proxy: string
}

/** Best-effort Windows ACL tightening: current user only, inheritance removed. */
function tightenAcl(filePath: string): void {
  if (process.platform !== 'win32') return
  const user = process.env.USERNAME
  if (user === undefined) return
  try {
    spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', timeout: 5000 })
  } catch {
    // non-fatal
  }
}

function stateDirOf(config: Config): string {
  const configured = (config.stateDir ?? '').trim()
  if (configured !== '') return configured
  const home = process.env.DSH_HOME?.trim()
  return join(home !== undefined && home !== '' ? home : join(homedir(), '.dsh'), 'serverchan-watchdog')
}

function loadOrCreateKey(dir: string): Buffer {
  const path = join(dir, 'key.bin')
  try {
    const existing = readFileSync(path)
    if (existing.length === 32) {
      try { chmodSync(path, 0o600) } catch { /* non-fatal on win32 */ }
      tightenAcl(path)
      return existing
    }
  } catch {
    // not present — create below
  }
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32)
  try {
    writeFileSync(path, key, { flag: 'wx', mode: 0o600 })
    tightenAcl(path)
  } catch {
    // raced creation or permissions — fall back to reading whatever won
  }
  const created = readFileSync(path)
  return created.length === 32 ? created : key
}

function encrypt(secret: string, key: Buffer): CipherBox {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}

function decrypt(box: CipherBox, key: Buffer): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(box.data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    return ''
  }
}

function pendingIdOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id.length < 3 || id.length > PENDING_ID_MAX) return null
  if (!id.startsWith('q:') && !id.startsWith('a:')) return null
  if (/[\u0000-\u001f\u007f]/.test(id)) return null
  return id
}

function sessionIdOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id.length === 0 || id.length > SESSION_ID_MAX) return null
  if (/[\u0000-\u001f\u007f]/.test(id)) return null
  return id
}

function epochOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

/** Drop malformed dismissals. A `q:` id is a question or plan review; `a:` is an approval. */
function normalizeIgnored(value: unknown): IgnoredInteraction | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = pendingIdOf(record['id'])
  const sessionId = sessionIdOf(record['sessionId'])
  const kind = record['kind']
  const startedAt = epochOf(record['startedAt'])
  const ignoredAt = epochOf(record['ignoredAt'])
  if (id === null || sessionId === null || startedAt === null || ignoredAt === null) return null
  if (kind !== 'question' && kind !== 'plan-review' && kind !== 'approval') return null
  if (id.startsWith('a:') ? kind !== 'approval' : kind === 'approval') return null
  return {
    id,
    kind,
    sessionId,
    detail: truncate(typeof record['detail'] === 'string' ? record['detail'] : '', 500),
    startedAt,
    ignoredAt,
  }
}

/** Encrypted on-disk settings store (AES-256-GCM under per-machine key.bin). */
class SettingsStore {
  private readonly filePath: string
  private readonly key: Buffer

  /**
   * Session/id keys dismissed on the settings page. Loaded with the state file and then
   * kept in memory so a `tool/result` for an ordinary call does not re-read
   * disk. Production uses one store; the set is refreshed on every read/write.
   */
  private ignoredIds: Set<string> | null = null

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true })
    this.filePath = join(dir, 'state.json')
    this.key = loadOrCreateKey(dir)
  }

  /** Decrypted stored SendKey / push URL, or '' when none. */
  get sendkey(): string {
    const file = this.read()
    return file.sendkeyCipher === undefined ? '' : decrypt(file.sendkeyCipher, this.key)
  }

  get hasStoredKey(): boolean {
    return this.read().sendkeyCipher !== undefined
  }

  get thresholdMinutes(): number | undefined {
    return this.read().thresholdMinutes
  }

  get repeatMinutes(): number | undefined {
    return this.read().repeatMinutes
  }

  /** Stored master switch: undefined = never set on the page (bundle Config wins). */
  get enabled(): boolean | undefined {
    return this.read().enabled
  }

  /** Stored push title override ('' when none). */
  get title(): string {
    return this.read().title ?? ''
  }

  /** Stored proxy (sanitized, '' when none). */
  get proxy(): string {
    return this.read().proxy ?? ''
  }

  /** Stored web URL (sanitized, '' when none). */
  get webUrl(): string {
    return this.read().webUrl ?? ''
  }

  /** True when the settings page explicitly disabled the push link. */
  get noLink(): boolean {
    return this.read().noLink === true
  }

  /** Dismissals newest-first. Malformed file entries are already dropped. */
  ignored(): IgnoredInteraction[] {
    const items = this.read().ignored ?? []
    return [...items].sort((a, b) => b.ignoredAt - a.ignoredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /** Whether recovery and live events must not arm this session's id. */
  isIgnored(sessionId: string, id: string): boolean {
    if (this.ignoredIds === null) this.read()
    return this.ignoredIds?.has(interactionKey(sessionId, id)) === true
  }

  /**
   * Persist one dismissal, replacing any previous record for the same session/id.
   * A new pair is refused once {@link IGNORED_LIMIT} dismissals are already
   * stored; replacing an existing pair does not grow the list.
   * @throws {StoreError} when the id is rejected or the dismissal list is full.
   */
  ignore(entry: IgnoredInteraction): void {
    const normalized = normalizeIgnored(entry)
    if (normalized === null) throw new StoreError('invalid-id', '无法识别这项确认')
    const current = this.read().ignored ?? []
    const key = interactionKey(normalized.sessionId, normalized.id)
    if (!current.some(item => interactionKey(item.sessionId, item.id) === key) && current.length >= IGNORED_LIMIT) {
      throw new StoreError('ignored-full', `最多忽略 ${IGNORED_LIMIT} 项，请先恢复其中一项`)
    }
    this.mutateIgnored(items => [
      normalized,
      ...items.filter(item => interactionKey(item.sessionId, item.id) !== key),
    ])
  }

  /** Remove one dismissal and return it, or undefined when it was not stored. */
  restore(sessionId: string, id: string): IgnoredInteraction | undefined {
    const parsed = pendingIdOf(id)
    const session = sessionIdOf(sessionId)
    if (parsed === null || session === null) return undefined
    const key = interactionKey(session, parsed)
    const found = this.read().ignored?.find(item => interactionKey(item.sessionId, item.id) === key)
    if (found === undefined) return undefined
    this.mutateIgnored(items => items.filter(item => interactionKey(item.sessionId, item.id) !== key))
    return found
  }

  /** Drop one dismissal once its pair has closed. A miss does not touch disk. */
  forget(sessionId: string, id: string): void {
    if (!this.isIgnored(sessionId, id)) return
    const key = interactionKey(sessionId, id)
    this.mutateIgnored(items => {
      const next = items.filter(item => interactionKey(item.sessionId, item.id) !== key)
      return next.length === items.length ? null : next
    })
  }

  /**
   * Drop dismissals for one session that the log no longer shows as open.
   * Callers must skip this when the log read came back empty: that is also
   * what a failed snapshot looks like, and pruning then would resurrect the
   * reminder on the next successful boot.
   */
  retainOpen(sessionId: string, openIds: ReadonlySet<string>): void {
    if (this.ignoredIds === null) this.read()
    if (this.ignoredIds?.size === 0) return
    this.mutateIgnored(items => {
      const next = items.filter(item => item.sessionId !== sessionId || openIds.has(item.id))
      return next.length === items.length ? null : next
    })
  }

  private mutateIgnored(
    change: (items: readonly IgnoredInteraction[]) => IgnoredInteraction[] | null,
  ): void {
    const next = this.read()
    const updated = change(next.ignored ?? [])
    if (updated === null) return
    if (updated.length === 0) delete next.ignored
    else next.ignored = updated
    next.version = 1
    this.write(next)
  }

  /**
   * Apply one validated patch. Everything is validated before anything is
   * written, so a rejected field cannot leave a partially-applied store.
   * @param patch - settings-page edit; undefined keeps, '' clears.
   * @throws {StoreError} when any provided value is rejected.
   */
  update(patch: StorePatch): void {
    const next = this.read()
    if (patch.sendkey !== undefined && patch.sendkey.trim() !== '') {
      if (buildPushUrl(patch.sendkey) === null) {
        throw new StoreError('invalid-sendkey', 'SendKey/URL 不是合法的 ServerChan 凭据')
      }
      if (patch.clearKey !== true) next.sendkeyCipher = encrypt(patch.sendkey.trim(), this.key)
    }
    if (patch.clearKey === true) delete next.sendkeyCipher
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true
    if (patch.thresholdMinutes !== undefined) {
      const value = minutesValue(patch.thresholdMinutes, 1, 1440)
      if (value === null) throw new StoreError('invalid-minutes', '阈值必须为 1–1440 的整数分钟')
      next.thresholdMinutes = value
    }
    if (patch.repeatMinutes !== undefined) {
      const value = minutesValue(patch.repeatMinutes, 0, 1440)
      if (value === null) throw new StoreError('invalid-minutes', '重复间隔必须为 0–1440 的整数分钟')
      next.repeatMinutes = value
    }
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim()
      // '' restores the shipped default rather than storing an empty title,
      // which would push as an untitled notification.
      if (trimmed === '') delete next.title
      else if (trimmed.length > 32) throw new StoreError('invalid-title', '推送标题最多 32 个字符')
      else next.title = trimmed
    }
    if (patch.proxy !== undefined) {
      const trimmed = patch.proxy.trim()
      if (trimmed === '') {
        delete next.proxy
      } else {
        const normalized = proxyOf(trimmed)
        if (normalized === null) {
          throw new StoreError('invalid-proxy', '代理必须是 http(s):// 且不含用户名密码')
        }
        next.proxy = normalized
      }
    }
    if (patch.webUrl !== undefined) {
      const trimmed = patch.webUrl.trim()
      if (trimmed === '') {
        // '' on the page means "push without a link" — persisted, so it beats
        // the bundle Config instead of falling back to it.
        next.noLink = true
        delete next.webUrl
      } else {
        const normalized = webUrlOf(trimmed)
        if (normalized === null) {
          throw new StoreError('invalid-weburl', '打开链接必须是 http(s):// 或 dsh:// 地址')
        }
        next.webUrl = normalized
        delete next.noLink
      }
    }
    next.version = 1
    this.write(next)
  }

  /** BOM/whitespace-tolerant parse; malformed or invalid fields are dropped. */
  private read(): StateFile {
    let file: StateFile
    try {
      const raw = readFileSync(this.filePath).toString('utf8').replace(/^\uFEFF/, '').trim()
      if (raw === '') {
        file = { version: 1 }
      } else {
        const parsed = JSON.parse(raw) as Partial<StateFile>
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          file = { version: 1 }
        } else {
          file = { version: 1 }
          if (parsed.sendkeyCipher !== undefined && parsed.sendkeyCipher !== null) {
            file.sendkeyCipher = parsed.sendkeyCipher as CipherBox
          }
          const threshold = minutesValue(parsed.thresholdMinutes, 1, 1440)
          if (threshold !== null) file.thresholdMinutes = threshold
          const repeat = minutesValue(parsed.repeatMinutes, 0, 1440)
          if (repeat !== null) file.repeatMinutes = repeat
          if (typeof parsed.enabled === 'boolean') file.enabled = parsed.enabled
          if (typeof parsed.title === 'string' && parsed.title.trim() !== '' && parsed.title.length <= 32) {
            file.title = parsed.title.trim()
          }
          if (typeof parsed.proxy === 'string') {
            const normalized = proxyOf(parsed.proxy)
            if (normalized !== null) file.proxy = normalized
          }
          if (typeof parsed.webUrl === 'string') {
            const normalized = webUrlOf(parsed.webUrl)
            if (normalized !== null) file.webUrl = normalized
          }
          if (parsed.noLink === true) file.noLink = true
          if (Array.isArray(parsed.ignored)) {
            const byId = new Map<string, IgnoredInteraction>()
            for (const entry of parsed.ignored) {
              const normalized = normalizeIgnored(entry)
              if (normalized === null) continue
              const key = interactionKey(normalized.sessionId, normalized.id)
              const prev = byId.get(key)
              if (prev === undefined || normalized.ignoredAt >= prev.ignoredAt) byId.set(key, normalized)
            }
            // Keep every valid dismissal. Trimming here would drop a record
            // whose tracker is already stopped, and the next boot would remind.
            if (byId.size > 0) file.ignored = [...byId.values()]
          }
        }
      }
    } catch {
      file = { version: 1 }
    }
    this.ignoredIds = new Set((file.ignored ?? []).map(item => interactionKey(item.sessionId, item.id)))
    return file
  }

  private write(file: StateFile): void {
    const temp = `${this.filePath}.tmp-${process.pid}`
    writeFileSync(temp, JSON.stringify(file, null, 2), { mode: 0o600 })
    renameSync(temp, this.filePath)
    // The ciphertext is only as safe as the directory the key lives in:
    // tighten the same way key.bin is tightened.
    tightenAcl(this.filePath)
    this.ignoredIds = new Set((file.ignored ?? []).map(item => interactionKey(item.sessionId, item.id)))
  }
}

/** Merge settings-store overrides over the bundle-patch Config. */
function effectiveOf(config: Config, store: SettingsStore): EffectiveSettings {
  return {
    enabled: store.enabled ?? config.enabled ?? true,
    thresholdMinutes: store.thresholdMinutes ?? config.thresholdMinutes ?? 5,
    repeatMinutes: store.repeatMinutes ?? config.repeatMinutes ?? 0,
    title: store.title !== '' ? store.title : ((config.title ?? '').trim() || DEFAULT_TITLE),
    webUrl: store.noLink
      ? ''
      : store.webUrl !== '' ? store.webUrl : (config.webUrl ?? '').trim(),
    proxy: store.proxy !== '' ? store.proxy : (proxyOf(config.proxy ?? '') ?? ''),
  }
}

/** Safe response fields only; credentials and host filesystem paths stay private. */
function editableView(config: Config, store: SettingsStore): {
  enabled: boolean
  thresholdMinutes: number
  repeatMinutes: number
  title: string
  webUrl: string
  proxy: string
  credentialConfigured: boolean
  hasStoredKey: boolean
} {
  const eff = effectiveOf(config, store)
  return {
    enabled: eff.enabled,
    thresholdMinutes: eff.thresholdMinutes,
    repeatMinutes: eff.repeatMinutes,
    title: eff.title,
    webUrl: eff.webUrl,
    proxy: redactProxy(eff.proxy),
    credentialConfigured: resolveCredential(config, store) !== '',
    hasStoredKey: store.hasStoredKey,
  }
}

/** Normalize a user-configured proxy URL; http/https without userinfo, else ''. */
function proxyOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return null
  }
}

/**
 * Normalize the push jump link: http(s) keeps its existing treatment
 * (credentials stripped, no trailing slash); any `dsh://` URL collapses to
 * `dsh://open` because that exact URL is all the desktop client reacts to;
 * every other scheme (ftp:, javascript:, file:, …) is rejected.
 */
function webUrlOf(url: string): string | null {
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol === 'dsh:') return 'dsh://open'
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    parsed.username = ''
    parsed.password = ''
    return parsed.href.replace(/\/$/, '')
  } catch {
    return null
  }
}

function redactProxy(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = ''
      parsed.password = ''
      return parsed.href.replace(/\/$/, '')
    }
    return url
  } catch {
    return ''
  }
}

interface PushResult {
  ok: boolean
  message: string
  outcome: Exclude<FireOutcome, 'deferred'>
}

/**
 * POST one ServerChan message. Classic and SC3 endpoints take form-urlencoded
 * fields and report success as HTTP 200 + JSON code 0; Server酱 Max (/v1/send)
 * takes JSON, authenticates with a Bearer header and reports success as HTTP
 * 200 + pushid/message_id (it has no code field).
 */
async function sendPush(
  url: string,
  proxy: string,
  title: string,
  desp: string,
  fetchImpl: typeof undiciFetch = undiciFetch,
  credential = '',
): Promise<PushResult> {
  const bearer = /^scx-\d+-[A-Za-z0-9]{24}$/.test(credential) ? credential : ''
  const form = new URLSearchParams()
  form.set('title', title)
  form.set('desp', desp)
  const body = bearer === '' ? form.toString() : JSON.stringify({ title, desp })
  const headers = bearer === ''
    ? { 'content-type': 'application/x-www-form-urlencoded' }
    : { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }
  let dispatcher: ProxyAgent | undefined
  try {
    dispatcher = proxy !== '' ? new ProxyAgent(proxy) : undefined
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
      ...(dispatcher === undefined ? {} : { dispatcher }),
    })
    const text = await response.text()
    if (response.status !== 200) {
      const outcome = response.status >= 500 && response.status <= 599 ? 'retryable-failure' : 'terminal-failure'
      return { ok: false, message: `HTTP ${response.status}`, outcome }
    }
    let parsed: { code?: unknown; pushid?: unknown; message_id?: unknown }
    try {
      const value: unknown = JSON.parse(text)
      // `null` and other non-objects parse successfully but would throw on the
      // property reads below, which the outer handler would report as a
      // retryable network failure; a malformed body is terminal instead.
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('not an object')
      parsed = value as typeof parsed
    } catch {
      return { ok: false, message: 'unexpected response body', outcome: 'terminal-failure' }
    }
    // Max reports the accepted message ID as a decimal string.
    if (bearer !== '') {
      const hasMessageId = [parsed.pushid, parsed.message_id]
        .some(id => typeof id === 'string' && /^\d+$/.test(id))
      return hasMessageId
        ? { ok: true, message: 'pushed', outcome: 'delivered' }
        : { ok: false, message: 'server code indicates failure', outcome: 'terminal-failure' }
    }
    if (parsed.code !== 0) return { ok: false, message: 'server code indicates failure', outcome: 'terminal-failure' }
    return { ok: true, message: 'pushed', outcome: 'delivered' }
  } catch (error) {
    // Never echo raw error text: undici/node may include the request URL
    // (and thus the SendKey) in the message, so responses and logs stay
    // class-only.
    const detail = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
      ? 'timeout'
      : 'network-failed'
    return { ok: false, message: detail, outcome: 'retryable-failure' }
  } finally {
    if (dispatcher !== undefined) void dispatcher.close()
  }
}

function resolveCredential(config: Config, store: SettingsStore): string {
  const fromFile = store.sendkey
  if (fromFile !== '') return fromFile
  return (process.env.DSH_SERVERCHAN_SENDKEY ?? '').trim()
}

function pushTitle(eff: EffectiveSettings, pending: PendingInteraction): string {
  const base = truncate(eff.title, TITLE_BASE_MAX)
  return pending.pushes > 1 ? truncate(`${base}（第 ${pending.pushes} 次）`, TITLE_MAX) : base
}

export function pushDesp(pending: PendingInteraction, config: Config, eff: EffectiveSettings): string {
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - pending.startedAt) / 60_000))
  const lines = [
    `**类型**：${KIND_LABELS[pending.kind]}`,
    `**会话**：\`${pending.sessionId}\``,
    `**内容**：${truncate(pending.detail, 300)}`,
    `**已等待**：${elapsedMinutes} 分钟（阈值 ${eff.thresholdMinutes} 分钟）`,
    `**状态**：${pending.pushes > 1 ? `已提醒 ${pending.pushes} 次，仍未处理` : '超过阈值未处理'}`,
  ]
  if (eff.webUrl !== '') {
    // The desktop client only reacts to dsh://open (raises its window), so the
    // label says which Harness surface the click lands on.
    const label = /^dsh:/i.test(eff.webUrl) ? '打开 Harness 桌面端' : '打开 Harness (Web)'
    lines.push('', `👉 [${label}](${eff.webUrl})`)
  }
  return lines.join('\n')
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) return false
  // Normalize IPv4-mapped IPv6 spellings (::ffff:127.0.0.1, ::FFFF:…) to the
  // bare address before comparing.
  const normalized = address.toLowerCase().replace(/^::ffff:/, '')
  return normalized === '127.0.0.1' || normalized === '::1'
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function requestHost(req: IncomingMessage): string | null {
  const raw = req.headers.host
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = new URL(`http://${raw}`)
    const hostname = parsed.hostname.toLowerCase()
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]') return null
    return parsed.host.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Minimal view of the host's caller PeerScope: only the principal kind is
 * read, so the plugin stays compatible with hosts that pass no Peer at all.
 */
interface WatchdogPeer {
  readonly principal?: { readonly kind?: unknown } | null
}

/**
 * Require the host owner when the host supplies a caller Peer. Older hosts
 * call the route handler with two arguments; `peer === undefined` stays
 * allowed so those hosts and existing direct route calls keep working.
 * Non-owner principals receive a structured 403 without any settings data.
 */
function guardOwner(peer: unknown, res: ServerResponse): boolean {
  if (peer === undefined) return true
  if (peer !== null && typeof peer === 'object' && !Array.isArray(peer)) {
    const principal = (peer as WatchdogPeer).principal
    if (
      principal !== null
      && typeof principal === 'object'
      && !Array.isArray(principal)
      && principal.kind === 'owner'
    ) {
      return true
    }
  }
  sendJson(res, 403, { ok: false, error: 'forbidden', message: 'owner access required' })
  return false
}

function guardLoopback(req: IncomingMessage, res: ServerResponse): boolean {
  if (!isLoopback(req.socket.remoteAddress) || requestHost(req) === null) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  return true
}

/** Loopback + JSON body + same-origin (Origin must match Host when present; absent Origin is allowed for CLI tooling). */
function guardWrite(req: IncomingMessage, res: ServerResponse): boolean {
  if (!guardLoopback(req, res)) return false
  const host = requestHost(req)
  if (host === null) return false
  const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim() ?? ''
  if (contentType !== 'application/json') {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return false
  }
  const origin = req.headers.origin ?? ''
  if (origin !== '') {
    let originHost: string
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol')
      const hostname = parsed.hostname.toLowerCase()
      if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]') throw new Error('bad host')
      originHost = parsed.host.toLowerCase()
    } catch {
      sendJson(res, 403, { ok: false, error: 'forbidden-origin' })
      return false
    }
    // Same-origin: Origin host:port must equal the request's Host header, so a
    // local page on another port cannot drive this loopback RPC.
    if (originHost !== host) {
      sendJson(res, 403, { ok: false, error: 'forbidden-origin' })
      return false
    }
  }
  return true
}

/**
 * DSH 0.3.0-rc.4 requires an explicit `auth` declaration on registered web
 * routes. The local host-webserver typings predate that field, so keep the
 * requirement on a named route type and let the structural subtype satisfy
 * `web.register` without widening the shared host dependency.
 */
type WatchdogWebRoute = Omit<Parameters<Context['webServer']['register']>[0], 'handler'> & {
  auth: 'required'
  /** DSH 0.4 passes the caller's PeerScope as an optional third argument. */
  handler: (req: IncomingMessage, res: ServerResponse, peer?: WatchdogPeer) => void | Promise<void>
}

function registerWatchdogRoute(
  web: Pick<Context['webServer'], 'register'>,
  route: Omit<WatchdogWebRoute, 'auth'>,
): () => void {
  const authenticated: WatchdogWebRoute = { ...route, auth: 'required' }
  return web.register(authenticated)
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.length
    if (size > maxBytes) throw new Error('body too large')
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

export function apply(ctx: Context, config: Config): void {
  const log = ctx.logger('serverchan-watchdog')
  const store = new SettingsStore(stateDirOf(config))

  // Live effective settings: the settings page edits the store, so threshold /
  // repeat / proxy are re-read per event instead of frozen at boot.
  const settings = (): EffectiveSettings => effectiveOf(config, store)

  const pushNow = async (credential: string, title: string, desp: string): Promise<PushResult> => {
    const url = buildPushUrl(credential)
    if (url === null) return { ok: false, message: 'SendKey/URL 无效或未配置', outcome: 'terminal-failure' }
    return sendPush(url, settings().proxy, title, desp, undiciFetch, credential)
  }

  const tracker = new PendingTracker({
    thresholdMs: () => settings().thresholdMinutes * 60_000,
    repeatMs: () => settings().repeatMinutes * 60_000,
    onFire: async (pending) => {
      // Re-check right before publishing: a stop() that landed while a
      // previous push (or the threshold tick) was in flight must not send a
      // stale notice. A dismissal persisted just before this tick is the same
      // kind of gap — `stop()` normally removes the entry first.
      if (!tracker.has(pending.sessionId, pending.id) || store.isIgnored(pending.sessionId, pending.id)) return 'terminal-failure'
      // The master switch is read here, not at wiring time, so toggling it on
      // the settings page takes effect without a restart. Tracked entries stay
      // pending (visible on the page) and are pushed once it is back on, which
      // is why the reminder defers instead of dropping.
      if (!settings().enabled) return 'deferred'
      const credential = resolveCredential(config, store)
      if (credential === '') {
        log.warn(`pending ${pending.id} not pushed: no ServerChan credential configured`)
        return 'deferred' // no network call; the key may be configured in the meantime
      }
      const eff = settings()
      const result = await pushNow(credential, pushTitle(eff, pending), pushDesp(pending, config, eff))
      if (result.ok) {
        log.info(`pushed ${pending.kind} reminder (${pending.id}, push #${pending.pushes})`)
      } else {
        log.warn(`push failed for ${pending.id}: ${result.message}`)
      }
      return result.outcome
    },
  })

  // Per-session FIFO of open question/plan-review callIds, for the rare
  // fallback where a tool/result carries no call identity on its source.
  const questionQueues = new Map<string, string[]>()
  /** Sessions currently attached. A restore for one that has gone must not push. */
  const liveSessions = new Set<string>()
  /**
   * Per-session callIds whose timed `tool/result` acknowledged that the prompt
   * is still waiting. They stay tracked outside the anonymous-result FIFO until
   * a named result or `user-question-reply` closes them.
   */
  const continuedQuestions = new Map<string, Set<string>>()

  const markContinued = (sessionId: string, callId: string): void => {
    let ids = continuedQuestions.get(sessionId)
    if (ids === undefined) {
      ids = new Set<string>()
      continuedQuestions.set(sessionId, ids)
    }
    ids.add(callId)
  }

  const clearContinued = (sessionId: string, callId: string): void => {
    const ids = continuedQuestions.get(sessionId)
    if (ids === undefined) return
    ids.delete(callId)
    if (ids.size === 0) continuedQuestions.delete(sessionId)
  }

  const isContinued = (sessionId: string, callId: string): boolean =>
    continuedQuestions.get(sessionId)?.has(callId) === true

  /** Whether the latest `request/header` for a session advertised the timed ask schema. */
  const sessionTimedAskSchema = new Map<string, boolean>()
  /**
   * Per-session ordinary `ask_user_question` callIds opened under the timed
   * schema. A `TOOL_OUTCOME_UNKNOWN` crash-repair result only keeps these open;
   * legacy, plan-review, and untracked calls close normally.
   */
  const timedAskCalls = new Map<string, Set<string>>()

  const markTimedAsk = (sessionId: string, callId: string): void => {
    let ids = timedAskCalls.get(sessionId)
    if (ids === undefined) {
      ids = new Set<string>()
      timedAskCalls.set(sessionId, ids)
    }
    ids.add(callId)
  }

  const clearTimedAsk = (sessionId: string, callId: string): void => {
    const ids = timedAskCalls.get(sessionId)
    if (ids === undefined) return
    ids.delete(callId)
    if (ids.size === 0) timedAskCalls.delete(sessionId)
  }

  const isTimedAsk = (sessionId: string, callId: string): boolean =>
    timedAskCalls.get(sessionId)?.has(callId) === true

  ctx.effect(() => () => {
    tracker.dispose()
    questionQueues.clear()
    liveSessions.clear()
    continuedQuestions.clear()
    sessionTimedAskSchema.clear()
    timedAskCalls.clear()
  }, 'serverchan-watchdog: teardown')

  /**
   * One FIFO slot per call. Ignored questions stay here as placeholders:
   * a later `tool/result` with no callId must consume that call and forget
   * the dismissal, not the next live question. Deduped so a replay or a
   * second recovery pass cannot stack placeholders.
   */
  const enqueueQuestion = (sessionId: string, callId: string): void => {
    const queue = questionQueues.get(sessionId)
    if (queue === undefined) questionQueues.set(sessionId, [callId])
    else if (!queue.includes(callId)) queue.push(callId)
  }

  /** Remove every queued slot for one call, dropping the session entry when empty. */
  const removeQueued = (sessionId: string, callId: string): void => {
    const queue = questionQueues.get(sessionId)
    if (queue === undefined) return
    const kept = queue.filter(entry => entry !== callId)
    if (kept.length === 0) questionQueues.delete(sessionId)
    else if (kept.length !== queue.length) questionQueues.set(sessionId, kept)
  }

  const isQueued = (sessionId: string, callId: string): boolean =>
    questionQueues.get(sessionId)?.includes(callId) === true

  /**
   * Collapse duplicate slots for one ignored call down to its first position.
   * The placeholder has to stay in order; extra copies would swallow later
   * anonymous results that belong to questions still being watched.
   */
  const collapsePlaceholder = (sessionId: string, callId: string): void => {
    const queue = questionQueues.get(sessionId)
    if (queue === undefined) return
    let seen = false
    const next: string[] = []
    for (const entry of queue) {
      if (entry === callId) {
        if (seen) continue
        seen = true
      }
      next.push(entry)
    }
    if (next.length === queue.length) return
    if (next.length === 0) questionQueues.delete(sessionId)
    else questionQueues.set(sessionId, next)
  }

  /**
   * Put a restored question back at the head only when its placeholder is
   * already gone. A placeholder left by ignore keeps the original order.
   */
  const restoreQueued = (sessionId: string, callId: string): void => {
    const queue = questionQueues.get(sessionId)
    if (queue === undefined) questionQueues.set(sessionId, [callId])
    else if (!queue.includes(callId)) queue.unshift(callId)
  }

  const armRecovered = (sessionId: string, seed: PendingSeed): void => {
    // The log pair is still open — including asks that predate this plugin and
    // the crash window where the human answered before the result was written.
    // A dismissal must not re-arm the reminder. Question-shaped dismissals
    // still occupy their FIFO slot so an anonymous result can clear them,
    // unless the question was already acknowledged by a timed pending result:
    // such a question stays outside the anonymous-result FIFO.
    if (seed.continued === true) markContinued(sessionId, seed.id.slice(2))
    if (!store.isIgnored(seed.sessionId, seed.id)) {
      tracker.start({
        id: seed.id,
        kind: seed.kind,
        sessionId: seed.sessionId,
        detail: seed.detail,
        startedAt: seed.startedAt,
      })
    }
    if ((seed.kind === 'question' || seed.kind === 'plan-review') && seed.continued !== true) {
      enqueueQuestion(sessionId, seed.id.slice(2))
    }
  }

  /** Extract a usable session id without coercing arbitrary values or letting a throwing getter escape. */
  const safeSessionId = (session: unknown): string | null => {
    try {
      const raw = (session as { id?: unknown } | null | undefined)?.id
      if (typeof raw === 'string' && raw !== '') return raw
    } catch {
      // Fall through to the null sentinel; logs use the safe 'unknown' label.
    }
    return null
  }

  /**
   * Re-arm watches from a session's durable log. Needed because constructor
   * seeds (resume / process restart) never emit `session/event`, and because
   * DSH 0.1.2 removed `session.events` in favor of `snapshotEvents()`.
   */
  const recoverSession = (session: unknown): void => {
    let sessionId = 'unknown'
    try {
      const safeId = safeSessionId(session)
      if (safeId === null) {
        log.warn('recovery skipped for session unknown')
        return
      }
      sessionId = safeId
      const events: readonly SessionEventView[] = readSessionLog(session)
      const recovered = recoverSessionState(events, sessionId)
      if (events.length > 0) sessionTimedAskSchema.set(sessionId, recovered.timedAskSchema)
      for (const callId of recovered.timedAskCallIds) markTimedAsk(sessionId, callId)
      const seeds: PendingSeed[] = recovered.seeds
      // An empty log is also what a thrown snapshot becomes. Pruning dismissals
      // on that read would bring the reminder back at the next successful boot.
      // `seeds` already folds callId-less results in FIFO order, so a dismissal
      // those results consumed is absent here and retainOpen drops it instead
      // of leaving a tombstone that would swallow the next anonymous result.
      if (events.length > 0) store.retainOpen(sessionId, new Set(seeds.map(seed => seed.id)))
      for (const seed of seeds) armRecovered(sessionId, seed)
    } catch {
      // A `session/created` listener that throws vetoes and rolls back the
      // whole session in DSH 0.3.0-rc.4. Recovery is best-effort: log only the
      // session id and skip this session rather than blocking the host.
      log.warn(`recovery skipped for session ${sessionId}`)
    }
  }

  const watchQuestion = (sessionId: string, callId: string, seed: Parameters<PendingTracker['start']>[0]): void => {
    // A replay of the same callId is the same ask. A second queue slot would
    // survive the result that closes the first and then swallow the next one.
    // A continued question stays outside the anonymous-result FIFO, so its
    // replay must not enqueue it again (whether or not it was dismissed).
    if (!isContinued(sessionId, callId)) enqueueQuestion(sessionId, callId)
    if (store.isIgnored(sessionId, seed.id)) return
    // start() is idempotent: a replay keeps the original timer and startedAt.
    tracker.start(seed)
  }

  // A session that vanishes (hard dispose) must not be pushed to forever:
  // clear its pending entries and queue. Dismissals stay on disk — a shutdown
  // that disposes every session must not wipe them, or the next boot reminds.
  ctx.on('session/disposed', (session) => {
    liveSessions.delete(session.id)
    tracker.stopWhere(pending => pending.sessionId === session.id)
    questionQueues.delete(session.id)
    continuedQuestions.delete(session.id)
    sessionTimedAskSchema.delete(session.id)
    timedAskCalls.delete(session.id)
  })

  const boot = settings()
  if (boot.thresholdMinutes > 0) {
    // Subscribe before folding list(): a session that attaches between the
    // two would otherwise be missed. Constructor seeds do not emit
    // session/event, so this is the only way to watch an ask that was
    // already pending when dsh web (or this plugin) came up.
    //
    // The master switch deliberately does not gate this wiring: entries are
    // always tracked, and `enabled` is re-read per fire. Skipping the wiring
    // while off would make turning the switch on need a restart.
    ctx.on('session/created', session => {
      let sessionId = 'unknown'
      try {
        const safeId = safeSessionId(session)
        if (safeId === null) {
          log.warn('session setup skipped for session unknown')
          return
        }
        sessionId = safeId
        liveSessions.add(sessionId)
        recoverSession(session)
      } catch {
        // Never let listener failures veto creation of the user's session.
        log.warn(`session setup skipped for session ${sessionId}`)
      }
    })
    const sessions = ctx.get('sessions')
    if (sessions !== undefined) {
      for (const session of sessions.list()) {
        let sessionId = 'unknown'
        try {
          const safeId = safeSessionId(session)
          if (safeId === null) {
            log.warn('recovery skipped for session unknown')
            continue
          }
          sessionId = safeId
          liveSessions.add(sessionId)
          recoverSession(session)
        } catch {
          log.warn(`recovery skipped for session ${sessionId}`)
        }
      }
    }

    ctx.on('session/event', (session, event) => {
      if (event.type === 'request/header') {
        sessionTimedAskSchema.set(session.id, isTimedAskHeaderEvent(event.data as unknown as Record<string, unknown>))
        return
      }
      if (event.type === 'tool/call') {
        const callId = event.data.callId
        if (event.data.name === 'ask_user_question') {
          const described = describeQuestionCall(event.data.arguments)
          const id = `q:${callId}`
          const alreadyTracked = tracker.has(session.id, id)
            || store.isIgnored(session.id, id)
            || isContinued(session.id, callId)
            || isQueued(session.id, callId)
          if (
            !alreadyTracked
            && sessionTimedAskSchema.get(session.id) === true
            && described !== null
            && described.kind === 'question'
            && hasValidTimedQuestions(event.data.arguments)
          ) {
            markTimedAsk(session.id, callId)
          }
          watchQuestion(session.id, callId, {
            id,
            kind: described?.kind ?? 'question',
            sessionId: session.id,
            // A payload we cannot parse still has to be watched, or a pending
            // ask would silently go unreminded.
            detail: described?.detail ?? '问答（请打开界面查看）',
          })
          return
        }
        if (event.data.name === 'exit_plan_mode') {
          // Plan review: the tool asks `ctx.userQuestions` directly; the only
          // session-log signal is this tool's call/result pair.
          watchQuestion(session.id, callId, {
            id: `q:${callId}`,
            kind: 'plan-review',
            sessionId: session.id,
            detail: describeExitPlanCall(event.data.arguments),
          })
          return
        }
        return
      }
      if (event.type === 'tool/result') {
        const data = event.data as Record<string, unknown>
        if (isTimedPendingToolResult(data)) {
          // DSH 0.3 timed mode writes a non-error result when the timeout is
          // reached; the question is still waiting for a user reply. Keep
          // tracking (and its timer, pushes, and dismissal), but mark it
          // continued and drop its callId from the anonymous-result FIFO so
          // another tool's result cannot close this still-open question.
          const pendingCallId = timedPendingCallId(data)
          if (pendingCallId !== undefined) {
            markContinued(session.id, pendingCallId)
            removeQueued(session.id, pendingCallId)
          }
          return
        }
        const callId = toolResultCallId(data)
        if (
          callId !== undefined
          && isOutcomeUnknownRepairToolResult(data)
          && isTimedAsk(session.id, callId)
        ) {
          // DSH 0.3.0-rc.4 crash repair closes an unclosed timed ask as
          // TOOL_OUTCOME_UNKNOWN, but the host still waits for the user's
          // answer. Keep tracking, timer, and dismissal; detach from the
          // anonymous-result FIFO just like a timed pending acknowledgement.
          markContinued(session.id, callId)
          removeQueued(session.id, callId)
          return
        }
        if (callId !== undefined) {
          const id = `q:${callId}`
          clearTimedAsk(session.id, callId)
          clearContinued(session.id, callId)
          tracker.stop(session.id, id)
          store.forget(session.id, id)
          removeQueued(session.id, callId)
          return
        }
        // Fallback: no call identity on the result; assume FIFO completion order.
        // An ignored call remains in the queue as a placeholder, so this shift
        // forgets that dismissal. stop() is a no-op when the call is not tracked,
        // and the next live question keeps its timer. Every replayed copy of
        // the consumed call goes with it.
        const queue = questionQueues.get(session.id)
        const head = queue?.shift()
        if (head !== undefined && queue !== undefined) {
          const id = `q:${head}`
          clearTimedAsk(session.id, head)
          clearContinued(session.id, head)
          tracker.stop(session.id, id)
          store.forget(session.id, id)
          const kept = queue.filter(entry => entry !== head)
          if (kept.length === 0) questionQueues.delete(session.id)
          else questionQueues.set(session.id, kept)
        }
        return
      }
      if (event.type === 'user/message') {
        const replyCallId = userQuestionReplyCallId(event.data as unknown as Record<string, unknown>)
        if (replyCallId !== undefined) {
          const id = `q:${replyCallId}`
          clearTimedAsk(session.id, replyCallId)
          clearContinued(session.id, replyCallId)
          tracker.stop(session.id, id)
          store.forget(session.id, id)
          removeQueued(session.id, replyCallId)
        }
        return
      }
      if (event.type === 'approval/asked') {
        const id = `a:${event.data.id}`
        if (store.isIgnored(session.id, id)) return
        tracker.start({
          id,
          kind: 'approval',
          sessionId: session.id,
          detail: event.data.reason ?? `工具 ${event.data.toolName} 请求审批`,
        })
        return
      }
      if (event.type === 'approval/decided') {
        const id = `a:${event.data.id}`
        tracker.stop(session.id, id)
        store.forget(session.id, id)
      }
    })
  }

  const snapshot = (): {
    ok: true
    pending: PendingInteraction[]
    ignored: IgnoredInteraction[]
  } & ReturnType<typeof editableView> => ({
    ok: true,
    ...editableView(config, store),
    pending: tracker.list(),
    ignored: store.ignored(),
  })

  // The webserver row belongs to another bundle layer and may activate after
  // this row: ctx.inject waits for it (the subagent-library pattern) instead
  // of touching ctx.webServer as a property, which throws on an undeclared
  // service before the webserver exists.
  ctx.inject(['webServer'], (wctx: Context) => {
    const web = wctx.webServer

    wctx.effect(() => registerWatchdogRoute(web, {
      kind: 'exact',
      path: '/serverchan-watchdog/status',
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: WatchdogPeer) => {
        if (!guardOwner(peer, res)) return
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (!guardLoopback(req, res)) return
        sendJson(res, 200, snapshot())
      },
    }), 'serverchan-watchdog: status route')

    wctx.effect(() => registerWatchdogRoute(web, {
      kind: 'exact',
      path: '/serverchan-watchdog/config',
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: WatchdogPeer) => {
        if (!guardOwner(peer, res)) return
        if (req.method === 'GET') {
          if (!guardLoopback(req, res)) return
          sendJson(res, 200, { ok: true, ...editableView(config, store) })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (!guardWrite(req, res)) return
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          sendJson(res, 400, { ok: false, error: 'body-too-large' })
          return
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid-json' })
          return
        }
        const record = body as Record<string, unknown>
        const patch: StorePatch = {}
        if (record['clearKey'] === true) patch.clearKey = true
        if (typeof record['sendkey'] === 'string') patch.sendkey = record['sendkey']
        if (typeof record['thresholdMinutes'] === 'number') patch.thresholdMinutes = record['thresholdMinutes']
        if (typeof record['repeatMinutes'] === 'number') patch.repeatMinutes = record['repeatMinutes']
        if (typeof record['enabled'] === 'boolean') patch.enabled = record['enabled']
        if (typeof record['title'] === 'string') patch.title = record['title']
        if (typeof record['proxy'] === 'string') patch.proxy = record['proxy']
        if (typeof record['webUrl'] === 'string') patch.webUrl = record['webUrl']
        if (Object.keys(patch).length === 0) {
          sendJson(res, 400, { ok: false, error: 'nothing-to-save' })
          return
        }
        try {
          store.update(patch)
        } catch (error) {
          if (error instanceof StoreError) {
            sendJson(res, 400, { ok: false, error: error.code, message: error.message })
          } else {
            log.warn('config save failed')
            sendJson(res, 500, { ok: false, error: 'save-failed' })
          }
          return
        }
        log.info('settings saved')
        sendJson(res, 200, { ok: true, ...editableView(config, store) })
      },
    }), 'serverchan-watchdog: config route')

    wctx.effect(() => registerWatchdogRoute(web, {
      kind: 'exact',
      path: '/serverchan-watchdog/test',
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: WatchdogPeer) => {
        if (!guardOwner(peer, res)) return
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (!guardWrite(req, res)) return
        const result = await pushNow(
          resolveCredential(config, store),
          'DSH ServerChan 配置测试',
          '这条消息说明推送配置可用。',
        )
        sendJson(res, 200, { ok: result.ok, message: result.message })
      },
    }), 'serverchan-watchdog: test route')

    wctx.effect(() => registerWatchdogRoute(web, {
      kind: 'exact',
      path: '/serverchan-watchdog/ignore',
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: WatchdogPeer) => {
        if (!guardOwner(peer, res)) return
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        if (!guardWrite(req, res)) return
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          sendJson(res, 400, { ok: false, error: 'body-too-large' })
          return
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid-json' })
          return
        }
        const record = body as Record<string, unknown>
        const id = pendingIdOf(record['id'])
        const sessionId = sessionIdOf(record['sessionId'])
        if (id === null || sessionId === null) {
          sendJson(res, 400, { ok: false, error: 'invalid-id' })
          return
        }
        if (record['restore'] === true) {
          const restored = store.restore(sessionId, id)
          if (restored === undefined) {
            sendJson(res, 404, { ok: false, error: 'not-ignored' })
            return
          }
          // Only a session that is still attached can be watched again. Starting
          // a timer for one that was disposed would push about an interaction
          // the host has already dropped.
          if (liveSessions.has(restored.sessionId)) {
            tracker.start({
              id: restored.id,
              kind: restored.kind,
              sessionId: restored.sessionId,
              detail: restored.detail,
              startedAt: restored.startedAt,
            })
            if (restored.kind !== 'approval' && !isContinued(restored.sessionId, restored.id.slice(2))) {
              restoreQueued(restored.sessionId, restored.id.slice(2))
            }
          }
          log.info(`restored ignored confirmation ${restored.id}`)
          sendJson(res, 200, snapshot())
          return
        }
        const current = tracker.list().find(item => item.sessionId === sessionId && item.id === id)
        if (current === undefined) {
          sendJson(res, 404, { ok: false, error: 'not-pending' })
          return
        }
        try {
          store.ignore({
            id: current.id,
            kind: current.kind,
            sessionId: current.sessionId,
            detail: current.detail,
            startedAt: current.startedAt,
            ignoredAt: Date.now(),
          })
        } catch (error) {
          if (error instanceof StoreError) {
            sendJson(res, 400, { ok: false, error: error.code, message: error.message })
          } else {
            log.warn('ignore save failed')
            sendJson(res, 500, { ok: false, error: 'save-failed' })
          }
          return
        }
        // Persist first: a crash between the write and stop() still comes back
        // dismissed. stop() cancels the in-memory timer for this process.
        // The FIFO slot stays, collapsed to one placeholder, so an anonymous
        // result for this call cannot be charged to the next open question.
        tracker.stop(current.sessionId, current.id)
        if (current.kind !== 'approval') collapsePlaceholder(current.sessionId, current.id.slice(2))
        log.info(`ignored confirmation ${current.id}`)
        sendJson(res, 200, snapshot())
      },
    }), 'serverchan-watchdog: ignore route')
  })
}

// Test surface: the store, guards, and the pusher are unit-tested directly.
export { StoreError, SettingsStore, guardLoopback, guardWrite, guardOwner, sendPush }
export type { StorePatch, PushResult, WatchdogPeer }
