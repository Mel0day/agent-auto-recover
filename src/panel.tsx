// Native Orca TSX components sidebar panel for Agent Auto-Recover.
// Supports bilingual UI (Simplified Chinese & English) with auto-detection from
// Orca's locale (`env.locale`) and one-click language switching in the header.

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
  Separator,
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
  formatStatusBadge,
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

async function resetSession(sessionKey: string, lang: ResolvedLang): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetSession', { sessionKey })
    set(snapshotAtom, snap)
    set(bannerAtom, t(lang).bannerResetSession)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function resetAll(lang: ResolvedLang): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetAll', {})
    set(snapshotAtom, snap)
    set(bannerAtom, t(lang).bannerResetAll)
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

function SessionCard(props: {
  session: SessionTrackView
  maxFilterRetries: number
  maxApiRetries: number
  busy: boolean
  lang: ResolvedLang
}) {
  const { session, maxFilterRetries, maxApiRetries, busy, lang } = props
  const copy = t(lang)
  const badge = formatStatusBadge(session.status, lang)
  const agentName = formatAgentDisplay(session.agent)
  const retryText = copy.retryStats(
    session.filterRetries,
    maxFilterRetries,
    session.apiRetries,
    maxApiRetries,
    session.freshRestartUsed
  )

  return (
    <Card title={session.title}>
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

        {session.workspaceName ? (
          <Text size="xs" muted>
            {session.workspaceName} · {retryText}
          </Text>
        ) : (
          <Text size="xs" muted>
            {retryText}
          </Text>
        )}

        {session.lastReason ? (
          <Text size="xs" tone={session.status === 'tripped' ? 'danger' : 'warning'}>
            {copy.lastTriggerPrefix}
            {formatReason(session.lastReason, lang)}
          </Text>
        ) : session.lastSnippet ? (
          <Text size="xs" muted>
            {session.lastSnippet}
          </Text>
        ) : null}

        <Row gap="xs" justify="end">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onPress={() => toggleMute(session.key, !session.muted)}
          >
            {session.muted ? copy.btnUnmute : copy.btnMute}
          </Button>
          {session.status !== 'healthy' && session.status !== 'muted' ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => resetSession(session.key, lang)}
            >
              {copy.btnReset}
            </Button>
          ) : null}
          {session.workspaceId ? (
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
        <Stack gap="md">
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
      <Stack gap="md" align="center">
        <Spinner label={copy.loading} />
      </Stack>
    )
  }

  const nextLang: LanguagePref = lang === 'zh' ? 'en' : 'zh'
  const trippedCount = snap.sessions.filter((s) => s.status === 'tripped').length
  const chainText = snap.fallbackChain.map((item) => item.label).join(' → ')

  const attentionSessions = snap.sessions.filter(
    (s) =>
      s.status === 'tripped' ||
      s.status === 'retrying' ||
      s.status === 'fresh_restarted' ||
      s.status === 'handed_off'
  )
  const quietSessions = snap.sessions.filter(
    (s) => s.status === 'healthy' || s.status === 'muted'
  )

  return (
    <Stack gap="md">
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
        </Row>
      </Row>

      <Text size="xs" muted>
        {copy.subtitle}
      </Text>

      <Row justify="between" align="center">
        <Switch
          label={copy.masterSwitch}
          checked={snap.enabled}
          disabled={busy}
          onChange={setEnabled}
        />
        {trippedCount > 0 ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => resetAll(lang)}>
            {copy.resetAllBtn(trippedCount)}
          </Button>
        ) : null}
      </Row>

      <Card title={copy.policyCardTitle}>
        <Stack gap="xs">
          <Text size="xs">{copy.policyStep1(snap.maxFilterRetries, snap.maxApiRetries)}</Text>
          <Text size="xs">{copy.policyStep2(snap.escalateMode)}</Text>
          <Text size="xs" muted>
            {copy.policyStep3(chainText)}
          </Text>
        </Stack>
      </Card>

      {banner ? (
        <Card>
          <Text size="xs" tone={snap.error ? 'danger' : 'accent'}>
            {banner}
          </Text>
        </Card>
      ) : null}

      {snap.sessions.length === 0 ? (
        <EmptyState icon="zap" title={copy.emptyTitle} description={copy.emptyDesc} />
      ) : (
        <Stack gap="sm">
          {attentionSessions.length > 0 ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                {copy.attentionSectionTitle(attentionSessions.length)}
              </Text>
              {attentionSessions.map((session) => (
                <SessionCard
                  key={session.key}
                  session={session}
                  maxFilterRetries={snap.maxFilterRetries}
                  maxApiRetries={snap.maxApiRetries}
                  busy={busy}
                  lang={lang}
                />
              ))}
            </Stack>
          ) : null}

          {quietSessions.length > 0 ? (
            <Collapsible
              title={copy.watchingSectionTitle(quietSessions.length)}
              defaultOpen={attentionSessions.length === 0}
            >
              <Stack gap="xs">
                {quietSessions.slice(0, 6).map((session) => (
                  <SessionCard
                    key={session.key}
                    session={session}
                    maxFilterRetries={snap.maxFilterRetries}
                    maxApiRetries={snap.maxApiRetries}
                    busy={busy}
                    lang={lang}
                  />
                ))}
              </Stack>
            </Collapsible>
          ) : null}
        </Stack>
      )}

      <Separator />

      <HistorySection history={snap.history} lang={lang} />

      <Text muted size="xs">
        {copy.footerNote}
      </Text>
    </Stack>
  )
}
