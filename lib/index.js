import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import s from "@deepseek-ai/schemastery";
import { ProxyAgent, fetch } from "undici";

//#region src/core.ts
/** Unambiguous internal key for an interaction id within its session. */
function interactionKey(sessionId, id) {
	return JSON.stringify([sessionId, id]);
}
/**
* Tracks pending human interactions with threshold/repeat timers.
* `stop()` cancels one session's interaction; a fire settling after it is a no-op.
*/
var PendingTracker = class {
	entries = /* @__PURE__ */ new Map();
	now;
	after;
	cancel;
	thresholdMs;
	repeatMs;
	retryMs;
	onFire;
	constructor(options) {
		this.now = options.now ?? (() => Date.now());
		this.after = options.after ?? ((ms, fn) => setTimeout(fn, ms));
		this.cancel = options.cancel ?? ((handle) => clearTimeout(handle));
		const threshold = options.thresholdMs;
		const repeat = options.repeatMs;
		const retry = options.retryMs ?? (() => 5 * 6e4);
		this.thresholdMs = typeof threshold === "function" ? threshold : () => threshold;
		this.repeatMs = typeof repeat === "function" ? repeat : () => repeat;
		this.retryMs = typeof retry === "function" ? retry : () => retry;
		this.onFire = options.onFire;
	}
	/** Number of interactions currently watched. */
	get size() {
		return this.entries.size;
	}
	/**
	* Begin watching one interaction. A repeat start for the same session/id is a no-op.
	* @param entry - identity, kind, session, and display text; startedAt/pushes are filled here.
	*/
	start(entry) {
		const key = interactionKey(entry.sessionId, entry.id);
		if (this.entries.has(key)) return;
		const now = this.now();
		const startedAt = entry.startedAt ?? now;
		const pending = {
			...entry,
			detail: truncate(entry.detail, 500),
			startedAt,
			pushes: 0
		};
		const elapsed = Math.max(0, now - startedAt);
		const delay = Math.max(0, this.thresholdMs() - elapsed);
		const timer = this.after(delay, () => {
			this.fire(pending);
		});
		this.entries.set(key, {
			pending,
			timer,
			repeat: void 0,
			retries: 0
		});
	}
	/**
	* Stop watching one interaction and cancel any scheduled repeat.
	* @param sessionId - the session passed to {@link start}.
	* @param id - the exact identity passed to {@link start} in that session.
	*/
	stop(sessionId, id) {
		const key = interactionKey(sessionId, id);
		const entry = this.entries.get(key);
		if (entry === void 0) return;
		this.cancel(entry.timer);
		if (entry.repeat !== void 0) this.cancel(entry.repeat);
		this.entries.delete(key);
	}
	/**
	* Whether one interaction is still being watched. A fire callback should
	* re-check this right before publishing, so a `stop()` that lands while the
	* callback awaits (e.g. an HTTP push in flight) cannot send a stale notice.
	* @param sessionId - the session passed to {@link start}.
	* @param id - the identity passed to {@link start} in that session.
	*/
	has(sessionId, id) {
		return this.entries.has(interactionKey(sessionId, id));
	}
	/** Snapshot of the active interactions. */
	list() {
		return [...this.entries.values()].map((entry) => ({ ...entry.pending }));
	}
	/**
	* Stop every interaction matching a predicate (e.g. all of one session).
	* @param match - predicate over the pending entry.
	*/
	stopWhere(match) {
		for (const { pending } of [...this.entries.values()]) if (match(pending)) this.stop(pending.sessionId, pending.id);
	}
	/** Stop every watched interaction (plugin teardown). */
	dispose() {
		this.stopWhere(() => true);
	}
	async fire(pending) {
		const key = interactionKey(pending.sessionId, pending.id);
		const entry = this.entries.get(key);
		if (entry === void 0) return;
		entry.repeat = void 0;
		let outcome = "delivered";
		try {
			const attempt = {
				...pending,
				pushes: pending.pushes + 1
			};
			const result = await this.onFire(attempt);
			if (result === false) outcome = "retryable-failure";
			else if (result === true || result === void 0) outcome = "delivered";
			else outcome = typeof result === "string" ? result : "delivered";
		} catch {
			outcome = "retryable-failure";
		}
		if (this.entries.get(key) !== entry) return;
		if (outcome === "delivered") {
			pending.pushes += 1;
			entry.retries = 0;
			if (this.repeatMs() > 0) entry.repeat = this.after(this.repeatMs(), () => {
				this.fire(pending);
			});
			return;
		}
		if (outcome === "deferred") {
			if (this.retryMs() > 0) entry.repeat = this.after(this.retryMs(), () => {
				this.fire(pending);
			});
			return;
		}
		if (outcome === "retryable-failure") {
			if (entry.retries < 2 && this.retryMs() > 0) {
				entry.retries += 1;
				entry.repeat = this.after(this.retryMs(), () => {
					this.fire(pending);
				});
			} else this.entries.delete(key);
			return;
		}
		this.entries.delete(key);
	}
};
/**
* Validate one settings-page minute value as an integer within range.
* @param value - raw value from a settings patch.
* @param min - inclusive minimum.
* @param max - inclusive maximum.
* @returns the integer, or null when out of range / not a finite integer.
*/
function minutesValue(value, min, max) {
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return null;
	if (value < min || value > max) return null;
	return value;
}
/**
* Resolve a ServerChan delivery URL from a credential that is either a full
* https push URL (ServerChan's own hosts only), a Server酱 Max SendKey
* ("scx-<uid>-<24 base62>"), an sctp SendKey ("sctp<uid>t<rest>"), or a
* classic SendKey.
* @returns the delivery URL, or null for an empty/malformed credential. A
*   full URL on any other host, an http:// URL, or an uppercase "SCTP" key is
*   rejected — an arbitrary host would turn the config endpoint into a
*   form-POST proxy and leak the key; the official hosts are fixed. A Max key
*   maps to the account's /v1/send endpoint, which authenticates with a Bearer
*   header, so the caller must hand the same credential to sendPush.
*/
function buildPushUrl(credential) {
	const value = credential.trim();
	if (value === "") return null;
	if (/^https:\/\//i.test(value)) {
		let parsed;
		try {
			parsed = new URL(value);
		} catch {
			return null;
		}
		if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "" || parsed.search !== "" || parsed.hash !== "") return null;
		const classic = /^\/(SCT[A-Za-z0-9_-]+)\.send\/?$/.exec(parsed.pathname);
		if (parsed.hostname === "sctapi.ftqq.com" && classic !== null && !/^SCTP/i.test(classic[1])) return `https://sctapi.ftqq.com/${classic[1]}.send`;
		const sc3 = /^\/send\/(sctp(\d+)t[A-Za-z0-9_-]+)\.send\/?$/.exec(parsed.pathname);
		if (sc3 !== null && parsed.hostname === `${sc3[2]}.push.ft07.com`) return `https://${sc3[2]}.push.ft07.com/send/${sc3[1]}.send`;
		return null;
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
	if (value.startsWith("scx-")) {
		const match = /^scx-(\d+)-[A-Za-z0-9]{24}$/.exec(value);
		return match === null ? null : `https://${match[1]}.max.ft07.com/v1/send`;
	}
	if (value.startsWith("sctp")) {
		const match = /^sctp(\d+)t[A-Za-z0-9_-]+$/.exec(value);
		return match === null ? null : `https://${match[1]}.push.ft07.com/send/${value}.send`;
	}
	if (/^sctp/i.test(value)) return null;
	if (!/^SCT[A-Za-z0-9_-]+$/.test(value)) return null;
	return `https://sctapi.ftqq.com/${value}.send`;
}
/**
* Summarize one raw `ask_user_question` tool-call arguments JSON string: the
* first question's text and whether it is a plan review (intent plan-review).
* @returns the kind and display detail, or null when the payload is not a
*   question list (malformed JSON, missing/empty questions).
*/
function describeQuestionCall(rawArguments) {
	let parsed;
	try {
		parsed = JSON.parse(rawArguments);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const questions = parsed.questions;
	if (!Array.isArray(questions) || questions.length === 0) return null;
	const first = questions[0];
	if (first === null || typeof first !== "object") return null;
	const question = typeof first.question === "string" ? first.question : "";
	return {
		kind: first.intent?.kind === "plan-review" ? "plan-review" : "question",
		detail: question === "" ? "(无问题文本)" : question
	};
}
/**
* Collapse whitespace and clip one line for display.
* @param text - source text.
* @param max - maximum output length; overflow appends an ellipsis.
*/
function truncate(text, max) {
	const trimmed = text.replace(/\s+/g, " ").trim();
	if (trimmed.length <= max) return trimmed;
	return `${trimmed.slice(0, Math.max(max - 1, 0))}…`;
}
/**
* Summarize one raw `exit_plan_mode` tool-call arguments JSON string (plan
* mode's plan review: the tool calls `ctx.userQuestions.ask` directly, so the
* only session-log signal is this tool's call/result pair).
* @returns display detail (plan heading/first words), never null — a bad
*   payload still has to be watched, or a review would silently go unnoticed.
*/
function describeExitPlanCall(rawArguments) {
	let plan = "";
	try {
		const parsed = JSON.parse(rawArguments);
		plan = typeof parsed?.plan === "string" ? parsed.plan : "";
	} catch {}
	const snippet = truncate(plan, 120);
	return snippet === "" ? "计划审查（无计划文本）" : `计划审查：${snippet}`;
}
/**
* Read a session's durable log in a way that works on both current DSH
* (`snapshotEvents()`, 0.1.2+) and the older `session.events` array.
* Constructor-seeded history is never published on `session/event`, so
* recovery has to read the log — this is that read.
* @param session - a live Session-like object, or anything else (returns []).
*/
function readSessionLog(session) {
	if (session === null || typeof session !== "object") return [];
	const candidate = session;
	if (typeof candidate.snapshotEvents === "function") try {
		const snap = candidate.snapshotEvents();
		if (Array.isArray(snap)) return snap;
	} catch {
		return [];
	}
	if (Array.isArray(candidate.events)) return candidate.events;
	return [];
}
/**
* Fold a session log and recover interactions still awaiting a human answer —
* used at plugin startup so a `dsh web` restart does not silently drop the
* watch on asks that were already pending (the timers are in-memory).
*
* Includes:
*  - `tool/call` of `ask_user_question` / `exit_plan_mode` without a matching
*    `tool/result` (paired by `message.source.callId`);
*  - the same calls consumed by a `tool/result` that carries no call id,
*    in FIFO order, matching the live session handler;
*  - `approval/asked` without a matching `approval/decided` (paired by id).
*
* An unanswered ask is by definition not yet answered, so an unclosed pair
* here is the ask still waiting — with one caveat: if the host died between
* the human answering and the result being appended, the pair is still open
* even though the human already answered. Callers that re-arm these seeds
* should honor a durable ignore list so a stuck row can be dismissed.
* A callId-less result already in the log is not that caveat: it closed the
* oldest open question, and that question must not come back as a seed.
* A replayed `tool/call` with the same callId is one open ask, not two: the
* first copy is kept, and closing that id drops every copy.
*
* @param events - the session's events in log order.
* @param sessionId - session identity for the seeds.
* @returns seeds to start, in log order.
*/
/**
* Call id on a `tool/result`, or undefined when the live handler falls through
* to the question FIFO. A non-string call id is treated as missing so recovery
* and the live path agree on which results are anonymous.
*/
function toolResultCallId(data) {
	const source = data["message"]?.source;
	if (source?.kind !== "tool") return void 0;
	return typeof source.callId === "string" ? source.callId : void 0;
}
function recoverPending(events, sessionId) {
	/** Still-open seeds in log order. Question calls are the FIFO; approvals sit among them and are never shifted by an anonymous result. */
	const open = [];
	const closedQuestions = /* @__PURE__ */ new Set();
	const closedApprovals = /* @__PURE__ */ new Set();
	const closeQuestion = (callId) => {
		closedQuestions.add(callId);
		for (let index = open.length - 1; index >= 0; index -= 1) {
			const seed = open[index];
			if (seed !== void 0 && seed.kind !== "approval" && seed.id === `q:${callId}`) open.splice(index, 1);
		}
	};
	for (const event of events) {
		const data = event.data;
		if (event.type === "tool/call") {
			const name$1 = data["name"];
			if (name$1 !== "ask_user_question" && name$1 !== "exit_plan_mode") continue;
			const callId = data["callId"];
			if (typeof callId !== "string") continue;
			if (closedQuestions.has(callId)) continue;
			if (open.some((seed) => seed.id === `q:${callId}`)) continue;
			open.push({
				id: `q:${callId}`,
				kind: name$1 === "exit_plan_mode" ? "plan-review" : "question",
				sessionId,
				detail: name$1 === "exit_plan_mode" ? describeExitPlanCall(typeof data["arguments"] === "string" ? data["arguments"] : "") : describeQuestionCall(typeof data["arguments"] === "string" ? data["arguments"] : "")?.detail ?? "问答（请打开界面查看）",
				startedAt: event.time ?? Date.now()
			});
		} else if (event.type === "tool/result") {
			const callId = toolResultCallId(data);
			if (callId !== void 0) {
				closeQuestion(callId);
				continue;
			}
			const index = open.findIndex((seed) => seed.kind !== "approval");
			const consumed = index >= 0 ? open[index] : void 0;
			if (consumed !== void 0) closeQuestion(consumed.id.slice(2));
		} else if (event.type === "approval/asked") {
			const id = data["id"];
			if (typeof id !== "string") continue;
			if (closedApprovals.has(id)) continue;
			if (open.some((seed) => seed.id === `a:${id}`)) continue;
			open.push({
				id: `a:${id}`,
				kind: "approval",
				sessionId,
				detail: typeof data["reason"] === "string" ? data["reason"] : `工具 ${String(data["toolName"] ?? "?")} 请求审批`,
				startedAt: event.time ?? Date.now()
			});
		} else if (event.type === "approval/decided") {
			const id = data["id"];
			if (typeof id !== "string") continue;
			closedApprovals.add(id);
			for (let index = open.length - 1; index >= 0; index -= 1) if (open[index]?.id === `a:${id}`) open.splice(index, 1);
		}
	}
	return open;
}

//#endregion
//#region src/index.ts
const name = "serverchan-watchdog";
const Config = s.object({
	enabled: s.boolean().default(true),
	thresholdMinutes: s.number().min(1).max(1440).default(5),
	repeatMinutes: s.number().min(0).max(1440).default(0),
	title: s.string().default("DSH 等待人工确认"),
	webUrl: s.string().default(""),
	proxy: s.string().default(""),
	stateDir: s.string().default("")
});
const KIND_LABELS = {
	question: "问答",
	"plan-review": "计划评审",
	approval: "审批"
};
/** Push title used when neither the page nor the bundle Config sets one. */
const DEFAULT_TITLE = "DSH 等待人工确认";
/** ServerChan truncates a title around 32 characters; the repeat suffix must fit. */
const TITLE_MAX = 32;
/** Title budget left for the user's own words once `（第 N 次）` is appended. */
const TITLE_BASE_MAX = 20;
/**
* New dismissals are refused once this many are already stored. Existing
* records are never dropped to make room: the tracker was already stopped
* for each of them, so evicting one would leave it unmonitored until the
* next boot re-armed it. The settings copy states this same limit.
*/
const IGNORED_LIMIT = 50;
/** Tracker ids are `q:<callId>` / `a:<approvalId>`; reject anything that cannot be one. */
const PENDING_ID_MAX = 512;
const SESSION_ID_MAX = 1024;
/** Rejected settings patch; `code` maps directly to the API error. */
var StoreError = class extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
		this.name = "StoreError";
	}
};
/** Best-effort Windows ACL tightening: current user only, inheritance removed. */
function tightenAcl(filePath) {
	if (process.platform !== "win32") return;
	const user = process.env.USERNAME;
	if (user === void 0) return;
	try {
		spawnSync("icacls", [
			filePath,
			"/inheritance:r",
			"/grant:r",
			`${user}:F`
		], {
			stdio: "ignore",
			timeout: 5e3
		});
	} catch {}
}
function stateDirOf(config) {
	const configured = (config.stateDir ?? "").trim();
	if (configured !== "") return configured;
	const home = process.env.DSH_HOME?.trim();
	return join(home !== void 0 && home !== "" ? home : join(homedir(), ".dsh"), "serverchan-watchdog");
}
function loadOrCreateKey(dir) {
	const path = join(dir, "key.bin");
	try {
		const existing = readFileSync(path);
		if (existing.length === 32) {
			try {
				chmodSync(path, 384);
			} catch {}
			tightenAcl(path);
			return existing;
		}
	} catch {}
	mkdirSync(dir, { recursive: true });
	const key = randomBytes(32);
	try {
		writeFileSync(path, key, {
			flag: "wx",
			mode: 384
		});
		tightenAcl(path);
	} catch {}
	const created = readFileSync(path);
	return created.length === 32 ? created : key;
}
function encrypt(secret, key) {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
	return {
		iv: iv.toString("base64"),
		tag: cipher.getAuthTag().toString("base64"),
		data: data.toString("base64")
	};
}
function decrypt(box, key) {
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
		decipher.setAuthTag(Buffer.from(box.tag, "base64"));
		return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
	} catch {
		return "";
	}
}
function pendingIdOf(value) {
	if (typeof value !== "string") return null;
	const id = value.trim();
	if (id.length < 3 || id.length > PENDING_ID_MAX) return null;
	if (!id.startsWith("q:") && !id.startsWith("a:")) return null;
	if (/[\u0000-\u001f\u007f]/.test(id)) return null;
	return id;
}
function sessionIdOf(value) {
	if (typeof value !== "string") return null;
	const id = value.trim();
	if (id.length === 0 || id.length > SESSION_ID_MAX) return null;
	if (/[\u0000-\u001f\u007f]/.test(id)) return null;
	return id;
}
function epochOf(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return value;
}
/** Drop malformed dismissals. A `q:` id is a question or plan review; `a:` is an approval. */
function normalizeIgnored(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value;
	const id = pendingIdOf(record["id"]);
	const sessionId = sessionIdOf(record["sessionId"]);
	const kind = record["kind"];
	const startedAt = epochOf(record["startedAt"]);
	const ignoredAt = epochOf(record["ignoredAt"]);
	if (id === null || sessionId === null || startedAt === null || ignoredAt === null) return null;
	if (kind !== "question" && kind !== "plan-review" && kind !== "approval") return null;
	if (id.startsWith("a:") ? kind !== "approval" : kind === "approval") return null;
	return {
		id,
		kind,
		sessionId,
		detail: truncate(typeof record["detail"] === "string" ? record["detail"] : "", 500),
		startedAt,
		ignoredAt
	};
}
/** Encrypted on-disk settings store (AES-256-GCM under per-machine key.bin). */
var SettingsStore = class {
	filePath;
	key;
	/**
	* Session/id keys dismissed on the settings page. Loaded with the state file and then
	* kept in memory so a `tool/result` for an ordinary call does not re-read
	* disk. Production uses one store; the set is refreshed on every read/write.
	*/
	ignoredIds = null;
	constructor(dir) {
		mkdirSync(dir, { recursive: true });
		this.filePath = join(dir, "state.json");
		this.key = loadOrCreateKey(dir);
	}
	/** Decrypted stored SendKey / push URL, or '' when none. */
	get sendkey() {
		const file = this.read();
		return file.sendkeyCipher === void 0 ? "" : decrypt(file.sendkeyCipher, this.key);
	}
	get hasStoredKey() {
		return this.read().sendkeyCipher !== void 0;
	}
	get thresholdMinutes() {
		return this.read().thresholdMinutes;
	}
	get repeatMinutes() {
		return this.read().repeatMinutes;
	}
	/** Stored master switch: undefined = never set on the page (bundle Config wins). */
	get enabled() {
		return this.read().enabled;
	}
	/** Stored push title override ('' when none). */
	get title() {
		return this.read().title ?? "";
	}
	/** Stored proxy (sanitized, '' when none). */
	get proxy() {
		return this.read().proxy ?? "";
	}
	/** Stored web URL (sanitized, '' when none). */
	get webUrl() {
		return this.read().webUrl ?? "";
	}
	/** True when the settings page explicitly disabled the push link. */
	get noLink() {
		return this.read().noLink === true;
	}
	/** Dismissals newest-first. Malformed file entries are already dropped. */
	ignored() {
		return [...this.read().ignored ?? []].sort((a, b) => b.ignoredAt - a.ignoredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	}
	/** Whether recovery and live events must not arm this session's id. */
	isIgnored(sessionId, id) {
		if (this.ignoredIds === null) this.read();
		return this.ignoredIds?.has(interactionKey(sessionId, id)) === true;
	}
	/**
	* Persist one dismissal, replacing any previous record for the same session/id.
	* A new pair is refused once {@link IGNORED_LIMIT} dismissals are already
	* stored; replacing an existing pair does not grow the list.
	* @throws {StoreError} when the id is rejected or the dismissal list is full.
	*/
	ignore(entry) {
		const normalized = normalizeIgnored(entry);
		if (normalized === null) throw new StoreError("invalid-id", "无法识别这项确认");
		const current = this.read().ignored ?? [];
		const key = interactionKey(normalized.sessionId, normalized.id);
		if (!current.some((item) => interactionKey(item.sessionId, item.id) === key) && current.length >= IGNORED_LIMIT) throw new StoreError("ignored-full", `最多忽略 ${IGNORED_LIMIT} 项，请先恢复其中一项`);
		this.mutateIgnored((items) => [normalized, ...items.filter((item) => interactionKey(item.sessionId, item.id) !== key)]);
	}
	/** Remove one dismissal and return it, or undefined when it was not stored. */
	restore(sessionId, id) {
		const parsed = pendingIdOf(id);
		const session = sessionIdOf(sessionId);
		if (parsed === null || session === null) return void 0;
		const key = interactionKey(session, parsed);
		const found = this.read().ignored?.find((item) => interactionKey(item.sessionId, item.id) === key);
		if (found === void 0) return void 0;
		this.mutateIgnored((items) => items.filter((item) => interactionKey(item.sessionId, item.id) !== key));
		return found;
	}
	/** Drop one dismissal once its pair has closed. A miss does not touch disk. */
	forget(sessionId, id) {
		if (!this.isIgnored(sessionId, id)) return;
		const key = interactionKey(sessionId, id);
		this.mutateIgnored((items) => {
			const next = items.filter((item) => interactionKey(item.sessionId, item.id) !== key);
			return next.length === items.length ? null : next;
		});
	}
	/**
	* Drop dismissals for one session that the log no longer shows as open.
	* Callers must skip this when the log read came back empty: that is also
	* what a failed snapshot looks like, and pruning then would resurrect the
	* reminder on the next successful boot.
	*/
	retainOpen(sessionId, openIds) {
		if (this.ignoredIds === null) this.read();
		if (this.ignoredIds?.size === 0) return;
		this.mutateIgnored((items) => {
			const next = items.filter((item) => item.sessionId !== sessionId || openIds.has(item.id));
			return next.length === items.length ? null : next;
		});
	}
	mutateIgnored(change) {
		const next = this.read();
		const updated = change(next.ignored ?? []);
		if (updated === null) return;
		if (updated.length === 0) delete next.ignored;
		else next.ignored = updated;
		next.version = 1;
		this.write(next);
	}
	/**
	* Apply one validated patch. Everything is validated before anything is
	* written, so a rejected field cannot leave a partially-applied store.
	* @param patch - settings-page edit; undefined keeps, '' clears.
	* @throws {StoreError} when any provided value is rejected.
	*/
	update(patch) {
		const next = this.read();
		if (patch.sendkey !== void 0 && patch.sendkey.trim() !== "") {
			if (buildPushUrl(patch.sendkey) === null) throw new StoreError("invalid-sendkey", "SendKey/URL 不是合法的 ServerChan 凭据");
			if (patch.clearKey !== true) next.sendkeyCipher = encrypt(patch.sendkey.trim(), this.key);
		}
		if (patch.clearKey === true) delete next.sendkeyCipher;
		if (patch.enabled !== void 0) next.enabled = patch.enabled === true;
		if (patch.thresholdMinutes !== void 0) {
			const value = minutesValue(patch.thresholdMinutes, 1, 1440);
			if (value === null) throw new StoreError("invalid-minutes", "阈值必须为 1–1440 的整数分钟");
			next.thresholdMinutes = value;
		}
		if (patch.repeatMinutes !== void 0) {
			const value = minutesValue(patch.repeatMinutes, 0, 1440);
			if (value === null) throw new StoreError("invalid-minutes", "重复间隔必须为 0–1440 的整数分钟");
			next.repeatMinutes = value;
		}
		if (patch.title !== void 0) {
			const trimmed = patch.title.trim();
			if (trimmed === "") delete next.title;
			else if (trimmed.length > 32) throw new StoreError("invalid-title", "推送标题最多 32 个字符");
			else next.title = trimmed;
		}
		if (patch.proxy !== void 0) {
			const trimmed = patch.proxy.trim();
			if (trimmed === "") delete next.proxy;
			else {
				const normalized = proxyOf(trimmed);
				if (normalized === null) throw new StoreError("invalid-proxy", "代理必须是 http(s):// 且不含用户名密码");
				next.proxy = normalized;
			}
		}
		if (patch.webUrl !== void 0) {
			const trimmed = patch.webUrl.trim();
			if (trimmed === "") {
				next.noLink = true;
				delete next.webUrl;
			} else {
				const normalized = webUrlOf(trimmed);
				if (normalized === null) throw new StoreError("invalid-weburl", "打开链接必须是 http(s):// 或 dsh:// 地址");
				next.webUrl = normalized;
				delete next.noLink;
			}
		}
		next.version = 1;
		this.write(next);
	}
	/** BOM/whitespace-tolerant parse; malformed or invalid fields are dropped. */
	read() {
		let file;
		try {
			const raw = readFileSync(this.filePath).toString("utf8").replace(/^\uFEFF/, "").trim();
			if (raw === "") file = { version: 1 };
			else {
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) file = { version: 1 };
				else {
					file = { version: 1 };
					if (parsed.sendkeyCipher !== void 0 && parsed.sendkeyCipher !== null) file.sendkeyCipher = parsed.sendkeyCipher;
					const threshold = minutesValue(parsed.thresholdMinutes, 1, 1440);
					if (threshold !== null) file.thresholdMinutes = threshold;
					const repeat = minutesValue(parsed.repeatMinutes, 0, 1440);
					if (repeat !== null) file.repeatMinutes = repeat;
					if (typeof parsed.enabled === "boolean") file.enabled = parsed.enabled;
					if (typeof parsed.title === "string" && parsed.title.trim() !== "" && parsed.title.length <= 32) file.title = parsed.title.trim();
					if (typeof parsed.proxy === "string") {
						const normalized = proxyOf(parsed.proxy);
						if (normalized !== null) file.proxy = normalized;
					}
					if (typeof parsed.webUrl === "string") {
						const normalized = webUrlOf(parsed.webUrl);
						if (normalized !== null) file.webUrl = normalized;
					}
					if (parsed.noLink === true) file.noLink = true;
					if (Array.isArray(parsed.ignored)) {
						const byId = /* @__PURE__ */ new Map();
						for (const entry of parsed.ignored) {
							const normalized = normalizeIgnored(entry);
							if (normalized === null) continue;
							const key = interactionKey(normalized.sessionId, normalized.id);
							const prev = byId.get(key);
							if (prev === void 0 || normalized.ignoredAt >= prev.ignoredAt) byId.set(key, normalized);
						}
						if (byId.size > 0) file.ignored = [...byId.values()];
					}
				}
			}
		} catch {
			file = { version: 1 };
		}
		this.ignoredIds = new Set((file.ignored ?? []).map((item) => interactionKey(item.sessionId, item.id)));
		return file;
	}
	write(file) {
		const temp = `${this.filePath}.tmp-${process.pid}`;
		writeFileSync(temp, JSON.stringify(file, null, 2), { mode: 384 });
		renameSync(temp, this.filePath);
		tightenAcl(this.filePath);
		this.ignoredIds = new Set((file.ignored ?? []).map((item) => interactionKey(item.sessionId, item.id)));
	}
};
/** Merge settings-store overrides over the bundle-patch Config. */
function effectiveOf(config, store) {
	return {
		enabled: store.enabled ?? config.enabled ?? true,
		thresholdMinutes: store.thresholdMinutes ?? config.thresholdMinutes ?? 5,
		repeatMinutes: store.repeatMinutes ?? config.repeatMinutes ?? 0,
		title: store.title !== "" ? store.title : (config.title ?? "").trim() || DEFAULT_TITLE,
		webUrl: store.noLink ? "" : store.webUrl !== "" ? store.webUrl : (config.webUrl ?? "").trim(),
		proxy: store.proxy !== "" ? store.proxy : proxyOf(config.proxy ?? "") ?? ""
	};
}
/** Safe response fields only; credentials and host filesystem paths stay private. */
function editableView(config, store) {
	const eff = effectiveOf(config, store);
	return {
		enabled: eff.enabled,
		thresholdMinutes: eff.thresholdMinutes,
		repeatMinutes: eff.repeatMinutes,
		title: eff.title,
		webUrl: eff.webUrl,
		proxy: redactProxy(eff.proxy),
		credentialConfigured: resolveCredential(config, store) !== "",
		hasStoredKey: store.hasStoredKey
	};
}
/** Normalize a user-configured proxy URL; http/https without userinfo, else ''. */
function proxyOf(url) {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username !== "" || parsed.password !== "") return null;
		if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return null;
	}
}
/**
* Normalize the push jump link: http(s) keeps its existing treatment
* (credentials stripped, no trailing slash); any `dsh://` URL collapses to
* `dsh://open` because that exact URL is all the desktop client reacts to;
* every other scheme (ftp:, javascript:, file:, …) is rejected.
*/
function webUrlOf(url) {
	try {
		const parsed = new URL(url.trim());
		if (parsed.protocol === "dsh:") return "dsh://open";
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		parsed.username = "";
		parsed.password = "";
		return parsed.href.replace(/\/$/, "");
	} catch {
		return null;
	}
}
function redactProxy(url) {
	try {
		const parsed = new URL(url);
		if (parsed.username !== "" || parsed.password !== "") {
			parsed.username = "";
			parsed.password = "";
			return parsed.href.replace(/\/$/, "");
		}
		return url;
	} catch {
		return "";
	}
}
/**
* POST one ServerChan message. Classic and SC3 endpoints take form-urlencoded
* fields and report success as HTTP 200 + JSON code 0; Server酱 Max (/v1/send)
* takes JSON, authenticates with a Bearer header and reports success as HTTP
* 200 + pushid/message_id (it has no code field).
*/
async function sendPush(url, proxy, title, desp, fetchImpl = fetch, credential = "") {
	const bearer = /^scx-\d+-[A-Za-z0-9]{24}$/.test(credential) ? credential : "";
	const form = new URLSearchParams();
	form.set("title", title);
	form.set("desp", desp);
	const body = bearer === "" ? form.toString() : JSON.stringify({
		title,
		desp
	});
	const headers = bearer === "" ? { "content-type": "application/x-www-form-urlencoded" } : {
		"content-type": "application/json",
		authorization: `Bearer ${bearer}`
	};
	let dispatcher;
	try {
		dispatcher = proxy !== "" ? new ProxyAgent(proxy) : void 0;
		const response = await fetchImpl(url, {
			method: "POST",
			headers,
			body,
			signal: AbortSignal.timeout(2e4),
			redirect: "manual",
			...dispatcher === void 0 ? {} : { dispatcher }
		});
		const text = await response.text();
		if (response.status !== 200) {
			const outcome = response.status >= 500 && response.status <= 599 ? "retryable-failure" : "terminal-failure";
			return {
				ok: false,
				message: `HTTP ${response.status}`,
				outcome
			};
		}
		let parsed;
		try {
			const value = JSON.parse(text);
			if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("not an object");
			parsed = value;
		} catch {
			return {
				ok: false,
				message: "unexpected response body",
				outcome: "terminal-failure"
			};
		}
		if (bearer !== "") return [parsed.pushid, parsed.message_id].some((id) => typeof id === "string" && /^\d+$/.test(id)) ? {
			ok: true,
			message: "pushed",
			outcome: "delivered"
		} : {
			ok: false,
			message: "server code indicates failure",
			outcome: "terminal-failure"
		};
		if (parsed.code !== 0) return {
			ok: false,
			message: "server code indicates failure",
			outcome: "terminal-failure"
		};
		return {
			ok: true,
			message: "pushed",
			outcome: "delivered"
		};
	} catch (error) {
		return {
			ok: false,
			message: error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError") ? "timeout" : "network-failed",
			outcome: "retryable-failure"
		};
	} finally {
		if (dispatcher !== void 0) dispatcher.close();
	}
}
function resolveCredential(config, store) {
	const fromFile = store.sendkey;
	if (fromFile !== "") return fromFile;
	return (process.env.DSH_SERVERCHAN_SENDKEY ?? "").trim();
}
function pushTitle(eff, pending) {
	const base = truncate(eff.title, TITLE_BASE_MAX);
	return pending.pushes > 1 ? truncate(`${base}（第 ${pending.pushes} 次）`, TITLE_MAX) : base;
}
function pushDesp(pending, config, eff) {
	const elapsedMinutes = Math.max(0, Math.floor((Date.now() - pending.startedAt) / 6e4));
	const lines = [
		`**类型**：${KIND_LABELS[pending.kind]}`,
		`**会话**：\`${pending.sessionId}\``,
		`**内容**：${truncate(pending.detail, 300)}`,
		`**已等待**：${elapsedMinutes} 分钟（阈值 ${eff.thresholdMinutes} 分钟）`,
		`**状态**：${pending.pushes > 1 ? `已提醒 ${pending.pushes} 次，仍未处理` : "超过阈值未处理"}`
	];
	if (eff.webUrl !== "") {
		const label = /^dsh:/i.test(eff.webUrl) ? "打开 Harness 桌面端" : "打开 Harness (Web)";
		lines.push("", `👉 [${label}](${eff.webUrl})`);
	}
	return lines.join("\n");
}
function isLoopback(address) {
	if (address === void 0) return false;
	const normalized = address.toLowerCase().replace(/^::ffff:/, "");
	return normalized === "127.0.0.1" || normalized === "::1";
}
function sendJson(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff"
	});
	res.end(body);
}
function requestHost(req) {
	const raw = req.headers.host;
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = new URL(`http://${raw}`);
		const hostname = parsed.hostname.toLowerCase();
		if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") return null;
		return parsed.host.toLowerCase();
	} catch {
		return null;
	}
}
function guardLoopback(req, res) {
	if (!isLoopback(req.socket.remoteAddress) || requestHost(req) === null) {
		sendJson(res, 403, {
			ok: false,
			error: "forbidden"
		});
		return false;
	}
	return true;
}
/** Loopback + JSON body + same-origin (Origin must match Host when present; absent Origin is allowed for CLI tooling). */
function guardWrite(req, res) {
	if (!guardLoopback(req, res)) return false;
	const host = requestHost(req);
	if (host === null) return false;
	if (((req.headers["content-type"] ?? "").split(";")[0]?.trim() ?? "") !== "application/json") {
		sendJson(res, 415, {
			ok: false,
			error: "content-type must be application/json"
		});
		return false;
	}
	const origin = req.headers.origin ?? "";
	if (origin !== "") {
		let originHost;
		try {
			const parsed = new URL(origin);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
			const hostname = parsed.hostname.toLowerCase();
			if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") throw new Error("bad host");
			originHost = parsed.host.toLowerCase();
		} catch {
			sendJson(res, 403, {
				ok: false,
				error: "forbidden-origin"
			});
			return false;
		}
		if (originHost !== host) {
			sendJson(res, 403, {
				ok: false,
				error: "forbidden-origin"
			});
			return false;
		}
	}
	return true;
}
async function readJsonBody(req, maxBytes = 64 * 1024) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		size += buffer.length;
		if (size > maxBytes) throw new Error("body too large");
		chunks.push(buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return null;
	}
}
function apply(ctx, config) {
	const log = ctx.logger("serverchan-watchdog");
	const store = new SettingsStore(stateDirOf(config));
	const settings = () => effectiveOf(config, store);
	const pushNow = async (credential, title, desp) => {
		const url = buildPushUrl(credential);
		if (url === null) return {
			ok: false,
			message: "SendKey/URL 无效或未配置",
			outcome: "terminal-failure"
		};
		return sendPush(url, settings().proxy, title, desp, fetch, credential);
	};
	const tracker = new PendingTracker({
		thresholdMs: () => settings().thresholdMinutes * 6e4,
		repeatMs: () => settings().repeatMinutes * 6e4,
		onFire: async (pending) => {
			if (!tracker.has(pending.sessionId, pending.id) || store.isIgnored(pending.sessionId, pending.id)) return "terminal-failure";
			if (!settings().enabled) return "deferred";
			const credential = resolveCredential(config, store);
			if (credential === "") {
				log.warn(`pending ${pending.id} not pushed: no ServerChan credential configured`);
				return "deferred";
			}
			const eff = settings();
			const result = await pushNow(credential, pushTitle(eff, pending), pushDesp(pending, config, eff));
			if (result.ok) log.info(`pushed ${pending.kind} reminder (${pending.id}, push #${pending.pushes})`);
			else log.warn(`push failed for ${pending.id}: ${result.message}`);
			return result.outcome;
		}
	});
	const questionQueues = /* @__PURE__ */ new Map();
	/** Sessions currently attached. A restore for one that has gone must not push. */
	const liveSessions = /* @__PURE__ */ new Set();
	ctx.effect(() => () => {
		tracker.dispose();
		questionQueues.clear();
		liveSessions.clear();
	}, "serverchan-watchdog: teardown");
	/**
	* One FIFO slot per call. Ignored questions stay here as placeholders:
	* a later `tool/result` with no callId must consume that call and forget
	* the dismissal, not the next live question. Deduped so a replay or a
	* second recovery pass cannot stack placeholders.
	*/
	const enqueueQuestion = (sessionId, callId) => {
		const queue = questionQueues.get(sessionId);
		if (queue === void 0) questionQueues.set(sessionId, [callId]);
		else if (!queue.includes(callId)) queue.push(callId);
	};
	/**
	* Collapse duplicate slots for one ignored call down to its first position.
	* The placeholder has to stay in order; extra copies would swallow later
	* anonymous results that belong to questions still being watched.
	*/
	const collapsePlaceholder = (sessionId, callId) => {
		const queue = questionQueues.get(sessionId);
		if (queue === void 0) return;
		let seen = false;
		const next = [];
		for (const entry of queue) {
			if (entry === callId) {
				if (seen) continue;
				seen = true;
			}
			next.push(entry);
		}
		if (next.length === queue.length) return;
		if (next.length === 0) questionQueues.delete(sessionId);
		else questionQueues.set(sessionId, next);
	};
	/**
	* Put a restored question back at the head only when its placeholder is
	* already gone. A placeholder left by ignore keeps the original order.
	*/
	const restoreQueued = (sessionId, callId) => {
		const queue = questionQueues.get(sessionId);
		if (queue === void 0) questionQueues.set(sessionId, [callId]);
		else if (!queue.includes(callId)) queue.unshift(callId);
	};
	const armRecovered = (sessionId, seed) => {
		if (!store.isIgnored(seed.sessionId, seed.id)) tracker.start(seed);
		if (seed.kind === "question" || seed.kind === "plan-review") enqueueQuestion(sessionId, seed.id.slice(2));
	};
	/**
	* Re-arm watches from a session's durable log. Needed because constructor
	* seeds (resume / process restart) never emit `session/event`, and because
	* DSH 0.1.2 removed `session.events` in favor of `snapshotEvents()`.
	*/
	const recoverSession = (session) => {
		let events;
		try {
			events = readSessionLog(session);
		} catch {
			log.warn(`recovery skipped for session ${session.id}`);
			return;
		}
		let seeds;
		try {
			seeds = recoverPending(events, session.id);
		} catch {
			log.warn(`recovery skipped for session ${session.id}`);
			return;
		}
		if (events.length > 0) store.retainOpen(session.id, new Set(seeds.map((seed) => seed.id)));
		for (const seed of seeds) armRecovered(session.id, seed);
	};
	const watchQuestion = (sessionId, callId, seed) => {
		enqueueQuestion(sessionId, callId);
		if (store.isIgnored(sessionId, seed.id)) return;
		tracker.start(seed);
	};
	ctx.on("session/disposed", (session) => {
		liveSessions.delete(session.id);
		tracker.stopWhere((pending) => pending.sessionId === session.id);
		questionQueues.delete(session.id);
	});
	if (settings().thresholdMinutes > 0) {
		ctx.on("session/created", (session) => {
			liveSessions.add(session.id);
			recoverSession(session);
		});
		const sessions = ctx.get("sessions");
		if (sessions !== void 0) for (const session of sessions.list()) {
			liveSessions.add(session.id);
			recoverSession(session);
		}
		ctx.on("session/event", (session, event) => {
			if (event.type === "tool/call") {
				const callId = event.data.callId;
				if (event.data.name === "ask_user_question") {
					const described = describeQuestionCall(event.data.arguments);
					watchQuestion(session.id, callId, {
						id: `q:${callId}`,
						kind: described?.kind ?? "question",
						sessionId: session.id,
						detail: described?.detail ?? "问答（请打开界面查看）"
					});
					return;
				}
				if (event.data.name === "exit_plan_mode") {
					watchQuestion(session.id, callId, {
						id: `q:${callId}`,
						kind: "plan-review",
						sessionId: session.id,
						detail: describeExitPlanCall(event.data.arguments)
					});
					return;
				}
				return;
			}
			if (event.type === "tool/result") {
				const source = event.data.message?.source;
				const callId = source?.kind === "tool" ? source.callId : void 0;
				if (callId !== void 0) {
					const id = `q:${callId}`;
					tracker.stop(session.id, id);
					store.forget(session.id, id);
					const queue$1 = questionQueues.get(session.id);
					if (queue$1 !== void 0) {
						const kept = queue$1.filter((entry) => entry !== callId);
						if (kept.length === 0) questionQueues.delete(session.id);
						else if (kept.length !== queue$1.length) questionQueues.set(session.id, kept);
					}
					return;
				}
				const queue = questionQueues.get(session.id);
				const head = queue?.shift();
				if (head !== void 0 && queue !== void 0) {
					const id = `q:${head}`;
					tracker.stop(session.id, id);
					store.forget(session.id, id);
					const kept = queue.filter((entry) => entry !== head);
					if (kept.length === 0) questionQueues.delete(session.id);
					else questionQueues.set(session.id, kept);
				}
				return;
			}
			if (event.type === "approval/asked") {
				const id = `a:${event.data.id}`;
				if (store.isIgnored(session.id, id)) return;
				tracker.start({
					id,
					kind: "approval",
					sessionId: session.id,
					detail: event.data.reason ?? `工具 ${event.data.toolName} 请求审批`
				});
				return;
			}
			if (event.type === "approval/decided") {
				const id = `a:${event.data.id}`;
				tracker.stop(session.id, id);
				store.forget(session.id, id);
			}
		});
	}
	const snapshot = () => ({
		ok: true,
		...editableView(config, store),
		pending: tracker.list(),
		ignored: store.ignored()
	});
	ctx.inject(["webServer"], (wctx) => {
		const web = wctx.webServer;
		wctx.effect(() => web.register({
			kind: "exact",
			path: "/serverchan-watchdog/status",
			handler: async (req, res) => {
				if (req.method !== "GET") {
					sendJson(res, 405, {
						ok: false,
						error: "method-not-allowed"
					});
					return;
				}
				if (!guardLoopback(req, res)) return;
				sendJson(res, 200, snapshot());
			}
		}), "serverchan-watchdog: status route");
		wctx.effect(() => web.register({
			kind: "exact",
			path: "/serverchan-watchdog/config",
			handler: async (req, res) => {
				if (req.method === "GET") {
					if (!guardLoopback(req, res)) return;
					sendJson(res, 200, {
						ok: true,
						...editableView(config, store)
					});
					return;
				}
				if (req.method !== "POST") {
					sendJson(res, 405, {
						ok: false,
						error: "method-not-allowed"
					});
					return;
				}
				if (!guardWrite(req, res)) return;
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					sendJson(res, 400, {
						ok: false,
						error: "body-too-large"
					});
					return;
				}
				if (body === null || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, {
						ok: false,
						error: "invalid-json"
					});
					return;
				}
				const record = body;
				const patch = {};
				if (record["clearKey"] === true) patch.clearKey = true;
				if (typeof record["sendkey"] === "string") patch.sendkey = record["sendkey"];
				if (typeof record["thresholdMinutes"] === "number") patch.thresholdMinutes = record["thresholdMinutes"];
				if (typeof record["repeatMinutes"] === "number") patch.repeatMinutes = record["repeatMinutes"];
				if (typeof record["enabled"] === "boolean") patch.enabled = record["enabled"];
				if (typeof record["title"] === "string") patch.title = record["title"];
				if (typeof record["proxy"] === "string") patch.proxy = record["proxy"];
				if (typeof record["webUrl"] === "string") patch.webUrl = record["webUrl"];
				if (Object.keys(patch).length === 0) {
					sendJson(res, 400, {
						ok: false,
						error: "nothing-to-save"
					});
					return;
				}
				try {
					store.update(patch);
				} catch (error) {
					if (error instanceof StoreError) sendJson(res, 400, {
						ok: false,
						error: error.code,
						message: error.message
					});
					else {
						log.warn("config save failed");
						sendJson(res, 500, {
							ok: false,
							error: "save-failed"
						});
					}
					return;
				}
				log.info("settings saved");
				sendJson(res, 200, {
					ok: true,
					...editableView(config, store)
				});
			}
		}), "serverchan-watchdog: config route");
		wctx.effect(() => web.register({
			kind: "exact",
			path: "/serverchan-watchdog/test",
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson(res, 405, {
						ok: false,
						error: "method-not-allowed"
					});
					return;
				}
				if (!guardWrite(req, res)) return;
				const result = await pushNow(resolveCredential(config, store), "DSH ServerChan 配置测试", "这条消息说明推送配置可用。");
				sendJson(res, 200, {
					ok: result.ok,
					message: result.message
				});
			}
		}), "serverchan-watchdog: test route");
		wctx.effect(() => web.register({
			kind: "exact",
			path: "/serverchan-watchdog/ignore",
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson(res, 405, {
						ok: false,
						error: "method-not-allowed"
					});
					return;
				}
				if (!guardWrite(req, res)) return;
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					sendJson(res, 400, {
						ok: false,
						error: "body-too-large"
					});
					return;
				}
				if (body === null || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, {
						ok: false,
						error: "invalid-json"
					});
					return;
				}
				const record = body;
				const id = pendingIdOf(record["id"]);
				const sessionId = sessionIdOf(record["sessionId"]);
				if (id === null || sessionId === null) {
					sendJson(res, 400, {
						ok: false,
						error: "invalid-id"
					});
					return;
				}
				if (record["restore"] === true) {
					const restored = store.restore(sessionId, id);
					if (restored === void 0) {
						sendJson(res, 404, {
							ok: false,
							error: "not-ignored"
						});
						return;
					}
					if (liveSessions.has(restored.sessionId)) {
						tracker.start({
							id: restored.id,
							kind: restored.kind,
							sessionId: restored.sessionId,
							detail: restored.detail,
							startedAt: restored.startedAt
						});
						if (restored.kind !== "approval") restoreQueued(restored.sessionId, restored.id.slice(2));
					}
					log.info(`restored ignored confirmation ${restored.id}`);
					sendJson(res, 200, snapshot());
					return;
				}
				const current = tracker.list().find((item) => item.sessionId === sessionId && item.id === id);
				if (current === void 0) {
					sendJson(res, 404, {
						ok: false,
						error: "not-pending"
					});
					return;
				}
				try {
					store.ignore({
						id: current.id,
						kind: current.kind,
						sessionId: current.sessionId,
						detail: current.detail,
						startedAt: current.startedAt,
						ignoredAt: Date.now()
					});
				} catch (error) {
					if (error instanceof StoreError) sendJson(res, 400, {
						ok: false,
						error: error.code,
						message: error.message
					});
					else {
						log.warn("ignore save failed");
						sendJson(res, 500, {
							ok: false,
							error: "save-failed"
						});
					}
					return;
				}
				tracker.stop(current.sessionId, current.id);
				if (current.kind !== "approval") collapsePlaceholder(current.sessionId, current.id.slice(2));
				log.info(`ignored confirmation ${current.id}`);
				sendJson(res, 200, snapshot());
			}
		}), "serverchan-watchdog: ignore route");
	});
}

//#endregion
export { Config, SettingsStore, StoreError, apply, guardLoopback, guardWrite, name, pushDesp, sendPush };