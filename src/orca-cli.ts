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

export function parseAgentReadJson(raw: unknown, fallbackId: string): TranscriptSnapshot {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const res = (root.result && typeof root.result === 'object' ? root.result : root) as Record<string, unknown>
  const rawEntries = Array.isArray(res.entries) ? res.entries : []

  const entries: TranscriptEntry[] = []
  let firstUserTask: string | undefined
  let recentProgress: string | undefined
  let hasErrorEntry = false
  const tailParts: string[] = []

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
    if (kind === 'error' || role === 'system' || err) {
      hasErrorEntry = true
    }
  }

  for (const e of entries.slice(-4)) {
    if (e.error) tailParts.push(e.error)
    if (e.text && e.role !== 'user') tailParts.push(e.text)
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
        'terminal',
        'send',
        '--terminal',
        normalizeSessionTarget(sessionId),
        '--text',
        text,
        '--enter'
      ])
      return true
    },

    async launchSession(opts): Promise<{ sessionId?: string; terminalId?: string }> {
      const cli = resolveOrcaCliPath(getConfiguredPath())
      const worktreeSelector = opts.workspaceId.includes(':')
        ? opts.workspaceId.startsWith('id:') || opts.workspaceId.startsWith('folder:')
          ? opts.workspaceId
          : `id:${opts.workspaceId}`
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
      const res = (raw.result && typeof raw.result === 'object' ? raw.result : raw) as Record<string, unknown>
      const outcome = (res.outcome && typeof res.outcome === 'object' ? res.outcome : {}) as Record<string, unknown>
      return {
        ...(typeof outcome.sessionId === 'string' ? { sessionId: outcome.sessionId } : {}),
        ...(typeof outcome.terminalId === 'string'
          ? { terminalId: outcome.terminalId }
          : typeof res.terminalId === 'string'
            ? { terminalId: res.terminalId }
            : {})
      }
    }
  }
}
