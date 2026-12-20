/**
 * Token-quota browser half: a floating panel over the frame-wide
 * `shell.overlay` seat. It renders one row per MONITORED model (directory
 * merged with the polled quota snapshot), edits per-model daily caps through
 * the settings scope, and switches the current session's model through the
 * Host RPC — so when one model is full the user flips to another in place.
 *
 * Data flows by pull: the panel polls the plugin's own HTTP snapshot route
 * (`GET /token-quota`) on a short interval and syncs monitoring/strategy
 * preferences from the `token-quota` settings namespace. When the current
 * model is a monitored, capped model at its daily cap, the configured
 * full-quota strategy runs: `stop` shows a notice, the other three
 * auto-switch to a suitable model.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {
  ModelProviderGroup, ModelSelection, ModelSelectionProjection,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: pulls the ctx.remote merge (forwarded event face).
import type {} from '@deepseek-ai/dsh-api-gateway/client'
// Type-only: pulls the ctx.remote.settings merge (the settings namespace the
// client reads and writes through the remotes contract).
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the ctx.locale merge.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the 'shell.overlay' SlotMap declaration (the key's owner)
// so both the register name and PropsRuntime narrow against the real
// declaration — no runtime edge to ui-layout.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the 'conversation.input.overlay' SlotMap declaration so the
// mic registration name narrows against the real declaration.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { BoundActions } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: snapshot/settings shapes live in the plugin's own types module.
import type {
  TokenQuotaFullAction,
  TokenQuotaLog,
  TokenQuotaMusicAction,
  TokenQuotaMusicSettings,
  TokenQuotaMusicStyle,
  TokenQuotaNote,
  TokenQuotaReset,
  TokenQuotaSnapshot,
  TokenQuotaSettings,
  TokenQuotaTranscribeSettings,
  TokenQuotaLocalModelSettings,
} from '@jxgame2020/dsh-token-quota/types'
import { TOKEN_QUOTA_MAX_NOTES, TOKEN_QUOTA_DEFAULT_TRANSCRIBE, TOKEN_QUOTA_DEFAULT_LOCAL_MODEL } from '@jxgame2020/dsh-token-quota/types'
import { createTokenQuotaPanelStore } from './store.ts'
import type { TokenQuotaPanelInjected } from './TokenQuotaPanel.tsx'
import { TokenQuotaPanel } from './TokenQuotaPanel.tsx'
import { TokenQuotaMusic } from './music.ts'
import type { TokenQuotaMicInjected } from './mic.tsx'
import { TokenQuotaMic } from './mic.tsx'
import { createTokenQuotaStashStore } from './stash.ts'
import { TokenQuotaStash } from './TokenQuotaStash.tsx'
import { en, zh, type TokenQuotaKey } from './locales.ts'

export type { TokenQuotaPanelInjected } from './TokenQuotaPanel.tsx'
export type { TokenQuotaMicInjected } from './mic.tsx'
export type { ModelQuotaRow, TokenQuotaPanelState } from './store.ts'
export { mergeModelRows } from './store.ts'
export type { TokenQuotaKey } from './locales.ts'

/** Dictionary namespace owning the panel copy. */
const NS = 'token-quota'

/** Settings namespace the Host quota package owns. */
const TOKEN_QUOTA_NAMESPACE = 'token-quota'

/** Snapshot pull cadence in milliseconds. */
const POLL_INTERVAL_MS = 3000

// Local response shapes for the session RPCs. The Host's RPC contract types
// resolve through workspace-linked declaration files that may not fully
// resolve in a standalone build; these narrow the destructured callbacks to
// exactly the fields the panel uses. Discriminated like the wire
// `RemoteResult`: `ok: true` carries `value`, `ok: false` carries `error`.
type ModelsResult =
  | { ok: true; value: { groups: readonly ModelProviderGroup[] } }
  | { ok: false; error: { code: string; message: string } }

type SelectModelResult =
  | { ok: true; value: { selected: ModelSelection | null } }
  | { ok: false; error: { code: string; message: string } }

/** Credential reference view returned by `remote.credentials.describe`. */
type CredentialDescribeResult =
  | { ok: true; value: Record<string, { configured?: boolean; writable?: boolean } | undefined> }
  | { ok: false; error: { code: string; message: string } }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The token-quota floating panel's copy. */
    'token-quota': TokenQuotaKey
  }
}

/** Required services: slot registry, sessions, locale, settings scope, and the Host remote faces. */
export const inject = ['slots', 'sessions', 'locale', 'remote', 'remote.settings', 'remote.session', 'remote.credentials']

