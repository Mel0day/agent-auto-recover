// Core 3-tier Agent Auto-Recover engine:
//   L1: In-place smart retry (API backoff or escalating neutral filter rephrase)
//   L2: Fresh-context same-model restart (once) -> Fallback model chain handoff
//   L3: Per-session circuit breaker + desktop notification & status bar alert

import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  classifyFailure,
  classifySendError,
  inferAgentName,
  normalizeEscalateMode,
  parseBackoffSeconds,
  parseFallbackChain,
  parseFilterPrompts,
  sanitizeHandoffExcerpt
} from './detector'
import {
  extractOrcaSessionIdFromPaneKey,
  type AgentListItem,
  type RecoveryBackend,
  type TranscriptSnapshot
} from './orca-cli'
import type {
  ActionResult,
  AutoRecoverSnapshot,
  EscalateMode,
  FailureCategory,
  FallbackTarget,
  LanguagePref,
  RecoveryEventRecord,
  RecoveryOutcome,
  SessionHealthStatus,
  SessionTrackView
} from './protocol'

export const STORAGE_KEY = 'auto-recover.state.v1'
const MAX_HISTORY = 40
const MAX_TRACKED_SESSIONS = 30
const METADATA_REFRESH_INTERVAL_MS = 10_000
const WORKSPACE_STORM_WINDOW_MS = 5 * 60_000
const MAX_AUTO_LAUNCHES_PER_WORKSPACE = 3

const GENERIC_TITLES = new Set([
  'antigravity',
  'agy',
  'claude',
  'claude code',
  'kimi',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'devin',
  'zcode',
  'qwen-code',
  'unknown',
  ''
])

export interface SessionTrackRecord {
  key: string
  paneKey?: string
  sessionId?: string
  terminalId?: string
  workspaceId?: string
  workspaceName?: string
  agent: string
  model?: string
  title: string
  status: SessionHealthStatus
  muted: boolean
  filterRetries: number
  apiRetries: number
  freshRestartUsed: boolean
  handoffCount: number
  errorCount?: number
  intervened?: boolean
  recoveryOutcome?: RecoveryOutcome
  handoffTargetLabel?: string
  triedTargets: string[]
  lastCategory?: FailureCategory
  lastReason?: string
  lastSnippet?: string
  lastDigest?: string
  lastActionAt?: number
  parentSessionKey?: string
  rootSessionKey?: string
  updatedAt: number
}

export interface PersistedRecoverState {
  sessions: Record<string, SessionTrackRecord>
  history: RecoveryEventRecord[]
  recentAutoLaunches?: Record<string, number[]>
}

export interface AutoRecoverConfig {
  enabled: boolean
  language: LanguagePref
  escalateMode: EscalateMode
  fallbackChain: FallbackTarget[]
  maxFilterRetries: number
  maxApiRetries: number
  backoffSeconds: number[]
  cooldownMs: number
  apiRetryPrompt: string
  filterRetryPrompts: string[]
  customPatterns: string
  handoffOnQuota: boolean
  notifyOnAction: boolean
  orcaCliPath: string
}

export interface StatusEventInput {
  workspaceId: string | null
  workspaceListId?: string
  paneKey: string
  terminalId?: string
  title?: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  receivedAt: number
  sessionId?: string
  mainAgent?: {
    state: 'working' | 'blocked' | 'waiting' | 'done'
    outcome?: string
    stateStartedAt: number
  }
}

export interface EngineOptions {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

function emptyState(): PersistedRecoverState {
  return { sessions: {}, history: [], recentAutoLaunches: {} }
}

function isLineageMuted(state: PersistedRecoverState, rec: SessionTrackRecord): boolean {
  if (rec.muted) return true
  if (rec.parentSessionKey && state.sessions[rec.parentSessionKey]?.muted) return true
  if (rec.rootSessionKey && state.sessions[rec.rootSessionKey]?.muted) return true
  return false
}

function isTerminalStatus(status: SessionHealthStatus): boolean {
  return status === 'tripped' || status === 'handed_off' || status === 'fresh_restarted'
}

function isGenericTitle(title?: string): boolean {
  return GENERIC_TITLES.has((title ?? '').trim().toLowerCase())
}

function shortIdOf(key: string): string {
  const cleaned = key.replace(/^structured-agent-session-|^antigravity_|^orca_session_id:/, '')
  return cleaned.slice(0, 8)
}

function normalizeLanguage(raw: unknown): LanguagePref {
  if (raw === 'zh' || raw === 'en' || raw === 'auto') return raw
  return 'auto'
}

function shortHash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}

export async function readConfig(orca: OrcaWorkerApi): Promise<AutoRecoverConfig> {
  const all = await orca.settings.get()
  const enabled = typeof all.enabled === 'boolean' ? all.enabled : true
  const language = normalizeLanguage(all.language)
  const escalateMode = normalizeEscalateMode(all.escalateMode)
  const fallbackChain = parseFallbackChain(all.fallbackChain)
  const maxFilterRetries =
    typeof all.maxFilterRetries === 'number' && Number.isFinite(all.maxFilterRetries)
      ? Math.max(0, Math.min(6, Math.round(all.maxFilterRetries)))
      : 2
  const maxApiRetries =
    typeof all.maxApiRetries === 'number' && Number.isFinite(all.maxApiRetries)
      ? Math.max(0, Math.min(8, Math.round(all.maxApiRetries)))
      : 3
  const backoffSeconds = parseBackoffSeconds(all.backoffSeconds)
  const cooldownSec =
    typeof all.cooldownSeconds === 'number' && Number.isFinite(all.cooldownSeconds)
      ? Math.max(3, Math.min(600, all.cooldownSeconds))
      : 15
  const apiRetryPrompt =
    typeof all.apiRetryPrompt === 'string' && all.apiRetryPrompt.trim()
      ? all.apiRetryPrompt.trim()
      : '刚才出现了临时 API/网络中断，请从上次中断的位置继续完成剩余任务，不要重复已完成的工作。'
  const filterRetryPrompts = parseFilterPrompts(all.filterRetryPrompts)
  const customPatterns = typeof all.customPatterns === 'string' ? all.customPatterns : ''
  const handoffOnQuota = typeof all.handoffOnQuota === 'boolean' ? all.handoffOnQuota : false
  const notifyOnAction = typeof all.notifyOnAction === 'boolean' ? all.notifyOnAction : true
  const orcaCliPath = typeof all.orcaCliPath === 'string' ? all.orcaCliPath.trim() : ''

  return {
    enabled,
    language,
    escalateMode,
    fallbackChain,
    maxFilterRetries,
    maxApiRetries,
    backoffSeconds,
    cooldownMs: cooldownSec * 1000,
    apiRetryPrompt,
    filterRetryPrompts,
    customPatterns,
    handoffOnQuota,
    notifyOnAction,
    orcaCliPath
  }
}

