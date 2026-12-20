/**
 * Daily per-model token quota enforcement and accounting for the harness.
 *
 * The service owns three responsibilities, all driven by the existing agent
 * and session extension points — no loop modification:
 *
 * 1. **Accounting** — folds each live session's `request/header` to learn the
 *    `provider/model` in use, and credits the combined input + output + cache
 *    token count of every `assistant/message` that reports provider usage into
 *    that model's current-UTC-day bucket. Counters persist to a JSON file
 *    under the Harness home and roll over automatically at UTC midnight.
 *
 * 2. **Enforcement** — on the `agent/request` waterfall it awaits the resolved
 *    call config, and when the selected model's daily usage is at or above its
 *    configured cap (a positive limit), it throws an {@link LlmError} with
 *    `TOKEN_QUOTA_EXCEEDED`, ending the turn before any provider request is
 *    dispatched. A limit of `0` (or no entry) leaves the model unlimited.
 *
 * 3. **Limits + pull** — per-model limits live in the settings document
 *    (`token-quota` namespace, written by the Web panel through the settings
 *    scope); every change re-reads them. The current snapshot is served to
 *    consumers over a plugin-owned HTTP route (`GET /token-quota`, registered
 *    on the existing `webServer` service when one exists); the browser panel
 *    polls it, so no core-Harness wiring or generated RPC contract is needed.
 *
 * The browser half (`src/client/`) renders a floating panel from the polled
 * snapshot and writes limits back through the settings scope; this module
 * stays browser-free (the optional route is plain node:http).
 *
 * @module @jxgame2020/dsh-token-quota
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Type-only side-effect: pulls agent/request and agent/pre-step Events augmentations
// the service listens to without importing any runtime value.
import '@deepseek-ai/dsh-agent'
// Type-only: pulls the ctx.settings Context merge (SettingsProvider).
import type {} from '@deepseek-ai/dsh-settings'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig, LlmModelInfo, LlmProviderInfo, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  TOKEN_QUOTA_EXCEEDED_CODE,
  tokenQuotaKey,
  type TokenQuotaConfig,
  type TokenQuotaBalance,
  type TokenQuotaEntry,
  type TokenQuotaLog,
  type TokenQuotaLogEntry,
  type TokenQuotaMusicAction,
  type TokenQuotaMusicStyle,
  type TokenQuotaNote,
  type TokenQuotaReset,
  type TokenQuotaSettings,
  type TokenQuotaSnapshot,
  type TokenQuotaUpgrade,
  TOKEN_QUOTA_DEFAULT_MUSIC,
  TOKEN_QUOTA_MAX_NOTES,
  TOKEN_QUOTA_DEFAULT_BALANCE,
  TOKEN_QUOTA_DEFAULT_TRANSCRIBE,
  TOKEN_QUOTA_DEFAULT_LOCAL_MODEL,
} from './types.ts'
import { splitTokenQuotaKey } from './invariant.ts'

/** Inlined at build time (tsdown `define`) from package.json; undefined in the type-check-only host build. */
declare const __TOKEN_QUOTA_VERSION__: string | undefined

/** The plugin's package name, used to locate the profile dependency and the registry endpoint. */
const PACKAGE_NAME = '@jxgame2020/dsh-token-quota'

/** npm registry endpoint for the plugin's latest version. */
const REGISTRY_LATEST_URL = 'https://registry.npmjs.org/@jxgame2020%2Fdsh-token-quota/latest'

/** How often the Host re-checks for a newer version when update checks are enabled. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Map a detected package manager to its install verb. */
function installVerb(manager: string): string {
  switch (manager) {
    case 'pnpm': return 'pnpm add'
    case 'yarn': return 'yarn add'
    case 'bun': return 'bun add'
    default: return 'npm install'
  }
}

/**
 * Build the registry upgrade command(s) for the running OS. macOS/Linux get one
 * bash line; Windows gets a cmd line and a PowerShell line (the Host cannot tell
 * which shell the user opens, so both are offered).
 */
function registryUpgradeCommands(profileDir: string, manager: string): string[] {
  const verb = installVerb(manager)
  const target = `${PACKAGE_NAME}@latest`
  if (process.platform === 'win32') {
    return [
      `cd /d "${profileDir}" && ${verb} ${target}`,
      `cd "${profileDir}"; ${verb} ${target}`,
    ]
  }
  return [`cd "${profileDir}" && ${verb} ${target}`]
}

/** Build the upgrade command for a local `link:`/`file:` install (git pull + rebuild). */
function linkUpgradeCommands(linkPath: string): string[] {
  return [`git -C "${linkPath}" pull`]
}

/**
 * Detect the profile's package manager; defaults to npm.
 *
 * Lockfiles alone are unreliable: a profile can accumulate several of them over
 * time (e.g. a leftover `pnpm-lock.yaml` next to a fresh `package-lock.json`
 * after switching from pnpm to npm), and a bare existence check then reports
 * the WRONG manager. Instead, look at the installer fingerprints inside
 * `node_modules` — each manager leaves a marker when it actually installs —
 * and pick the most recently touched one. Only if no marker exists fall back
 * to comparing lockfile mtimes.
 */
function detectManager(dir: string): string {
  const stat = (path: string): number | undefined => {
    try {
      return statSync(path).mtimeMs
    } catch {
      return undefined
    }
  }
  // Installer fingerprints inside node_modules, by manager.
  const fingerprints: Array<[string, string]> = [
    ['node_modules/.pnpm', 'pnpm'],
    ['node_modules/.bun', 'bun'],
    ['node_modules/.package-lock.json', 'npm'],
    ['node_modules/.yarn-integrity', 'yarn'],
  ]
  let best: { manager: string; mtime: number } | undefined
  for (const [rel, manager] of fingerprints) {
    const mtime = stat(join(dir, rel))
    if (mtime !== undefined && (best === undefined || mtime > best.mtime)) {
      best = { manager, mtime }
    }
  }
  if (best !== undefined) return best.manager
  // Fallback: the most recently modified lockfile.
  const lockfiles: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
  ]
  for (const [rel, manager] of lockfiles) {
    const mtime = stat(join(dir, rel))
    if (mtime !== undefined && (best === undefined || mtime > best.mtime)) {
      best = { manager, mtime }
    }
  }
  return best?.manager ?? 'npm'
}

/**
 * Locate the profile directory that declares this plugin as a dependency, along
 * with how it is installed and which package manager manages it. Returns
 * `undefined` when no profile declares the plugin (e.g. a bundle-managed mount).
 */
function findProfile(): { dir: string; installKind: 'registry' | 'link'; linkPath?: string; manager: string } | undefined {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  const profilesDir = join(home, 'profiles')
  let names: string[]
  try {
    names = readdirSync(profilesDir)
  } catch {
    return undefined
  }
  for (const name of names) {
    const dir = join(profilesDir, name)
    const manifestPath = join(dir, 'package.json')
    try {
      if (!statSync(manifestPath).isFile()) continue
    } catch {
      continue
    }
    let manifest: { dependencies?: Record<string, string> }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
    } catch {
      continue
    }
    const dep = manifest.dependencies?.[PACKAGE_NAME]
    if (dep === undefined) continue
    const manager = detectManager(dir)
    if (dep.startsWith('link:') || dep.startsWith('file:')) {
      return { dir, installKind: 'link', linkPath: dep.replace(/^(link|file):/, ''), manager }
    }
    return { dir, installKind: 'registry', manager }
  }
  return undefined
}

/** True when `latest` is a strictly higher dotted numeric version than `current`. */
function isNewer(latest: string, current: string): boolean {
  const parse = (version: string): number[] => version
    .replace(/^v/, '')
    .split('.')
    .map(part => Number.parseInt(part, 10) || 0)
  const left = parse(latest)
  const right = parse(current)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    if (l > r) return true
    if (l < r) return false
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The token-quota service (`@jxgame2020/dsh-token-quota`). */
    tokenQuota: TokenQuotaService
  }
}

/** Settings schema resolving the per-model daily caps document. */
/** Settings fields. Every one is `volatile`: the Harness settings contract only
 *  allows a form edit to write a node declared live, and these are exactly the
 *  values the panel edits at runtime. */
