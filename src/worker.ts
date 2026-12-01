// Orca trusted-worker entry for Agent Auto-Recover.
// Event-driven (zero polling): reacts to `agent.status.changed`, classifies
// API disconnects vs safety filter false positives, retries with backoff /
// escalating neutral prompts, restarts once with a fresh context, and hands off
// down the configured fallback chain (default: Gemini -> Kimi -> DeepSeek).

import type { OrcaWorkerApi } from 'orca/worker'
import { AutoRecoverEngine, readConfig, type EngineOptions } from './engine'
import {
  createCliRecoveryBackend,
  type AgentListItem,
  type RecoveryBackend,
  type TranscriptSnapshot
} from './orca-cli'

let activeCleanup: (() => void) | null = null

interface PreviewData {
  agents?: AgentListItem[]
  transcripts?: Record<string, TranscriptSnapshot>
}

function createPreviewBackend(data: PreviewData): RecoveryBackend {
  let seq = 1
  return {
    async listAgents() {
      return Array.isArray(data.agents) ? data.agents.map((a) => ({ ...a })) : []
    },
    async readTranscript(sessionId) {
      return data.transcripts?.[sessionId] ?? null
    },
    async sendToChatSession() {
      return true
    },
    async launchSession(opts) {
      seq += 1
      return {
        sessionId: `preview-${opts.agent}-${seq}`,
        terminalId: `term-preview-${seq}`
      }
    }
  }
}

export interface WorkerRuntimeOptions extends EngineOptions {
  backend?: RecoveryBackend
}

export function createWorkerRuntime(
  orca: OrcaWorkerApi,
  options: WorkerRuntimeOptions = {}
): { engine: AutoRecoverEngine; dispose: () => void } {
  let cachedCliPath = ''
  let previewBackend: RecoveryBackend | null = null

  const resolveBackend = async (): Promise<RecoveryBackend> => {
    if (options.backend) return options.backend
    if (!previewBackend) {
      const preview = await orca.storage.get('__previewData')
      if (preview && typeof preview === 'object' && !Array.isArray(preview)) {
        previewBackend = createPreviewBackend(preview as unknown as PreviewData)
      }
    }
    if (previewBackend) return previewBackend
    return createCliRecoveryBackend(() => cachedCliPath)
  }

  const dynamicBackend: RecoveryBackend = {
    async listAgents() {
      return (await resolveBackend()).listAgents()
    },
    async readTranscript(sessionId, limit) {
      return (await resolveBackend()).readTranscript(sessionId, limit)
    },
    async sendToChatSession(sessionId, text) {
      return (await resolveBackend()).sendToChatSession(sessionId, text)
    },
    async launchSession(opts) {
      return (await resolveBackend()).launchSession(opts)
    }
  }

  const engine = new AutoRecoverEngine(orca, dynamicBackend, options)
  const disposables: { dispose(): void }[] = []

  // Sync config cache & status bar on startup
  void readConfig(orca)
    .then(async (cfg) => {
      cachedCliPath = cfg.orcaCliPath
      await engine.getSnapshot(false)
    })
    .catch((e) => {
      orca.log(`Startup status sync skipped: ${e instanceof Error ? e.message : String(e)}`)
    })

  // React to settings changes
  disposables.push(
    orca.settings.onDidChange(() => {
      void readConfig(orca)
        .then(async (cfg) => {
          cachedCliPath = cfg.orcaCliPath
          await engine.broadcastSnapshot()
        })
        .catch(() => {})
    })
  )

  // Panel RPC handlers
  orca.panels.handle('recover.snapshot', async (input) => {
    const cfg = await readConfig(orca)
    cachedCliPath = cfg.orcaCliPath
    return engine.getSnapshot(Boolean(input?.refresh))
  })

  orca.panels.handle('recover.setEnabled', async (input) => {
    return engine.setEnabled(Boolean(input.enabled))
  })

  orca.panels.handle('recover.setLanguage', async (input) => {
    return engine.setLanguage(input.language)
  })

  orca.panels.handle('recover.toggleMute', async (input) => {
    return engine.toggleMute(input.sessionKey, Boolean(input.muted))
  })

  orca.panels.handle('recover.manualHandoff', async (input) => {
    return engine.manualHandoff(input.sessionKey, input.mode ?? 'fallback')
  })

  orca.panels.handle('recover.resetSession', async (input) => {
    return engine.resetSession(input.sessionKey)
  })

  orca.panels.handle('recover.resetAll', async () => {
    return engine.resetAll()
  })

  // Commands
  disposables.push(
    orca.commands.register('agent-auto-recover.toggle', async () => {
      const cfg = await readConfig(orca)
      const next = !cfg.enabled
      await engine.setEnabled(next)
      return `Agent Auto-Recover ${next ? 'enabled' : 'paused'}.`
    })
  )

  disposables.push(
    orca.commands.register('agent-auto-recover.status', async () => {
      const snap = await engine.getSnapshot(true)
      const chain = snap.fallbackChain.map((t) => t.label).join(' -> ')
      const tripped = snap.sessions.filter((s) => s.status === 'tripped').length
      const retrying = snap.sessions.filter((s) => s.status === 'retrying').length
      return [
        `Agent Auto-Recover: ${snap.enabled ? 'ACTIVE' : 'PAUSED'} (${snap.escalateMode})`,
        `Fallback chain: ${chain}`,
        `Tracked sessions: ${snap.sessions.length} (${retrying} retrying, ${tripped} tripped)`
      ].join('\n')
    })
  )

  disposables.push(
    orca.commands.register('agent-auto-recover.resetAll', async () => {
      await engine.resetAll()
      return 'Reset all Auto-Recover retry counters and circuit breakers.'
    })
  )

  disposables.push(
    orca.commands.register('agent-auto-recover.handoff', async () => {
      const snap = await engine.getSnapshot(true)
      const latest = snap.sessions.find((s) => !s.muted && s.workspaceId)
      if (!latest) return 'No tracked workspace session available to hand off.'
      const res = await engine.manualHandoff(latest.key, 'fallback')
      return res.message
    })
  )

  // Core event listener: react passively to agent status transitions
  disposables.push(
    orca.events.on('agent.status.changed', async (ev) => {
      const cfg = await readConfig(orca)
      cachedCliPath = cfg.orcaCliPath
      await engine.handleAgentStatus(ev)
    })
  )

  const dispose = () => {
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  return { engine, dispose }
}

export default function activate(orca: OrcaWorkerApi): void {
  const runtime = createWorkerRuntime(orca)
  activeCleanup = runtime.dispose
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
