// Comprehensive unit & integration tests for classification, 3-tier escalation
// (in-place retries -> fresh-context restart -> Gemini -> Kimi -> DeepSeek fallback -> breaker),
// quota-yield coordination with Account Failover, and mute/reset controls.

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  classifyFailure,
  classifySendError,
  parseFallbackChain,
  sanitizeHandoffExcerpt
} from './detector'
import {
  extractOrcaSessionIdFromPaneKey,
  isStandaloneErrorBanner,
  parseAgentLaunchJson,
  parseAgentReadJson,
  type RecoveryBackend
} from './orca-cli'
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

test('extracts canonical orcaSessionId from structured paneKey and recovers executor/model-not-found banners without false positives', async () => {
  assert.equal(
    extractOrcaSessionIdFromPaneKey(
      'structured-agent-session-56d9d0ba-556b-4047-b126-ab9a60f25845:084a9955-9345-41e1-a6ee-98148f749bdf'
    ),
    '56d9d0ba-556b-4047-b126-ab9a60f25845'
  )
  assert.equal(extractOrcaSessionIdFromPaneKey('ab0af79d:7515a92f'), undefined)

  // Standalone warning banner as final assistant entry in current turn
  const errSnap = parseAgentReadJson(
    {
      result: {
        orcaSessionId: '56d9d0ba-556b-4047-b126-ab9a60f25845',
        agent: 'antigravity',
        entries: [
          { kind: 'message', role: 'user', text: '帮我选 3 个仓库做扩充并验证' },
          { kind: 'message', role: 'assistant', text: '已并行派出 3 个工程子任务' },
          {
            kind: 'message',
            role: 'assistant',
            text: '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'
          }
        ]
      }
    },
    '56d9d0ba-556b-4047-b126-ab9a60f25845'
  )
  assert.equal(errSnap.hasErrorEntry, true)
  const errDet = classifyFailure({
    tailText: errSnap.tailText,
    outcome: 'success',
    fromErrorFrame: errSnap.hasErrorEntry
  })
  assert.equal(errDet.category, 'api_error')
  assert.equal(errDet.reason, 'executor_or_model_error')

  // Later turn where user asks what the error means and assistant gives a long normal explanation -> MUST NOT trigger
  const explainSnap = parseAgentReadJson(
    {
      result: {
        orcaSessionId: '56d9d0ba-556b-4047-b126-ab9a60f25845',
        agent: 'antigravity',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text: '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found'
          },
          { kind: 'message', role: 'user', text: '报错了 这个报错什么意思' },
          {
            kind: 'message',
            role: 'assistant',
            text:
              '这个报错 unknown model key MODEL_PLACEHOLDER_M532: model not found 是平台端子 Agent 执行器的模型路由错误，不是代码或服务器的问题。好消息是所有核心代码已经成功落盘，没有任何文件丢失，也没有残留异常容器。接下来我们可以直接继续核对各仓库剩余模块并补全交付文档。'.repeat(
                3
              )
          }
        ]
      }
    },
    '56d9d0ba-556b-4047-b126-ab9a60f25845'
  )
  assert.equal(explainSnap.hasErrorEntry, false)
  const explainDet = classifyFailure({
    tailText: explainSnap.tailText,
    outcome: 'success',
    fromErrorFrame: explainSnap.hasErrorEntry
  })
  assert.equal(explainDet.category, 'none')

  // End-to-end worker test: event carries provider UUID dd0cdaca-..., paneKey carries canonical 56d9d0ba-...
  let now = 3_000_000
  const readCalls: string[] = []
  const sentTo: Array<{ sessionId: string; text: string }> = []

  const backend: RecoveryBackend = {
    async listAgents() {
      return []
    },
    async readTranscript(sessionId) {
      readCalls.push(sessionId)
      if (sessionId !== '56d9d0ba-556b-4047-b126-ab9a60f25845') return null
      return errSnap
    },
    async sendToChatSession(sessionId, text) {
      sentTo.push({ sessionId, text })
      return true
    },
    async launchSession() {
      return {}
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
    settings: { backoffSeconds: '0' },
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

  const res = await runtime!.engine.handleAgentStatus({
    workspaceId: 'identity:wt2:local:ec1848b6-f0c3-4934-a1b3-97ae520a7290',
    paneKey: 'structured-agent-session-56d9d0ba-556b-4047-b126-ab9a60f25845:084a9955-9345-41e1-a6ee-98148f749bdf',
    sessionId: 'dd0cdaca-4759-40f1-8c8c-647109b4df07',
    title: 'antigravity',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: now },
    receivedAt: now
  })

  assert.equal(res.action, 'retried_in_place')
  assert.deepEqual(readCalls, ['56d9d0ba-556b-4047-b126-ab9a60f25845'])
  assert.equal(sentTo.length, 1)
  assert.equal(sentTo[0].sessionId, '56d9d0ba-556b-4047-b126-ab9a60f25845')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('classifies Claude safeguards banner, ignores code identifiers in normal replies, and parses launch handles', () => {
  // Claude new safeguards wording -> safety_filter
  const claudeSafeguards = classifyFailure({
    tailText:
      "API Error: claude-fable-5-2's safeguards flagged this message. Our intentionally broad safeguards occasionally flag benign engineering tasks.",
    outcome: 'failure',
    fromErrorFrame: true
  })
  assert.equal(claudeSafeguards.category, 'safety_filter')
  assert.equal(claudeSafeguards.reason, 'claude_content_filter')

  // Normal successful markdown reply mentioning `safety_filter` and `content_filter` at the very end -> MUST NOT trigger
  const normalDiag = classifyFailure({
    tailText:
      '排查结论：规则库补上 Claude safeguards 文案，归类为 `safety_filter` 而不是 `api_error`，同时排查了 `content_filter` 规则。\n需要现在发布 v1.2.1 吗？',
    outcome: 'success',
    fromErrorFrame: false
  })
  assert.equal(normalDiag.category, 'none')

  // Send error classification
  assert.equal(
    classifySendError(
      'error: session_caller_not_live: Agent session 7093a508 has ended: its chat was closed.'
    ),
    'session_closed'
  )
  assert.equal(
    classifySendError(
      'error: runtime_error: A bot takes --type status (information: no job, nothing comes back)'
    ),
    'target_rejected'
  )
  assert.equal(classifySendError('chat process exited unexpectedly'), 'crash_or_unknown')

  // Launch JSON parsing for outcome.handle & nested launch.outcome
  assert.deepEqual(
    parseAgentLaunchJson({
      result: {
        outcome: { handle: 'orca_session_id:a0a7fc18-16d0-4dfc-8b64-b58a7b7cbd7f' }
      }
    }),
    { sessionId: 'a0a7fc18-16d0-4dfc-8b64-b58a7b7cbd7f' }
  )
  assert.deepEqual(
    parseAgentLaunchJson({
      result: {
        launch: {
          outcome: { sessionId: 'e2493db5-1111-2222-3333-444444444444', terminalId: 'term-9' }
        }
      }
    }),
    { sessionId: 'e2493db5-1111-2222-3333-444444444444', terminalId: 'term-9' }
  )
})

test('never restarts user-closed chats or bot targets, respects mid-sleep mute/pause, and enforces lineage mute + workspace storm guard', async () => {
  let now = 5_000_000
  let sendErrorToThrow: Error | null = null
  const sentCalls: string[] = []
  const launchedCalls: Array<{ agent: string; workspaceId: string }> = []
  let launchSeq = 0
  let onSleepHook: (() => Promise<void>) | null = null

  const backend: RecoveryBackend = {
    async listAgents() {
      return []
    },
    async readTranscript(sessionId) {
      return {
        orcaSessionId: sessionId,
        agent: 'claude',
        entries: [],
        tailText: "API Error: claude-fable-5-2's safeguards flagged this message.",
        hasErrorEntry: true
      }
    },
    async sendToChatSession(sessionId) {
      sentCalls.push(sessionId)
      if (sendErrorToThrow) throw sendErrorToThrow
      return true
    },
    async launchSession(opts) {
      launchSeq += 1
      launchedCalls.push({ agent: opts.agent, workspaceId: opts.workspaceId })
      return { sessionId: `child-sess-${launchSeq}` }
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
      maxFilterRetries: 1,
      maxApiRetries: 1,
      backoffSeconds: '5',
      cooldownSeconds: 5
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
          sleep: async () => {
            if (onSleepHook) await onSleepHook()
          }
        })
      },
      deactivate() {
        runtime?.dispose()
      }
    },
    { host }
  )
  const engine = runtime!.engine

  // 1. User closed chat -> session_caller_not_live MUST mute and NEVER launch a replacement
  sendErrorToThrow = new Error(
    'error: session_caller_not_live: Agent session sess-closed has ended: its chat was closed.'
  )
  const closedRes = await engine.handleAgentStatus({
    workspaceId: 'ws-sec',
    paneKey: 'structured-agent-session-sess-closed:tab1',
    sessionId: 'sess-closed',
    title: 'Closed Claude Tab',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(closedRes.action, 'session_closed')
  assert.equal(launchedCalls.length, 0)
  const snapAfterClose = await worker.request('recover.snapshot')
  assert.equal(snapAfterClose.sessions.find((s) => s.key === 'sess-closed')?.muted, true)

  // 2. Bot target rejected dispatch -> MUST mute and NEVER launch a replacement
  sendErrorToThrow = new Error(
    'error: runtime_error: A bot takes --type status (information: no job, nothing comes back)'
  )
  const botRes = await engine.handleAgentStatus({
    workspaceId: 'ws-bot',
    paneKey: 'structured-agent-session-sess-bot:tab2',
    sessionId: 'sess-bot',
    title: '项目管理',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(botRes.action, 'target_rejected')
  assert.equal(launchedCalls.length, 0)

  // 3. User clicks "Pause/Mute" on the session DURING backoff sleep -> must cancel send AND keep muted=true
  sendErrorToThrow = null
  const sentBeforeSleepTest = sentCalls.length
  onSleepHook = async () => {
    await engine.toggleMute('sess-mid-mute', true)
  }
  const midMuteRes = await engine.handleAgentStatus({
    workspaceId: 'ws-sec',
    paneKey: 'structured-agent-session-sess-mid-mute:tab3',
    sessionId: 'sess-mid-mute',
    title: 'Mid-Sleep Mute Test',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  onSleepHook = null
  assert.equal(midMuteRes.action, 'muted_during_wait')
  assert.equal(sentCalls.length, sentBeforeSleepTest)
  const snapMidMute = await worker.request('recover.snapshot')
  assert.equal(snapMidMute.sessions.find((s) => s.key === 'sess-mid-mute')?.muted, true)

  // 4. Fresh-restarted old session MUST NOT re-trigger, and muting parent silences spawned child too
  now += 20_000
  const r1 = await engine.handleAgentStatus({
    workspaceId: 'ws-lineage',
    paneKey: 'structured-agent-session-parent-1:tab4',
    sessionId: 'parent-1',
    title: 'Lineage Parent',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(r1.action, 'retried_in_place')

  now += 30_000
  const r2 = await engine.handleAgentStatus({
    workspaceId: 'ws-lineage',
    paneKey: 'structured-agent-session-parent-1:tab4',
    sessionId: 'parent-1',
    title: 'Lineage Parent',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(r2.action, 'fresh_restarted')
  assert.equal(launchedCalls.length, 1)

  // Old parent receiving another event must be blocked by fresh_restarted status
  now += 30_000
  const rOldAgain = await engine.handleAgentStatus({
    workspaceId: 'ws-lineage',
    paneKey: 'structured-agent-session-parent-1:tab4',
    sessionId: 'parent-1',
    title: 'Lineage Parent',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(rOldAgain.action, 'fresh_restarted')
  assert.equal(launchedCalls.length, 1)

  // Muting parent-1 automatically mutes child-sess-1 in the same lineage
  await engine.toggleMute('parent-1', true)
  const childBlocked = await engine.handleAgentStatus({
    workspaceId: 'ws-lineage',
    paneKey: 'structured-agent-session-child-sess-1:tab5',
    sessionId: 'child-sess-1',
    title: 'Lineage Parent (Fresh)',
    state: 'done',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
    receivedAt: now
  })
  assert.equal(childBlocked.action, 'muted')

  // 5. Workspace storm guard: max 3 automatic launches in 5 minutes -> 4th trips breaker instead of launching
  for (let i = 1; i <= 4; i++) {
    const sid = `storm-${i}`
    now += 1_000
    // 1st hit retries in place (maxFilterRetries=1)
    await engine.handleAgentStatus({
      workspaceId: 'ws-storm',
      paneKey: `structured-agent-session-${sid}:tab`,
      sessionId: sid,
      title: `Storm ${i}`,
      state: 'done',
      mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
      receivedAt: now
    })
    now += 20_000
    const esc = await engine.handleAgentStatus({
      workspaceId: 'ws-storm',
      paneKey: `structured-agent-session-${sid}:tab`,
      sessionId: sid,
      title: `Storm ${i}`,
      state: 'done',
      mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: now },
      receivedAt: now
    })
    if (i <= 3) {
      assert.equal(esc.action, 'fresh_restarted')
    } else {
      assert.equal(esc.action, 'tripped')
    }
  }
  assert.equal(launchedCalls.filter((c) => c.workspaceId === 'ws-storm').length, 3)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('catches unseen standalone warning banners structurally without keyword whitelisting and ignores advisory markdown replies', () => {
  // Exact real-world error missed by keyword whitelist
  const netSnap = parseAgentReadJson(
    {
      result: {
        orcaSessionId: 'sess-net-1',
        agent: 'antigravity',
        entries: [
          { kind: 'message', role: 'user', text: '继续执行巡检' },
          {
            kind: 'message',
            role: 'assistant',
            text: '⚠ There was a network issue connecting to the server, please try again.'
          }
        ]
      }
    },
    'sess-net-1'
  )
  assert.equal(netSnap.hasErrorEntry, true)
  const netDet = classifyFailure({
    tailText: netSnap.tailText,
    outcome: 'success',
    fromErrorFrame: netSnap.hasErrorEntry
  })
  assert.equal(netDet.category, 'api_error')

  // Brand-new unseen warning wording containing ZERO whitelisted keywords
  const unseenSnap = parseAgentReadJson(
    {
      result: {
        orcaSessionId: 'sess-unseen-1',
        agent: 'antigravity',
        entries: [
          { kind: 'message', role: 'user', text: 'Run build' },
          {
            kind: 'message',
            role: 'assistant',
            text: '⚠ Upstream gateway hiccuped (code Z-999).'
          }
        ]
      }
    },
    'sess-unseen-1'
  )
  assert.equal(unseenSnap.hasErrorEntry, true)
  const unseenDet = classifyFailure({
    tailText: unseenSnap.tailText,
    outcome: 'success',
    fromErrorFrame: unseenSnap.hasErrorEntry
  })
  assert.equal(unseenDet.category, 'api_error')
  assert.equal(unseenDet.reason, 'runtime_error_frame')

  // Short unprefixed generic retry error -> caught
  const shortGeneric = classifyFailure({
    tailText: 'Something went wrong, please try again.',
    outcome: 'done'
  })
  assert.equal(shortGeneric.category, 'api_error')
  assert.equal(shortGeneric.reason, 'generic_retry_prompt')

  // Benign advisory note or multi-section markdown starting with ⚠ must NOT trigger
  assert.equal(isStandaloneErrorBanner('⚠ 注意：请勿删除 /opt/data 目录。'), false)
  assert.equal(
    isStandaloneErrorBanner('⚠ Warning summary\n\n### Details\nEverything completed normally.'),
    false
  )
  const longBenign = classifyFailure({
    tailText:
      '如果你在客户端里看到 please try again 提示，通常只是网络抖动。'.repeat(12),
    outcome: 'success',
    fromErrorFrame: false
  })
  assert.equal(longBenign.category, 'none')
})
