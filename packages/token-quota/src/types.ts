/**
 * Shared wire/type vocabulary for the daily token-quota plugin.
 *
 * The Host half owns the durable per-model daily counter and the enforcement
 * gate; the browser half renders a floating panel from the snapshot it pulls
 * over a plugin-owned HTTP route, and writes per-model limits and panel
 * preferences through the settings document. This module is the one meeting
 * point of the two planes: it carries strings and shapes only, never a
 * runtime import from the other half.
 *
 * @module @jxgame2020/dsh-token-quota/types
 */

/** Settings namespace owning the per-model daily limits document. */
export const TOKEN_QUOTA_NAMESPACE = 'token-quota'

/** Stable machine code thrown from `agent/request` when a model is over its daily cap. */
export const TOKEN_QUOTA_EXCEEDED_CODE = 'TOKEN_QUOTA_EXCEEDED'

/**
 * What to do once a monitored, quota-capped model reaches its daily cap.
 * Selected in the panel's settings dialog; the panel acts on it (b/c auto
 * switch, a stops and prompts).
 */
export const TOKEN_QUOTA_FULL_ACTIONS = ['stop', 'switchQuota', 'switchAll'] as const

/** One of the {@link TOKEN_QUOTA_FULL_ACTIONS} values. */
export type TokenQuotaFullAction = typeof TOKEN_QUOTA_FULL_ACTIONS[number]

/**
 * Daily reset moment: every day at `hour:minute` in the chosen timezone
 * (a fixed UTC offset in hours, -12 through +14) the counters roll over.
 * Absent from settings (or host default) means the machine's own timezone at
 * midnight — the historical behaviour.
 */
export interface TokenQuotaReset {
  /** Fixed UTC offset in whole hours, -12 .. +14. */
  offsetHours: number
  /** Reset hour in that timezone, 0..23. */
  hour: number
  /** Reset minute in that timezone, 0..59. */
  minute: number
}

/** Default reset: machine-local midnight (offset = host timezone, 00:00). */
export const TOKEN_QUOTA_DEFAULT_RESET: TokenQuotaReset = { offsetHours: 0, hour: 0, minute: 0 }

/** Harmonic palette of the live-composed soundtrack. */
export const TOKEN_QUOTA_MUSIC_STYLES = ['major', 'minor', 'pentatonic'] as const

/** One of the {@link TOKEN_QUOTA_MUSIC_STYLES} values. */
export type TokenQuotaMusicStyle = typeof TOKEN_QUOTA_MUSIC_STYLES[number]

/**
 * Maximum number of floating scratchpad notes the panel keeps. The new-note
 * button is disabled at the cap.
 */
export const TOKEN_QUOTA_MAX_NOTES = 5

/** Account-balance display settings (DeepSeek `/user/balance` by default). */
export interface TokenQuotaBalanceSettings {
  /** Whether the panel fetches and shows the provider account balance. */
  enabled: boolean
  /** How often the balance is refreshed, in minutes. */
  pollMinutes: number
}

export const TOKEN_QUOTA_DEFAULT_BALANCE: TokenQuotaBalanceSettings = {
  enabled: true,
  pollMinutes: 5,
}

/**
 * Voice transcription settings: when enabled the browser shows a mic button
 * inside the chat composer; a press records the voice, a second press stops
 * and sends the audio to an OpenAI-compatible `/audio/transcriptions`
 * endpoint, and the returned text is inserted into the composer.
 */
export interface TokenQuotaTranscribeSettings {
  /** Whether the mic button appears in the composer and transcription is active. */
  enabled: boolean
  /** API base URL of the OpenAI-compatible transcription endpoint. */
  baseURL: string
  /** Credential reference (environment-variable name) holding the API key. */
  apiKeyEnv: string
  /** Speech-to-text model name sent as the `model` field. */
  model: string
}

/** Local-model hosting settings (a llama.cpp server over one GGUF file). */
export interface TokenQuotaLocalModelSettings {
  /** Whether the local-model page and its HTTP routes are active. */
  enabled: boolean
  /** Path to the llama-server binary; empty = detected from PATH. */
  enginePath: string
  /** GGUF model file to load (any directory). */
  modelPath: string
  /** Port llama-server listens on (the proxy forwards here). */
  port: number
  /** Context window passed as -c; also published as the model's contextWindow. */
  contextSize: number
  /** Output cap published as the model's maxTokens. */
  maxTokens: number
  /** Stream idle timeout in minutes published as the provider's streamIdleTimeoutMs. */
  idleTimeoutMinutes: number
}

export const TOKEN_QUOTA_DEFAULT_LOCAL_MODEL: TokenQuotaLocalModelSettings = {
  enabled: false,
  enginePath: '',
  modelPath: '',
  port: 11435,
  contextSize: 32768,
  maxTokens: 8192,
  idleTimeoutMinutes: 30,
}

