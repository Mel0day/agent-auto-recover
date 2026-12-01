// Panel UI tests for compact incident-only layout, healthy-session hiding, and EN/ZH i18n.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { AutoRecoverSnapshot } from './protocol'
import * as panel from './panel'

function makeSnapshot(overrides: Partial<AutoRecoverSnapshot> = {}): AutoRecoverSnapshot {
  return {
    enabled: true,
    language: 'en',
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
        key: 'sess-healthy',
        sessionId: 'sess-healthy',
        workspaceId: 'ws-1',
        workspaceName: 'sec-env',
        agent: 'antigravity',
        title: 'Normal Healthy Chat',
        status: 'healthy',
        muted: false,
        filterRetries: 0,
        apiRetries: 0,
        freshRestartUsed: false,
        handoffCount: 0,
        errorCount: 0,
        intervened: false
      },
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
        errorCount: 2,
        intervened: true,
        recoveryOutcome: 'recovering',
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

test('hides healthy sessions, shows compact incident details in EN & ZH, and switches language', async () => {
  let current = makeSnapshot({ language: 'en' })
  const host = mockHost({
    requests: {
      'recover.snapshot': () => current,
      'recover.setLanguage': ({ language }) => {
        current = { ...current, language }
        return current
      },
      'recover.manualHandoff': ({ sessionKey }) => {
        current = makeSnapshot({
          language: current.language,
          sessions: [
            current.sessions[0],
            {
              ...current.sessions[1],
              status: 'handed_off',
              handoffCount: 1,
              recoveryOutcome: 'handed_off',
              handoffTargetLabel: 'Kimi'
            }
          ]
        })
        return {
          ok: true,
          message: `Handed off "${sessionKey}" to Kimi.`,
          snapshot: current
        }
      },
      'recover.resetSession': () => {
        current = makeSnapshot({
          language: current.language,
          sessions: [current.sessions[0]]
        })
        return current
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  assert.ok(view.find({ text: 'Auto-Recover' }))
  assert.ok(view.find({ label: 'Stage 3B Builder · sec-env' }))
  assert.ok(view.find({ text: '2 errors · Gemini safety filter' }))
  // Healthy session must NOT be rendered
  assert.equal(view.find({ label: 'Normal Healthy Chat · sec-env' }), null)

  // Switch UI to Simplified Chinese via header button
  await view.press({ text: '中文' })
  assert.ok(view.find({ text: '智能体自动恢复' }))
  assert.ok(view.find({ text: '报错 2 次 · Gemini 安全围栏误报' }))
  assert.ok(view.find({ text: '换模型' }))

  // Trigger manual handoff in Chinese UI
  await view.press({ text: '换模型' })
  assert.ok(view.find({ text: 'Handed off "sess-1" to Kimi.' }))
  assert.ok(view.find({ text: '已交接 Kimi' }))

  // Dismiss incident -> empty state shown even though healthy session exists
  await view.press({ text: '清除' })
  assert.ok(view.find({ label: '当前无报错会话' }))

  await view.post('recover.updated', makeSnapshot({ language: 'zh', enabled: false }))
  assert.ok(view.find({ text: '已暂停' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('auto-detects Chinese locale and hides healthy sessions in empty state', async () => {
  const host = mockHost({
    requests: {
      'recover.snapshot': () =>
        makeSnapshot({
          language: 'auto',
          sessions: [makeSnapshot().sessions[0]]
        })
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  assert.ok(view.find({ text: '智能体自动恢复' }))
  assert.ok(view.find({ label: '当前无报错会话' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