const TOKEN_QUOTA_SETTINGS_FIELDS = {
  limits: z.dict(z.number().step(1).min(0)).default({}).volatile(),
  monitored: z.array(z.string()).default([]).volatile(),
  // `switchPriority` is a legacy value accepted for documents saved by older
  // plugin versions; the runtime normalizes it to `switchAll` (see
  // settingsSource below) so existing users keep auto-switching behavior
  // without reconfiguring.
  onFull: z.union(['stop', 'switchQuota', 'switchAll', 'switchPriority']).default('stop').volatile(),
  checkUpdates: z.boolean().default(true).volatile(),
  // Client-side appearance preference; the host only stores it.
  dimWhenIdle: z.boolean().default(false).volatile(),
  // Drag-to-reorder: display order of model keys, written by the panel.
  order: z.array(z.string()).default([]).volatile(),
  // Floating scratchpad notes: the panel owns them, the host stores them.
  notes: z.array(z.object({
    id: z.string(),
    title: z.string().default(''),
    text: z.string().default(''),
    x: z.number().default(80),
    y: z.number().default(80),
    width: z.number().default(220),
    height: z.number().default(220),
    collapsed: z.boolean().default(false),
    visible: z.boolean().default(true),
  })).default([]).volatile(),
  // `reset` is a user-facing preference outside the validated surface: the
  // panel writes it and the host validates the shape at runtime. `z.any` with
  // a null default keeps it out of the strict fields above.
  reset: z.any().default(null).volatile(),
  // Live music: host persists the document, the browser half plays it.
  music: z.object({
    enabled: z.boolean().default(TOKEN_QUOTA_DEFAULT_MUSIC.enabled),
    volume: z.number().min(0).max(1).default(TOKEN_QUOTA_DEFAULT_MUSIC.volume),
    style: z.union(['major', 'minor', 'pentatonic']).default(TOKEN_QUOTA_DEFAULT_MUSIC.style),
    onlyCurrentSession: z.boolean().default(TOKEN_QUOTA_DEFAULT_MUSIC.onlyCurrentSession),
  }).default({ ...TOKEN_QUOTA_DEFAULT_MUSIC }).volatile(),
  // Account balance: host polls the provider endpoint, panel displays it.
  balance: z.object({
    enabled: z.boolean().default(TOKEN_QUOTA_DEFAULT_BALANCE.enabled),
    pollMinutes: z.number().min(1).max(120).default(TOKEN_QUOTA_DEFAULT_BALANCE.pollMinutes),
  }).default({ ...TOKEN_QUOTA_DEFAULT_BALANCE }).volatile(),
  // Local model hosting: an Ollama endpoint plus the stable proxy path the
  // plugin serves at /local-llm/v1/*.
  localModel: z.object({
    enabled: z.boolean().default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.enabled),
    enginePath: z.string().default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.enginePath),
    modelPath: z.string().default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.modelPath),
    port: z.number().min(1024).max(65535).default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.port),
    contextSize: z.number().min(512).max(1048576).default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.contextSize),
    maxTokens: z.number().min(64).max(1048576).default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.maxTokens),
    idleTimeoutMinutes: z.number().min(1).max(240).default(TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.idleTimeoutMinutes),
  }).default({ ...TOKEN_QUOTA_DEFAULT_LOCAL_MODEL }).volatile(),
  // Voice transcription: the browser records and the host forwards the audio
  // to an OpenAI-compatible endpoint.
  transcribe: z.object({
    enabled: z.boolean().default(TOKEN_QUOTA_DEFAULT_TRANSCRIBE.enabled),
    baseURL: z.string().default(TOKEN_QUOTA_DEFAULT_TRANSCRIBE.baseURL),
    apiKeyEnv: z.string().default(TOKEN_QUOTA_DEFAULT_TRANSCRIBE.apiKeyEnv),
    model: z.string().default(TOKEN_QUOTA_DEFAULT_TRANSCRIBE.model),
  }).default({ ...TOKEN_QUOTA_DEFAULT_TRANSCRIBE }).volatile(),
} as const


/** Serialized counter file shape. */
interface PersistedQuota {
  /** Reset-cycle key the counters belong to. */
  cycle: string
  /** Per-model combined token usage for the current cycle. */
  usage: Record<string, number>
  /** Archived per-cycle usage history: cycle key -> model key -> tokens. */
  history: Record<string, Record<string, number>>
}

/** Two-digit zero-pad helper. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** The machine's own UTC offset in whole hours (default reset timezone). */
function localOffsetHours(now: Date = new Date()): number {
  return -now.getTimezoneOffset() / 60
}

/**
 * Resolve the reset-cycle key a timestamp belongs to: the `YYYY-MM-DD@HH:MM`
 * label (in the configured timezone) of the cycle whose `hour:minute` reset
 * moment contains the timestamp. With the default config (machine timezone,
 * 00:00) this reproduces the historical "resets at machine midnight".
 */
function cycleKey(now: Date, reset: TokenQuotaReset): string {
  const offsetMs = reset.offsetHours * 3_600_000
  const zoned = new Date(now.getTime() + offsetMs)
  const zonedDayStartUtc = Date.UTC(
    zoned.getUTCFullYear(), zoned.getUTCMonth(), zoned.getUTCDate(),
  ) - offsetMs
  const resetMinutes = reset.hour * 60 + reset.minute
  const cycleStartToday = zonedDayStartUtc + resetMinutes * 60_000
  const cycleStartUtc = now.getTime() >= cycleStartToday
    ? cycleStartToday
    : cycleStartToday - 86_400_000
  const startZoned = new Date(cycleStartUtc + offsetMs)
  return `${startZoned.getUTCFullYear()}-${pad2(startZoned.getUTCMonth() + 1)}-${pad2(startZoned.getUTCDate())}@${pad2(reset.hour)}:${pad2(reset.minute)}`
}

/** Default counter file under the Harness home (overridable through config). */
function defaultStoragePath(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'token-quota.json')
}

/** Combined input + output + cache token count of one provider usage report. */
function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/**
 * Daily token-quota service.
 *
 * Mount it beside the other rows (`@jxgame2020/dsh-token-quota`) and write
 * per-model limits through the `token-quota` settings namespace.
 */
/** Balance-endpoint families the host knows how to query. */
type BalanceKind = 'deepseek' | 'teamorouter'

/**
 * One provider the host can query for account balance, discovered from the
 * model directory rather than hard-coded. `keyEnv` is the credential reference
 * (environment-variable name) that provider declared as its `apiKeyEnv`, and
 * `baseURL` is the provider's own endpoint base. `kind` selects the balance
 * endpoint path and the response shape.
 */
interface BalanceSource {
  provider: string
  keyEnv: string
  baseURL: string
  kind: BalanceKind
}

/** DeepSeek's public API host; used to recognise DeepSeek-family providers. */
const DEEPSEEK_BALANCE_HOST = 'api.deepseek.com'
/** TeamoRouter's host; its model and billing endpoints share this domain. */
const TEAMOROUTER_HOST = 'teamorouter.cn'

/**
 * Credential reference each family's adapter falls back to when the provider
 * entry declares no `apiKeyEnv` (e.g. `llm-deepseek`, whose adapter resolves
 * DEEPSEEK_API_KEY internally). Querying that same reference is what makes such
 * a provider represent the same account the model calls are billed to.
 */
const DEFAULT_BALANCE_KEY_ENV: Record<BalanceKind, string> = {
  deepseek: 'DEEPSEEK_API_KEY',
  teamorouter: 'TEAMO_ROUTER_API_KEY',
}


/** Read a config field that may be a live volatile accessor. */
function readField<T>(field: T | { get: () => T } | undefined): T | undefined {
  if (field === undefined || field === null) return undefined
  const accessor = field as { get?: () => T }
  return typeof accessor.get === 'function' ? accessor.get() : field as T
}

/** Fallback currency per family, used before the first successful fetch. */
const BALANCE_DEFAULT_CURRENCY: Record<BalanceKind, string> = {
  deepseek: 'CNY',
  teamorouter: 'USD',
}

/**
 * Recognise which balance family a provider belongs to, from its endpoint, its
 * credential reference, or its route id. Returns undefined for providers whose
 * balance this plugin cannot query.
 * @param provider - registered provider route id.
 * @param keyEnv - the provider's declared `apiKeyEnv`, when it has one.
 * @param baseURL - the provider's endpoint base, when it declares one.
 * @returns the matching family, or undefined.
 */
function balanceKindOf(
  provider: string,
  keyEnv: string | undefined,
  baseURL: string | undefined,
): BalanceKind | undefined {
  const host = (baseURL ?? '').toLowerCase()
  const key = (keyEnv ?? '').toUpperCase()
  const id = provider.toLowerCase()
  if (host.includes(DEEPSEEK_BALANCE_HOST) || key.startsWith('DEEPSEEK') || id.startsWith('deepseek')) {
    return 'deepseek'
  }
  if (host.includes(TEAMOROUTER_HOST) || key.includes('TEAMO') || id.includes('teamo')) {
    return 'teamorouter'
  }
  return undefined
}

/**
 * The balance endpoint for one family. TeamoRouter serves billing from the apex
 * host while its model endpoint lives on the `api.` subdomain, so the host is
 * rewritten rather than concatenated.
 * @param kind - balance family.
 * @param baseURL - the provider's model endpoint base.
 * @returns the absolute balance URL.
 */
function balanceURLOf(kind: BalanceKind, baseURL: string): string {
  const base = baseURL.replace(/\/+$/, '')
  if (kind === 'teamorouter') {
    return `${base.replace('//api.teamorouter.cn', '//teamorouter.cn')}/billing/balance`
  }
  return `${base}/user/balance`
}

/** Read a number out of a wire field that may be a string or a number. */
function balanceNum(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && value !== '' ? Number(value)
    : NaN
  return Number.isFinite(n) ? n : fallback
}

/** One parsed balance payload, normalised across families. */
interface ParsedBalance {
  currency: string
  total: number
  granted?: number
  toppedUp?: number
  isAvailable: boolean
}

/**
 * DeepSeek: `{ is_available, balance_infos: [{ currency, total_balance,
 * granted_balance, topped_up_balance }] }`.
 */
function parseDeepseekBalance(data: unknown): ParsedBalance {
  const record = (data ?? {}) as { is_available?: unknown; balance_infos?: unknown }
  const first = Array.isArray(record.balance_infos)
    ? record.balance_infos[0] as Record<string, unknown> | undefined
    : undefined
  return {
    currency: typeof first?.currency === 'string' && first.currency !== '' ? first.currency : 'CNY',
    total: balanceNum(first?.total_balance),
    granted: balanceNum(first?.granted_balance),
    toppedUp: balanceNum(first?.topped_up_balance),
    isAvailable: record.is_available !== false,
  }
}

