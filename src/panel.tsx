// Compact incident-only sidebar panel for Agent Auto-Recover.
// Hides healthy sessions completely and focuses on 4 essentials per incident:
// 1) Which session errored, 2) How many times, 3) Whether Recover intervened, 4) Outcome.

import {
  atom,
  Badge,
  Button,
  Card,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import {
  formatAgentDisplay,
  formatReason,
  resolveLang,
  t,
  type ResolvedLang
} from './i18n'
import type {
  AutoRecoverSnapshot,
  LanguagePref,
  RecoveryEventRecord,
  SessionTrackView
} from './protocol'

const snapshotAtom = atom<AutoRecoverSnapshot | null>(null)
const busyAtom = atom<boolean>(false)
const bannerAtom = atom<string | null>(null)

async function refreshSnapshot(refresh = false): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.snapshot', { refresh })
    set(snapshotAtom, snap)
    set(bannerAtom, snap.error ?? null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function setEnabled(enabled: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.setEnabled', { enabled })
    set(snapshotAtom, snap)
    set(bannerAtom, null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function switchLanguage(next: LanguagePref): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.setLanguage', { language: next })
    set(snapshotAtom, snap)
    set(bannerAtom, null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function toggleMute(sessionKey: string, muted: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.toggleMute', { sessionKey, muted })
    set(snapshotAtom, snap)
    set(bannerAtom, null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function triggerHandoff(sessionKey: string, mode: 'fresh' | 'fallback'): Promise<void> {
  set(busyAtom, true)
  try {
    const res = await plugin.request('recover.manualHandoff', { sessionKey, mode })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, res.message)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function dismissSession(sessionKey: string, lang: ResolvedLang): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetSession', { sessionKey })
    set(snapshotAtom, snap)
    set(bannerAtom, t(lang).bannerCleared)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function clearAll(lang: ResolvedLang): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetAll', {})
    set(snapshotAtom, snap)
    set(bannerAtom, t(lang).bannerClearedAll)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('recover.updated', (snap) => {
      set(snapshotAtom, snap)
    })
  )
  void refreshSnapshot(false)
}

function isIncidentSession(s: SessionTrackView): boolean {
  return (
    s.errorCount > 0 ||
    Boolean(s.recoveryOutcome) ||
    Boolean(s.lastReason) ||
    s.status === 'retrying' ||
    s.status === 'fresh_restarted' ||
    s.status === 'handed_off' ||
    s.status === 'tripped'
  )
}

function IncidentCard(props: {
  session: SessionTrackView
  maxFilterRetries: number
  maxApiRetries: number
  busy: boolean
  lang: ResolvedLang
}) {
  const { session, maxFilterRetries, maxApiRetries, busy, lang } = props
  const copy = t(lang)
  const badge = copy.outcomeBadge(session.recoveryOutcome, session.handoffTargetLabel)
  const agentName = formatAgentDisplay(session.agent)
  const cardTitle = session.workspaceName
    ? `${session.title} · ${session.workspaceName}`
    : session.title
  const errorCount = Math.max(1, session.errorCount || 0)
  const isActiveProblem =
    session.recoveryOutcome === 'recovering' || session.recoveryOutcome === 'tripped'

  return (
    <Card title={cardTitle}>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <Badge tone="neutral">{agentName}</Badge>
          </Row>
          {session.lastActionAt ? (
            <Text size="xs" muted>
              <RelativeTime at={session.lastActionAt} />
            </Text>
          ) : null}
        </Row>

        <Text size="xs" tone={session.recoveryOutcome === 'tripped' ? 'danger' : 'warning'}>
          {copy.errorLine(errorCount, formatReason(session.lastReason, lang))}
        </Text>

        <Text size="xs" muted>
          {copy.outcomeDetail(session, maxFilterRetries, maxApiRetries)}
        </Text>

        <Row gap="xs" justify="end">
          {isActiveProblem || session.muted ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => toggleMute(session.key, !session.muted)}
            >
              {session.muted ? copy.btnUnmute : copy.btnMute}
            </Button>
          ) : null}
          {isActiveProblem && session.workspaceId ? (
            <Button
              size="xs"
              variant="outline"
              icon="next"
              disabled={busy}
              onPress={() => triggerHandoff(session.key, 'fallback')}
            >
              {copy.btnHandoff}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onPress={() => dismissSession(session.key, lang)}
          >
            {copy.btnDismiss}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function HistorySection(props: { history: RecoveryEventRecord[]; lang: ResolvedLang }) {
  const { history, lang } = props
  if (history.length === 0) return null
  const copy = t(lang)
  return (
    <Collapsible title={copy.historyTitle(history.length)} defaultOpen={false}>
      <List label={copy.historyListLabel}>
        {history.slice(0, 12).map((item, idx) => (
          <ListItem
            key={`${item.at}-${idx}`}
            title={`${item.title} · ${copy.actionLabels[item.action]}`}
            description={item.detail}
            icon={
              item.action === 'tripped' || item.action === 'error'
                ? 'warning'
                : item.action === 'handed_off'
                  ? 'next'
                  : 'refresh'
            }
          >
            <Text size="xs" muted>
              <RelativeTime at={item.at} />
            </Text>
          </ListItem>
        ))}
      </List>
    </Collapsible>
  )
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const busy = read(busyAtom)
  const banner = read(bannerAtom)
  const hostLocale = env.locale
  const lang = resolveLang(snap?.language ?? 'auto', hostLocale)
  const copy = t(lang)

  if (!snap) {
    if (banner) {
      return (
        <Stack gap="sm">
          <Heading level={2}>{copy.appTitle}</Heading>
          <Card>
            <Text size="xs" tone="danger">
              {banner}
            </Text>
          </Card>
        </Stack>
      )
    }
    return (
      <Stack gap="sm" align="center">
        <Spinner label={copy.loading} />
      </Stack>
    )
  }

  const nextLang: LanguagePref = lang === 'zh' ? 'en' : 'zh'
  const shortChain = snap.fallbackChain
    .map((item) => item.label.split(' ')[0] || formatAgentDisplay(item.agent))
    .join('→')
  const incidents = snap.sessions.filter(isIncidentSession)
  const trippedCount = incidents.filter((s) => s.recoveryOutcome === 'tripped').length

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>{copy.appTitle}</Heading>
          <Badge tone={snap.enabled ? 'success' : 'neutral'}>
            {snap.enabled ? copy.active : copy.paused}
          </Badge>
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onPress={() => switchLanguage(nextLang)}
          >
            {copy.langSwitchLabel}
          </Button>
          <IconButton
            icon="refresh"
            label={copy.refreshLabel}
            tooltip={copy.refreshTooltip}
            size="sm"
            variant="ghost"
            disabled={busy}
            onPress={() => refreshSnapshot(true)}
          />
          <Switch
            label={copy.masterSwitchLabel}
            checked={snap.enabled}
            disabled={busy}
            onChange={setEnabled}
          />
        </Row>
      </Row>

      <Row justify="between" align="center">
        <Text size="xs" muted>
          {copy.policyCompact(
            snap.maxFilterRetries,
            snap.maxApiRetries,
            snap.escalateMode,
            shortChain
          )}
        </Text>
        {trippedCount > 0 ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => clearAll(lang)}>
            {copy.resetTrippedBtn(trippedCount)}
          </Button>
        ) : incidents.length > 0 ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => clearAll(lang)}>
            {copy.clearAllBtn}
          </Button>
        ) : null}
      </Row>

      {banner ? (
        <Text size="xs" tone={snap.error ? 'danger' : 'accent'}>
          {banner}
        </Text>
      ) : null}

      {incidents.length === 0 ? (
        <EmptyState icon="zap" title={copy.emptyTitle} description={copy.emptyDesc} />
      ) : (
        <Stack gap="xs">
          <Text size="xs" muted>
            {copy.incidentsHeader(incidents.length)}
          </Text>
          {incidents.map((session) => (
            <IncidentCard
              key={session.key}
              session={session}
              maxFilterRetries={snap.maxFilterRetries}
              maxApiRetries={snap.maxApiRetries}
              busy={busy}
              lang={lang}
            />
          ))}
        </Stack>
      )}

      <HistorySection history={snap.history} lang={lang} />
    </Stack>
  )
}