/**
 * Client plugin body: poll the Host snapshot route, run the full-quota
 * strategy, wire the injected face (directory load, limit write, model
 * switch, preferences), and register the floating panel into `shell.overlay`.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'token-quota-ui: panel dictionaries')

  const t = ctx.locale.bind(NS)
  // --- Settings namespace adapter -------------------------------------------
  // The client used to hold a synchronous settings scope (`settingsScope.bind`).
  // This Harness version moved configuration onto the remotes contract, so the
  // document is read with `remote.settings.describe()` and written with
  // `mutate()` path ops (guarded by the revision the last read observed). The
  // adapter keeps the old synchronous `getSnapshot()/set()` shape so the rest
  // of this module stays readable.
  let settingsValue: TokenQuotaSettings | undefined
  let settingsRevision: number | undefined

  /** Re-read the token-quota namespace from the Host. */
  const readSettings = async (): Promise<TokenQuotaSettings | undefined> => {
    try {
      const response = await ctx.remote.settings.describe()
      if (!response.ok) return settingsValue
      const view = response.value.namespaces.find(entry => entry.ns === TOKEN_QUOTA_NAMESPACE)
      if (view !== undefined) {
        settingsRevision = view.revision
        settingsValue = view.value as unknown as TokenQuotaSettings
      }
      return settingsValue
    } catch {
      // Remotes unavailable (offline, older Host): keep the last document.
      return settingsValue
    }
  }

  /**
   * Write one path of the namespace. Path ops avoid the read-modify-write race
   * a whole-object update would introduce (two editors, one section each), and
   * a stale revision is retried once against a fresh read instead of dropping
   * the change.
   */
  const writeSetting = (path: string[], value: unknown): void => {
    void (async () => {
      const op = value === undefined
        ? { op: 'unset' as const, path }
        : { op: 'set' as const, path, value: value as never }
      try {
        let response = await ctx.remote.settings.mutate(TOKEN_QUOTA_NAMESPACE, [op], settingsRevision)
        if (!response.ok) {
          await readSettings()
          response = await ctx.remote.settings.mutate(TOKEN_QUOTA_NAMESPACE, [op], settingsRevision)
        }
        if (response.ok) {
          settingsRevision = response.value.revision
          settingsValue = response.value.value as unknown as TokenQuotaSettings
        }
      } catch {
        // Leave the last good document in place; the next poll re-reads it.
      }
    })()
  }

  const scope = {
    getSnapshot: (): { value: TokenQuotaSettings | undefined } => ({ value: settingsValue }),
    set: (key: string, value: unknown): Promise<void> => {
      writeSetting([key], value)
      return Promise.resolve()
    },
  }
  // The Host `dsh-session` package's `ctx.sessions: SessionStore` merge can
  // shadow the client ISessions face in a combined type-check; the runtime
  // 'sessions' service is the ISessions implementation regardless.
  const sessions = ctx.get('sessions') as unknown as ISessions

  // Store handle shared with the registration; the framework instantiates the
  // live store per entry and hands its bound actions to the inject factory,
  // so the apply-world only ever writes through `bound`.
  const store = createTokenQuotaPanelStore()
  let bound: BoundActions<typeof store> | undefined
  let lastGroups: readonly ModelProviderGroup[] = []
  let lastCurrent: ModelSelection | null = null
  let lastSessionId: SessionId | undefined
  let lastMonitored: string[] | null = null
  let lastOnFull: TokenQuotaFullAction = 'stop'
  let lastReset: TokenQuotaReset | null = null
  // Whether the soundtrack is scoped to the currently-visible session only.
  let lastOnlyCurrentSession = true

  // Live music engine: subscribes to the plugin's SSE action stream and
  // composes from host events. Web Audio plays by default; a detected MIDI
  // output is driven simultaneously.
  const music = new TokenQuotaMusic()
  const sse = new EventSource('/token-quota/events')
  // Host heartbeat every 5s: proves the stream is alive while the model
  // thinks (no actions flow then). If it stops, the engine's watchdog fades
  // the piece out instead of droning forever.
  sse.addEventListener('hb', () => { music.markStreamActivity() })
  sse.addEventListener('open', () => { music.markStreamActivity() })
  sse.addEventListener('action', (event) => {
    let action
    try {
      action = JSON.parse((event as MessageEvent).data) as TokenQuotaMusicAction
    } catch {
      return
    }
    // When scoped, only play actions for the currently-visible session; a root
    // overlay panel isn't bound to a specific session, but its display tracks
    // useSessions(s => s.current), so keeping the soundtrack on the same
    // session avoids a cacophony from background conversations.
    if (lastOnlyCurrentSession && lastSessionId !== undefined
      && action.sessionId !== String(lastSessionId)) return
    music.onAction(action)
  })
  ctx.effect(() => () => { sse.close() }, 'token-quota-ui: music SSE')

  // Browser autoplay policy: an AudioContext only starts inside a user
  // gesture. When the switch was left ON and the page reloads, the setting
  // is enabled but no gesture has happened yet — so the engine stays silent
  // until the user toggles it off/on. Arm a one-shot gesture listener that
  // starts the engine on the first click / keypress instead.
  const autoStartMusic = (): void => {
    if (!music.isEnabled || music.started) {
      if (music.started) {
        window.removeEventListener('pointerdown', autoStartMusic)
        window.removeEventListener('keydown', autoStartMusic)
      }
      return
    }
    void music.ensureStarted()
    window.removeEventListener('pointerdown', autoStartMusic)
    window.removeEventListener('keydown', autoStartMusic)
  }
  window.addEventListener('pointerdown', autoStartMusic)
  window.addEventListener('keydown', autoStartMusic)
  ctx.effect(() => () => {
    window.removeEventListener('pointerdown', autoStartMusic)
    window.removeEventListener('keydown', autoStartMusic)
  }, 'token-quota-ui: music autostart gestures')

  /**
   * Coerce the persisted note array into complete notes: older documents may
   * lack fields added later, and a hand-edited file may hold junk. The cap is
   * enforced here too so a tampered document cannot grow past it.
   */
  const normalizeNotes = (raw: TokenQuotaNote[] | undefined): TokenQuotaNote[] => {
    if (!Array.isArray(raw)) return []
    return raw.slice(0, TOKEN_QUOTA_MAX_NOTES).flatMap((note) => {
      if (typeof note !== 'object' || note === null || typeof note.id !== 'string') return []
      return [{
        id: note.id,
        title: typeof note.title === 'string' ? note.title : '',
        text: typeof note.text === 'string' ? note.text : '',
        x: typeof note.x === 'number' ? note.x : 80,
        y: typeof note.y === 'number' ? note.y : 80,
        width: typeof note.width === 'number' ? note.width : 220,
        height: typeof note.height === 'number' ? note.height : 220,
        collapsed: note.collapsed === true,
        visible: note.visible !== false,
      }]
    })
  }

  /** Build a writable music-settings clone with defaults applied. */
  const musicDefaults = (raw: TokenQuotaSettings['music'] | undefined): TokenQuotaMusicSettings => ({
    enabled: raw?.enabled ?? false,
    volume: raw?.volume ?? 0.5,
    style: raw?.style ?? 'pentatonic',
    onlyCurrentSession: raw?.onlyCurrentSession ?? true,
  })

  /** Build a writable local-model-settings clone with defaults applied. */
  const localModelDefaults = (raw: TokenQuotaSettings['localModel'] | undefined): TokenQuotaLocalModelSettings => ({
    enabled: raw?.enabled ?? TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.enabled,
    enginePath: typeof raw?.enginePath === 'string' ? raw.enginePath : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.enginePath,
    modelPath: typeof raw?.modelPath === 'string' ? raw.modelPath : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.modelPath,
    port: typeof raw?.port === 'number' ? raw.port : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.port,
    contextSize: typeof raw?.contextSize === 'number' ? raw.contextSize : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.contextSize,
    maxTokens: typeof raw?.maxTokens === 'number' ? raw.maxTokens : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.maxTokens,
    idleTimeoutMinutes: typeof raw?.idleTimeoutMinutes === 'number' ? raw.idleTimeoutMinutes : TOKEN_QUOTA_DEFAULT_LOCAL_MODEL.idleTimeoutMinutes,
  })

  /** Build a writable transcription-settings clone with defaults applied. */
  const transcribeDefaults = (raw: TokenQuotaSettings['transcribe'] | undefined): TokenQuotaTranscribeSettings => ({
    enabled: raw?.enabled ?? TOKEN_QUOTA_DEFAULT_TRANSCRIBE.enabled,
    baseURL: typeof raw?.baseURL === 'string' && raw.baseURL !== '' ? raw.baseURL : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.baseURL,
    apiKeyEnv: typeof raw?.apiKeyEnv === 'string' && raw.apiKeyEnv !== '' ? raw.apiKeyEnv : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.apiKeyEnv,
    model: typeof raw?.model === 'string' && raw.model !== '' ? raw.model : TOKEN_QUOTA_DEFAULT_TRANSCRIBE.model,
  })

  // --- Transcription settings source (independent of the panel store, so the
  //     mic entry — mounted in the session-scoped conversation.input.overlay
  //     slot — can subscribe without sharing the panel's root-scoped store
  //     instance (which would fork state across scopes). ---
  let currentTranscribe: TokenQuotaTranscribeSettings = TOKEN_QUOTA_DEFAULT_TRANSCRIBE
  const transcribeSubscribers = new Set<() => void>()
  const emitTranscribe = (): void => { for (const fn of transcribeSubscribers) fn() }
  const subscribeTranscribe = (cb: () => void): () => void => {
    transcribeSubscribers.add(cb)
    return () => { transcribeSubscribers.delete(cb) }
  }
  const getTranscribe = (): TokenQuotaTranscribeSettings => currentTranscribe
  const applyTranscribe = (settings: TokenQuotaTranscribeSettings): void => {
    if (
      settings.enabled === currentTranscribe.enabled
      && settings.baseURL === currentTranscribe.baseURL
      && settings.apiKeyEnv === currentTranscribe.apiKeyEnv
      && settings.model === currentTranscribe.model
    ) return
    currentTranscribe = settings
    emitTranscribe()
  }

  const keyOf = (selection: ModelSelection | null): string | undefined => {
    if (selection === null) return undefined
    return `${selection.provider}/${selection.model}`
  }

  const isMonitoredKey = (key: string): boolean => lastMonitored === null || lastMonitored.includes(key)

  /** Transient auto-switch confirmation: shows for a few seconds, then clears. */
  let fullNoticeTimer: ReturnType<typeof setTimeout> | undefined
  const flashFullNotice = (message: string): void => {
    if (fullNoticeTimer !== undefined) {
      clearTimeout(fullNoticeTimer)
      fullNoticeTimer = undefined
    }
    bound?.setFullNotice(message)
    fullNoticeTimer = setTimeout(() => {
      bound?.setFullNotice(null)
      fullNoticeTimer = undefined
    }, 6000)
  }

  /** Pick an auto-switch target for the configured strategy. */
  const pickSwitchTarget = (
    snapshot: TokenQuotaSnapshot,
    currentKey: string,
  ): { provider: string; model: string } | undefined => {
    const entryByKey = new Map(snapshot.entries.map(entry => [entry.key, entry]))
    const candidates: Array<{ key: string; provider: string; model: string; limit: number; used: number }> = []
    for (const group of lastGroups) {
      for (const model of group.models) {
        const key = `${group.id}/${model.id}`
        if (key === currentKey) continue
        const entry = entryByKey.get(key)
        candidates.push({
          key,
          provider: group.id,
          model: model.id,
          limit: entry?.limit ?? 0,
          used: entry?.used ?? 0,
        })
      }
    }
    const cappedFree = (candidate: typeof candidates[number]): boolean =>
      isMonitoredKey(candidate.key) && candidate.limit > 0 && candidate.used < candidate.limit
    if (lastOnFull === 'switchQuota') {
      return candidates
        .filter(cappedFree)
        .sort((a, b) => (a.used / a.limit) - (b.used / b.limit))[0]
    }
    if (lastOnFull === 'switchAll') {
      // Monitored only: capped models with headroom first (lowest fill ratio),
      // then uncapped monitored models as fallback.
      const withQuota = candidates
        .filter(cappedFree)
        .sort((a, b) => (a.used / a.limit) - (b.used / b.limit))
      if (withQuota.length > 0) return withQuota[0]
      return candidates.find(candidate => isMonitoredKey(candidate.key) && candidate.limit <= 0)
    }
    return undefined
  }

  /** Run the configured full-quota strategy once per exhausted model. */
  const actOnFull = (snapshot: TokenQuotaSnapshot): void => {
    const currentKey = keyOf(lastCurrent)
    if (currentKey === undefined) return
    if (!isMonitoredKey(currentKey)) return
    const entry = snapshot.entries.find(candidate => candidate.key === currentKey)
    if (entry === undefined || entry.limit <= 0 || entry.used < entry.limit) return
    if (lastOnFull === 'stop' || lastSessionId === undefined) {
      bound?.setFullNotice(t('fullNotice'))
      return
    }
    const target = pickSwitchTarget(snapshot, currentKey)
    if (target === undefined) {
      bound?.setFullNotice(t('fullSwitchFailed'))
      return
    }
    void ctx.remote.session.selectModel({
      sessionId: lastSessionId,
      provider: target.provider,
      model: target.model,
    }).then(
      (result: SelectModelResult) => {
        if (result.ok) {
          lastCurrent = result.value.selected
          flashFullNotice(t('fullSwitchTo').replace('{model}', target.model))
          pull()
        } else {
          bound?.setFullNotice(t('fullSwitchFailed'))
        }
      },
      () => { bound?.setFullNotice(t('fullSwitchFailed')) },
    )
  }

  // Poll the Host's snapshot route and sync panel preferences. The Host is the
  // single fact source for usage AND the resolved per-model caps; the panel
  // converges within one poll interval (plus an immediate first pull). Every
  // few pulls we re-read the model directory so a model switch made OUTSIDE
  // this panel (the official selector, /model, or an automatic server-side
  // switch on full quota) moves the 「当前」 badge without waiting the full
  // directory-refresh cadence.
  let pullCount = 0
  /** Resolve the session's current model from its durable modelSelection projection. */
  const currentOf = (sessionId: SessionId): ModelSelection | null => {
    const binding = sessions.binding(sessionId)
    if (binding === undefined) return null
    const face = binding.session.projections.faceOf('modelSelection')
    const state = face.getSnapshot() as ModelSelectionProjection | null | undefined
    // `next` (pending) is a selection made but not yet consumed by a request;
    // `lastUsed` is the previous request's actual model. Show the pending
    // selection first so the panel doesn't snap back before the next request
    // retires it — matches ui-model-selection (`projected.next ?? default`).
    return state?.next ?? state?.lastUsed ?? null
  }
  const refreshCurrent = (): void => {
    if (lastSessionId === undefined) return
    void ctx.remote.session.modelCatalog().then(
      (result: ModelsResult) => {
        if (result.ok) {
          const current = currentOf(lastSessionId as SessionId)
          const currentChanged = lastCurrent?.provider !== current?.provider
            || lastCurrent?.model !== current?.model
          lastGroups = result.value.groups
          lastCurrent = current
          bound?.setDirectory(result.value.groups, current)
          // If the server silently switched to a different model (e.g. the
          // auto-switch on quota exhaustion), re-run the full-quota strategy
          // immediately against the new current model so any further fallback
          // happens without waiting the next poll.
          if (currentChanged) {
            void fetch('/token-quota', { headers: { accept: 'application/json' } }).then(
              response => response.ok ? response.json() as Promise<TokenQuotaSnapshot> : undefined,
              () => undefined,
            ).then(snapshot => {
              if (snapshot !== undefined) {
                bound?.setSnapshot(snapshot)
                actOnFull(snapshot)
              }
            })
          }
        }
      },
      () => { /* keep the previous directory on a transient failure */ },
    )
  }
  const pull = (): void => {
    void pullOnce()
  }

  const pullOnce = async (): Promise<void> => {
    pullCount += 1
    // Settings now arrive over the remotes contract: refresh the document
    // before reading any of it below.
    await readSettings()
    const doc = scope.getSnapshot().value
    lastMonitored = doc?.monitored !== undefined && doc.monitored.length > 0 ? doc.monitored : null
    // Legacy `switchPriority` (removed in 0.1.7) maps to `switchAll`.
    // The runtime document may still hold the old value until the user
    // re-saves the settings dialog.
    const rawOnFull = (doc?.onFull ?? 'stop') as string
    lastOnFull = rawOnFull === 'switchPriority' ? 'switchAll' : (rawOnFull as TokenQuotaFullAction)
    lastReset = doc?.reset !== undefined && doc.reset !== null
      && typeof doc.reset === 'object'
      && typeof (doc.reset as TokenQuotaReset).offsetHours === 'number'
      ? doc.reset as TokenQuotaReset
      : null
    bound?.setSettings(lastMonitored, lastOnFull)
    bound?.setCheckUpdates(doc?.checkUpdates ?? true)
    bound?.setDimWhenIdle(doc?.dimWhenIdle ?? false)
    bound?.setOrder(Array.isArray(doc?.order) ? doc.order : [])
    bound?.setNotes(normalizeNotes(doc?.notes))
    bound?.setReset(lastReset)
    const balanceRaw = doc?.balance
    bound?.setBalanceSettings(
      balanceRaw?.enabled !== false,
      typeof balanceRaw?.pollMinutes === 'number'
        ? Math.max(1, Math.min(120, Math.round(balanceRaw.pollMinutes)))
        : 5,
    )
    const musicSettings = musicDefaults(doc?.music)
    lastOnlyCurrentSession = musicSettings.onlyCurrentSession
    music.setEnabled(musicSettings.enabled)
    music.setVolume(musicSettings.volume)
    music.setStyle(musicSettings.style)
    bound?.setMusicEnabled(musicSettings.enabled)
    bound?.setMusicVolume(musicSettings.volume)
    bound?.setMusicStyle(musicSettings.style)
    bound?.setMusicOnlyCurrentSession(musicSettings.onlyCurrentSession)
    const transcribeRaw = doc?.transcribe
    const resolvedTranscribe = transcribeDefaults(transcribeRaw)
    applyTranscribe(resolvedTranscribe)
    bound?.setTranscribeSettings(resolvedTranscribe)
    bound?.setLocalModel(localModelDefaults(doc?.localModel))
    void fetch('/token-quota', { headers: { accept: 'application/json' } }).then(
      (response) => {
        if (!response.ok) {
          bound?.setError(`quota route: ${String(response.status)}`)
          return
        }
        return response.json() as Promise<TokenQuotaSnapshot>
      },
      () => {
        bound?.setError('quota snapshot pull failed')
      },
    ).then((snapshot) => {
      if (snapshot === undefined) return
      bound?.setSnapshot(snapshot)
      bound?.setUpgrade(snapshot.upgrade ?? null)
      bound?.setUpgradeError(snapshot.upgradeError ?? null)
      bound?.setBalances(snapshot.balances ?? [])
      actOnFull(snapshot)
    })
    if (pullCount % 2 === 0) refreshCurrent()
  }
  ctx.effect(() => {
    pull()
    const timer = setInterval(pull, POLL_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, 'token-quota-ui: snapshot poll + full strategy')

  const load = (sessionId: SessionId): void => {
    // Switching the panel to another session: stop the previous session's
    // soundtrack — while scoped to the current session its stop events are
    // filtered out, so without this it could play forever.
    if (lastSessionId !== undefined && lastSessionId !== sessionId) music.stop()
    lastSessionId = sessionId
    bound?.setLoading(true)
    bound?.setError(null)
    void ctx.remote.session.modelCatalog().then(
      (result: ModelsResult) => {
        if (result.ok) {
          const current = currentOf(sessionId)
          lastGroups = result.value.groups
          lastCurrent = current
          bound?.setDirectory(result.value.groups, current)
          bound?.setLoading(false)
        } else {
          bound?.setError(`${result.error!.code}: ${result.error!.message}`)
          bound?.setLoading(false)
        }
      },
      () => {
        bound?.setLoading(false)
        bound?.setError('directory load failed')
      },
    )
  }

  const setLimit = (key: string, limit: number): void => {
    // One path op, not a whole-map rewrite: two editors setting different
    // models must not clobber each other.
    writeSetting(['limits', key], limit)
  }

  const setMonitored = (monitored: string[] | null): void => {
    lastMonitored = monitored
    bound?.setSettings(lastMonitored, lastOnFull)
    void scope.set('monitored', monitored ?? [])
  }

  const setOnFull = (action: TokenQuotaFullAction): void => {
    lastOnFull = action
    bound?.setSettings(lastMonitored, lastOnFull)
    void scope.set('onFull', action)
  }

  const setCheckUpdates = (enabled: boolean): void => {
    bound?.setCheckUpdates(enabled)
    void scope.set('checkUpdates', enabled)
  }

  const setDimWhenIdle = (enabled: boolean): void => {
    bound?.setDimWhenIdle(enabled)
    void scope.set('dimWhenIdle', enabled)
  }

  /** Persist the drag-to-reorder display order of model rows. */
  const setModelOrder = (order: string[]): void => {
    bound?.setOrder(order)
    void scope.set('order', order)
  }

  /** Persist the floating scratchpad notes (content, title, placement). */
  const saveNotes = (notes: TokenQuotaNote[]): void => {
    void scope.set('notes', notes.slice(0, TOKEN_QUOTA_MAX_NOTES))
  }

  /** Persist the account-balance display settings. */
  const setBalanceSettings = (enabled: boolean, pollMinutes: number): void => {
    bound?.setBalanceSettings(enabled, pollMinutes)
    void scope.set('balance', { enabled, pollMinutes })
  }

  /** Persist the local-model hosting settings and mirror them into the store. */
  const setLocalModel = (settings: TokenQuotaLocalModelSettings): void => {
    bound?.setLocalModel(settings)
    void scope.set('localModel', settings)
  }

  /** Persist the voice transcription settings and mirror them into the store. */

  const setTranscribeSettings = (settings: TokenQuotaTranscribeSettings): void => {
    applyTranscribe(settings)
    bound?.setTranscribeSettings(settings)
    void scope.set('transcribe', settings)
  }

  /**
   * Read whether the transcription credential reference currently holds a key,
   * so the settings page can show 已配置 / 未配置 without ever reading the
   * secret back (the wire carries it in one direction only).
   */
  const checkTranscribeKey = async (ref: string): Promise<boolean> => {
    try {
      const result = await ctx.remote.credentials.describe([ref]) as CredentialDescribeResult
      if (!result.ok) return false
      return result.value[ref]?.configured === true
    } catch {
      return false
    }
  }

  /**
   * Store the transcription API key through the credential seam, so it lives
   * in the same credential store the Host resolves from — the user never has
   * to edit a file by hand.
   */
  const saveTranscribeKey = async (ref: string, value: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      await ctx.remote.credentials.set(ref, value)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Send a recorded audio blob to the Host, which forwards it to the
   * configured OpenAI-compatible transcription endpoint. Resolves with the
   * recognised text.
   */
  const transcribe = async (blob: Blob): Promise<string> => {
    const res = await fetch('/token-quota/transcribe', {
      method: 'POST',
      headers: { 'content-type': blob.type !== '' ? blob.type : 'application/octet-stream' },
      body: blob,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(detail !== '' ? detail : `transcription HTTP ${res.status}`)
    }
    const data = await res.json() as { text?: unknown }
    return typeof data.text === 'string' ? data.text : ''
  }

  /**
   * Ask the Host to refresh account balances now and adopt the result.
   * With a provider key only that provider is refreshed; otherwise all of
   * them are.
   */
  const refreshBalance = (provider?: string): void => {
    const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' } }
    if (provider !== undefined) init.body = JSON.stringify({ provider })
    void fetch('/token-quota/refresh-balance', init).then(
      response => response.ok ? response.json() as Promise<TokenQuotaSnapshot> : undefined,
      () => undefined,
    ).then((snapshot) => {
      if (snapshot === undefined) return
      bound?.setSnapshot(snapshot)
      bound?.setUpgrade(snapshot.upgrade ?? null)
      bound?.setUpgradeError(snapshot.upgradeError ?? null)
      bound?.setBalances(snapshot.balances ?? [])
    })
  }

  const setMusicEnabled = (enabled: boolean): void => {
    const doc = scope.getSnapshot().value
    const current = musicDefaults(doc?.music)
    current.enabled = enabled
    void scope.set('music', current)
    // First enable: start audio inside this user gesture (the panel switch
    // click) so the AudioContext can resume; the settings pull that follows
    // applies enabled/volume/style to the engine.
    if (enabled) void music.ensureStarted()
  }

  const setMusicVolume = (volume: number): void => {
    const doc = scope.getSnapshot().value
    const current = musicDefaults(doc?.music)
    current.volume = Math.max(0, Math.min(1, volume))
    void scope.set('music', current)
  }

  const setMusicStyle = (style: TokenQuotaMusicStyle): void => {
    const doc = scope.getSnapshot().value
    const current = musicDefaults(doc?.music)
    current.style = style
    void scope.set('music', current)
  }

  const setMusicOnlyCurrentSession = (only: boolean): void => {
    const doc = scope.getSnapshot().value
    const current = musicDefaults(doc?.music)
    current.onlyCurrentSession = only
    void scope.set('music', current)
  }

  /** Ask the Host to check the registry right now, then refresh the snapshot. */
  const checkUpdatesNow = (): void => {
    bound?.setCheckingUpdates(true)
    bound?.setLastCheckResult('idle')
    void fetch('/token-quota/check-updates', { method: 'POST' }).then(
      (response) => {
        if (!response.ok) {
          bound?.setError(`check-updates route: ${String(response.status)}`)
          bound?.setLastCheckResult('error')
          return undefined
        }
        return response.json() as Promise<TokenQuotaSnapshot>
      },
      () => {
        bound?.setError('update check failed')
        bound?.setLastCheckResult('error')
      },
    ).then((snapshot) => {
      if (snapshot !== undefined) {
        bound?.setSnapshot(snapshot)
        bound?.setUpgrade(snapshot.upgrade ?? null)
        bound?.setUpgradeError(snapshot.upgradeError ?? null)
        actOnFull(snapshot)
        if (snapshot.upgrade !== null) {
          // A new version was found: close the settings dialog so the
          // flashing upgrade banner in the panel is immediately visible.
          bound?.setDialogOpen(false)
        } else {
          // No newer version known: distinguish "checked OK, up to date"
          // from "check failed" via the host-provided error message.
          bound?.setLastCheckResult(snapshot.upgradeError !== null ? 'error' : 'up-to-date')
        }
      }
      bound?.setCheckingUpdates(false)
      // Clear the transient result hint after a short delay so the button
      // returns to its idle label. The error message stays until the next check.
      setTimeout(() => { bound?.setLastCheckResult('idle') }, 4000)
    })
  }

  const setReset = (reset: TokenQuotaReset | null): void => {
    lastReset = reset
    bound?.setReset(reset)
    void scope.set('reset', reset)
  }

  const selectModel = (sessionId: SessionId, provider: string, model: string): void => {
    void ctx.remote.session.selectModel({ sessionId, provider, model }).then(
      (result: SelectModelResult) => {
        if (result.ok) {
          lastCurrent = result.value.selected
          // A manual pick clears any leftover auto-switch / exhausted notice.
          bound?.setFullNotice(null)
          bound?.setDirectory(lastGroups, result.value.selected)
          // Immediately re-pull the snapshot so the previous model's final
          // usage (credited around the switch) shows without waiting 3 s.
          pull()
        } else {
          bound?.setError(`${result.error!.code}: ${result.error!.message}`)
        }
      },
      () => {
        bound?.setError('model switch failed')
      },
    )
  }

  /** Ask the Host to clear log entries before a given date, then refresh. */
  const clearLogBefore = (before: string): void => {
    bound?.setLogClearing(true)
    void fetch('/token-quota/clear-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ before }),
    }).then(
      (response) => {
        if (!response.ok) {
          bound?.setError(`clear-log route: ${String(response.status)}`)
          return undefined
        }
        return response.json() as Promise<TokenQuotaLog>
      },
      () => {
        bound?.setError('clear log failed')
      },
    ).then((log) => {
      if (log !== undefined) bound?.setLog(log)
      bound?.setLogClearing(false)
      bound?.setLogClearOpen(false)
    })
  }

  const injected = (actions: BoundActions<typeof store>): TokenQuotaPanelInjected => {
    bound = actions
    return {
      load, setLimit, selectModel, setMonitored, setOnFull, setReset,
      setCheckUpdates, checkUpdatesNow, clearLogBefore, setDimWhenIdle,
      setMusicEnabled, setMusicVolume, setMusicStyle, setMusicOnlyCurrentSession,
      setModelOrder, saveNotes, setBalanceSettings, refreshBalance,
      setTranscribeSettings, checkTranscribeKey, saveTranscribeKey, setLocalModel,
    }
  }

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'token-quota',
    order: 100,
    label: () => t('title'),
    store,
    locale: NS,
    inject: injected,
  }, TokenQuotaPanel))

  // Mic button inside the chat composer (top-right corner). Only renders when
  // transcription is enabled in settings; a press starts recording, a second
  // press stops and sends the audio to the Host for transcription, then the
  // recognised text is appended to the composer.
  // NOTE: This entry is scoped to a session (not root), so it cannot share the
  // panel's root-scoped store handle without forking a separate per-session
  // instance. Instead it subscribes to a tiny transcribe-only observable and
  // receives the locale-bound `t` function through injection.
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay',
    id: 'token-quota-mic',
    order: 100,
    label: () => t('transcribeTitle'),
    inject: (_sessionId: SessionId): TokenQuotaMicInjected => ({
      transcribe,
      setTranscribeSettings,
      subscribeTranscribe,
      getTranscribe,
      t: t as (key: string) => string,
    }),
  }, TokenQuotaMic))

  // Stash: numbered snippets picked out of the conversation, dropped back into
  // the composer on click. This entry carries its OWN store handle (never the
  // panel's): registered on a session-scoped slot, the renderer builds one
  // instance per session and the engine suffixes the persist key with that
  // session's id — so snippets follow their session across reloads and cannot
  // leak into another one.
  const stashStore = createTokenQuotaStashStore()
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay',
    id: 'token-quota-stash',
    order: 90,
    label: () => t('stashTitle'),
    store: stashStore,
    locale: NS,
  }, TokenQuotaStash))
}
