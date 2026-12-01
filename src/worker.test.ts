// Comprehensive unit & integration tests for classification, 3-tier escalation
// (in-place retries -> fresh-context restart -> Gemini -> Kimi -> DeepSeek fallback -> breaker),
// quota-yield coordination with Account Failover, and mute/reset controls.

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { classifyFailure, parseFallbackChain, sanitizeHandoffExcerpt } from './detector'
import type { RecoveryBackend } from './orca-cli'
import * as main from './worker'

test('classifies Gemini safety filters, API disconnects, quota walls, and ignores normal replies', () => {
  const geminiFilter = classifyFailure({
    tailText:
      "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt. You can [send feedback](https://aistudio.google.com/docs/troubleshooting#file-bug) or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy).",
    outcome: 'done'
  })
  assert.equal(geminiFilter.category, 'safety_filter')
  assert.equal(geminiFilter.reason, 'gemini_safety_filter')

  const zhFilter = classifyFailure({
    tailText: '请求因触发内容安全策略被拦截，请调整表述后重试。'
  })
  assert.equal(zhFilter.category, 'safety_filter')

  const apiDrop = classifyFailure({
    tailText: 'Error: 503 Service Unavailable — upstream connect error (ECONNRESET)',
    outcome: 'failure'
  })
  assert.equal(apiDrop.category, 'api_error')

  const quota = classifyFailure({
    tailText:
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h15m.',
    outcome: 'failure'
  })
  assert.equal(quota.category, 'quota')

  // Normal long coding discussion mentioning ECONNRESET in the middle must NOT false-trigger
  const normalReply = classifyFailure({
    tailText:
      'In our retry middleware we handle ECONNRESET and socket hang up gracefully.\n' +
      'A'.repeat(1600) +
      '\nAll 42 unit tests passed cleanly.',
    outcome: 'success'
  })
  assert.equal(normalReply.category, 'none')

  // Custom user regex
  const custom = classifyFailure({
    tailText: 'Upstream custom guardrail code: GUARD-999',
    customPatternsRaw: 'filter:GUARD-\\d+'
  })
  assert.equal(custom.category, 'safety_filter')

  // Default fallback chain parsing: Gemini -> Kimi -> DeepSeek
  const chain = parseFallbackChain('antigravity, kimi, claude:deepseek-v4-pro')
  assert.equal(chain.length, 3)
  assert.equal(chain[0].agent, 'antigravity')
  assert.equal(chain[1].agent, 'kimi')
  assert.equal(chain[2].agent, 'claude')
  assert.equal(chain[2].model, 'deepseek-v4-pro')

  assert.ok(!sanitizeHandoffExcerpt("This request was blocked by Gemini's filters.\nKeep going").includes('blocked by Gemini'))
})

