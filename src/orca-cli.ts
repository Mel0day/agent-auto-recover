// Cross-platform Orca CLI adapter for reading native chat transcripts,
// sending continuation prompts, and launching fresh/fallback sessions.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface AgentListItem {
  orcaSessionId: string
  kind: 'chat' | 'terminal'
  agent: string
  state: string
  worktreeId?: string
  workspace?: string
  paneKey?: string
  title?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

export interface TranscriptEntry {
  kind: string
  role?: string
  text?: string
  name?: string
  state?: string
  error?: string
}

export interface TranscriptSnapshot {
  orcaSessionId: string
  agent?: string
  state?: string
  entries: TranscriptEntry[]
  tailText: string
  firstUserTask?: string
  recentProgress?: string
  hasErrorEntry: boolean
}

export interface RecoveryBackend {
  listAgents(): Promise<AgentListItem[]>
  readTranscript(sessionId: string, limit?: number): Promise<TranscriptSnapshot | null>
  sendToChatSession(sessionId: string, text: string): Promise<boolean>
  launchSession(opts: {
    workspaceId: string
    agent: string
    model?: string
    prompt: string
  }): Promise<{ sessionId?: string; terminalId?: string }>
}

export function resolveOrcaCliPath(configuredPath?: string): string {
  const trimmed = configuredPath?.trim()
  if (trimmed) return trimmed
  if (process.env.ORCA_CLI_COMMAND?.trim()) return process.env.ORCA_CLI_COMMAND.trim()

  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Orca.app/Contents/Resources/bin/orca',
          join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca')
        ]
      : process.platform === 'win32'
        ? [
            join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
            join(process.env.ProgramFiles ?? '', 'Orca', 'resources', 'bin', 'orca.exe')
          ]
        : [
            join(homedir(), '.orca', 'cli', 'bin', 'orca-ide'),
            '/usr/local/bin/orca-ide',
            '/opt/Orca/resources/bin/orca-ide'
          ]

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

async function runOrcaJson(cliPath: string, args: string[], timeoutMs = 20_000): Promise<unknown> {
  const { stdout } = await execFileAsync(cliPath, [...args, '--json'], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  })
  const text = stdout.trim()
  const start = text.indexOf('{')
  const parsed = JSON.parse(start >= 0 ? text.slice(start) : text) as Record<string, unknown>
  if (parsed && parsed.ok === false) {
    const err = parsed.error as Record<string, unknown> | undefined
    throw new Error(typeof err?.message === 'string' ? err.message : `Orca CLI failed: ${args.join(' ')}`)
  }
  return parsed
}

export function normalizeSessionTarget(sessionId: string): string {
  return sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`
}

/**
 * Extract the canonical Orca session ID from a structured chat paneKey such as
 * `structured-agent-session-56d9d0ba-556b-4047-b126-ab9a60f25845:<tabId>`.
 * In `agent.status.changed`, `event.sessionId` can be the provider's internal
 * conversation ID rather than Orca's `orcaSessionId`.
 */
export function extractOrcaSessionIdFromPaneKey(paneKey?: string): string | undefined {
  if (!paneKey) return undefined
  const m = /^structured-agent-session-([^:]+)(?::|$)/.exec(paneKey.trim())
  return m?.[1]?.trim() || undefined
}

const STANDALONE_WARNING_PREFIX = /^\s*(?:⚠\uFE0F?|❌|Error:|API\s*Error:|Failed to )/i
const ADVISORY_ONLY_PREFIX = /^\s*⚠\uFE0F?\s*(?:注意|提示|提醒|Note|Tip|Reminder)\s*[:：]/i

/**
 * Structural check for standalone runtime/provider error banners such as
 * "⚠ There was a network issue connecting to the server, please try again."
 * without relying on an English/Chinese keyword whitelist after the banner icon.
 */
export function isStandaloneErrorBanner(raw?: string): boolean {
  const text = (raw ?? '').trim()
  if (!text || text.length > 480) return false
  if (!STANDALONE_WARNING_PREFIX.test(text)) return false
  if (ADVISORY_ONLY_PREFIX.test(text)) return false
  // Multi-section Markdown replies or code fences are normal assistant output, not error banners
  if (/```|^#{1,6}\s/m.test(text)) return false
  const nonEmptyLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  return nonEmptyLines.length <= 4
}

