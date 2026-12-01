// Panel UI tests using Orca's native component test harness (covers EN & ZH i18n).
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

test('renders EN & ZH UI, switches language, triggers manual handoff, and handles updates', async () => {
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
          sessions: [{ ...current.sessions[0], status: 'handed_off', handoffCount: 1 }]
        })
        return {
          ok: true,
          message: `Handed off "${sessionKey}" to Kimi.`,
          snapshot: current
        }
      },
      'recover.toggleMute': ({ muted }) => {
        current = makeSnapshot({
          language: current.language,
          sessions: [{ ...current.sessions[0], muted, status: muted ? 'muted' : 'retrying' }]
        })
        return current
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  assert.ok(view.find({ text: 'Agent Auto-Recover' }))
  assert.ok(view.find({ label: 'Recovery Policy' }))
  assert.ok(view.find({ label: 'Stage 3B Builder' }))

  // Switch UI to Simplified Chinese via header button
  await view.press({ text: '中文' })
  assert.ok(view.find({ text: '智能体自动恢复' }))
  assert.ok(view.find({ label: '当前恢复规则' }))
  assert.ok(view.find({ text: '换模型接力' }))

  // Trigger manual handoff in Chinese UI
  await view.press({ text: '换模型接力' })
  assert.ok(view.find({ text: 'Handed off "sess-1" to Kimi.' }))

  await view.post('recover.updated', makeSnapshot({ language: 'zh', enabled: false }))
  assert.ok(view.find({ text: '已暂停' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('auto-detects Chinese locale from Orca host when language is auto', async () => {
  const host = mockHost({
    requests: {
      'recover.snapshot': () => makeSnapshot({ language: 'auto', sessions: [] })
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  assert.ok(view.find({ text: '智能体自动恢复' }))
  assert.ok(view.find({ label: '暂无监控中的对话' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