/**
 * TeamoRouter: `{ balance: { value: "85.320000", currency: "USD" } }`. The
 * account is identified by the API key, so there is no availability flag.
 */
function parseTeamorouterBalance(data: unknown): ParsedBalance {
  const record = (data ?? {}) as { balance?: unknown }
  const balance = record.balance !== null && typeof record.balance === 'object'
    ? record.balance as { value?: unknown; currency?: unknown }
    : undefined
  return {
    currency: typeof balance?.currency === 'string' && balance.currency !== '' ? balance.currency : 'USD',
    total: balanceNum(balance?.value),
    isAvailable: true,
  }
}

export class TokenQuotaService extends Service {
  static Config = z.object({
    storagePath: z.string().default(''),
    ...TOKEN_QUOTA_SETTINGS_FIELDS,
  }) as unknown as z<TokenQuotaConfig>

  private readonly storagePath: string
  private reset: TokenQuotaReset = {
    offsetHours: localOffsetHours(),
    hour: 0,
    minute: 0,
  }
  private cycle = cycleKey(new Date(), this.reset)
  private usage: Record<string, number> = {}
  private history: Record<string, Record<string, number>> = {}
  private limits: Record<string, number> = {}
  private monitored: Set<string> | undefined = undefined
  /** The live config object this instance runs with (volatile fields update in place). */
  private runtimeConfig: TokenQuotaConfig | undefined

  /** Settings resolved from this plugin entry's own config (see applySettings). */
  private resolvedSettings: TokenQuotaSettings = { limits: {}, monitored: [], onFull: 'stop', checkUpdates: true, dimWhenIdle: false, music: { ...TOKEN_QUOTA_DEFAULT_MUSIC }, order: [], notes: [], balance: { ...TOKEN_QUOTA_DEFAULT_BALANCE }, transcribe: { ...TOKEN_QUOTA_DEFAULT_TRANSCRIBE }, localModel: { ...TOKEN_QUOTA_DEFAULT_LOCAL_MODEL } }

  /** The settings document this instance runs with. */
  private settingsSource = (): TokenQuotaSettings => this.resolvedSettings

  /**
   * Normalize this entry's config into the plugin's settings shape and apply
   * it. Called once per instantiation: a settings write from the panel reloads
   * the entry, so this is the live-apply path that used to be an onChange
   * callback.
   * @param config - the plugin entry config (Config schema, defaults applied).
   */
  private applySettings(config: TokenQuotaConfig): void {
    // Volatile config fields are live accessors, so read through readField()
    // rather than assuming plain values.
    this.runtimeConfig = config
    const raw = config as unknown as Record<string, unknown>
    const field = <T>(key: string): T | undefined =>
      readField(raw[key] as T | { get: () => T } | undefined)
    const limits = field<Record<string, number>>('limits') ?? {}
    const monitored = field<string[]>('monitored') ?? []
    const onFullRaw = field<string>('onFull')
    const order = field<string[]>('order') ?? []
    const notes = field<TokenQuotaNote[]>('notes') ?? []
    const balance = field<{ enabled?: boolean; pollMinutes?: number }>('balance')
    const transcribe = field<{
      enabled?: boolean
      baseURL?: string
      apiKeyEnv?: string
      model?: string
    }>('transcribe')
    const music = field<{
      enabled?: boolean
      volume?: number
      style?: TokenQuotaMusicStyle
      onlyCurrentSession?: boolean
    }>('music')
    const localModel = field<{ enabled?: boolean; enginePath?: string; modelPath?: string; port?: number; contextSize?: number; maxTokens?: number; idleTimeoutMinutes?: number }>('localModel')
    const resetValue = field<TokenQuotaReset>('reset')
    const settings: TokenQuotaSettings = {
      limits,
      monitored,
      onFull: onFullRaw === 'switchPriority' ? 'switchAll' : ((onFullRaw ?? 'stop') as TokenQuotaSettings['onFull']),
      checkUpdates: field<boolean>('checkUpdates') ?? true,
      dimWhenIdle: field<boolean>('dimWhenIdle') ?? false,
      order: Array.isArray(order) ? order : [],
      balance: {
        enabled: balance?.enabled ?? TOKEN_QUOTA_DEFAULT_BALANCE.enabled,
        pollMinutes: typeof balance?.pollMinutes === 'number'
          ? Math.max(1, Math.min(120, Math.round(balance.pollMinutes)))
          : TOKEN_QUOTA_DEFAULT_BALANCE.pollMinutes,
      },
      transcribe: {
        enabled: transcribe?.enabled ?? TOKEN_QUOTA_DEFAULT_TRANSCRIBE.enabled,
        baseURL: typeof transcribe?.baseURL === 'string' && transcribe.baseURL !== ''
          ? transcribe.baseURL.replace(/\/+$/, '')
          : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.baseURL,
        apiKeyEnv: typeof transcribe?.apiKeyEnv === 'string' && transcribe.apiKeyEnv !== ''
          ? transcribe.apiKeyEnv
          : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.apiKeyEnv,
        model: typeof transcribe?.model === 'string' && transcribe.model !== ''
          ? transcribe.model
          : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.model,
      },
      music: {
        enabled: music?.enabled ?? TOKEN_QUOTA_DEFAULT_MUSIC.enabled,
        volume: music?.volume ?? TOKEN_QUOTA_DEFAULT_MUSIC.volume,
        style: music?.style ?? TOKEN_QUOTA_DEFAULT_MUSIC.style,
        onlyCurrentSession: music?.onlyCurrentSession ?? TOKEN_QUOTA_DEFAULT_MUSIC.onlyCurrentSession,
      },
      localModel: {
        enabled: localModel?.enabled ?? TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.enabled,
        enginePath: typeof localModel?.enginePath === 'string' ? localModel.enginePath : '',
        modelPath: typeof localModel?.modelPath === 'string' ? localModel.modelPath : '',
        port: typeof localModel?.port === 'number'
          ? Math.max(1024, Math.min(65535, Math.round(localModel.port)))
          : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.port,
        contextSize: typeof localModel?.contextSize === 'number'
          ? Math.max(512, Math.min(1048576, Math.round(localModel.contextSize)))
          : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.contextSize,
        maxTokens: typeof localModel?.maxTokens === 'number'
          ? Math.max(64, Math.min(1048576, Math.round(localModel.maxTokens)))
          : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.maxTokens,
        idleTimeoutMinutes: typeof localModel?.idleTimeoutMinutes === 'number'
          ? Math.max(1, Math.min(240, Math.round(localModel.idleTimeoutMinutes)))
          : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.idleTimeoutMinutes,
      },
      notes: Array.isArray(notes) ? notes.slice(0, TOKEN_QUOTA_MAX_NOTES) : [],
      ...resetValue !== undefined && resetValue !== null ? { reset: resetValue } : {},
    }
    this.resolvedSettings = settings

    // Live-apply the parts the service acts on.
    this.limits = { ...settings.limits }
    this.monitored = settings.monitored.length > 0 ? new Set(settings.monitored) : undefined
    this.checkUpdates = settings.checkUpdates
    const balanceEnabled = settings.balance.enabled
    const turnedOn = balanceEnabled && !this.balanceEnabled
    this.balanceEnabled = balanceEnabled
    if (!balanceEnabled) this.balances.clear()
    const configured = settings.reset
    if (configured !== undefined
      && typeof configured === 'object'
      && configured !== null
      && typeof (configured as TokenQuotaReset).offsetHours === 'number'
      && typeof (configured as TokenQuotaReset).hour === 'number'
      && typeof (configured as TokenQuotaReset).minute === 'number') {
      this.reset = {
        offsetHours: Math.max(-12, Math.min(14, Math.round(configured.offsetHours))),
        hour: Math.max(0, Math.min(23, Math.round(configured.hour))),
        minute: Math.max(0, Math.min(59, Math.round(configured.minute))),
      }
    } else {
      this.reset = { offsetHours: localOffsetHours(), hour: 0, minute: 0 }
    }
    this.rollCycleIfNeeded()
    // Turning balance polling on fetches immediately so the panel has numbers.
    if (turnedOn) void this.refreshAllBalances()
  }
  /** Whether update checks are enabled (mirrors the settings document). */
  private checkUpdates = true
  /** Cached upgrade availability; recomputed by {@link refreshUpgrade}. */
  private upgrade: TokenQuotaUpgrade | null = null
  /** Error message from the most recent update check; null = no error. */
  private upgradeError: string | null = null
  /** Timer for the periodic update check. */
  private updateTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the account balance is enabled (mirrors the settings document). */
  private balanceEnabled = TOKEN_QUOTA_DEFAULT_BALANCE.enabled
  /** Cached per-provider account balances, served in the snapshot. */
  private balances = new Map<string, TokenQuotaBalance>()
  /** Timer for the periodic balance poll. */
  private balanceTimer: ReturnType<typeof setTimeout> | undefined
  /** In-flight balance refreshes by provider, to coalesce overlapping triggers. */
  private balanceFetches = new Map<string, Promise<void>>()
  /** In-flight update check, to coalesce the periodic and manual triggers. */
  private upgradeCheck: Promise<void> | undefined
  /** Per-session folded model key from the latest `request/header`. */
  private readonly headerKeys = new WeakMap<Session, string | undefined>()
  private writeTimer: ReturnType<typeof setTimeout> | undefined
  /** Cached model directory: list of providers and their models, refreshed lazily. */
  private cachedModels: Array<{ provider: string; model: string }> = []
  private modelsCachedAt = 0
  /** How long to reuse the cached model directory before refreshing (30s). */
  private static readonly MODEL_CACHE_TTL_MS = 30_000
  /** Disposer for the optional HTTP snapshot route (`GET /token-quota`). */
  private disposeRoute: (() => void) | undefined
  /** Disposer for the optional usage-history route (`GET /token-quota/log`). */
  private disposeRouteLog: (() => void) | undefined
  /** Disposer for the optional manual-check route (`POST /token-quota/check-updates`). */
  private disposeRouteCheck: (() => void) | undefined
  /** Disposer for the optional clear-log route (`POST /token-quota/clear-log`). */
  private disposeRouteClear: (() => void) | undefined
  /** Disposer for the optional balance-refresh route (`POST /token-quota/refresh-balance`). */
  private disposeRouteBalance: (() => void) | undefined
  /** Disposer for the voice transcription route (`POST /token-quota/transcribe`). */
  private disposeRouteTranscribe: (() => void) | undefined
  /** Disposers for the local-model hosting routes. */
  private disposeRouteLocal: (() => void) | undefined
  private disposeRouteLocalLoad: (() => void) | undefined
  private disposeRouteLocalEject: (() => void) | undefined
  private disposeRouteLocalBrowse: (() => void) | undefined
  private disposeRouteLocalPick: (() => void) | undefined
  private disposeRouteLocalRegister: (() => void) | undefined
  private disposeRouteLocalV1: (() => void) | undefined
  /** Disposer for the optional music-event route (`GET /token-quota/events`, SSE). */
  private disposeRouteEvents: (() => void) | undefined
  /** Live SSE subscribers receiving streamed music actions. */
  private readonly musicClients = new Set<ServerResponse>()
  /** Disposer for the webServer-arrival watcher when the service mounts later. */
  private disposeRouteWatcher: (() => void) | undefined