function stripOrcaSessionPrefix(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/^orca_session_id:/, '').trim() || undefined
}

/**
 * Extract canonical `{ sessionId, terminalId }` from `orca agent launch --json` output,
 * supporting `outcome.sessionId`, `outcome.orcaSessionId`, `outcome.handle`
 * (`orca_session_id:<uuid>`), and nested `launch.outcome.*` shapes.
 */
export function parseAgentLaunchJson(raw: unknown): { sessionId?: string; terminalId?: string } {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const res = (root.result && typeof root.result === 'object' ? root.result : root) as Record<string, unknown>
  const nestedLaunch =
    res.launch && typeof res.launch === 'object' ? (res.launch as Record<string, unknown>) : {}
  const outcome =
    res.outcome && typeof res.outcome === 'object'
      ? (res.outcome as Record<string, unknown>)
      : nestedLaunch.outcome && typeof nestedLaunch.outcome === 'object'
        ? (nestedLaunch.outcome as Record<string, unknown>)
        : {}

  const sessionId =
    stripOrcaSessionPrefix(outcome.orcaSessionId) ??
    stripOrcaSessionPrefix(outcome.sessionId) ??
    stripOrcaSessionPrefix(outcome.handle) ??
    stripOrcaSessionPrefix(res.orcaSessionId) ??
    stripOrcaSessionPrefix(res.sessionId) ??
    stripOrcaSessionPrefix(res.handle)

  const terminalId =
    typeof outcome.terminalId === 'string' && outcome.terminalId.trim()
      ? outcome.terminalId.trim()
      : typeof res.terminalId === 'string' && res.terminalId.trim()
        ? res.terminalId.trim()
        : undefined

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(terminalId ? { terminalId } : {})
  }
}

export function parseAgentReadJson(raw: unknown, fallbackId: string): TranscriptSnapshot {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const res = (root.result && typeof root.result === 'object' ? root.result : root) as Record<string, unknown>
  const rawEntries = Array.isArray(res.entries) ? res.entries : []

  const entries: TranscriptEntry[] = []
  let firstUserTask: string | undefined
  let recentProgress: string | undefined

  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = typeof rec.kind === 'string' ? rec.kind : 'unknown'
    const role = typeof rec.role === 'string' ? rec.role : undefined
    const text = typeof rec.text === 'string' ? rec.text : undefined
    const err = typeof rec.error === 'string' ? rec.error : undefined
    entries.push({
      kind,
      ...(role ? { role } : {}),
      ...(text ? { text } : {}),
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...(typeof rec.state === 'string' ? { state: rec.state } : {}),
      ...(err ? { error: err } : {})
    })

    if (role === 'user' && text && !firstUserTask && text.trim().length > 6) {
      firstUserTask = text.trim()
    }
    if (role === 'assistant' && text && text.trim()) {
      recentProgress = text.trim()
    }
  }

  // Only inspect entries AFTER the latest user message so earlier resolved errors
  // cannot re-trigger once the user has moved on.
  let lastUserIdx = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const currentTurn = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries.slice(-4)
  const nonUserTurn = currentTurn.filter((e) => e.role !== 'user')

  let hasErrorEntry = false
  const tailParts: string[] = []

  for (const e of nonUserTurn.slice(-4)) {
    if (e.kind === 'error' || e.error) {
      hasErrorEntry = true
    }
    if (e.error) tailParts.push(e.error)
    if (e.text) tailParts.push(e.text)
  }

  // Standalone short warning/error banner as the final message (e.g.
  // "⚠ There was a network issue connecting to the server, please try again." or
  // "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found")
  const lastTextEntry = [...nonUserTurn].reverse().find((e) => e.text && e.text.trim().length > 0)
  if (isStandaloneErrorBanner(lastTextEntry?.text)) {
    hasErrorEntry = true
  }

  return {
    orcaSessionId: typeof res.orcaSessionId === 'string' ? res.orcaSessionId : fallbackId,
    ...(typeof res.agent === 'string' ? { agent: res.agent } : {}),
    ...(typeof res.state === 'string' ? { state: res.state } : {}),
    entries,
    tailText: tailParts.join('\n').trim(),
    ...(firstUserTask ? { firstUserTask } : {}),
    ...(recentProgress ? { recentProgress } : {}),
    hasErrorEntry
  }
}