export const TOKEN_QUOTA_DEFAULT_TRANSCRIBE: TokenQuotaTranscribeSettings = {
  enabled: false,
  baseURL: 'https://api.siliconflow.cn/v1',
  apiKeyEnv: 'SILICONFLOW_API_KEY',
  model: 'XingChenAGI/XingChenASR-V3.2-Ultra',
}

/** Fetch state of the provider account balance. */
export type TokenQuotaBalanceStatus = 'ok' | 'unconfigured' | 'error'

/**
 * One cached provider account balance, shown above the model list. The host
 * polls the provider's balance endpoint with the harness-stored API key; a
 * failed fetch keeps the previous value and flips `status` to `'error'`.
 */
export interface TokenQuotaBalance {
  /** Provider route key, e.g. `deepseek`. */
  provider: string
  /** Balance currency code reported by the provider (e.g. `CNY`). */
  currency: string
  /** Total balance in that currency. */
  total: number
  /** Granted (free) balance, when reported. */
  granted?: number
  /** Topped-up balance, when reported. */
  toppedUp?: number
  /** Whether the provider reports the account as usable. */
  isAvailable: boolean
  /** Epoch ms of the successful fetch that produced this value. */
  fetchedAt: number
  /** `'ok'` on success; `'unconfigured'` when no API key resolves; `'error'` on failure. */
  status: TokenQuotaBalanceStatus
  /** Human-readable failure detail when `status` is `'error'`. */
  error?: string
}

/**
 * One floating scratchpad note: a draggable, resizable text window with an
 * editable title. Closed notes keep their content and placement and can be
 * reopened from their header chip.
 */
export interface TokenQuotaNote {
  /** Stable identity, generated by the client when the note is created. */
  id: string
  /** Editable title; also the source of the header chip's first character. */
  title: string
  /** Textarea content. */
  text: string
  /** Viewport position in CSS pixels. */
  x: number
  y: number
  /** Window size in CSS pixels (ignored while `collapsed`). */
  width: number
  height: number
  /** Collapsed notes render as a title-bar-only strip. */
  collapsed: boolean
  /** Closed notes keep their content and placement but are not rendered. */
  visible: boolean
}

/** Music playback settings (host-persisted; the browser half plays). */
export interface TokenQuotaMusicSettings {
  /** Master switch — off by default so the plugin stays silent until enabled. */
  enabled: boolean
  /** Output volume 0..1. */
  volume: number
  /** Harmonic style of the live composition. */
  style: TokenQuotaMusicStyle
  /**
   * When true, the soundtrack only follows the currently-visible session;
   * background tasks (subagents, other open chats) stay silent. When false,
   * every session on the profile contributes its events (can sound busy with
   * concurrent work). On by default.
   */
  onlyCurrentSession: boolean
}

/** Default music settings: silent until the user flips the panel switch. */
export const TOKEN_QUOTA_DEFAULT_MUSIC: TokenQuotaMusicSettings = {
  enabled: false,
  volume: 0.5,
  style: 'pentatonic',
  onlyCurrentSession: true,
}

/**
 * One host action streamed to the browser over the plugin's SSE route
 * (`GET /token-quota/events`); the panel's music engine turns it into a note.
 * `sessionId` lets the client filter to the currently-visible session.
 */
export type TokenQuotaMusicAction =
  | { type: 'turn/start'; sessionId: string }
  | { type: 'turn/end'; sessionId: string; reason: string }
  | { type: 'step/start'; sessionId: string }
  | { type: 'request/header'; sessionId: string; provider: string; model: string }
  | { type: 'tool/call'; sessionId: string; name: string }
  | { type: 'tool/result'; sessionId: string; error: boolean }
  | { type: 'assistant/message'; sessionId: string; interrupted: boolean }
  | { type: 'assistant/attempt'; sessionId: string }

/**
 * Per-model daily-limit settings document shape. Keys are `provider/model`
 * and a value of `0` (or an absent key) means unlimited for that model.
 */