  /**
   * @param ctx - owning context (events and the settings section register on it).
   * @param config - optional counter path.
   */
  constructor(ctx: Context, config: TokenQuotaConfig = {}) {
    super(ctx, 'tokenQuota')
    this.storagePath = config.storagePath !== undefined && config.storagePath.length > 0
      ? config.storagePath
      : defaultStoragePath()
    this.load()

    // This Harness version exposes a plugin's Config AS its settings namespace:
    // the panel writes through `remote.settings`, the loader re-applies this
    // entry, and the live-apply work that used to hang off `installSection`'s
    // onChange callback happens once per instantiation instead.
    this.applySettings(config)
    // A volatile settings write does NOT reload the entry: the loader updates
    // the live config accessors and emits this event, so re-apply from them.
    ;(ctx as unknown as { on: (event: string, listener: () => void) => void })
      .on('loader/volatile-update', () => {
        if (this.runtimeConfig !== undefined) this.applySettings(this.runtimeConfig)
      })

    // Snapshot route: optional — only mounted when a webServer service exists
    // (the Web profile); headless deployments keep the enforcement without it.
    this.tryMountRoute()
    if (this.disposeRoute === undefined) {
      this.disposeRouteWatcher = ctx.on('internal/service', (name) => {
        if (name === 'webServer') this.tryMountRoute()
      })
    }

    // Accounting: learn the model from each request header, credit usage on
    // every provider-reported assistant message for that model.
    ctx.on('session/event', (session, event) => {
      this.onSessionEvent(session, event)
    })

    // For every newly created agent, install an agent-scoped enforcement
    // listener at the OUTERMOST position of the `agent/request` waterfall
    // (`prepend: true`). The waterfall runs outermost-first, so this listener
    // awaits the api-proxy model-selection listener (registered during agent
    // setup, innermost) and therefore sees the user's ACTUAL selected model —
    // not the agent's creation-time default. A manual switch in the panel or
    // the composer's model picker then correctly bypasses an exhausted model,
    // and when the configured strategy allows it, an automatic switch here
    // returns a rewritten config with no outer listener left to override it.
    ctx.on('agent/created', ({ agent }) => {
      agent.ctx.on(
        'agent/request',
        async (payload, next) => this.onRequest(payload, next),
        { prepend: true },
      )
    })

    // Update checks: start the periodic registry poll now (idempotent — the
    // settings onChange above may already have started it once the document
    // resolved; this guarantees a check even when the document arrives later).
    this.syncUpdateChecking()
    // Account balance: schedule its poll and fetch once now (cheap; the panel
    // gets a number immediately even before the settings document resolves).
    this.syncBalancePolling()
    if (this.balanceEnabled) void this.refreshAllBalances()

    ctx.effect(() => () => { this.disposeLocal() }, 'token-quota: flush on unload')
  }

