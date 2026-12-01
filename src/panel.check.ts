// Deterministic scenarios for `orca plugin check`.
import { defineCheck } from 'orca/testing'
import { STORAGE_KEY } from './engine'

const NOW = Date.now()

export default defineCheck({
  empty: {
    storage: {
      __previewData: { agents: [] }
    }
  },
  retryingAndFallback: {
    storage: {
      __previewData: { agents: [] },
      [STORAGE_KEY]: {
        sessions: {
          'sess-gemini-1': {
            key: 'sess-gemini-1',
            sessionId: 'sess-gemini-1',
            workspaceId: 'ws-sec-1',
            workspaceName: 'sec-env-pipeline',
            agent: 'antigravity',
            title: 'Stage 3B Overlay Builder',
            status: 'retrying',
            muted: false,
            filterRetries: 1,
            apiRetries: 0,
            freshRestartUsed: false,
            handoffCount: 0,
            triedTargets: ['antigravity'],
            lastCategory: 'safety_filter',
            lastReason: 'gemini_safety_filter',
            lastActionAt: NOW - 45_000,
            updatedAt: NOW - 45_000
          },
          'sess-kimi-2': {
            key: 'sess-kimi-2',
            sessionId: 'sess-kimi-2',
            workspaceId: 'ws-sec-1',
            workspaceName: 'sec-env-pipeline',
            agent: 'kimi',
            title: 'Banking v2.0 Upgrade -> Kimi',
            status: 'handed_off',
            muted: false,
            filterRetries: 2,
            apiRetries: 0,
            freshRestartUsed: true,
            handoffCount: 1,
            errorCount: 3,
            intervened: true,
            recoveryOutcome: 'handed_off',
            handoffTargetLabel: 'Kimi',
            triedTargets: ['antigravity', 'kimi'],
            lastCategory: 'safety_filter',
            lastReason: 'gemini_safety_filter',
            lastActionAt: NOW - 120_000,
            updatedAt: NOW - 120_000
          }
        },
        history: [
          {
            at: NOW - 120_000,
            sessionKey: 'sess-kimi-2',
            title: 'Banking v2.0 Upgrade',
            agent: 'antigravity',
            category: 'safety_filter',
            action: 'handed_off',
            detail: 'Handed off antigravity -> Kimi after gemini_safety_filter',
            targetLabel: 'Kimi'
          },
          {
            at: NOW - 45_000,
            sessionKey: 'sess-gemini-1',
            title: 'Stage 3B Overlay Builder',
            agent: 'antigravity',
            category: 'safety_filter',
            action: 'retried_in_place',
            detail: 'Safety filter false positive (gemini_safety_filter) — sent retry 1/2'
          }
        ]
      }
    }
  },
  trippedBreaker: {
    settings: {
      language: 'zh'
    },
    storage: {
      __previewData: { agents: [] },
      [STORAGE_KEY]: {
        sessions: {
          'sess-tripped': {
            key: 'sess-tripped',
            sessionId: 'sess-tripped',
            workspaceId: 'ws-1',
            workspaceName: 'main',
            agent: 'claude',
            title: 'DeepSeek Audit Session',
            status: 'tripped',
            muted: false,
            filterRetries: 2,
            apiRetries: 3,
            freshRestartUsed: true,
            handoffCount: 2,
            triedTargets: ['antigravity', 'kimi', 'claude:deepseek-v4-pro'],
            lastCategory: 'api_error',
            lastReason: 'http_5xx_or_overloaded',
            lastActionAt: NOW - 30_000,
            updatedAt: NOW - 30_000
          }
        },
        history: [
          {
            at: NOW - 30_000,
            sessionKey: 'sess-tripped',
            title: 'DeepSeek Audit Session',
            agent: 'claude',
            category: 'api_error',
            action: 'tripped',
            detail: 'All fallback models in chain exhausted after http_5xx_or_overloaded.'
          }
        ]
      }
    }
  }
})