export function createCliRecoveryBackend(getConfiguredPath: () => string): RecoveryBackend {
  return {
    async listAgents(): Promise<AgentListItem[]> {
      const cli = resolveOrcaCliPath(getConfiguredPath())
      const raw = (await runOrcaJson(cli, ['agent', 'list'])) as Record<string, unknown>
      const res = (raw.result && typeof raw.result === 'object' ? raw.result : raw) as Record<string, unknown>
      const arr = Array.isArray(res.agents) ? res.agents : []
      const items: AgentListItem[] = []
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue
        const r = entry as Record<string, unknown>
        if (typeof r.orcaSessionId !== 'string') continue
        items.push({
          orcaSessionId: r.orcaSessionId,
          kind: r.kind === 'terminal' ? 'terminal' : 'chat',
          agent: typeof r.agent === 'string' ? r.agent : 'unknown',
          state: typeof r.state === 'string' ? r.state : 'unknown',
          ...(typeof r.worktreeId === 'string' ? { worktreeId: r.worktreeId } : {}),
          ...(typeof r.workspace === 'string' ? { workspace: r.workspace } : {}),
          ...(typeof r.paneKey === 'string' ? { paneKey: r.paneKey } : {}),
          ...(typeof r.title === 'string' ? { title: r.title } : {}),
          ...(typeof r.lastAssistantMessage === 'string' ? { lastAssistantMessage: r.lastAssistantMessage } : {}),
          ...(typeof r.updatedAt === 'number' ? { updatedAt: r.updatedAt } : {})
        })
      }
      return items
    },

    async readTranscript(sessionId: string, limit = 10): Promise<TranscriptSnapshot | null> {
      const cli = resolveOrcaCliPath(getConfiguredPath())
      try {
        const raw = await runOrcaJson(cli, [
          'agent',
          'read',
          normalizeSessionTarget(sessionId),
          '--limit',
          String(limit)
        ])
        return parseAgentReadJson(raw, sessionId)
      } catch {
        return null
      }
    },

    async sendToChatSession(sessionId: string, text: string): Promise<boolean> {
      const cli = resolveOrcaCliPath(getConfiguredPath())
      await runOrcaJson(cli, [
        'orchestration',
        'send',
        '--from',
        'plugin:agent-auto-recover',
        '--to',
        normalizeSessionTarget(sessionId),
        '--type',
        'dispatch',
        '--subject',
        'Agent Auto-Recover',
        '--body',
        text
      ])
      return true
    },

    async launchSession(opts): Promise<{ sessionId?: string; terminalId?: string }> {
      const cli = resolveOrcaCliPath(getConfiguredPath())
      const ALREADY_PREFIXED = /^(?:id|identity|folder|name|branch|issue|path):/
      const worktreeSelector = ALREADY_PREFIXED.test(opts.workspaceId)
        ? opts.workspaceId
        : opts.workspaceId.includes('::')
          ? `id:${opts.workspaceId}`
          : opts.workspaceId

      const args = [
        'agent',
        'launch',
        '--agent',
        opts.agent,
        '--worktree',
        worktreeSelector,
        '--prompt',
        opts.prompt
      ]
      if (opts.model) {
        args.push('--model', opts.model)
      }
      const raw = (await runOrcaJson(cli, args, 30_000)) as Record<string, unknown>
      return parseAgentLaunchJson(raw)
    }
  }
}
