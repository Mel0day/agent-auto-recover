// Bilingual (Simplified Chinese & English) UI copy and human-readable formatters.

import type { EscalateMode, LanguagePref, SessionHealthStatus } from './protocol'

export type ResolvedLang = 'zh' | 'en'

export function resolveLang(pref: LanguagePref, hostLocale?: string): ResolvedLang {
  if (pref === 'zh' || pref === 'en') return pref
  return (hostLocale ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

const STRINGS = {
  zh: {
    appTitle: '智能体自动恢复',
    active: '运行中',
    paused: '已暂停',
    langSwitchLabel: 'EN',
    langSwitchTooltip: '切换为英文界面',
    refreshLabel: '刷新会话',
    refreshTooltip: '同步 Orca 实时对话标题与状态',
    subtitle: '当对话因安全围栏误报或 API 断流中断时，自动续跑并在连续失败后纯净重开或换模型接力。',
    masterSwitch: '自动恢复中断的对话',
    resetAllBtn: (n: number) => `重置熔断 (${n})`,
    policyCardTitle: '当前恢复规则',
    policyStep1: (filterMax: number, apiMax: number) =>
      `① 原地续跑：误报改写重试 ${filterMax} 次 · API 断流重试 ${apiMax} 次`,
    policyStep2: (mode: EscalateMode) =>
      mode === 'fresh-then-fallback'
        ? '② 失败升级：先同模型纯净重开 1 次 → 再换备用模型接力'
        : mode === 'fallback-only'
          ? '② 失败升级：直接按备用链换模型接力'
          : '② 失败升级：仅发桌面通知提醒人工处理',
    policyStep3: (chain: string) => `③ 备用链：${chain || '未配置'}`,
    attentionSectionTitle: (n: number) => `正在恢复 / 需关注 (${n})`,
    watchingSectionTitle: (n: number) => `正常监控中的对话 (${n})`,
    statusHealthy: '正常监控中',
    statusRetrying: '自动续跑中',
    statusFreshRestarted: '已纯净重开',
    statusHandedOff: '已换模型接力',
    statusTripped: '已熔断（需处理）',
    statusMuted: '已暂停监控',
    retryStats: (f: number, fMax: number, a: number, aMax: number, freshUsed: boolean) =>
      `误报重试 ${f}/${fMax} · API 重试 ${a}/${aMax}${freshUsed ? ' · 已用纯净重开' : ''}`,
    lastTriggerPrefix: '最近触发：',
    btnMute: '暂停监控',
    btnUnmute: '恢复监控',
    btnReset: '重置',
    btnHandoff: '换模型接力',
    historyTitle: (n: number) => `最近恢复记录 (${n})`,
    historyListLabel: '最近恢复记录',
    emptyTitle: '暂无监控中的对话',
    emptyDesc: '插件会自动监听所有运行中的智能体对话；也可以点击右上角刷新按钮立即同步当前会话。',
    loading: '正在加载自动恢复状态...',
    bannerResetSession: '已重置该会话的恢复计数与熔断状态。',
    bannerResetAll: '已重置全部熔断状态。',
    footerNote: '与 Account Failover 协同：遇到 5h/7d/月度额度耗尽默认让路切号，不盲目发“继续”。',
    untitledSession: (agent: string, shortId: string) => `${agent} 未命名会话 (${shortId})`,
    actionLabels: {
      retried_in_place: '原地续跑',
      fresh_restarted: '纯净重开',
      handed_off: '换模型接力',
      tripped: '触发熔断',
      yielded_quota: '让路切号',
      error: '执行异常'
    },
    reasonLabels: {
      gemini_safety_filter: 'Gemini 安全围栏误报',
      claude_content_filter: 'Claude 内容过滤误报',
      provider_content_filter: '模型安全过滤拦截',
      zh_safety_guardrail: '中文安全策略误报',
      custom_filter_pattern: '自定义误报规则命中',
      executor_or_model_error: '执行器 / 模型路由异常',
      runtime_warning_banner: '运行时异常警告',
      provider_response_failed: '模型响应异常中止',
      http_5xx_or_overloaded: 'API 5xx / 服务端过载',
      network_stream_disconnect: '网络 / 流式连接中断',
      transient_rate_limit: '瞬时限流 (429)',
      custom_api_pattern: '自定义 API 异常规则命中',
      turn_failure: '本轮执行异常失败',
      turn_interruption: '本轮执行意外中断',
      quota_exhausted: '账号配额耗尽',
      manual_handoff: '手动触发接力'
    } as Record<string, string>
  },
  en: {
    appTitle: 'Agent Auto-Recover',
    active: 'Active',
    paused: 'Paused',
    langSwitchLabel: '中文',
    langSwitchTooltip: 'Switch UI to Simplified Chinese',
    refreshLabel: 'Refresh sessions',
    refreshTooltip: 'Sync live Orca session titles and status',
    subtitle:
      'Automatically continues sessions interrupted by safety-filter false positives or API drops, then restarts cleanly or hands off to your fallback models.',
    masterSwitch: 'Auto-recover stalled sessions',
    resetAllBtn: (n: number) => `Reset tripped (${n})`,
    policyCardTitle: 'Recovery Policy',
    policyStep1: (filterMax: number, apiMax: number) =>
      `1. In-place retry: ${filterMax}x filter rephrase · ${apiMax}x API retry`,
    policyStep2: (mode: EscalateMode) =>
      mode === 'fresh-then-fallback'
        ? '2. Escalation: 1x fresh same-model restart -> fallback chain'
        : mode === 'fallback-only'
          ? '2. Escalation: Direct fallback model handoff'
          : '2. Escalation: Desktop notification only',
    policyStep3: (chain: string) => `3. Fallback chain: ${chain || 'None configured'}`,
    attentionSectionTitle: (n: number) => `Recovering / Needs Attention (${n})`,
    watchingSectionTitle: (n: number) => `Monitored Sessions (${n})`,
    statusHealthy: 'Monitoring',
    statusRetrying: 'Retrying',
    statusFreshRestarted: 'Fresh Restarted',
    statusHandedOff: 'Handed Off',
    statusTripped: 'Tripped',
    statusMuted: 'Ignored',
    retryStats: (f: number, fMax: number, a: number, aMax: number, freshUsed: boolean) =>
      `Filter ${f}/${fMax} · API ${a}/${aMax}${freshUsed ? ' · Fresh used' : ''}`,
    lastTriggerPrefix: 'Last trigger: ',
    btnMute: 'Ignore',
    btnUnmute: 'Watch',
    btnReset: 'Reset',
    btnHandoff: 'Switch Model',
    historyTitle: (n: number) => `Recent recovery events (${n})`,
    historyListLabel: 'Recent recovery events',
    emptyTitle: 'No tracked sessions yet',
    emptyDesc:
      'Sessions appear automatically as agents run, or click Refresh above to import active Orca conversations right now.',
    loading: 'Loading Auto-Recover state...',
    bannerResetSession: 'Session recovery counters reset.',
    bannerResetAll: 'All circuit breakers cleared.',
    footerNote:
      'Works alongside Account Failover: yields 5h/7d/monthly quota hits to account rotation instead of retrying.',
    untitledSession: (agent: string, shortId: string) => `${agent} session (${shortId})`,
    actionLabels: {
      retried_in_place: 'Retried',
      fresh_restarted: 'Fresh Restart',
      handed_off: 'Model Handoff',
      tripped: 'Breaker Tripped',
      yielded_quota: 'Quota Yielded',
      error: 'Error'
    },
    reasonLabels: {
      gemini_safety_filter: 'Gemini safety filter false positive',
      claude_content_filter: 'Claude content filter',
      provider_content_filter: 'Provider content filter',
      zh_safety_guardrail: 'Safety policy filter',
      custom_filter_pattern: 'Custom filter rule',
      executor_or_model_error: 'Executor / model routing error',
      runtime_warning_banner: 'Runtime warning banner',
      provider_response_failed: 'Provider response failed',
      http_5xx_or_overloaded: 'API 5xx / overloaded',
      network_stream_disconnect: 'Network / stream disconnect',
      transient_rate_limit: 'Transient rate limit',
      custom_api_pattern: 'Custom API rule',
      turn_failure: 'Turn failed',
      turn_interruption: 'Turn interrupted',
      quota_exhausted: 'Quota exhausted',
      manual_handoff: 'Manual handoff'
    } as Record<string, string>
  }
} as const

export function t(lang: ResolvedLang) {
  return STRINGS[lang]
}

export function formatAgentDisplay(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Gemini',
    kimi: 'Kimi',
    claude: 'Claude Code',
    codex: 'Codex',
    grok: 'Grok',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    devin: 'Devin',
    'qwen-code': 'Qwen Code',
    zcode: 'ZCode'
  }
  return map[agent.toLowerCase()] ?? agent
}

export function formatStatusBadge(
  status: SessionHealthStatus,
  lang: ResolvedLang
): { label: string; tone: 'success' | 'warning' | 'danger' | 'accent' | 'neutral' } {
  const s = t(lang)
  switch (status) {
    case 'retrying':
      return { label: s.statusRetrying, tone: 'warning' }
    case 'fresh_restarted':
      return { label: s.statusFreshRestarted, tone: 'accent' }
    case 'handed_off':
      return { label: s.statusHandedOff, tone: 'accent' }
    case 'tripped':
      return { label: s.statusTripped, tone: 'danger' }
    case 'muted':
      return { label: s.statusMuted, tone: 'neutral' }
    default:
      return { label: s.statusHealthy, tone: 'success' }
  }
}

export function formatReason(reason: string | undefined, lang: ResolvedLang): string {
  if (!reason) return ''
  return t(lang).reasonLabels[reason] ?? reason
}