test('executes full 3-tier escalation: 2x filter retries -> 1x fresh same-model restart -> Kimi -> DeepSeek -> breaker', async () => {
  let now = 1_760_000_000_000
  const sentMessages: { sessionId: string; text: string }[] = []
  const launched: { workspaceId: string; agent: string; model?: string; prompt: string }[] = []
  let launchCounter = 0

  const backend: RecoveryBackend = {
    async listAgents() {
      return []
    },
    async readTranscript(sessionId) {
      return {
        orcaSessionId: sessionId,
        agent: sessionId.includes('kimi')
          ? 'kimi'
          : sessionId.includes('claude')
            ? 'claude'
            : 'antigravity',
        entries: [],
        tailText:
          "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt.",
        firstUserTask: 'Build defensive verification tests for the banking sandbox.',
        recentProgress: 'Completed 3 of 4 modules.',
        hasErrorEntry: true
      }
    },
    async sendToChatSession(sessionId, text) {
      sentMessages.push({ sessionId, text })
      return true
    },
    async launchSession(opts) {
      launchCounter += 1
      launched.push(opts)
      return { sessionId: `sess-${opts.agent}-${launchCounter}` }
    }
  }

  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read',
      'terminal:send',
      'workspace:read'
    ],
    settings: {
      enabled: true,
      escalateMode: 'fresh-then-fallback',
      fallbackChain: 'antigravity, kimi, claude:deepseek-v4-pro',
      maxFilterRetries: 2,
      maxApiRetries: 3,
      backoffSeconds: '0,0,0',
      cooldownSeconds: 10
    },
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  let runtime: ReturnType<typeof main.createWorkerRuntime> | null = null
  const worker = await mountWorker(
    {
      default(orca) {
        runtime = main.createWorkerRuntime(orca, {
          backend,
          now: () => now,
          sleep: async () => {}
        })
      },
      deactivate() {
        runtime?.dispose()
      }
    },
    { host }
  )

  const engine = runtime!.engine

  // 1st hit on Gemini -> in-place retry 1/2
  const r1 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-1',
    sessionId: 'sess-gemini-orig',
    title: 'Banking Sandbox',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r1.action, 'retried_in_place')
  assert.equal(sentMessages.length, 1)

  // Duplicate inside cooldown must be skipped
  now += 3_000
  const dup = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-1',
    sessionId: 'sess-gemini-orig',
    title: 'Banking Sandbox',
    state: 'done',
    receivedAt: now
  })
  assert.equal(dup.action, 'cooldown')

  // 2nd hit after cooldown -> in-place retry 2/2 (different escalating rephrase prompt)
  now += 40_000
  const r2 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-1',
    sessionId: 'sess-gemini-orig',
    title: 'Banking Sandbox',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r2.action, 'retried_in_place')
  assert.equal(sentMessages.length, 2)
  assert.notEqual(sentMessages[0].text, sentMessages[1].text)

  // 3rd hit -> L2a: Fresh-context restart with SAME agent (antigravity) once
  now += 40_000
  const r3 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-1',
    sessionId: 'sess-gemini-orig',
    title: 'Banking Sandbox',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r3.action, 'fresh_restarted')
  assert.equal(launched.length, 1)
  assert.equal(launched[0].agent, 'antigravity')
  const freshChildId = 'sess-antigravity-1'

  // Fresh child hits filter 2x (retries) then skips fresh restart and hands off to Kimi!
  for (let i = 0; i < 2; i++) {
    now += 40_000
    const rc = await engine.handleAgentStatus({
      workspaceId: 'ws-bank',
      paneKey: 'pane-2',
      sessionId: freshChildId,
      title: 'Banking Sandbox (Fresh)',
      state: 'done',
      receivedAt: now
    })
    assert.equal(rc.action, 'retried_in_place')
  }
  now += 40_000
  const r4 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-2',
    sessionId: freshChildId,
    title: 'Banking Sandbox (Fresh)',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r4.action, 'handed_off')
  assert.equal(launched.length, 2)
  assert.equal(launched[1].agent, 'kimi')
  const kimiChildId = 'sess-kimi-2'

  // Kimi child also exhausts retries -> hands off to DeepSeek (claude:deepseek-v4-pro)!
  for (let i = 0; i < 2; i++) {
    now += 40_000
    await engine.handleAgentStatus({
      workspaceId: 'ws-bank',
      paneKey: 'pane-3',
      sessionId: kimiChildId,
      title: 'Banking Sandbox -> Kimi',
      state: 'done',
      receivedAt: now
    })
  }
  now += 40_000
  const r5 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-3',
    sessionId: kimiChildId,
    title: 'Banking Sandbox -> Kimi',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r5.action, 'handed_off')
  assert.equal(launched.length, 3)
  assert.equal(launched[2].agent, 'claude')
  assert.equal(launched[2].model, 'deepseek-v4-pro')
  const deepseekChildId = 'sess-claude-3'

  // DeepSeek child exhausts retries -> L3 circuit breaker trips!
  for (let i = 0; i < 2; i++) {
    now += 40_000
    await engine.handleAgentStatus({
      workspaceId: 'ws-bank',
      paneKey: 'pane-4',
      sessionId: deepseekChildId,
      title: 'Banking Sandbox -> DeepSeek',
      state: 'done',
      receivedAt: now
    })
  }
  now += 40_000
  const r6 = await engine.handleAgentStatus({
    workspaceId: 'ws-bank',
    paneKey: 'pane-4',
    sessionId: deepseekChildId,
    title: 'Banking Sandbox -> DeepSeek',
    state: 'done',
    receivedAt: now
  })
  assert.equal(r6.action, 'tripped')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('yields quota exhaustion to Account Failover and supports terminal.sendText + mute/reset', async () => {
  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read',
      'terminal:send',
      'workspace:read'
    ],
    settings: {
      backoffSeconds: '0',
      handoffOnQuota: false
    },
    storage: {
      __previewData: { agents: [] }
    },
    results: {
      'terminal.read': {
        lines: ['Individual quota reached. Resets in 1h30m.'],
        truncated: false
      },
      'terminal.sendText': { accepted: true },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, {
    host,
    events: ['agent.status.changed'],
    commands: [
      'agent-auto-recover.toggle',
      'agent-auto-recover.status',
      'agent-auto-recover.resetAll',
      'agent-auto-recover.handoff'
    ]
  })

  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    paneKey: 'pane-quota',
    terminalId: 'term-quota',
    title: 'Antigravity',
    state: 'blocked',
    receivedAt: Date.now()
  })

  // Must NOT send any retry prompt into a quota wall
  assert.equal(host.callsOf('terminal.sendText').length, 0)
  const snap1 = await worker.request('recover.snapshot')
  assert.equal(snap1.history[0]?.action, 'yielded_quota')

  // Now switch terminal output to a transient 503 API error on a fresh terminal
  host.respond('terminal.read', {
    lines: ['Error: HTTP 503 Service Unavailable (socket hang up)'],
    truncated: false
  })
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    paneKey: 'pane-api',
    terminalId: 'term-api',
    title: 'Claude Code',
    state: 'blocked',
    receivedAt: Date.now()
  })
  assert.equal(host.callsOf('terminal.sendText').length, 1)

  // Mute and toggle command
  await worker.request('recover.toggleMute', { sessionKey: 'term-api', muted: true })
  const snapMuted = await worker.request('recover.snapshot')
  assert.equal(snapMuted.sessions.find((s) => s.key === 'term-api')?.muted, true)

  await worker.command('agent-auto-recover.toggle')
  const snapPaused = await worker.request('recover.snapshot')
  assert.equal(snapPaused.enabled, false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('enriches generic agent titles from live listAgents and escalates on send_error', async () => {
  let now = 1_760_000_000_000
  const launched: { agent: string; workspaceId: string }[] = []

  const backend: RecoveryBackend = {
    async listAgents() {
      return [
        {
          orcaSessionId: 'sess-real-1',
          kind: 'chat',
          agent: 'antigravity',
          state: 'done',
          worktreeId: 'ws-main',
          workspace: '安全环境开发工作流',
          title: '商业银行环境升级至 v2.0',
          lastAssistantMessage: '已完成 4 个包烘焙校验',
          updatedAt: now
        }
      ]
    },
    async readTranscript(sessionId) {
      return {
        orcaSessionId: sessionId,
        agent: 'antigravity',
        entries: [],
        tailText: 'Error: ECONNRESET socket hang up',
        hasErrorEntry: true
      }
    },
    async sendToChatSession() {
      throw new Error('chat process exited')
    },
    async launchSession(opts) {
      launched.push({ agent: opts.agent, workspaceId: opts.workspaceId })
      return { sessionId: 'sess-fresh-child' }
    }
  }

  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read',
      'terminal:send',
      'workspace:read'
    ],
    settings: {
      backoffSeconds: '0',
      language: 'zh'
    },
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  let runtime: ReturnType<typeof main.createWorkerRuntime> | null = null
  const worker = await mountWorker(
    {
      default(orca) {
        runtime = main.createWorkerRuntime(orca, {
          backend,
          now: () => now,
          sleep: async () => {}
        })
      },
      deactivate() {
        runtime?.dispose()
      }
    },
    { host }
  )

  // Event arrives with generic title "antigravity"; sendToChatSession throws -> auto-escalates to fresh restart
  const res = await runtime!.engine.handleAgentStatus({
    workspaceId: 'ws-main',
    paneKey: 'pane-x',
    sessionId: 'sess-real-1',
    title: 'antigravity',
    state: 'blocked',
    receivedAt: now
  })
  assert.equal(res.action, 'fresh_restarted')
  assert.equal(launched.length, 1)
  assert.equal(launched[0].agent, 'antigravity')

  // Snapshot auto-enriches generic title with real chat title & workspaceName
  const snap = await worker.request('recover.snapshot', { refresh: false })
  const orig = snap.sessions.find((s) => s.key === 'sess-real-1')
  assert.equal(orig?.title, '商业银行环境升级至 v2.0')
  assert.equal(orig?.workspaceName, '安全环境开发工作流')
  assert.equal(snap.language, 'zh')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