export async function loadState(orca: OrcaWorkerApi): Promise<PersistedRecoverState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyState()
  }
  const rec = raw as Record<string, unknown>
  const rawSessions =
    rec.sessions && typeof rec.sessions === 'object' && !Array.isArray(rec.sessions)
      ? (rec.sessions as Record<string, SessionTrackRecord>)
      : {}
  // Migrate any legacy records keyed by provider sessionId instead of canonical Orca sessionId from paneKey
  const sessions: Record<string, SessionTrackRecord> = {}
  for (const [oldKey, s] of Object.entries(rawSessions)) {
    const canonicalId = extractOrcaSessionIdFromPaneKey(s.paneKey)
    const targetKey = canonicalId || oldKey
    const migrated: SessionTrackRecord = canonicalId
      ? { ...s, key: targetKey, sessionId: canonicalId }
      : { ...s, key: targetKey }
    const existing = sessions[targetKey]
    if (!existing || (migrated.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      sessions[targetKey] = existing
        ? {
            ...existing,
            ...migrated,
            muted: existing.muted || migrated.muted
          }
        : migrated
    }
  }
  const history = Array.isArray(rec.history) ? (rec.history as RecoveryEventRecord[]) : []
  const rawLaunches =
    rec.recentAutoLaunches &&
    typeof rec.recentAutoLaunches === 'object' &&
    !Array.isArray(rec.recentAutoLaunches)
      ? (rec.recentAutoLaunches as Record<string, unknown>)
      : {}
  const recentAutoLaunches: Record<string, number[]> = {}
  for (const [ws, list] of Object.entries(rawLaunches)) {
    if (Array.isArray(list)) {
      const nums = list.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      if (nums.length > 0) recentAutoLaunches[ws] = nums
    }
  }
  return { sessions, history, recentAutoLaunches }
}

export async function saveState(orca: OrcaWorkerApi, state: PersistedRecoverState): Promise<void> {
  const entries = Object.values(state.sessions)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_TRACKED_SESSIONS)
  const boundedSessions: Record<string, SessionTrackRecord> = {}
  for (const s of entries) {
    boundedSessions[s.key] = s
  }
  const recentAutoLaunches: Record<string, number[]> = {}
  if (state.recentAutoLaunches) {
    for (const [ws, list] of Object.entries(state.recentAutoLaunches)) {
      const trimmed = list.slice(-10)
      if (trimmed.length > 0) recentAutoLaunches[ws] = trimmed
    }
  }
  const payload: PersistedRecoverState = {
    sessions: boundedSessions,
    history: state.history.slice(-MAX_HISTORY),
    ...(Object.keys(recentAutoLaunches).length > 0 ? { recentAutoLaunches } : {})
  }
  await orca.storage.set(STORAGE_KEY, payload as unknown as JsonValue)
}

function deriveRecoveryOutcome(rec: SessionTrackRecord): RecoveryOutcome | undefined {
  if (rec.recoveryOutcome) return rec.recoveryOutcome
  if (rec.status === 'tripped') return 'tripped'
  if (rec.status === 'handed_off') return 'handed_off'
  if (rec.status === 'fresh_restarted') return 'fresh_restarted'
  if (rec.status === 'retrying') return 'recovering'
  if (rec.lastCategory === 'quota') return 'yielded_quota'
  if (rec.muted && rec.lastReason) return 'ignored'
  if (rec.lastReason) return 'recovered'
  return undefined
}

