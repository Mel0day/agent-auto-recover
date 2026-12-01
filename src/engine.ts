// Core 3-tier Agent Auto-Recover engine:
//   L1: In-place smart retry (API backoff or escalating neutral filter rephrase)
//   L2: Fresh-context same-model restart (once) -> Fallback model chain handoff
//   L3: Per-session circuit breaker + desktop notification & status bar alert

import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  classifyFailure,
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
  SessionHealthStatus,
  SessionTrackView
} from './protocol'

export const STORAGE_KEY = 'auto-recover.state.v1'
const MAX_HISTORY = 40
const MAX_TRACKED_SESSIONS = 30
const METADATA_REFRESH_INTERVAL_MS = 10_000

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
  triedTargets: string[]
  lastCategory?: FailureCategory
  lastReason?: string
  lastSnippet?: string
  lastDigest?: string
  lastActionAt?: number
  updatedAt: number
}

export interface PersistedRecoverState {
  sessions: Record<string, SessionTrackRecord>
  history: RecoveryEventRecord[]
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
  return { sessions: {}, history: [] }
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
  return { sessions, history }
}

export async function saveState(orca: OrcaWorkerApi, state: PersistedRecoverState): Promise<void> {
  const entries = Object.values(state.sessions)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_TRACKED_SESSIONS)
  const boundedSessions: Record<string, SessionTrackRecord> = {}
  for (const s of entries) {
    boundedSessions[s.key] = s
  }
  const payload: PersistedRecoverState = {
    sessions: boundedSessions,
    history: state.history.slice(-MAX_HISTORY)
  }
  await orca.storage.set(STORAGE_KEY, payload as unknown as JsonValue)
}

