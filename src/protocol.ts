// Shared protocol types between the Agent Auto-Recover worker and TSX panel.

export type EscalateMode = 'fresh-then-fallback' | 'fallback-only' | 'notify-only'

export type LanguagePref = 'auto' | 'zh' | 'en'

export type FailureCategory = 'safety_filter' | 'api_error' | 'quota' | 'none'

export type SessionHealthStatus =
  | 'healthy'
  | 'retrying'
  | 'fresh_restarted'
  | 'handed_off'
  | 'tripped'
  | 'muted'

export type RecoveryOutcome =
  | 'recovering'
  | 'recovered'
  | 'fresh_restarted'
  | 'handed_off'
  | 'tripped'
  | 'yielded_quota'
  | 'ignored'

export interface FallbackTarget {
  /** Raw entry string such as "antigravity", "kimi", or "claude:deepseek-v4-pro" */
  raw: string
  agent: string
  model?: string
  label: string
}

export interface SessionTrackView {
  key: string
  sessionId?: string
  terminalId?: string
  workspaceId?: string
  workspaceName?: string
  agent: string
  title: string
  status: SessionHealthStatus
  muted: boolean
  filterRetries: number
  apiRetries: number
  freshRestartUsed: boolean
  handoffCount: number
  errorCount: number
  intervened: boolean
  recoveryOutcome?: RecoveryOutcome
  handoffTargetLabel?: string
  lastCategory?: FailureCategory
  lastReason?: string
  lastSnippet?: string
  lastActionAt?: number
}

export interface RecoveryEventRecord {
  at: number
  sessionKey: string
  title: string
  agent: string
  category: FailureCategory
  action:
    | 'retried_in_place'
    | 'fresh_restarted'
    | 'handed_off'
    | 'tripped'
    | 'yielded_quota'
    | 'error'
  detail: string
  targetLabel?: string
}

export interface AutoRecoverSnapshot {
  enabled: boolean
  language: LanguagePref
  escalateMode: EscalateMode
  fallbackChain: FallbackTarget[]
  maxFilterRetries: number
  maxApiRetries: number
  sessions: SessionTrackView[]
  history: RecoveryEventRecord[]
  updatedAt: number
  error?: string
}

export interface ActionResult {
  ok: boolean
  message: string
  snapshot: AutoRecoverSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'recover.snapshot': {
      input?: { refresh?: boolean }
      output: AutoRecoverSnapshot
    }
    'recover.setEnabled': {
      input: { enabled: boolean }
      output: AutoRecoverSnapshot
    }
    'recover.setLanguage': {
      input: { language: LanguagePref }
      output: AutoRecoverSnapshot
    }
    'recover.toggleMute': {
      input: { sessionKey: string; muted: boolean }
      output: AutoRecoverSnapshot
    }
    'recover.manualHandoff': {
      input: { sessionKey: string; mode?: 'fresh' | 'fallback' }
      output: ActionResult
    }
    'recover.resetSession': {
      input: { sessionKey: string }
      output: AutoRecoverSnapshot
    }
    'recover.resetAll': {
      input?: Record<string, never>
      output: AutoRecoverSnapshot
    }
  }

  interface PluginPanelEvents {
    'recover.updated': AutoRecoverSnapshot
  }
}