  /** Serve the current snapshot over the plugin-owned HTTP route. */
  private tryMountRoute(): void {
    const server = this.ctx.get('webServer') as { register: (route: {
      kind: 'exact' | 'prefix'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => void
    }) => () => void } | undefined
    if (server === undefined || this.disposeRoute !== undefined) return
    this.disposeRoute = server.register({
      kind: 'exact',
      path: '/token-quota',
      handler: (_req, res) => {
        const body = JSON.stringify(this.readSnapshot())
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    this.disposeRouteLog = server.register({
      kind: 'exact',
      path: '/token-quota/log',
      handler: (_req, res) => {
        const body = JSON.stringify(this.readLog())
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    this.disposeRouteCheck = server.register({
      kind: 'exact',
      path: '/token-quota/check-updates',
      handler: (_req, res) => {
        void this.refreshUpgrade().finally(() => {
          const body = JSON.stringify(this.readSnapshot())
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(body)
        })
      },
    })
    this.disposeRouteBalance = server.register({
      kind: 'exact',
      path: '/token-quota/refresh-balance',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk) => { chunks.push(Buffer.from(chunk)) })
        req.on('end', () => {
          let provider: string | undefined
          try {
            const raw = Buffer.concat(chunks).toString('utf8')
            if (raw !== '') {
              const parsed: unknown = JSON.parse(raw)
              if (typeof parsed === 'object' && parsed !== null
                && typeof (parsed as { provider?: unknown }).provider === 'string') {
                provider = (parsed as { provider: string }).provider
              }
            }
          } catch {
            // Malformed body: fall back to refreshing everything.
          }
          const task = provider !== undefined
            ? this.refreshProviderBalance(provider)
            : this.refreshAllBalances()
          void task.finally(() => {
            const body = JSON.stringify(this.readSnapshot())
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(body)
          })
        })
      },
    })
    this.disposeRouteTranscribe = server.register({
      kind: 'exact',
      path: '/token-quota/transcribe',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        void this.handleTranscribe(req).then(
          (result) => {
            if (result.ok) {
              res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              res.end(JSON.stringify({ text: result.text }))
            } else {
              res.writeHead(result.status)
              res.end(result.message)
            }
          },
          (error) => {
            res.writeHead(500)
            res.end(error instanceof Error ? error.message : String(error))
          },
        )
      },
    })
    // --- Local model hosting (Ollama + stable proxy path) -------------------
    this.disposeRouteLocal = server.register({
      kind: 'exact',
      path: '/local-llm/status',
      handler: (req, res) => {
        void Promise.resolve(this.localModelStatus(req.headers.host ?? '127.0.0.1:3080')).then(
          (payload) => {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          },
          (error) => {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
          },
        )
      },
    })
    this.disposeRouteLocalLoad = server.register({
      kind: 'exact',
      path: '/local-llm/load',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        const result = this.loadLocalModel()
        res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      },
    })
    this.disposeRouteLocalEject = server.register({
      kind: 'exact',
      path: '/local-llm/eject',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        this.ejectLocalModel()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      },
    })
    this.disposeRouteLocalPick = server.register({
      kind: 'exact',
      path: '/local-llm/pick-file',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        void this.pickLocalModelFile().then(
          (result) => {
            res.writeHead(result.error !== undefined ? 400 : 200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(result))
          },
          (error) => {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ path: null, error: error instanceof Error ? error.message : String(error) }))
          },
        )
      },
    })
    this.disposeRouteLocalBrowse = server.register({
      kind: 'exact',
      path: '/local-llm/browse',
      handler: (req, res) => {
        const query = new URL(req.url ?? '/', 'http://local').searchParams.get('path')
        const payload = this.browseLocalModels(query)
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
      },
    })
    this.disposeRouteLocalRegister = server.register({
      kind: 'exact',
      path: '/local-llm/register',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        void this.registerLocalProvider(req.headers.host ?? '127.0.0.1:3080').then(
          (result) => {
            res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json' })
            res.end(JSON.stringify(result))
          },
          (error) => {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }))
          },
        )
      },
    })
    // Stable path for DSH and any other OpenAI-compatible client: everything
    // under /local-llm/v1 is streamed straight through to Ollama's /v1.
    this.disposeRouteLocalV1 = server.register({
      kind: 'prefix',
      path: '/local-llm/v1',
      handler: (req, res) => {
        void this.proxyLocalModel(req, res)
      },
    })
    this.disposeRouteClear = server.register({
      kind: 'exact',
      path: '/token-quota/clear-log',
      handler: (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405); res.end()
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (chunk) => { chunks.push(Buffer.from(chunk)) })
        req.on('end', () => {
          let before = ''
          try {
            const raw = Buffer.concat(chunks).toString('utf8')
            if (raw.length > 0) {
              const payload = JSON.parse(raw) as { before?: string }
              before = typeof payload.before === 'string' ? payload.before : ''
            }
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'bad payload' }))
            return
          }
          const updated = this.clearLogBefore(before)
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(updated))
        })
      },
    })
    this.disposeRouteEvents = server.register({
      kind: 'exact',
      path: '/token-quota/events',
      handler: (req, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'connection': 'keep-alive',
        })
        this.musicClients.add(res)
        res.write(': token-quota music stream\n\n')
        // Heartbeat: the client uses this to detect a dead stream and stop
        // the soundtrack (a stuck drone is worse than no music). SSE comments
        // don't fire client listeners, so send a named event.
        const hb = setInterval(() => {
          try { res.write('event: hb\ndata: 1\n\n') } catch { clearInterval(hb) }
        }, 5000)
        req.on('close', () => {
          clearInterval(hb)
          this.musicClients.delete(res)
        })
      },
    })
  }

  /** Broadcast one action to every open SSE music subscriber. */
  private pushMusicAction(action: TokenQuotaMusicAction): void {
    if (this.musicClients.size === 0) return
    const data = `event: action\ndata: ${JSON.stringify(action)}\n\n`
    for (const res of this.musicClients) {
      try { res.write(data) } catch { this.musicClients.delete(res) }
    }
  }

  /** Query the npm registry and rebuild the cached upgrade info (coalesced). */
  private refreshUpgrade(): Promise<void> {
    if (!this.checkUpdates) {
      this.upgrade = null
      return Promise.resolve()
    }
    if (this.upgradeCheck !== undefined) return this.upgradeCheck
    this.upgradeCheck = this.doRefreshUpgrade().finally(() => {
      this.upgradeCheck = undefined
    })
    return this.upgradeCheck
  }

  private async doRefreshUpgrade(): Promise<void> {
    const current = __TOKEN_QUOTA_VERSION__
    if (current === undefined || current === '') {
      this.upgrade = null
      this.upgradeError = null
      return
    }
    let latest: string | undefined
    try {
      // NOTE: do NOT send `accept: application/vnd.npm.install-v1+json` here —
      // that install-manifest media type gets 406 from some proxies/mirrors/CDNs.
      // Plain JSON works everywhere and still carries the `version` field.
      const response = await fetch(REGISTRY_LATEST_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        this.upgrade = null
        this.upgradeError = `registry responded ${response.status} ${response.statusText}`
        return
      }
      const manifest = await response.json() as { version?: string }
      latest = typeof manifest.version === 'string' ? manifest.version : undefined
    } catch (err) {
      this.upgrade = null
      const msg = err instanceof Error ? err.message : String(err)
      // Common Node fetch error shapes include the URL; surface a short reason.
      this.upgradeError = msg.includes('fetch failed')
        ? '无法访问 npm registry（网络超时或被墙）'
        : msg.includes('aborted')
          ? '请求超时（10s）'
          : msg
      return
    }
    if (latest === undefined || !isNewer(latest, current)) {
      this.upgrade = null
      this.upgradeError = null
      return
    }
    const profile = findProfile()
    const commands = profile === undefined
      ? []
      : profile.installKind === 'link'
        ? linkUpgradeCommands(profile.linkPath ?? profile.dir)
        : registryUpgradeCommands(profile.dir, profile.manager)
    this.upgrade = {
      latestVersion: latest,
      commands,
      installKind: profile?.installKind ?? 'registry',
    }
    this.upgradeError = null
  }

  /** Start or stop the periodic update check to match the current setting. */
  private syncUpdateChecking(): void {
    if (this.updateTimer !== undefined) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }
    if (!this.checkUpdates) {
      this.upgrade = null
      return
    }
    // Immediate first check on startup, then a periodic re-check.
    void this.refreshUpgrade()
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined
      void this.refreshUpgrade()
      this.syncUpdateChecking()
    }, UPDATE_CHECK_INTERVAL_MS)
  }

  /**
   * Start or stop the periodic balance poll to match the current setting. The
   * interval comes from the settings document; a poll chain re-arms itself
   * after each refresh. No fetch happens here — callers decide (startup and
   * the enabled-transition in `onChange` fetch immediately).
   */
  private syncBalancePolling(): void {
    if (this.balanceTimer !== undefined) {
      clearTimeout(this.balanceTimer)
      this.balanceTimer = undefined
    }
    if (!this.balanceEnabled) return
    const minutes = this.settingsSource().balance?.pollMinutes
      ?? TOKEN_QUOTA_DEFAULT_BALANCE.pollMinutes
    const schedule = (): void => {
      if (!this.balanceEnabled) return
      this.balanceTimer = setTimeout(() => {
        this.balanceTimer = undefined
        void this.refreshAllBalances().finally(schedule)
      }, Math.max(60_000, minutes * 60_000))
    }
    schedule()
  }

  /** Refresh every DeepSeek-family provider found in the model directory. */
  private refreshAllBalances(): Promise<void> {
    return Promise.all(
      [...this.discoverBalanceSources().values()]
        .map(source => this.refreshProviderBalance(source.provider, source)),
    ).then(() => undefined)
  }

  /**
   * Discover every provider in the model directory whose balance this plugin
   * can query, together with its own credential reference and endpoint base.
   * This is what decides which providers are queried: a provider qualifies when
   * its base URL, credential reference, or route id matches a supported family
   * (see {@link balanceKindOf}), and it must declare an `apiKeyEnv`.
   */
  private discoverBalanceSources(): Map<string, BalanceSource> {
    const found = new Map<string, BalanceSource>()
    const llm = this.ctx.get('llm') as {
      listConfigurableProviders?: () => Array<{
        provider: string
        settingsNs: string
        settingsPath?: readonly string[]
      }>
    } | undefined
    // Provider profiles live in OTHER plugins' entry configs. This Harness
    // version dropped `settings.get(ns)`, so read the composed configuration
    // once from the config editor and index it by profile entry id.
    const configEditor = this.ctx.get('configEditor') as {
      configuration: () => Array<{
        entry: { options?: { id?: string; config?: unknown }; fiber?: { config?: unknown } }
        inherited?: unknown
        override?: unknown
      }>
    } | undefined
    // Provider profiles live in another plugin entry's config (the profile's
    // `providers` map). Which of the composed layers carries it depends on the
    // deployment (user patch layer vs inherited base), so take the first layer
    // that actually has a `providers` map and fall back to the entry's own
    // config. Reading only one layer silently finds no providers at all.
    const profileOf = (row: {
      entry?: { options?: { config?: unknown }; fiber?: { config?: unknown } }
      inherited?: unknown
      override?: unknown
    }): unknown => {
      const layers = [row.override, row.inherited, row.entry?.fiber?.config, row.entry?.options?.config]
      for (const layer of layers) {
        if (layer !== null && typeof layer === 'object' && 'providers' in layer) return layer
      }
      for (const layer of layers) {
        if (layer !== null && typeof layer === 'object') return layer
      }
      return undefined
    }
    const liveConfigs = new Map<string, unknown>()
    try {
      for (const row of configEditor?.configuration() ?? []) {
        const id = row.entry?.options?.id
        if (id !== undefined) liveConfigs.set(id, profileOf(row))
      }
    } catch {
      // No config editor in this deployment: balance discovery falls back.
    }
    const fallback = (): BalanceSource => ({
      provider: 'deepseek',
      keyEnv: 'DEEPSEEK_API_KEY',
      baseURL: process.env.DEEPSEEK_BASE_URL ?? `https://${DEEPSEEK_BALANCE_HOST}`,
      kind: 'deepseek',
    })
    if (llm?.listConfigurableProviders === undefined) {
      found.set('deepseek', fallback())
      return found
    }
    for (const entry of llm.listConfigurableProviders()) {
      try {
        let profile: unknown = liveConfigs.get(entry.settingsNs)
        for (const segment of entry.settingsPath ?? []) {
          profile = profile !== null && typeof profile === 'object'
            ? (profile as Record<string, unknown>)[segment]
            : undefined
        }
        if (profile === null || typeof profile !== 'object') continue
        const record = profile as Record<string, unknown>
        const keyEnv = typeof record.apiKeyEnv === 'string' && record.apiKeyEnv !== ''
          ? record.apiKeyEnv
          : undefined
        const baseURL = typeof record.baseURL === 'string' && record.baseURL !== ''
          ? record.baseURL
          : undefined
        const kind = balanceKindOf(entry.provider, keyEnv, baseURL)
        if (kind === undefined) continue
        // A provider may legitimately declare no apiKeyEnv (the adapter then
        // resolves its family default); query that same reference rather than
        // dropping the provider from the balance window.
        const balanceKeyEnv = keyEnv ?? DEFAULT_BALANCE_KEY_ENV[kind]
        found.set(entry.provider, {
          provider: entry.provider,
          keyEnv: balanceKeyEnv,
          baseURL: baseURL ?? (kind === 'deepseek' ? `https://${DEEPSEEK_BALANCE_HOST}` : `https://${TEAMOROUTER_HOST}`),
          kind,
        })
      } catch {
        // Malformed provider entry — skip it and keep the others.
      }
    }
    if (found.size === 0) found.set('deepseek', fallback())
    // One line per discovery pass, so a deployment can be checked from the
    // terminal that runs `dsh web` instead of guessing from the panel.
    try {
      this.ctx.logger?.info(
        `token-quota: balance sources = ${[...found.values()].map(source => `${source.provider}(${source.kind})`).join(', ')}`,
      )
    } catch {
      // Logging is best-effort.
    }
    return found
  }

  /**
   * Refresh one provider's cached account balance. The API key is resolved
   * through the harness credential seam (`credentials.resolve`) with the
   * environment as a fallback, so the Models page key is used with nothing to
   * type. A failed fetch keeps the previous value and marks it as an error.
   */
  private async refreshProviderBalance(provider: string, source?: BalanceSource): Promise<void> {
    const resolved = source ?? this.discoverBalanceSources().get(provider)
    if (resolved === undefined) return
    const existing = this.balanceFetches.get(provider)
    if (existing !== undefined) return existing
    const run = async (): Promise<void> => {
      if (!this.balanceEnabled) return
      const credentials = this.ctx.get('credentials') as
        | { resolve(ref: string): Promise<{ value: string } | undefined> }
        | undefined
      let key: string | undefined
      if (credentials !== undefined) {
        try {
          key = (await credentials.resolve(resolved.keyEnv))?.value
        } catch {
          // Seam unreachable: fall through to the environment.
        }
      }
      if (key === undefined || key === '') key = process.env[resolved.keyEnv]
      if (key === undefined || key === '') {
        this.balances.set(provider, {
          provider,
          currency: BALANCE_DEFAULT_CURRENCY[resolved.kind],
          total: 0,
          isAvailable: false,
          fetchedAt: Date.now(),
          status: 'unconfigured',
        })
        return
      }
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => { controller.abort() }, 10_000)
        let res: Response
        try {
          res = await fetch(balanceURLOf(resolved.kind, resolved.baseURL), {
            headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
            signal: controller.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json() as unknown
        const parsed = resolved.kind === 'teamorouter'
          ? parseTeamorouterBalance(data)
          : parseDeepseekBalance(data)
        const next: TokenQuotaBalance = {
          provider,
          currency: parsed.currency,
          total: parsed.total,
          isAvailable: parsed.isAvailable,
          fetchedAt: Date.now(),
          status: 'ok',
        }
        // Only set the optional detail fields when the family reports them.
        if (parsed.granted !== undefined) next.granted = parsed.granted
        if (parsed.toppedUp !== undefined) next.toppedUp = parsed.toppedUp
        this.balances.set(provider, next)
      } catch (error) {
        const previous = this.balances.get(provider)
        const next: TokenQuotaBalance = {
          provider,
          currency: previous?.currency ?? BALANCE_DEFAULT_CURRENCY[resolved.kind],
          total: previous?.total ?? 0,
          isAvailable: false,
          fetchedAt: previous?.fetchedAt ?? Date.now(),
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        }
        // Keep the last good numbers (and only set them when present, since
        // exactOptionalPropertyTypes forbids explicit `undefined`).
        if (previous?.granted !== undefined) next.granted = previous.granted
        if (previous?.toppedUp !== undefined) next.toppedUp = previous.toppedUp
        this.balances.set(provider, next)
      }
    }
    const promise = run().finally(() => { this.balanceFetches.delete(provider) })
    this.balanceFetches.set(provider, promise)
    return promise
  }

  /** Local engine process (one at a time); undefined when unloaded. */
  private llamaProcess: ChildProcess | undefined
  /** Last stderr burst from the engine, surfaced in the status panel. */
  private llamaError: string | undefined

  /** Path to llama-server: configured, else found on PATH / common dirs. */
  private localEnginePath(): string {
    const configured = this.settingsSource().localModel.enginePath.trim()
    if (configured !== '') return configured
    const dirs = (process.env.PATH ?? '').split(':').concat(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'])
    for (const dir of dirs) {
      const candidate = join(dir, 'llama-server')
      if (existsSync(candidate)) return candidate
    }
    return ''
  }

  /** Whether local-model hosting is switched on. */
  private localModelEnabled(): boolean {
    return this.settingsSource().localModel.enabled
  }

  /** The port the engine listens on. */
  private localModelPort(): number {
    return this.settingsSource().localModel.port
  }

  /** Llama-server process alive? */
  private llamaRunning(): boolean {
    return this.llamaProcess !== undefined && this.llamaProcess.exitCode === null
  }

  /** Local-model status as the settings page renders it. */
  private localModelStatus(host: string): Record<string, unknown> {
    const settings = this.settingsSource().localModel
    const engine = this.localEnginePath()
    let modelExists = false
    let modelSize = 0
    try {
      const info = statSync(settings.modelPath)
      modelExists = info.isFile()
      modelSize = info.size
    } catch {
      // unset or missing file
    }
    return {
      enabled: settings.enabled,
      engine: { found: engine !== '', path: engine },
      model: { path: settings.modelPath, exists: modelExists, size: modelSize },
      running: this.llamaRunning(),
      pid: this.llamaProcess?.pid ?? null,
      port: settings.port,
      proxyURL: `http://${host}/local-llm/v1`,
      error: this.llamaError,
    }
  }

  /** Start llama-server on the configured GGUF file. */
  private loadLocalModel(): { ok: boolean; message?: string } {
    if (!this.localModelEnabled()) return { ok: false, message: 'local model hosting is disabled' }
    const engine = this.localEnginePath()
    if (engine === '') return { ok: false, message: 'llama-server not found — run `brew install llama.cpp` or set the engine path' }
    const settings = this.settingsSource().localModel
    if (settings.modelPath === '') return { ok: false, message: 'no model file selected' }
    try {
      if (!statSync(settings.modelPath).isFile()) return { ok: false, message: 'model file not found' }
    } catch {
      return { ok: false, message: 'model file not found' }
    }
    if (this.llamaRunning()) return { ok: true }
    this.llamaError = undefined
    try {
      const child = spawn(engine, [
        '-m', settings.modelPath,
        '--host', '127.0.0.1',
        '--port', String(settings.port),
        '-ngl', '99',
        '-c', String(settings.contextSize),
        '--parallel', '1',
      ], { stdio: ['ignore', 'ignore', 'pipe'] })
      this.llamaProcess = child
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-2000)
        this.llamaError = stderr.trim().split('\n').slice(-3).join(' ')
      })
      child.on('exit', () => {
        if (this.llamaProcess === child) this.llamaProcess = undefined
      })
      child.on('error', (error) => {
        this.llamaError = error.message
        if (this.llamaProcess === child) this.llamaProcess = undefined
      })
      return { ok: true }
    } catch (error) {
      this.llamaError = error instanceof Error ? error.message : String(error)
      return { ok: false, message: this.llamaError }
    }
  }

  /** Stop the engine ("弹出"). */
  private ejectLocalModel(): void {
    const child = this.llamaProcess
    if (child === undefined) return
    this.llamaProcess = undefined
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }

  /**
   * Open the OS native file dialog (macOS) and return the chosen path. The
   * browser cannot read a host path, so the host asks on its behalf.
   */
  private pickLocalModelFile(): Promise<{ path: string | null; error?: string }> {
    if (process.platform !== 'darwin') {
      return Promise.resolve({ path: null, error: 'native picker is only available on macOS' })
    }
    const current = this.settingsSource().localModel.modelPath
    // Start where the current model lives; otherwise the usual LM Studio
    // models folder (so a dot-directory does not have to be navigated to by
    // hand); otherwise the dialog's own default.
    const candidates = [
      current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : '',
      join(homedir(), '.lmstudio', 'models'),
    ]
    const startDir = candidates.find(dir => dir !== '' && existsSync(dir)) ?? ''
    const start = startDir !== ''
      ? ` default location (POSIX file "${startDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`
      : ''
    const script = `POSIX path of (choose file with prompt "选择 GGUF 模型文件"${start})`
    return new Promise((resolve) => {
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 300000 }, (error, stdout, stderr) => {
        if (error) {
          const message = String(stderr !== '' ? stderr : error.message)
          // -128 is AppleScript's "user canceled".
          if (message.includes('-128')) { resolve({ path: null }); return }
          resolve({ path: null, error: message.trim() })
          return
        }
        const chosen = stdout.trim()
        resolve({ path: chosen === '' ? null : chosen })
      })
    })
  }

  /** List one directory (any path) for the model browser: subdirs + `.gguf` files. */
  private browseLocalModels(rawPath: string | null): Record<string, unknown> {
    const target = rawPath !== null && rawPath !== ''
      ? rawPath.replace(/^~(?=\/|$)/, homedir())
      : homedir()
    const dirs: string[] = []
    const files: Array<{ name: string; size: number }> = []
    try {
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        if (entry.isDirectory()) {
          dirs.push(entry.name)
        } else if (entry.name.toLowerCase().endsWith('.gguf')) {
          let size = 0
          try { size = statSync(join(target, entry.name)).size } catch { /* ignore */ }
          files.push({ name: entry.name, size })
        }
      }
    } catch (error) {
      return {
        path: target,
        parent: dirname(target),
        dirs: [],
        files: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
    return {
      path: target,
      parent: dirname(target),
      dirs: dirs.sort((a, b) => a.localeCompare(b)),
      files: files.sort((a, b) => a.name.localeCompare(b.name)),
    }
  }

  /**
   * Stream `/local-llm/v1/*` through to the running llama-server's `/v1/*`,
   * so DSH (and any other OpenAI-compatible client) has one stable address.
   * Responses are piped chunk by chunk, which keeps SSE streaming intact.
   */
  private async proxyLocalModel(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    if (!this.localModelEnabled()) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'local model hosting is disabled' }))
      return
    }
    if (!this.llamaRunning()) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'no model loaded' }))
      return
    }
    const base = `http://127.0.0.1:${this.localModelPort()}`
    const url = req.url ?? '/local-llm/v1'
    const suffix = url.startsWith('/local-llm/v1') ? url.slice('/local-llm/v1'.length) : url
    const target = `${base}/v1${suffix === '' ? '/' : suffix}`
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (key === 'host' || key === 'content-length' || key === 'connection' || key === 'accept-encoding') continue
      headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined
    try {
      const upstream = await fetch(target, {
        method: req.method ?? 'GET',
        headers,
        ...(body !== undefined ? { body } : {}),
      })
      const out: Record<string, string> = {}
      const contentType = upstream.headers.get('content-type')
      if (contentType !== null) out['content-type'] = contentType
      out['cache-control'] = upstream.headers.get('cache-control') ?? 'no-store'
      res.writeHead(upstream.status, out)
      if (upstream.body === null) { res.end(); return }
      const reader = upstream.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
      res.end()
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  }

  /**
   * Add a `local-llm` provider to the llm-pi-ai entry, pointing at this
   * plugin's proxy path, named after the loaded GGUF file.
   */
  private async registerLocalProvider(host: string): Promise<{ ok: boolean; message?: string }> {
    const editor = this.ctx.get('configEditor') as {
      entries: () => Array<{ options: { id?: string } }>
      edit: (entry: unknown, fn: (raw: Record<string, unknown>) => unknown) => Promise<void>
    } | undefined
    if (editor === undefined) return { ok: false, message: 'config editor unavailable' }
    const entry = editor.entries().find(row => row.options.id === 'llm-pi-ai')
    if (entry === undefined) return { ok: false, message: 'llm-pi-ai entry not found' }
    // The provider declares apiKeyEnv, so DSH needs a value to resolve. A
    // local llama-server does not check it: store a placeholder when absent.
    const credentials = this.ctx.get('credentials') as {
      resolve: (ref: string) => Promise<{ value?: string } | undefined>
      set: (ref: string, value: string) => Promise<void>
    } | undefined
    if (credentials !== undefined) {
      try {
        const held = await credentials.resolve('OLLAMA_API_KEY')
        if (held === undefined || held.value === undefined || held.value === '') {
          await credentials.set('OLLAMA_API_KEY', 'local')
        }
      } catch {
        // Best effort: a failing credential provider must not block the edit.
      }
    }
    const modelPath = this.settingsSource().localModel.modelPath
    const base = modelPath === '' ? 'local-model' : modelPath.split('/').pop()?.replace(/\.gguf$/i, '') ?? 'local-model'
    try {
      await editor.edit(entry, (raw) => {
        const current = raw.providers !== null && typeof raw.providers === 'object'
          ? raw.providers as Record<string, unknown>
          : {}
        return {
          ...raw,
          providers: {
            ...current,
            'local-llm': {
              displayName: 'Local LLM (llama.cpp)',
              apiKeyEnv: 'OLLAMA_API_KEY',
              streamIdleTimeoutMs: Math.round(this.settingsSource().localModel.idleTimeoutMinutes * 60000),
              api: 'openai-completions',
              baseURL: `http://${host}/local-llm/v1`,
              models: [{
                id: base,
                name: base,
                contextWindow: this.settingsSource().localModel.contextSize,
                maxTokens: this.settingsSource().localModel.maxTokens,
              }],
            },
          },
        }
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Forward a recorded audio blob to the configured OpenAI-compatible
   * `/audio/transcriptions` endpoint and return the recognised text. The API
   * key resolves through the credential seam (Models page) with an environment
   * fallback; the request body is the raw audio and the content type carries
   * the filename for the multipart form.
   */
  private async handleTranscribe(req: import('node:http').IncomingMessage): Promise<{ ok: true, text: string } | { ok: false, status: number, message: string }> {
    const settings = this.settingsSource().transcribe
    if (!settings.enabled) {
      return { ok: false, status: 403, message: 'transcription is disabled' }
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk as Uint8Array))
    }
    const audio = Buffer.concat(chunks)
    if (audio.length === 0) {
      return { ok: false, status: 400, message: 'empty audio payload' }
    }
    const credentials = this.ctx.get('credentials') as
      | { resolve(ref: string): Promise<{ value: string } | undefined> }
      | undefined
    let key: string | undefined
    if (credentials !== undefined) {
      try {
        key = (await credentials.resolve(settings.apiKeyEnv))?.value
      } catch {
        // Seam unreachable: fall through to the environment.
      }
    }
    if (key === undefined || key === '') key = process.env[settings.apiKeyEnv]
    if (key === undefined || key === '') {
      return { ok: false, status: 400, message: `no API key for credential reference "${settings.apiKeyEnv}"` }
    }
    const contentType = req.headers['content-type'] ?? 'application/octet-stream'
    const disposition = typeof req.headers['content-disposition'] === 'string'
      ? req.headers['content-disposition']
      : ''
    const filenameMatch = /filename="([^"]+)"/.exec(disposition)
    const filename = filenameMatch?.[1] ?? 'recording.webm'
    const form = new FormData()
    form.append('model', settings.model)
    form.append('file', new Blob([new Uint8Array(audio)], { type: contentType }), filename)
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, 60_000)
      let res: Response
      try {
        res = await fetch(`${settings.baseURL}/audio/transcriptions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          body: form,
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        return { ok: false, status: res.status, message: `transcription endpoint HTTP ${res.status}${detail !== '' ? `: ${detail.slice(0, 300)}` : ''}` }
      }
      const data = (await res.json()) as { text?: unknown } | null
      const text = typeof data?.text === 'string' ? data.text : ''
      if (text === '') {
        return { ok: false, status: 502, message: 'transcription endpoint returned no text' }
      }
      return { ok: true, text }
    } catch (error) {
      return { ok: false, status: 502, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Read the full per-cycle usage history (log dialog data). */
  readLog(): TokenQuotaLog {
    this.rollCycleIfNeeded()
    const entries: TokenQuotaLogEntry[] = []
    for (const [cycle, usageByKey] of Object.entries(this.history)) {
      for (const [key, used] of Object.entries(usageByKey)) {
        const parts = this.safeSplit(key)
        if (parts === undefined || used <= 0) continue
        entries.push({ day: cycle, key, provider: parts.provider, model: parts.model, used })
      }
    }
    // Include the current cycle's live counters too.
    for (const [key, used] of Object.entries(this.usage)) {
      const parts = this.safeSplit(key)
      if (parts === undefined || used <= 0) continue
      entries.push({ day: this.cycle, key, provider: parts.provider, model: parts.model, used })
    }
    entries.sort((left, right) => right.day.localeCompare(left.day) || left.key.localeCompare(right.key))
    return { entries }
  }

  /**
   * Remove all historical cycles whose day portion strictly precedes `before`
   * (format `YYYY-MM-DD`). The current cycle is never cleared. Returns the
   * trimmed log so the client can refresh immediately.
   */
  clearLogBefore(before: string): TokenQuotaLog {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) return this.readLog()
    const kept: Record<string, Record<string, number>> = {}
    for (const [cycle, usageByKey] of Object.entries(this.history)) {
      const dayPart = cycle.slice(0, 10)
      if (dayPart >= before) {
        kept[cycle] = usageByKey
      }
    }
    this.history = kept
    this.scheduleWrite()
    return this.readLog()
  }

  /** Read the current snapshot (also used by tests and inspection). */
  readSnapshot(): TokenQuotaSnapshot {
    this.rollCycleIfNeeded()
    const keys = new Set([...Object.keys(this.usage), ...Object.keys(this.limits)])
    const entries: TokenQuotaEntry[] = []
    for (const key of keys) {
      const parts = this.safeSplit(key)
      if (parts === undefined) continue
      entries.push({
        key,
        provider: parts.provider,
        model: parts.model,
        used: this.usage[key] ?? 0,
        limit: this.limitOf(key),
      })
    }
    entries.sort((left, right) => left.key.localeCompare(right.key))
    const snapshot: TokenQuotaSnapshot = {
      day: this.cycle,
      entries,
      upgrade: this.upgrade,
      upgradeError: this.upgradeError,
    }
    if (this.balanceEnabled && this.balances.size > 0) snapshot.balances = [...this.balances.values()]
    return snapshot
  }

  /** Today's used tokens for one model key, or `0`. */
  usedToday(key: string): number {
    this.rollCycleIfNeeded()
    return this.usage[key] ?? 0
  }

  /** Whether a model is under active monitoring (undefined = every model). */
  isMonitored(key: string): boolean {
    return this.monitored === undefined || this.monitored.has(key)
  }

  /** Resolve one model's daily cap: positive = capped, `0` = unlimited. */
  limitOf(key: string): number {
    const limit = this.limits[key]
    return typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : 0
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    const sessionId = String(session.id)
    switch (event.type) {
      case 'turn/start':
        this.pushMusicAction({ type: 'turn/start', sessionId })
        break
      case 'turn/end':
        this.pushMusicAction({ type: 'turn/end', sessionId, reason: event.data.reason.kind })
        break
      case 'step/start':
        this.pushMusicAction({ type: 'step/start', sessionId })
        break
      case 'request/header': {
        const { provider, model } = event.data.header.config
        this.headerKeys.set(session, tokenQuotaKey(provider, model))
        this.pushMusicAction({ type: 'request/header', sessionId, provider, model })
        return
      }
      case 'tool/call':
        this.pushMusicAction({ type: 'tool/call', sessionId, name: event.data.name })
        break
      case 'tool/result':
        this.pushMusicAction({ type: 'tool/result', sessionId, error: event.data.error !== undefined })
        break
      case 'assistant/attempt':
        this.pushMusicAction({ type: 'assistant/attempt', sessionId })
        break
      case 'assistant/message':
        this.pushMusicAction({ type: 'assistant/message', sessionId, interrupted: event.data.interrupted === true })
        if (event.data.usage !== undefined) {
          const key = this.headerKeys.get(session)
          if (key === undefined) return
          if (!this.isMonitored(key)) return
          const tokens = usageTokens(event.data.usage)
          if (tokens <= 0) return
          this.rollCycleIfNeeded()
          this.usage[key] = (this.usage[key] ?? 0) + tokens
          this.scheduleWrite()
        }
        break
    }
  }

  /**
   * Refresh the cached list of all registered providers and their advertised
   * models. Re-uses a still-fresh cache; any provider discovery failure is
   * swallowed — we'd rather miss a candidate than crash the request waterfall.
   */
  private async refreshModels(): Promise<void> {
    const now = Date.now()
    if (this.cachedModels.length > 0 && now - this.modelsCachedAt < TokenQuotaService.MODEL_CACHE_TTL_MS) {
      return
    }
    const llm = this.ctx.get('llm') as {
      listProviders: () => LlmProviderInfo[]
      listModels: (provider: string) => Promise<readonly LlmModelInfo[]>
    } | undefined
    if (llm === undefined) {
      this.cachedModels = []
      this.modelsCachedAt = now
      return
    }
    const next: Array<{ provider: string; model: string }> = []
    for (const provider of llm.listProviders()) {
      try {
        const models = await llm.listModels(provider.id)
        for (const model of models) {
          next.push({ provider: provider.id, model: model.id })
        }
      } catch (error: unknown) {
        // Transient provider failure — keep whatever we already have for that
        // provider and continue with the others.
        this.ctx.logger.debug?.('token-quota: failed to list models for provider "%s": %o', provider.id, error)
      }
    }
    this.cachedModels = next
    this.modelsCachedAt = now
  }

  /**
   * Choose a replacement model for the exhausted current model according to
   * the configured `onFull` strategy. Returns `undefined` when no eligible
   * candidate exists (caller falls back to the historical stop-and-throw).
   */
  private pickReplacementModel(currentKey: string): { provider: string; model: string; key: string } | undefined {
    const doc = this.settingsSource()
    const onFull = doc.onFull ?? 'stop'
    if (onFull === 'stop') return undefined
    if (this.cachedModels.length === 0) return undefined

    const availability = (key: string): { limit: number; used: number } => {
      const limit = this.limitOf(key)
      const used = this.usage[key] ?? 0
      return { limit, used }
    }
    const isMonitored = (key: string): boolean => this.isMonitored(key)

    // Build candidate list excluding the currently exhausted model.
    const candidates = this.cachedModels
      .filter(({ provider, model }) => tokenQuotaKey(provider, model) !== currentKey)
      .map(({ provider, model }) => {
        const key = tokenQuotaKey(provider, model)
        const { limit, used } = availability(key)
        return { provider, model, key, limit, used, monitored: isMonitored(key) }
      })

    switch (onFull) {
      case 'switchQuota': {
        // Another monitored, capped model that still has headroom, sorted by
        // lowest fill ratio so we spread load across capped models evenly.
        const eligible = candidates
          .filter(c => c.monitored && c.limit > 0 && c.used < c.limit)
          .sort((a, b) => (a.used / a.limit) - (b.used / b.limit))
        return eligible[0]
      }
      case 'switchAll': {
        // Monitored models only. Capped models with headroom first (lowest
        // fill ratio wins, spreading load), then uncapped monitored models as
        // fallback — quotas are preferred, uncapped only when every capped
        // monitored model is exhausted.
        const cappedFree = candidates
          .filter(c => c.monitored && c.limit > 0 && c.used < c.limit)
          .sort((a, b) => (a.used / a.limit) - (b.used / b.limit))
        if (cappedFree.length > 0) return cappedFree[0]
        return candidates.find(c => c.monitored && c.limit <= 0)
      }
      default:
        return undefined
    }
  }

  private async onRequest(
    payload: { agent: { session: Session } },
    next: () => Promise<LlmCallConfig>,
  ): Promise<LlmCallConfig> {
    const config = await next()
    const { provider, model } = config
    if (!provider || !model) return config
    const key = tokenQuotaKey(provider, model)
    // Bind the request's model to its session now (not on the later
    // request/header append): an in-flight reply that lands after a model
    // switch still credits the model that actually produced it.
    this.headerKeys.set(payload.agent.session, key)
    if (!this.isMonitored(key)) return config
    const limit = this.limitOf(key)
    if (limit <= 0) return config
    const used = this.usage[key] ?? 0
    if (used < limit) return config

    // Current model is at or over cap. Try an automatic switch when the
    // configured strategy allows it and a candidate exists; otherwise fall
    // through to the historical hard stop.
    await this.refreshModels()
    const replacement = this.pickReplacementModel(key)
    if (replacement !== undefined) {
      this.ctx.logger.info(
        'token-quota: "%s" is full (%d/%d); auto-switching to "%s" (%s strategy).',
        key, used, limit, replacement.key, this.settingsSource().onFull,
      )
      this.headerKeys.set(payload.agent.session, replacement.key)
      // Invalidate the cached directory so the next request re-discovers any
      // newly-registered models and so the next client-side poll sees the
      // switch reflected without waiting a full TTL.
      this.modelsCachedAt = 0
      this.cachedModels = []
      return {
        ...config,
        provider: replacement.provider,
        model: replacement.model,
      }
    }

    throw new LlmError(
      `Daily token limit reached for "${provider}/${model}": ${used}/${limit} tokens used today. `
      + 'Switch model in the quota panel or raise its limit.',
      TOKEN_QUOTA_EXCEEDED_CODE,
    )
  }

  /**
   * Roll over to a new reset cycle, archiving the finished cycle's counters
   * into the history log, when the cycle key changed.
   * @returns whether a rollover happened.
   */
  private rollCycleIfNeeded(): boolean {
    const now = cycleKey(new Date(), this.reset)
    if (this.cycle === now) return false
    if (Object.keys(this.usage).length > 0) {
      this.history[this.cycle] = { ...this.usage }
    }
    this.cycle = now
    this.usage = {}
    this.scheduleWrite()
    return true
  }

  private scheduleWrite(): void {
    if (this.writeTimer !== undefined) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      this.flush()
    }, 500)
  }

  private flush(): void {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    try {
      mkdirSync(dirname(this.storagePath), { recursive: true })
      writeFileSync(this.storagePath, JSON.stringify({
        cycle: this.cycle,
        usage: this.usage,
        history: this.history,
      }, null, 2))
    } catch (error: unknown) {
      this.ctx.logger.warn('token-quota: failed to persist counters: %o', error)
    }
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.storagePath, 'utf8')) as unknown
      const candidate = parsed as (Partial<PersistedQuota> & { day?: string }) | null
      this.cycle = typeof candidate?.cycle === 'string' && candidate.cycle.length > 0
        ? candidate.cycle
        // Legacy files stored a bare `day` (machine-local date); adopt it as
        // the current cycle so no usage is dropped on upgrade.
        : typeof candidate?.day === 'string' && candidate.day.length > 0
          ? candidate.day
          : cycleKey(new Date(), this.reset)
      const usage: unknown = candidate?.usage
      this.usage = typeof usage === 'object' && usage !== null && !Array.isArray(usage)
        ? usage as Record<string, number>
        : {}
      const history: unknown = candidate?.history
      this.history = typeof history === 'object' && history !== null && !Array.isArray(history)
        ? history as Record<string, Record<string, number>>
        : {}
      this.rollCycleIfNeeded()
    } catch {
      // Missing or corrupt counter file starts fresh; it must never crash the harness.
    }
  }

  private disposeLocal(): void {
    if (this.updateTimer !== undefined) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }
    if (this.disposeRouteWatcher !== undefined) this.disposeRouteWatcher()
    if (this.disposeRoute !== undefined) this.disposeRoute()
    if (this.disposeRouteLog !== undefined) this.disposeRouteLog()
    if (this.disposeRouteCheck !== undefined) this.disposeRouteCheck()
    if (this.disposeRouteClear !== undefined) this.disposeRouteClear()
    if (this.disposeRouteBalance !== undefined) this.disposeRouteBalance()
    if (this.disposeRouteTranscribe !== undefined) this.disposeRouteTranscribe()
    if (this.disposeRouteLocal !== undefined) this.disposeRouteLocal()
    if (this.disposeRouteLocalLoad !== undefined) this.disposeRouteLocalLoad()
    if (this.disposeRouteLocalEject !== undefined) this.disposeRouteLocalEject()
    if (this.disposeRouteLocalBrowse !== undefined) this.disposeRouteLocalBrowse()
    if (this.disposeRouteLocalPick !== undefined) this.disposeRouteLocalPick()
    if (this.disposeRouteLocalRegister !== undefined) this.disposeRouteLocalRegister()
    if (this.disposeRouteLocalV1 !== undefined) this.disposeRouteLocalV1()
    this.ejectLocalModel()
    if (this.balanceTimer !== undefined) {
      clearTimeout(this.balanceTimer)
      this.balanceTimer = undefined
    }
    if (this.disposeRouteEvents !== undefined) this.disposeRouteEvents()
    for (const res of this.musicClients) {
      try { res.end() } catch { /* ignore */ }
    }
    this.musicClients.clear()
    this.flush()
  }

  private safeSplit(key: string): { provider: string; model: string } | undefined {
    try {
      return splitTokenQuotaKey(key)
    } catch {
      return undefined
    }
  }
}

export default TokenQuotaService
