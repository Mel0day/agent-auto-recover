// Panel UI tests using Orca's native component test harness.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { AutoRecoverSnapshot } from './protocol'
import * as panel from './panel'

function makeSnapshot(overrides: Partial<AutoRecoverSnapshot> = {}): AutoRecoverSnapshot {
  return {
    enabled: true,
    escalateMode: 'fresh-then-fallback',
    fallbackChain: [
      { raw: 'antigravity', agent: 'antigravity', label: 'Gemini (Antigravity)' },
      { raw: 'kimi', agent: 'kimi', label: 'Kimi' },
      {
        raw: 'claude:deepseek-v4-pro',
        agent: 'claude',
        model: 'deepseek-v4-pro',
        label: 'DeepSeek (deepseek-v4-pro)'
      }
    ],
    maxFilterRetries: 2,
    maxApiRetries: 3,
    sessions: [
      {
        key: 'sess-1',
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        workspaceName: 'sec-env',
        agent: 'antigravity',
        title: 'Stage 3B Builder',
        status: 'retrying',
        muted: false,
        filterRetries: 1,
        apiRetries: 0,
        freshRestartUsed: false,
        handoffCount: 0,
        lastCategory: 'safety_filter',
        lastReason: 'gemini_safety_filter',
        lastActionAt: Date.now() - 10_000
      }
    ],
    history: [],
    updatedAt: Date.now(),
    ...overrides
  }
}

test('renders fallback policy, session controls, manual handoff, and worker updates', async () => {
  let current = makeSnapshot()
  const host = mockHost({
    requests: {
      'recover.snapshot': () => current,
      'recover.manualHandoff': ({ sessionKey }) => {
        current = makeSnapshot({
          sessions: [
            { ...current.sessions[0], status: 'handed_off', handoffCount: 1 }
          ]
        })
        return {
          ok: true,
          message: `Handed off "${sessionKey}" to Kimi.`,
          snapshot: current
        }
      },
      'recover.toggleMute': ({ muted }) => {
        current = makeSnapshot({
          sessions: [{ ...current.sessions[0], muted, status: muted ? 'muted' : 'retrying' }]
        })
        return current
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Agent Auto-Recover' }))
  assert.ok(view.find({ label: 'Escalation Policy' }))
  assert.ok(view.find({ label: 'Stage 3B Builder' }))

  await view.press({ text: 'Handoff' })
  assert.ok(view.find({ text: 'Handed off "sess-1" to Kimi.' }))

  await view.post('recover.updated', makeSnapshot({ enabled: false }))
  assert.ok(view.find({ text: 'Paused' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders empty state when no sessions are tracked', async () => {
  const host = mockHost({
    requests: {
      'recover.snapshot': () => makeSnapshot({ sessions: [] })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No tracked sessions yet' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