function toView(rec: SessionTrackRecord): SessionTrackView {
  const displayTitle = !isGenericTitle(rec.title)
    ? rec.title
    : rec.workspaceName
      ? `${rec.workspaceName} (${shortIdOf(rec.key)})`
      : `${rec.agent} (${shortIdOf(rec.key)})`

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
    const [config, state] = await Promise.all([readConfig(this.orca), loadState(this.orca)])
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
        const changed = this.mergeLiveAgents(state, agents, refreshLive, nowMs)
        if (changed) {
          await saveState(this.orca, state)
        }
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
      }
      await saveState(this.orca, state)
      return { handled: false, action: 'working' }
    }

    if (!config.enabled) {
      await saveState(this.orca, state)
      return { handled: false, action: 'disabled' }
    }

    if (rec.muted || rec.status === 'tripped' || rec.status === 'handed_off') {
      await saveState(this.orca, state)
      return { handled: false, action: rec.muted ? 'muted' : rec.status }
    }

    if (this.inFlight.has(key)) {
      return { handled: false, action: 'in_flight' }
    }

    if (rec.lastActionAt && nowMs - rec.lastActionAt < config.cooldownMs) {
      await saveState(this.orca, state)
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
        if (event.mainAgent?.outcome === 'success' && (rec.apiRetries > 0 || rec.filterRetries > 0)) {
          rec.apiRetries = 0
          rec.filterRetries = 0
          rec.status = 'healthy'
          await saveState(this.orca, state)
          await this.broadcastSnapshot()
        } else {
          await saveState(this.orca, state)
        }
        return { handled: false, action: 'no_failure_detected' }
      }

      const digest = shortHash(`${detection.category}|${detection.reason}|${detection.matchedSnippet}`)
      if (rec.lastDigest === digest && rec.lastActionAt && nowMs - rec.lastActionAt < config.cooldownMs * 3) {
        await saveState(this.orca, state)
        return { handled: false, action: 'duplicate_digest' }
      }
      rec.lastDigest = digest
      rec.lastCategory = detection.category
      rec.lastReason = detection.reason

      if (detection.category === 'quota') {
        if (!config.handoffOnQuota) {
          rec.lastActionAt = nowMs
          state.history.push({
            at: nowMs,
            sessionKey: key,
            title: rec.title,
            agent: rec.agent,
            category: 'quota',
            action: 'yielded_quota',
            detail: `Detected quota wall (${detection.reason}); yielded to Account Failover.`
          })
          await saveState(this.orca, state)
          await this.broadcastSnapshot()
          return { handled: true, action: 'yielded_quota' }
        }
        return this.escalateSession(rec, state, config, detection.category, detection.reason, transcript)
      }

      const isFilter = detection.category === 'safety_filter'
      const currentCount = isFilter ? rec.filterRetries : rec.apiRetries
      const maxRetries = isFilter ? config.maxFilterRetries : config.maxApiRetries

      if (currentCount < maxRetries) {
        const delaySec =
          config.backoffSeconds[Math.min(currentCount, config.backoffSeconds.length - 1)] ?? 5
        if (delaySec > 0) {
          await this.sleep(delaySec * 1000)
        }

        const prompt = isFilter
          ? config.filterRetryPrompts[
              Math.min(currentCount, config.filterRetryPrompts.length - 1)
            ]
          : config.apiRetryPrompt

        const sendRes = await this.sendPrompt(rec, prompt)
        const actionAt = this.now()
        rec.lastActionAt = actionAt
        rec.updatedAt = actionAt

        if (!sendRes.ok) {
          // If in-place send failed (e.g. crashed chat process), automatically escalate to L2!
          this.orca.log(
            `[${rec.title}] In-place send failed (${sendRes.error ?? 'unknown'}); escalating to fresh/fallback...`
          )
          if (config.escalateMode !== 'notify-only' && rec.workspaceId) {
            return this.escalateSession(
              rec,
              state,
              config,
              detection.category,
              `${detection.reason} (send_error)`,
              transcript
            )
          }
          state.history.push({
            at: actionAt,
            sessionKey: key,
            title: rec.title,
            agent: rec.agent,
            category: detection.category,
            action: 'error',
            detail: `Failed to send recovery prompt: ${sendRes.error ?? 'unknown error'}`
          })
          await saveState(this.orca, state)
          await this.broadcastSnapshot()
          return { handled: true, action: 'send_error' }
        }

        if (isFilter) {
          rec.filterRetries += 1
        } else {
          rec.apiRetries += 1
        }
        rec.status = 'retrying'

        const attemptNum = isFilter ? rec.filterRetries : rec.apiRetries
        const detail = `${
          isFilter ? 'Safety filter false positive' : 'API/network error'
        } (${detection.reason}) — sent retry ${attemptNum}/${maxRetries}`
        this.orca.log(`[${rec.title}] ${detail}`)
        state.history.push({
          at: actionAt,
          sessionKey: key,
          title: rec.title,
          agent: rec.agent,
          category: detection.category,
          action: 'retried_in_place',
          detail
        })
        await saveState(this.orca, state)
        await this.notify(
          `Agent Auto-Recover (${rec.agent})`,
          `${rec.title}: ${detail}`,
          config.notifyOnAction
        )
        await this.broadcastSnapshot()
        return { handled: true, action: 'retried_in_place' }
      }

      return this.escalateSession(rec, state, config, detection.category, detection.reason, transcript)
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

        const childKey = launched.sessionId || launched.terminalId
        if (childKey) {
          state.sessions[childKey] = {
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
            updatedAt: nowMs
          }
        }

        const detail = `Started fresh-context ${rec.agent} session after ${reason}`
        this.orca.log(`[${rec.title}] ${detail}`)
        state.history.push({
          at: nowMs,
          sessionKey: rec.key,
          title: rec.title,
          agent: rec.agent,
          category,
          action: 'fresh_restarted',
          detail,
          targetLabel: `${rec.agent} (fresh)`
        })
        await saveState(this.orca, state)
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
      const nextTried = [
        ...new Set([
          ...rec.triedTargets,
          rec.model ? `${rec.agent}:${rec.model}` : rec.agent,
          nextTarget.raw
        ])
      ]
      rec.triedTargets = nextTried

      const childKey = launched.sessionId || launched.terminalId
      if (childKey) {
        state.sessions[childKey] = {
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
          updatedAt: nowMs
        }
      }

      const detail = `Handed off ${rec.agent} -> ${nextTarget.label} after ${reason}`
      this.orca.log(`[${rec.title}] ${detail}`)
      state.history.push({
        at: nowMs,
        sessionKey: rec.key,
        title: rec.title,
        agent: rec.agent,
        category,
        action: 'handed_off',
        detail,
        targetLabel: nextTarget.label
      })
      await saveState(this.orca, state)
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
    state: PersistedRecoverState,
    config: AutoRecoverConfig,
    category: FailureCategory,
    detail: string
  ): Promise<{ handled: boolean; action: string }> {
    const nowMs = this.now()
    rec.status = 'tripped'
    rec.lastActionAt = nowMs
    rec.updatedAt = nowMs
    this.orca.log(`[${rec.title}] Circuit breaker tripped: ${detail}`)
    state.history.push({
      at: nowMs,
      sessionKey: rec.key,
      title: rec.title,
      agent: rec.agent,
      category,
      action: 'tripped',
      detail
    })
    await saveState(this.orca, state)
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
    const state = await loadState(this.orca)
    const rec = state.sessions[sessionKey]
    if (rec) {
      rec.muted = muted
      rec.updatedAt = this.now()
      await saveState(this.orca, state)
    }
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
    const state = await loadState(this.orca)
    const rec = state.sessions[sessionKey]
    if (rec) {
      rec.status = 'healthy'
      rec.filterRetries = 0
      rec.apiRetries = 0
      rec.freshRestartUsed = false
      rec.handoffCount = 0
      rec.triedTargets = [rec.model ? `${rec.agent}:${rec.model}` : rec.agent]
      delete rec.lastDigest
      delete rec.lastReason
      delete rec.lastCategory
      delete rec.lastActionAt
      rec.updatedAt = this.now()
      await saveState(this.orca, state)
    }
    return this.broadcastSnapshot()
  }

  async resetAll(): Promise<AutoRecoverSnapshot> {
    const state = await loadState(this.orca)
    for (const rec of Object.values(state.sessions)) {
      rec.status = 'healthy'
      rec.filterRetries = 0
      rec.apiRetries = 0
      rec.freshRestartUsed = false
      rec.handoffCount = 0
      rec.triedTargets = [rec.model ? `${rec.agent}:${rec.model}` : rec.agent]
      delete rec.lastDigest
      delete rec.lastReason
      delete rec.lastCategory
      delete rec.lastActionAt
    }
    await saveState(this.orca, state)
    this.orca.log('Reset all Auto-Recover session counters and circuit breakers.')
    return this.broadcastSnapshot()
  }
}