export interface TokenQuotaSettings {
  /**
   * Daily token caps keyed by `provider/model`. `0` or absent = unlimited.
   * Positive integers cap the combined input + output + cache token count
   * for the current UTC day.
   */
  limits: Record<string, number>
  /**
   * Model keys (`provider/model`) under active monitoring. An empty array
   * means EVERY model is monitored (the install default). Unmonitored models
   * are hidden from the panel, not metered, and never capped.
   */
  monitored: string[]
  /**
   * Behavior when a monitored, capped model hits its daily cap:
   * `'stop'` stops and prompts, `'switchQuota'` auto-switches to another
   * monitored capped-but-available model, `'switchAll'` auto-switches to
   * another monitored available model — capped models first, uncapped ones
   * as fallback. Only monitored models ever participate in a switch.
   */
  onFull: TokenQuotaFullAction
  /**
   * Whether the Host periodically queries the npm registry for a newer version
   * and surfaces an update notice in the panel. `true` by default.
   */
  checkUpdates: boolean
  /**
   * Client-side appearance preference: dim the floating panel while the
   * pointer is away (and more while typing) so the content behind stays
   * readable. `false` by default — the panel stays fully opaque.
   */
  dimWhenIdle: boolean
  /**
   * Daily reset moment (timezone + clock time). Absent = machine-local
   * midnight (the historical behaviour).
   */
  reset?: TokenQuotaReset
  /**
   * Live music output settings: a soundtrack composed from host actions
   * (request starts, tool calls, turn ends) and played through Web Audio or
   * an attached MIDI output. Off by default.
   */
  music: TokenQuotaMusicSettings
  /**
   * Provider account balance shown above the model list: enabled plus how
   * often the host polls the balance endpoint.
   */
  balance: TokenQuotaBalanceSettings
  /**
   * Voice transcription: mic in the composer plus the OpenAI-compatible
   * endpoint used to turn a recording into text. Disabled by default.
   */
  transcribe: TokenQuotaTranscribeSettings
  /** Local model hosting: Ollama endpoint and whether the feature is on. */
  localModel: TokenQuotaLocalModelSettings
  /**
   * Floating scratchpad notes owned by the panel. At most
   * {@link TOKEN_QUOTA_MAX_NOTES} are kept; content, title, placement, size
   * and collapsed/closed state all persist here so notes survive a reload.
   */
  notes: TokenQuotaNote[]
  /**
   * Preferred display order of model keys (`provider/model`), set by dragging
   * rows in the panel. Keys not listed here keep their catalog order after the
   * listed ones. Empty by default (pure catalog/alphabetical order).
   */
  order: string[]
}

/** Token-quota plugin configuration (the entry config doubles as the namespace). */
export interface TokenQuotaConfig
  extends Partial<Omit<TokenQuotaSettings, 'onFull'>> {
  /** Legacy `switchPriority` stays accepted in the schema; the runtime maps it. */
  onFull?: TokenQuotaFullAction | 'switchPriority'
  /**
   * Counter JSON file path. Defaults to `token-quota.json` under the Harness
   * home (`DSH_HOME` or `~/.dsh`).
   */
  storagePath?: string
}

/** One model's live quota row, as rendered in the floating panel. */
export interface TokenQuotaEntry {
  /** Stable key `provider/model`; also the settings-document key. */
  key: string
  /** Registered provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
  /** Tokens used today (input + output + cache). */
  used: number
  /** Daily cap; `0` means unlimited. */
  limit: number
}

/**
 * Upgrade availability, computed by the Host by querying the npm registry and
 * inspecting the running profile's install layout. Carried on the snapshot so
 * the panel can render an update notice and copy-ready upgrade commands.
 */
export interface TokenQuotaUpgrade {
  /** Latest published version; the Host only fills this in when it is newer than the running version. */
  latestVersion: string
  /**
   * Upgrade commands to run in the user's terminal, one entry per applicable
   * shell (macOS/Linux give one bash line; Windows gives cmd and PowerShell).
   */
  commands: string[]
  /**
   * How this plugin is installed: `registry` = a normal npm dependency (upgrade
   * via install), `link` = a local source path (upgrade via git pull + rebuild).
   */
  installKind: 'registry' | 'link'
}

/**
 * Full quota snapshot. The Host is the single fact source; the panel replaces
 * its whole view on each pull, so replay is order-independent.
 */
export interface TokenQuotaSnapshot {
  /** Reset-cycle key the counters belong to (`YYYY-MM-DD@HH:MM` in the reset timezone). */
  day: string
  /** Per-model rows, sorted by key. */
  entries: TokenQuotaEntry[]
  /** Upgrade availability; `null` when no newer version is known. */
  upgrade: TokenQuotaUpgrade | null
  /** Error from the most recent update check; `null` = no error (or never checked). */
  upgradeError: string | null
  /** Cached per-provider account balances; absent while disabled or before the first fetch. */
  balances?: TokenQuotaBalance[]
}

/** One historical daily usage record, shown in the log dialog. */
export interface TokenQuotaLogEntry {
  /** Reset-cycle key (`YYYY-MM-DD@HH:MM`) the record belongs to. */
  day: string
  /** Stable key `provider/model`. */
  key: string
  /** Registered provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
  /** Tokens used that cycle (input + output + cache). */
  used: number
}

/**
 * Full usage history: one entry per model per reset cycle with a record.
 * Independent of the monitored set — every metered model appears.
 */
export interface TokenQuotaLog {
  /** Entries sorted by day desc then key. */
  entries: TokenQuotaLogEntry[]
}

/** Build the stable per-model key shared by the counter, settings, and snapshot. */
export function tokenQuotaKey(provider: string, model: string): string {
  return `${provider}/${model}`
}