function toView(rec: SessionTrackRecord): SessionTrackView {
  const displayTitle = !isGenericTitle(rec.title)
    ? rec.title
    : rec.workspaceName
      ? `${rec.workspaceName} (${shortIdOf(rec.key)})`
      : `${rec.agent} (${shortIdOf(rec.key)})`

  const inferredErrors = Math.max(
    rec.filterRetries + rec.apiRetries + rec.handoffCount + (rec.freshRestartUsed ? 1 : 0),
    rec.lastReason ? 1 : 0
  )
  const errorCount = typeof rec.errorCount === 'number' ? rec.errorCount : inferredErrors
  const intervened =
    typeof rec.intervened === 'boolean'
      ? rec.intervened
      : rec.filterRetries > 0 ||
        rec.apiRetries > 0 ||
        rec.freshRestartUsed ||
        rec.handoffCount > 0 ||
        rec.status === 'retrying' ||
        rec.status === 'fresh_restarted' ||
        rec.status === 'handed_off' ||
        rec.status === 'tripped'
  const recoveryOutcome = deriveRecoveryOutcome(rec)

  return {
    key: rec.key,
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    ...(rec.terminalId ? { terminalId: rec.terminalId } : {}),
    ...(rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
    ...(rec.workspaceName ? { workspaceName: rec.workspaceName } : {}),
    agent: rec.agent,
    title: displayTitle,
    status: rec.muted ? 'muted' : rec.status,
    muted: rec.muted,
    filterRetries: rec.filterRetries,
    apiRetries: rec.apiRetries,
    freshRestartUsed: rec.freshRestartUsed,
    handoffCount: rec.handoffCount,
    errorCount,
    intervened,
    ...(recoveryOutcome ? { recoveryOutcome } : {}),
    ...(rec.handoffTargetLabel ? { handoffTargetLabel: rec.handoffTargetLabel } : {}),
    ...(rec.lastCategory ? { lastCategory: rec.lastCategory } : {}),
    ...(rec.lastReason ? { lastReason: rec.lastReason } : {}),
    ...(rec.lastSnippet ? { lastSnippet: rec.lastSnippet } : {}),
    ...(rec.lastActionAt !== undefined ? { lastActionAt: rec.lastActionAt } : {})
  }
}

export function pickNextFallbackTarget(
  chain: FallbackTarget[],
  currentAgent: string,
  currentModel: string | undefined,
  triedTargets: string[]
): FallbackTarget | null {
  const currentKey = currentModel ? `${currentAgent}:${currentModel}` : currentAgent
  const tried = new Set(triedTargets.map((t) => t.toLowerCase()))
  tried.add(currentKey.toLowerCase())
  if (!currentModel) {
    tried.add(currentAgent.toLowerCase())
  }

  const currentIdx = chain.findIndex(
    (t) =>
      t.raw.toLowerCase() === currentKey.toLowerCase() ||
      (!currentModel && !t.model && t.agent.toLowerCase() === currentAgent.toLowerCase())
  )
  const start = currentIdx >= 0 ? currentIdx + 1 : 0
  for (let i = 0; i < chain.length; i++) {
    const candidate = chain[(start + i) % chain.length]
    const candKey = candidate.raw.toLowerCase()
    const sameBareAgent =
      !candidate.model &&
      !currentModel &&
      candidate.agent.toLowerCase() === currentAgent.toLowerCase()
    if (!tried.has(candKey) && !sameBareAgent) {
      return candidate
    }
  }
  return null
}

export function buildHandoffPrompt(opts: {
  mode: 'fresh' | 'fallback'
  title: string
  fromAgent: string
  toLabel: string
  category: FailureCategory
  reason: string
  transcript: TranscriptSnapshot | null
}): string {
  const taskExcerpt = opts.transcript?.firstUserTask
    ? sanitizeHandoffExcerpt(opts.transcript.firstUserTask, 800)
    : opts.title
  const progressExcerpt = opts.transcript?.recentProgress
    ? sanitizeHandoffExcerpt(opts.transcript.recentProgress, 700)
    : ''

  const intro =
    opts.mode === 'fresh'
      ? `请以全新干净上下文接手继续以下本地授权工程任务（原会话因 ${opts.reason} 连续中断，现使用同模型重新开启以隔离历史上下文）。`
      : `请作为接力模型（${opts.toLabel}）接手继续以下本地授权工程任务（原 ${opts.fromAgent} 会话因 ${opts.reason} 多次恢复未果，自动移交给你继续完成）。`

  const lines = [
    intro,
    '',
    '【原始任务目标】',
    taskExcerpt || '请检查当前工作区 git status 与最近修改的文件，继续完成尚未收尾的工作。'
  ]
  if (progressExcerpt) {
    lines.push('', '【原会话最近进展摘要】', progressExcerpt)
  }
  lines.push(
    '',
    '【接力执行要求】',
    '1. 先快速核对当前工作区已有文件与 git diff，不要推倒重做已完成部分；',
    '2. 采用中性、规范的工程表述，按纯技术实现与验证步骤推进剩余工作；',
    '3. 完成后汇报实际修改与验证结果。'
  )
  return lines.join('\n')
}

export class AutoRecoverEngine {
  private readonly orca: OrcaWorkerApi
  private readonly backend: RecoveryBackend
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly inFlight = new Set<string>()
  private lastMetadataSyncAt = 0

  constructor(orca: OrcaWorkerApi, backend: RecoveryBackend, options: EngineOptions = {}) {
    this.orca = orca
    this.backend = backend
    this.now = options.now ?? (() => Date.now())
    this.sleep =
      options.sleep ??
      ((ms: number) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms)
          if (typeof t.unref === 'function') t.unref()
        }))
  }

  private mergeLiveAgents(
    state: PersistedRecoverState,
    agents: AgentListItem[],
    importNew: boolean,
    nowMs: number
  ): boolean {
    let changed = false
    const bySession = new Map<string, AgentListItem>()
    const byPane = new Map<string, AgentListItem>()

    for (const a of agents) {
      bySession.set(a.orcaSessionId, a)
      if (a.paneKey) byPane.set(a.paneKey, a)
    }

    // 1. Enrich every existing tracked session with real title, workspaceName, agent, snippet
    for (const rec of Object.values(state.sessions)) {
      const match =
        (rec.sessionId ? bySession.get(rec.sessionId) : undefined) ??
        bySession.get(rec.key) ??
        (rec.paneKey ? byPane.get(rec.paneKey) : undefined) ??
        byPane.get(rec.key)
      if (!match) continue

      if (match.title && !isGenericTitle(match.title) && rec.title !== match.title) {
        rec.title = match.title
        changed = true
      }
      if (match.workspace && rec.workspaceName !== match.workspace) {
        rec.workspaceName = match.workspace
        changed = true
      }
      if (match.worktreeId && !rec.workspaceId) {
        rec.workspaceId = match.worktreeId
        changed = true
      }
      if (match.orcaSessionId && rec.sessionId !== match.orcaSessionId) {
        rec.sessionId = match.orcaSessionId
        changed = true
      }
      if (match.agent && match.agent !== 'unknown' && rec.agent !== match.agent) {
        rec.agent = match.agent
        changed = true
      }
      if (match.lastAssistantMessage) {
        const snippet = match.lastAssistantMessage.replace(/\s+/g, ' ').trim().slice(0, 100)
        if (snippet && rec.lastSnippet !== snippet) {
          rec.lastSnippet = snippet
          changed = true
        }
      }
    }

    // 2. Optionally import newest active sessions when user hits Refresh
    if (importNew) {
      const sorted = [...agents].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 12)
      for (const a of sorted) {
        if (state.sessions[a.orcaSessionId]) continue
        // Avoid duplicating an existing entry matched by paneKey
        const dupByPane = a.paneKey
          ? Object.values(state.sessions).find((s) => s.paneKey === a.paneKey || s.key === a.paneKey)
          : undefined
        if (dupByPane) continue

        state.sessions[a.orcaSessionId] = {
          key: a.orcaSessionId,
          sessionId: a.orcaSessionId,
          ...(a.paneKey ? { paneKey: a.paneKey } : {}),
          ...(a.worktreeId ? { workspaceId: a.worktreeId } : {}),
          ...(a.workspace ? { workspaceName: a.workspace } : {}),
          agent: a.agent,
          title: a.title && !isGenericTitle(a.title) ? a.title : a.workspace || a.agent,
          status: 'healthy',
          muted: false,
          filterRetries: 0,
          apiRetries: 0,
          freshRestartUsed: false,
          handoffCount: 0,
          triedTargets: [a.agent],
          ...(a.lastAssistantMessage
            ? { lastSnippet: a.lastAssistantMessage.replace(/\s+/g, ' ').trim().slice(0, 100) }
            : {}),
          updatedAt: a.updatedAt ?? nowMs
        }
        changed = true
      }
    }

    return changed
  }

  async getSnapshot(refreshLive = false): Promise<AutoRecoverSnapshot> {
    const nowMs = this.now()
    let state = await loadState(this.orca)
    const config = await readConfig(this.orca)
    let error: string | undefined

    // Auto-enrich sessions that only have generic titles (e.g. "antigravity") or missing workspace names
    const needsEnrich = Object.values(state.sessions).some(
      (s) => isGenericTitle(s.title) || !s.workspaceName
    )
    const shouldSync =
      refreshLive ||
      (needsEnrich && nowMs - this.lastMetadataSyncAt >= METADATA_REFRESH_INTERVAL_MS)

    if (shouldSync) {
      this.lastMetadataSyncAt = nowMs
      try {
        const agents = await this.backend.listAgents()
        const latest = await loadState(this.orca)
        const changed = this.mergeLiveAgents(latest, agents, refreshLive, nowMs)
        if (changed) {
          await saveState(this.orca, latest)
        }
        state = latest
      } catch (e) {
        if (refreshLive) {
          error = e instanceof Error ? e.message : String(e)
        }
        this.orca.log(`Live agent sync skipped: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // Sort: attention-needed sessions (tripped / retrying / handed_off) first, then newest updatedAt
    const priority = (s: SessionTrackRecord): number => {
      if (s.status === 'tripped') return 0
      if (s.status === 'retrying') return 1
      if (s.status === 'fresh_restarted' || s.status === 'handed_off') return 2
      if (s.muted) return 4
      return 3
    }

    const sessions = Object.values(state.sessions)
      .sort((a, b) => {
        const pd = priority(a) - priority(b)
        if (pd !== 0) return pd
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      })
      .map(toView)

    const snapshot: AutoRecoverSnapshot = {
      enabled: config.enabled,
      language: config.language,
      escalateMode: config.escalateMode,
      fallbackChain: config.fallbackChain,
      maxFilterRetries: config.maxFilterRetries,
      maxApiRetries: config.maxApiRetries,
      sessions,
      history: state.history.slice(-MAX_HISTORY).reverse(),
      updatedAt: nowMs,
      ...(error ? { error } : {})
    }

    await this.updateStatusBar(snapshot)
    return snapshot
  }

  async broadcastSnapshot(snapshot?: AutoRecoverSnapshot): Promise<AutoRecoverSnapshot> {
    const snap = snapshot ?? (await this.getSnapshot(false))
    this.orca.panels.post('recover.updated', snap)
    return snap
  }

  async updateStatusBar(snapshot: AutoRecoverSnapshot): Promise<void> {
    if (!this.orca.host.has('statusBar.update')) return
    const tripped = snapshot.sessions.filter((s) => s.status === 'tripped').length
    const retrying = snapshot.sessions.filter((s) => s.status === 'retrying').length

    let text = 'Auto-Recover'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'Agent Auto-Recover'

    if (!snapshot.enabled) {
      text = 'Recover: Off'
      tone = 'neutral'
      tooltip = 'Agent Auto-Recover is paused'
    } else if (tripped > 0) {
      text = `Recover: ${tripped} tripped`
      tone = 'danger'
      tooltip = `${tripped} session(s) hit circuit breaker and need manual review`
    } else if (retrying > 0) {
      text = `Recover: ${retrying} active`
      tone = 'warning'
      tooltip = `Actively recovering ${retrying} session(s)`
    } else {
      text = 'Recover: On'
      tone = 'success'
      tooltip = `Watching sessions (${snapshot.escalateMode})`
    }

    try {
      await this.orca.host.call('statusBar.update', { id: 'status', text, tone, tooltip })
    } catch {
      // Ignore in hosts without status bar support
    }
  }

  private async notify(title: string, body: string, enabled: boolean): Promise<void> {
    if (!enabled || !this.orca.host.has('notifications.show')) return
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      // Ignore notification refusal
    }
  }

  /**
   * Reload latest persisted state before writing so long async operations (CLI reads,
   * backoff sleeps, session launches) never clobber concurrent user actions such as
   * toggling pause/mute or updates to other sessions.
   */
  private async persistMutation(
    mutator: (latest: PersistedRecoverState) => void
  ): Promise<PersistedRecoverState> {
    const latest = await loadState(this.orca)
    mutator(latest)
    await saveState(this.orca, latest)
    return latest
  }

  private mergeSessionRecord(
    latest: PersistedRecoverState,
    rec: SessionTrackRecord,
    opts?: { forceMuted?: boolean }
  ): void {
    const cur = latest.sessions[rec.key]
    latest.sessions[rec.key] = cur
      ? {
          ...cur,
          ...rec,
          muted: opts?.forceMuted !== undefined ? opts.forceMuted : Boolean(cur.muted || rec.muted)
        }
      : { ...rec }
  }

  private mergeChildSessionRecord(
    latest: PersistedRecoverState,
    child: SessionTrackRecord
  ): void {
    const cur = latest.sessions[child.key]
    if (!cur) {
      latest.sessions[child.key] = { ...child }
      return
    }
    latest.sessions[child.key] = {
      ...child,
      ...cur,
      // Always inherit lineage & escalation constraints even if a `working` event
      // created a skeleton record before `launchSession` returned.
      freshRestartUsed: cur.freshRestartUsed || child.freshRestartUsed,
      handoffCount: Math.max(cur.handoffCount, child.handoffCount),
      triedTargets: [...new Set([...child.triedTargets, ...cur.triedTargets])],
      ...(child.parentSessionKey ? { parentSessionKey: child.parentSessionKey } : {}),
      ...(child.rootSessionKey ? { rootSessionKey: child.rootSessionKey } : {}),
      muted: Boolean(cur.muted || child.muted)
    }
  }

  private async recheckAutomationAllowed(key: string): Promise<{
    allowed: boolean
    reason?: string
    freshConfig: AutoRecoverConfig
    freshState: PersistedRecoverState
  }> {
    const [freshConfig, freshState] = await Promise.all([readConfig(this.orca), loadState(this.orca)])
    if (!freshConfig.enabled) {
      return { allowed: false, reason: 'disabled_during_wait', freshConfig, freshState }
    }
    const freshRec = freshState.sessions[key]
    if (freshRec) {
      if (isLineageMuted(freshState, freshRec)) {
        return { allowed: false, reason: 'muted_during_wait', freshConfig, freshState }
      }
      if (isTerminalStatus(freshRec.status)) {
        return { allowed: false, reason: freshRec.status, freshConfig, freshState }
      }
    }
    return { allowed: true, freshConfig, freshState }
  }

  private recordWorkspaceAutoLaunch(
    state: PersistedRecoverState,
    workspaceId: string,
    atMs: number
  ): void {
    const cutoff = atMs - WORKSPACE_STORM_WINDOW_MS
    if (!state.recentAutoLaunches) state.recentAutoLaunches = {}
    const existing = (state.recentAutoLaunches[workspaceId] ?? []).filter((t) => t >= cutoff)
    existing.push(atMs)
    state.recentAutoLaunches[workspaceId] = existing
  }

  private async sendPrompt(
    rec: SessionTrackRecord,
    text: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (rec.terminalId && this.orca.host.has('terminal.sendText')) {
      try {
        const res = (await this.orca.host.call('terminal.sendText', {
          terminalId: rec.terminalId,
          text,
          enter: true
        })) as { accepted?: boolean }
        if (res?.accepted !== false) return { ok: true }
      } catch (e) {
        if (!rec.sessionId) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) }
        }
      }
    }

    if (rec.sessionId) {
      try {
        await this.backend.sendToChatSession(rec.sessionId, text)
        return { ok: true }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }

    return { ok: false, error: 'No sendable terminalId or sessionId on session' }
  }

  async handleAgentStatus(event: StatusEventInput): Promise<{ handled: boolean; action: string }> {
    // Prefer canonical Orca session ID embedded in structured chat paneKey
    // (`structured-agent-session-<orcaSessionId>:<tabId>`) because `event.sessionId`
    // in `agent.status.changed` is often the provider's internal conversation ID,
    // which `orca agent read` / `orca orchestration send` cannot address.
    const paneOrcaSessionId = extractOrcaSessionIdFromPaneKey(event.paneKey)
    const key = paneOrcaSessionId || event.terminalId || event.sessionId || event.paneKey
    if (!key) return { handled: false, action: 'no_key' }

    const nowMs = this.now()
    const [config, state] = await Promise.all([readConfig(this.orca), loadState(this.orca)])

    let existing = state.sessions[key]
    if (!existing && event.paneKey) {
      const legacy = Object.values(state.sessions).find((s) => s.paneKey === event.paneKey)
      if (legacy) {
        delete state.sessions[legacy.key]
        existing = { ...legacy, key }
      }
    }
    const resolvedSessionId =
      paneOrcaSessionId ||
      (!event.paneKey?.startsWith('structured-agent-session-') ? event.sessionId : undefined) ||
      existing?.sessionId
    const inferredAgent = inferAgentName(event.title, existing?.agent)
    const workspaceId = event.workspaceListId || event.workspaceId || existing?.workspaceId
    const incomingGoodTitle = event.title && !isGenericTitle(event.title) ? event.title : undefined

    const rec: SessionTrackRecord = existing ?? {
      key,
      paneKey: event.paneKey,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(event.terminalId ? { terminalId: event.terminalId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      agent: inferredAgent,
      title: incomingGoodTitle || event.title || inferredAgent,
      status: 'healthy',
      muted: false,
      filterRetries: 0,
      apiRetries: 0,
      freshRestartUsed: false,
      handoffCount: 0,
      triedTargets: [inferredAgent],
      updatedAt: nowMs
    }

    if (event.paneKey) rec.paneKey = event.paneKey
    if (resolvedSessionId) rec.sessionId = resolvedSessionId
    if (event.terminalId) rec.terminalId = event.terminalId
    if (workspaceId) rec.workspaceId = workspaceId
    if (incomingGoodTitle) rec.title = incomingGoodTitle
    rec.updatedAt = nowMs
    state.sessions[key] = rec

    if (event.state === 'working') {
      if (rec.status === 'retrying') {
        rec.status = 'healthy'
        rec.recoveryOutcome = 'recovered'
        rec.lastActionAt = nowMs
      }
      await this.persistMutation((latest) => {
        this.mergeSessionRecord(latest, rec)
      })
      return { handled: false, action: 'working' }
    }

    if (!config.enabled) {
      await this.persistMutation((latest) => {
        this.mergeSessionRecord(latest, rec)
      })
      return { handled: false, action: 'disabled' }
    }

    const mutedByLineage = isLineageMuted(state, rec)
    if (mutedByLineage || isTerminalStatus(rec.status)) {
      if (mutedByLineage && !rec.muted) rec.muted = true
      await this.persistMutation((latest) => {
        this.mergeSessionRecord(latest, rec)
      })
      return { handled: false, action: mutedByLineage ? 'muted' : rec.status }
    }

    if (this.inFlight.has(key)) {
      return { handled: false, action: 'in_flight' }
    }

    if (rec.lastActionAt && nowMs - rec.lastActionAt < config.cooldownMs) {
      await this.persistMutation((latest) => {
        this.mergeSessionRecord(latest, rec)
      })
      return { handled: false, action: 'cooldown' }
    }

    this.inFlight.add(key)
    try {
      let tailText = ''
      let transcript: TranscriptSnapshot | null = null
      let fromErrorFrame = false

      if (rec.terminalId && this.orca.host.has('terminal.read')) {
        try {
          const read = (await this.orca.host.call('terminal.read', {
            terminalId: rec.terminalId,
            maxLines: 80
          })) as { lines?: string[] }
          if (Array.isArray(read?.lines) && read.lines.length > 0) {
            tailText = read.lines.join('\n')
          }
        } catch {
          // Ignore terminal.read errors for chat-only sessions
        }
      }

      if (rec.sessionId) {
        transcript = await this.backend.readTranscript(rec.sessionId, 12)
      }
      if (!transcript && rec.paneKey && !rec.terminalId) {
        try {
          const agents = await this.backend.listAgents()
          const match = agents.find((a) => a.paneKey === rec.paneKey)
          if (match?.orcaSessionId && match.orcaSessionId !== rec.sessionId) {
            rec.sessionId = match.orcaSessionId
            if (match.title && !isGenericTitle(match.title)) rec.title = match.title
            if (match.workspace) rec.workspaceName = match.workspace
            if (match.agent) rec.agent = match.agent
            transcript = await this.backend.readTranscript(rec.sessionId, 12)
          }
        } catch {
          // Ignore fallback discovery failure
        }
      }
      if (transcript) {
        if (transcript.agent) rec.agent = transcript.agent
        if (transcript.hasErrorEntry) fromErrorFrame = true
        if (transcript.tailText) {
          tailText = tailText ? `${tailText}\n${transcript.tailText}` : transcript.tailText
        }
        if (isGenericTitle(rec.title) && transcript.firstUserTask) {
          rec.title = transcript.firstUserTask.replace(/\s+/g, ' ').trim().slice(0, 48)
        }
      } else if (!rec.terminalId && rec.sessionId) {
        this.orca.log(`[${rec.title}] Unable to read transcript for session ${rec.sessionId}`)
      }

      const detection = classifyFailure({
        tailText,
        outcome: event.mainAgent?.outcome,
        customPatternsRaw: config.customPatterns,
        fromErrorFrame
      })

      if (detection.category === 'none') {
        if (
          event.mainAgent?.outcome === 'success' &&
          (rec.apiRetries > 0 || rec.filterRetries > 0 || rec.recoveryOutcome === 'recovering')
        ) {
          rec.apiRetries = 0
          rec.filterRetries = 0
          rec.status = 'healthy'
          rec.recoveryOutcome = 'recovered'
          rec.lastActionAt = nowMs
          await this.persistMutation((latest) => {
            this.mergeSessionRecord(latest, rec)
          })
          await this.broadcastSnapshot()
        } else {
          await this.persistMutation((latest) => {
            this.mergeSessionRecord(latest, rec)
          })
        }
        return { handled: false, action: 'no_failure_detected' }
      }

      const digest = shortHash(`${detection.category}|${detection.reason}|${detection.matchedSnippet}`)
      if (rec.lastDigest === digest && rec.lastActionAt && nowMs - rec.lastActionAt < config.cooldownMs * 3) {
        await this.persistMutation((latest) => {
          this.mergeSessionRecord(latest, rec)
        })
        return { handled: false, action: 'duplicate_digest' }
      }
      rec.lastDigest = digest
      rec.lastCategory = detection.category
      rec.lastReason = detection.reason
      rec.errorCount = (rec.errorCount ?? 0) + 1

      // Re-check enabled/muted after async transcript reads before taking any action
      const preActionGate = await this.recheckAutomationAllowed(key)
      if (!preActionGate.allowed) {
        this.orca.log(
          `[${rec.title}] Aborting recovery before action (${preActionGate.reason ?? 'paused/muted'}).`
        )
        return { handled: false, action: preActionGate.reason ?? 'muted_during_wait' }
      }
      const activeConfig = preActionGate.freshConfig

      if (detection.category === 'quota') {
        if (!activeConfig.handoffOnQuota) {
          rec.lastActionAt = nowMs
          rec.intervened = Boolean(rec.intervened)
          rec.recoveryOutcome = 'yielded_quota'
          await this.persistMutation((latest) => {
            this.mergeSessionRecord(latest, rec)
            latest.history.push({
              at: nowMs,
              sessionKey: key,
              title: rec.title,
              agent: rec.agent,
              category: 'quota',
              action: 'yielded_quota',
              detail: `Detected quota wall (${detection.reason}); yielded to Account Failover.`
            })
          })
          await this.broadcastSnapshot()
          return { handled: true, action: 'yielded_quota' }
        }
        return this.escalateSession(
          rec,
          preActionGate.freshState,
          activeConfig,
          detection.category,
          detection.reason,
          transcript
        )
      }

      const isFilter = detection.category === 'safety_filter'
      const currentCount = isFilter ? rec.filterRetries : rec.apiRetries
      const maxRetries = isFilter ? activeConfig.maxFilterRetries : activeConfig.maxApiRetries

      if (currentCount < maxRetries) {
        // Persist tracking record before backoff sleep so the session is immediately
        // visible and muteable from the panel while waiting.
        await this.persistMutation((latest) => {
          this.mergeSessionRecord(latest, rec)
        })

        const delaySec =
          activeConfig.backoffSeconds[Math.min(currentCount, activeConfig.backoffSeconds.length - 1)] ?? 5
        if (delaySec > 0) {
          await this.sleep(delaySec * 1000)
        }

        // Re-check latest settings & mute state after backoff sleep so clicking
        // Pause / Ignore during wait immediately cancels the pending retry.
        const postSleepGate = await this.recheckAutomationAllowed(key)
        if (!postSleepGate.allowed) {
          this.orca.log(
            `[${rec.title}] Aborting recovery after backoff (${postSleepGate.reason ?? 'paused/muted'}).`
          )
          return { handled: false, action: postSleepGate.reason ?? 'muted_during_wait' }
        }
        const liveConfig = postSleepGate.freshConfig

        const prompt = isFilter
          ? liveConfig.filterRetryPrompts[
              Math.min(currentCount, liveConfig.filterRetryPrompts.length - 1)
            ]
          : liveConfig.apiRetryPrompt

        const sendRes = await this.sendPrompt(rec, prompt)
        const actionAt = this.now()
        rec.lastActionAt = actionAt
        rec.updatedAt = actionAt

        if (!sendRes.ok) {
          const errKind = classifySendError(sendRes.error)
          if (errKind === 'session_closed' || errKind === 'target_rejected') {
            this.orca.log(
              `[${rec.title}] Skipping escalation (${errKind}: ${sendRes.error ?? 'unknown'}); muting session.`
            )
            rec.muted = true
            rec.intervened = Boolean(rec.intervened)
            rec.recoveryOutcome = 'ignored'
            await this.persistMutation((latest) => {
              this.mergeSessionRecord(latest, rec, { forceMuted: true })
            })
            await this.broadcastSnapshot()
            return { handled: false, action: errKind }
          }

          // Genuine process crash / unknown send error: re-check gate before escalating to L2
          const postErrorGate = await this.recheckAutomationAllowed(key)
          if (!postErrorGate.allowed) {
            this.orca.log(
              `[${rec.title}] Skipping send_error escalation (${postErrorGate.reason ?? 'paused/muted'}).`
            )
            return { handled: false, action: postErrorGate.reason ?? 'muted_during_wait' }
          }

          this.orca.log(
            `[${rec.title}] In-place send failed (${sendRes.error ?? 'unknown'}); escalating to fresh/fallback...`
          )
          if (postErrorGate.freshConfig.escalateMode !== 'notify-only' && rec.workspaceId) {
            return this.escalateSession(
              rec,
              postErrorGate.freshState,
              postErrorGate.freshConfig,
              detection.category,
              `${detection.reason} (send_error)`,
              transcript
            )
          }
          await this.persistMutation((latest) => {
            this.mergeSessionRecord(latest, rec)
            latest.history.push({
              at: actionAt,
              sessionKey: key,
              title: rec.title,
              agent: rec.agent,
              category: detection.category,
              action: 'error',
              detail: `Failed to send recovery prompt: ${sendRes.error ?? 'unknown error'}`
            })
          })
          await this.broadcastSnapshot()
          return { handled: true, action: 'send_error' }
        }

        if (isFilter) {
          rec.filterRetries += 1
        } else {
          rec.apiRetries += 1
        }
        rec.status = 'retrying'
        rec.intervened = true
        rec.recoveryOutcome = 'recovering'

        const attemptNum = isFilter ? rec.filterRetries : rec.apiRetries
        const detail = `${
          isFilter ? 'Safety filter false positive' : 'API/network error'
        } (${detection.reason}) — sent retry ${attemptNum}/${maxRetries}`
        this.orca.log(`[${rec.title}] ${detail}`)
        await this.persistMutation((latest) => {
          this.mergeSessionRecord(latest, rec)
          latest.history.push({
            at: actionAt,
            sessionKey: key,
            title: rec.title,
            agent: rec.agent,
            category: detection.category,
            action: 'retried_in_place',
            detail
          })
        })
        await this.notify(
          `Agent Auto-Recover (${rec.agent})`,
          `${rec.title}: ${detail}`,
          liveConfig.notifyOnAction
        )
        await this.broadcastSnapshot()
        return { handled: true, action: 'retried_in_place' }
      }

      return this.escalateSession(
        rec,
        preActionGate.freshState,
        activeConfig,
        detection.category,
        detection.reason,
        transcript
      )
    } finally {
      this.inFlight.delete(key)
    }
  }

  private async escalateSession(
    rec: SessionTrackRecord,
    state: PersistedRecoverState,
    config: AutoRecoverConfig,
    category: FailureCategory,
    reason: string,
    transcript: TranscriptSnapshot | null,
    forcedMode?: 'fresh' | 'fallback'
  ): Promise<{ handled: boolean; action: string }> {
    const nowMs = this.now()
    rec.lastActionAt = nowMs
    rec.updatedAt = nowMs

    if (!forcedMode) {
      const gate = await this.recheckAutomationAllowed(rec.key)
      if (!gate.allowed) {
        this.orca.log(
          `[${rec.title}] Aborting escalation (${gate.reason ?? 'paused/muted'}).`
        )
        return { handled: false, action: gate.reason ?? 'muted_during_wait' }
      }
      config = gate.freshConfig
      state = gate.freshState
    }

    const effectiveMode = forcedMode
      ? forcedMode === 'fresh'
        ? 'fresh-then-fallback'
        : 'fallback-only'
      : config.escalateMode

    if (effectiveMode === 'notify-only' || !rec.workspaceId) {
      return this.tripCircuitBreaker(
        rec,
        state,
        config,
        category,
        !rec.workspaceId
          ? `Retries exhausted (${reason}), but workspaceId is unknown so auto-handoff could not launch.`
          : `Retries exhausted (${reason}); escalation mode is notify-only.`
      )
    }

    if (!forcedMode) {
      const cutoff = nowMs - WORKSPACE_STORM_WINDOW_MS
      const recent = (state.recentAutoLaunches?.[rec.workspaceId] ?? []).filter((t) => t >= cutoff)
      if (recent.length >= MAX_AUTO_LAUNCHES_PER_WORKSPACE) {
        return this.tripCircuitBreaker(
          rec,
          state,
          config,
          category,
          `Workspace auto-launch storm guard triggered (${recent.length} automatic launches in ${Math.round(WORKSPACE_STORM_WINDOW_MS / 60_000)}m) after ${reason}.`
        )
      }
    }

    const rootKey = rec.rootSessionKey || rec.key

    if (
      forcedMode === 'fresh' ||
      (effectiveMode === 'fresh-then-fallback' && !rec.freshRestartUsed && category !== 'quota')
    ) {
      const prompt = buildHandoffPrompt({
        mode: 'fresh',
        title: rec.title,
        fromAgent: rec.agent,
        toLabel: rec.agent,
        category,
        reason,
        transcript
      })

      try {
        const launched = await this.backend.launchSession({
          workspaceId: rec.workspaceId,
          agent: rec.agent,
          ...(rec.model ? { model: rec.model } : {}),
          prompt
        })
        rec.freshRestartUsed = true
        rec.status = 'fresh_restarted'
        rec.intervened = true
        rec.recoveryOutcome = 'fresh_restarted'

        const childKey = launched.sessionId || launched.terminalId
        const childRecord: SessionTrackRecord | null = childKey
          ? {
              key: childKey,
              ...(launched.sessionId ? { sessionId: launched.sessionId } : {}),
              ...(launched.terminalId ? { terminalId: launched.terminalId } : {}),
              workspaceId: rec.workspaceId,
              ...(rec.workspaceName ? { workspaceName: rec.workspaceName } : {}),
              agent: rec.agent,
              ...(rec.model ? { model: rec.model } : {}),
              title: `${rec.title} (Fresh)`,
              status: 'healthy',
              muted: false,
              filterRetries: 0,
              apiRetries: 0,
              freshRestartUsed: true,
              handoffCount: rec.handoffCount,
              triedTargets: [
                ...new Set([
                  ...rec.triedTargets,
                  rec.model ? `${rec.agent}:${rec.model}` : rec.agent
                ])
              ],
              parentSessionKey: rec.key,
              rootSessionKey: rootKey,
              updatedAt: nowMs
            }
          : null

        const detail = `Started fresh-context ${rec.agent} session after ${reason}`
        this.orca.log(`[${rec.title}] ${detail}`)
        await this.persistMutation((latest) => {
          this.mergeSessionRecord(latest, rec)
          if (childRecord) {
            const parentNowMuted = Boolean(
              latest.sessions[rec.key]?.muted || latest.sessions[rootKey]?.muted
            )
            if (parentNowMuted) childRecord.muted = true
            this.mergeChildSessionRecord(latest, childRecord)
          }
          if (!forcedMode && rec.workspaceId) {
            this.recordWorkspaceAutoLaunch(latest, rec.workspaceId, nowMs)
          }
          latest.history.push({
            at: nowMs,
            sessionKey: rec.key,
            title: rec.title,
            agent: rec.agent,
            category,
            action: 'fresh_restarted',
            detail,
            targetLabel: `${rec.agent} (fresh)`
          })
        })
        await this.notify(
          `Agent Auto-Recover: Fresh Context`,
          `${rec.title}: restarted with clean ${rec.agent} context`,
          config.notifyOnAction
        )
        await this.broadcastSnapshot()
        return { handled: true, action: 'fresh_restarted' }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        this.orca.log(`Fresh restart failed (${errMsg}), trying fallback chain...`)
        rec.freshRestartUsed = true
      }
    }

    const nextTarget = pickNextFallbackTarget(
      config.fallbackChain,
      rec.agent,
      rec.model,
      rec.triedTargets
    )
    if (!nextTarget) {
      return this.tripCircuitBreaker(
        rec,
        state,
        config,
        category,
        `All fallback models in chain exhausted after ${reason}.`
      )
    }

    const prompt = buildHandoffPrompt({
      mode: 'fallback',
      title: rec.title,
      fromAgent: rec.agent,
      toLabel: nextTarget.label,
      category,
      reason,
      transcript
    })

    try {
      const launched = await this.backend.launchSession({
        workspaceId: rec.workspaceId,
        agent: nextTarget.agent,
        ...(nextTarget.model ? { model: nextTarget.model } : {}),
        prompt
      })
      rec.status = 'handed_off'
      rec.handoffCount += 1
      rec.intervened = true
      rec.recoveryOutcome = 'handed_off'
      rec.handoffTargetLabel = nextTarget.label
      const nextTried = [
        ...new Set([
          ...rec.triedTargets,
          rec.model ? `${rec.agent}:${rec.model}` : rec.agent,
          nextTarget.raw
        ])
      ]
      rec.triedTargets = nextTried

      const childKey = launched.sessionId || launched.terminalId
      const childRecord: SessionTrackRecord | null = childKey
        ? {
            key: childKey,
            ...(launched.sessionId ? { sessionId: launched.sessionId } : {}),
            ...(launched.terminalId ? { terminalId: launched.terminalId } : {}),
            workspaceId: rec.workspaceId,
            ...(rec.workspaceName ? { workspaceName: rec.workspaceName } : {}),
            agent: nextTarget.agent,
            ...(nextTarget.model ? { model: nextTarget.model } : {}),
            title: `${rec.title} -> ${nextTarget.label}`,
            status: 'healthy',
            muted: false,
            filterRetries: 0,
            apiRetries: 0,
            freshRestartUsed: true,
            handoffCount: rec.handoffCount,
            triedTargets: nextTried,
            parentSessionKey: rec.key,
            rootSessionKey: rootKey,
            updatedAt: nowMs
          }
        : null

      const detail = `Handed off ${rec.agent} -> ${nextTarget.label} after ${reason}`
      this.orca.log(`[${rec.title}] ${detail}`)
      await this.persistMutation((latest) => {
        this.mergeSessionRecord(latest, rec)
        if (childRecord) {
          const parentNowMuted = Boolean(
            latest.sessions[rec.key]?.muted || latest.sessions[rootKey]?.muted
          )
          if (parentNowMuted) childRecord.muted = true
          this.mergeChildSessionRecord(latest, childRecord)
        }
        if (!forcedMode && rec.workspaceId) {
          this.recordWorkspaceAutoLaunch(latest, rec.workspaceId, nowMs)
        }
        latest.history.push({
          at: nowMs,
          sessionKey: rec.key,
          title: rec.title,
          agent: rec.agent,
          category,
          action: 'handed_off',
          detail,
          targetLabel: nextTarget.label
        })
      })
      await this.notify(
        `Agent Auto-Recover: Model Handoff`,
        `${rec.title}: switched to ${nextTarget.label}`,
        config.notifyOnAction
      )
      await this.broadcastSnapshot()
      return { handled: true, action: 'handed_off' }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      return this.tripCircuitBreaker(
        rec,
        state,
        config,
        category,
        `Fallback launch (${nextTarget.label}) failed: ${errMsg}`
      )
    }
  }

  private async tripCircuitBreaker(
    rec: SessionTrackRecord,
    _state: PersistedRecoverState,
    config: AutoRecoverConfig,
    category: FailureCategory,
    detail: string
  ): Promise<{ handled: boolean; action: string }> {
    const nowMs = this.now()
    rec.status = 'tripped'
    rec.intervened = true
    rec.recoveryOutcome = 'tripped'
    rec.lastActionAt = nowMs
    rec.updatedAt = nowMs
    this.orca.log(`[${rec.title}] Circuit breaker tripped: ${detail}`)
    await this.persistMutation((latest) => {
      this.mergeSessionRecord(latest, rec)
      latest.history.push({
        at: nowMs,
        sessionKey: rec.key,
        title: rec.title,
        agent: rec.agent,
        category,
        action: 'tripped',
        detail
      })
    })
    await this.notify(
      `Agent Auto-Recover: Attention Needed`,
      `${rec.title}: ${detail}`,
      config.notifyOnAction
    )
    await this.broadcastSnapshot()
    return { handled: true, action: 'tripped' }
  }

  async setEnabled(enabled: boolean): Promise<AutoRecoverSnapshot> {
    await this.orca.settings.set('enabled', enabled)
    this.orca.log(`Agent Auto-Recover ${enabled ? 'enabled' : 'paused'}`)
    return this.broadcastSnapshot()
  }

  async setLanguage(language: LanguagePref): Promise<AutoRecoverSnapshot> {
    const next = normalizeLanguage(language)
    await this.orca.settings.set('language', next)
    return this.broadcastSnapshot()
  }

  async toggleMute(sessionKey: string, muted: boolean): Promise<AutoRecoverSnapshot> {
    const nowMs = this.now()
    await this.persistMutation((state) => {
      const rec = state.sessions[sessionKey]
      if (!rec) return
      rec.muted = muted
      rec.updatedAt = nowMs
      if (muted) {
        // Silence the entire recovery lineage (root, parent, siblings, spawned children)
        // so pausing any tab in a recovery chain stops all related tabs immediately.
        const rootKey = rec.rootSessionKey || rec.key
        for (const s of Object.values(state.sessions)) {
          if (
            s.key === rootKey ||
            s.rootSessionKey === rootKey ||
            s.parentSessionKey === sessionKey ||
            s.parentSessionKey === rootKey
          ) {
            s.muted = true
            s.updatedAt = nowMs
          }
        }
      }
    })
    return this.broadcastSnapshot()
  }

  async manualHandoff(sessionKey: string, mode: 'fresh' | 'fallback' = 'fallback'): Promise<ActionResult> {
    const [config, state] = await Promise.all([readConfig(this.orca), loadState(this.orca)])
    const rec = state.sessions[sessionKey]
    if (!rec) {
      const snapshot = await this.getSnapshot()
      return { ok: false, message: `Session ${sessionKey} not found.`, snapshot }
    }
    const transcript = rec.sessionId ? await this.backend.readTranscript(rec.sessionId, 12) : null
    const res = await this.escalateSession(
      rec,
      state,
      config,
      rec.lastCategory ?? 'api_error',
      'manual_handoff',
      transcript,
      mode
    )
    const snapshot = await this.getSnapshot()
    return {
      ok: res.action === 'fresh_restarted' || res.action === 'handed_off',
      message:
        res.action === 'fresh_restarted'
          ? `Restarted "${rec.title}" with a fresh ${rec.agent} context.`
          : res.action === 'handed_off'
            ? `Handed off "${rec.title}" to next fallback model.`
            : `Could not hand off "${rec.title}" (${res.action}).`,
      snapshot
    }
  }

  async resetSession(sessionKey: string): Promise<AutoRecoverSnapshot> {
    await this.persistMutation((state) => {
      const rec = state.sessions[sessionKey]
      if (!rec) return
      rec.status = 'healthy'
      rec.filterRetries = 0
      rec.apiRetries = 0
      rec.freshRestartUsed = false
      rec.handoffCount = 0
      rec.errorCount = 0
      rec.intervened = false
      delete rec.recoveryOutcome
      delete rec.handoffTargetLabel
      rec.triedTargets = [rec.model ? `${rec.agent}:${rec.model}` : rec.agent]
      delete rec.lastDigest
      delete rec.lastReason
      delete rec.lastCategory
      delete rec.lastActionAt
      rec.updatedAt = this.now()
    })
    return this.broadcastSnapshot()
  }

  async resetAll(): Promise<AutoRecoverSnapshot> {
    await this.persistMutation((state) => {
      for (const rec of Object.values(state.sessions)) {
        rec.status = 'healthy'
        rec.filterRetries = 0
        rec.apiRetries = 0
        rec.freshRestartUsed = false
        rec.handoffCount = 0
        rec.errorCount = 0
        rec.intervened = false
        delete rec.recoveryOutcome
        delete rec.handoffTargetLabel
        rec.triedTargets = [rec.model ? `${rec.agent}:${rec.model}` : rec.agent]
        delete rec.lastDigest
        delete rec.lastReason
        delete rec.lastCategory
        delete rec.lastActionAt
      }
      state.recentAutoLaunches = {}
    })
    this.orca.log('Reset all Auto-Recover session counters and circuit breakers.')
    return this.broadcastSnapshot()
  }
}
