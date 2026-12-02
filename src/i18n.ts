// Bilingual (Simplified Chinese & English) UI copy and compact incident formatters.

import type { EscalateMode, LanguagePref, RecoveryOutcome, SessionTrackView } from './protocol'

export type ResolvedLang = 'zh' | 'en'

export function resolveLang(pref: LanguagePref | undefined, hostLocale?: string): ResolvedLang {
  if (pref === 'zh' || pref === 'en') return pref
  const loc = (hostLocale ?? '').toLowerCase()
  if (loc.startsWith('zh')) return 'zh'
  return 'en'
}

export const STRINGS = {
  zh: {
    appTitle: '智能体自动恢复',
    active: '运行中',
    paused: '已暂停',
    langSwitchLabel: 'EN',
    refreshLabel: '刷新',
    refreshTooltip: '同步最新会话与恢复状态',
    masterSwitchLabel: '启用',
    policyCompact: (filterMax: number, apiMax: number, mode: EscalateMode, chain: string) => {
      const step2 =
        mode === 'fresh-then-fallback'
          ? '纯净重开'
          : mode === 'fallback-only'
            ? '直接换模型'
            : '仅提醒'
      const tail = mode === 'notify-only' ? step2 : `${step2} → ${chain || '无备用链'}`
      return `策略：误报${filterMax}x / API${apiMax}x → ${tail}`
    },
    incidentsHeader: (n: number) => `异常会话 (${n})`,
    clearAllBtn: '清空记录',
    resetTrippedBtn: (n: number) => `重置熔断 (${n})`,
    errorLine: (count: number, reason: string) => `报错 ${count} 次 · ${reason}`,
    intervenedYes: 'Recover 已介入',
    intervenedNo: 'Recover 未介入',
    outcomeBadge: (outcome: RecoveryOutcome | undefined, target?: string) => {
      switch (outcome) {
        case 'recovering':
          return { label: '恢复中', tone: 'warning' as const }
        case 'recovered':
          return { label: '已恢复', tone: 'success' as const }
        case 'fresh_restarted':
          return { label: '已纯净重开', tone: 'accent' as const }
        case 'handed_off':
          return { label: target ? `已交接 ${target}` : '已换模型', tone: 'accent' as const }
        case 'tripped':
          return { label: '恢复失败 · 熔断', tone: 'danger' as const }
        case 'yielded_quota':
          return { label: '已让路切号', tone: 'neutral' as const }
        case 'ignored':
          return { label: '未介入', tone: 'neutral' as const }
        default:
          return { label: '异常', tone: 'warning' as const }
      }
    },
    outcomeDetail: (
      s: SessionTrackView,
      maxFilter: number,
      maxApi: number
    ): string => {
      const prefix = s.intervened ? 'Recover 已介入' : 'Recover 未介入'
      switch (s.recoveryOutcome) {
        case 'recovering':
          return `${prefix} · 原地重试中（误报 ${s.filterRetries}/${maxFilter} · API ${s.apiRetries}/${maxApi}）`
        case 'recovered':
          return `${prefix} · 已自动恢复运行`
        case 'fresh_restarted':
          return `${prefix} · 已同模型纯净重开新会话`
        case 'handed_off':
          return `${prefix} · 已交接给 ${s.handoffTargetLabel || '备用模型'} 接力`
        case 'tripped':
          return `${prefix} · 恢复失败已熔断，需人工接手`
        case 'yielded_quota':
          return `${prefix} · 额度耗尽，已让路切号插件`
        case 'ignored':
          return `${prefix} · 会话已静音或关闭，跳过恢复`
        default:
          return `${prefix} · 等待处理`
      }
    },
    btnMute: '暂停监控',
    btnUnmute: '恢复监控',
    btnHandoff: '换模型',
    btnDismiss: '清除',
    historyTitle: (n: number) => `恢复流水 (${n})`,
    historyListLabel: '恢复流水',
    emptyTitle: '当前无报错会话',
    emptyDesc: '正常运行的会话已自动隐藏；一旦出现误报或断流会自动介入并显示在这里。',
    loading: '加载中…',
    bannerCleared: '已清除该条异常记录。',
    bannerClearedAll: '已清空所有异常与熔断记录。',
    actionLabels: {
      retried_in_place: '原地重试',
      fresh_restarted: '纯净重开',
      handed_off: '换模型接力',
      tripped: '触发熔断',
      yielded_quota: '让路切号',
      error: '执行异常'
    },
    reasonLabels: {
      gemini_safety_filter: 'Gemini 安全围栏误报',
      claude_content_filter: 'Claude 内容安全误报',
      provider_content_filter: '模型安全过滤拦截',
      zh_safety_guardrail: '中文安全策略误报',
      custom_filter_pattern: '自定义误报规则',
      executor_or_model_error: '执行器 / 模型路由异常',
      runtime_warning_banner: '运行时异常警告',
      runtime_error_frame: '运行时异常横幅',
      generic_retry_prompt: '服务端 / 网络临时故障',
      provider_response_failed: '模型响应异常中止',
      http_5xx_or_overloaded: 'API 5xx / 服务端过载',
      network_stream_disconnect: '网络 / 流式断流',
      transient_rate_limit: '瞬时限流 (429)',
      custom_api_pattern: '自定义 API 异常',
      turn_failure: '本轮执行失败',
      turn_interruption: '本轮意外中断',
      quota_exhausted: '账号配额耗尽',
      manual_handoff: '手动换模型接力'
    } as Record<string, string>
  },
  en: {
    appTitle: 'Auto-Recover',
    active: 'Active',
    paused: 'Paused',
    langSwitchLabel: '中文',
    refreshLabel: 'Refresh',
    refreshTooltip: 'Sync latest session and recovery state',
    masterSwitchLabel: 'On',
    policyCompact: (filterMax: number, apiMax: number, mode: EscalateMode, chain: string) => {
      const step2 =
        mode === 'fresh-then-fallback'
          ? 'Fresh 1x'
          : mode === 'fallback-only'
            ? 'Fallback'
            : 'Notify only'
      const tail = mode === 'notify-only' ? step2 : `${step2} → ${chain || 'No chain'}`
      return `Policy: Filter ${filterMax}x / API ${apiMax}x → ${tail}`
    },
    incidentsHeader: (n: number) => `Incidents (${n})`,
    clearAllBtn: 'Clear all',
    resetTrippedBtn: (n: number) => `Reset tripped (${n})`,
    errorLine: (count: number, reason: string) => `${count} error${count === 1 ? '' : 's'} · ${reason}`,
    intervenedYes: 'Recover intervened',
    intervenedNo: 'Not intervened',
    outcomeBadge: (outcome: RecoveryOutcome | undefined, target?: string) => {
      switch (outcome) {
        case 'recovering':
          return { label: 'Recovering', tone: 'warning' as const }
        case 'recovered':
          return { label: 'Recovered', tone: 'success' as const }
        case 'fresh_restarted':
          return { label: 'Fresh Restarted', tone: 'accent' as const }
        case 'handed_off':
          return { label: target ? `→ ${target}` : 'Handed Off', tone: 'accent' as const }
        case 'tripped':
          return { label: 'Failed · Tripped', tone: 'danger' as const }
        case 'yielded_quota':
          return { label: 'Quota Yielded', tone: 'neutral' as const }
        case 'ignored':
          return { label: 'Skipped', tone: 'neutral' as const }
        default:
          return { label: 'Error', tone: 'warning' as const }
      }
    },
    outcomeDetail: (
      s: SessionTrackView,
      maxFilter: number,
      maxApi: number
    ): string => {
      const prefix = s.intervened ? 'Recover intervened' : 'Not intervened'
      switch (s.recoveryOutcome) {
        case 'recovering':
          return `${prefix} · Retrying (Filter ${s.filterRetries}/${maxFilter} · API ${s.apiRetries}/${maxApi})`
        case 'recovered':
          return `${prefix} · Auto-recovered`
        case 'fresh_restarted':
          return `${prefix} · Restarted with clean context`
        case 'handed_off':
          return `${prefix} · Handed off to ${s.handoffTargetLabel || 'fallback model'}`
        case 'tripped':
          return `${prefix} · Recovery failed (breaker tripped)`
        case 'yielded_quota':
          return `${prefix} · Quota hit, yielded to Account Failover`
        case 'ignored':
          return `${prefix} · Session muted or closed`
        default:
          return `${prefix} · Pending`
      }
    },
    btnMute: 'Ignore',
    btnUnmute: 'Watch',
    btnHandoff: 'Switch',
    btnDismiss: 'Dismiss',
    historyTitle: (n: number) => `Event log (${n})`,
    historyListLabel: 'Recovery event log',
    emptyTitle: 'No failed sessions',
    emptyDesc: 'Healthy sessions are hidden. Failed sessions and recovery outcomes appear here automatically.',
    loading: 'Loading…',
    bannerCleared: 'Incident record cleared.',
    bannerClearedAll: 'Cleared all incident records and circuit breakers.',
    actionLabels: {
      retried_in_place: 'Retried',
      fresh_restarted: 'Fresh Restart',
      handed_off: 'Model Handoff',
      tripped: 'Breaker Tripped',
      yielded_quota: 'Quota Yielded',
      error: 'Error'
    },
    reasonLabels: {
      gemini_safety_filter: 'Gemini safety filter',
      claude_content_filter: 'Claude safety filter',
      provider_content_filter: 'Provider content filter',
      zh_safety_guardrail: 'Safety policy filter',
      custom_filter_pattern: 'Custom filter rule',
      executor_or_model_error: 'Executor / model error',
      runtime_warning_banner: 'Runtime warning banner',
      runtime_error_frame: 'Runtime error banner',
      generic_retry_prompt: 'Transient server/network error',
      provider_response_failed: 'Provider response failed',
      http_5xx_or_overloaded: 'API 5xx / overloaded',
      network_stream_disconnect: 'Network / stream drop',
      transient_rate_limit: 'Rate limit (429)',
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
    claude: 'Claude',
    codex: 'Codex',
    grok: 'Grok',
    opencode: 'OpenCode',
    cursor: 'Cursor',
    devin: 'Devin',
    'qwen-code': 'Qwen',
    zcode: 'ZCode'
  }
  return map[agent.toLowerCase()] ?? agent
}

export function formatReason(reason: string | undefined, lang: ResolvedLang): string {
  if (!reason) return lang === 'zh' ? '未知异常' : 'Unknown error'
  return t(lang).reasonLabels[reason] ?? reason
}
