// Native Orca TSX components sidebar panel for Agent Auto-Recover.
// Zero build step: Orca transpiles this module directly.

import {
  atom,
  Badge,
  Button,
  Card,
  Collapsible,
  EmptyState,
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
import type {
  AutoRecoverSnapshot,
  RecoveryEventRecord,
  SessionHealthStatus,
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

async function resetSession(sessionKey: string): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetSession', { sessionKey })
    set(snapshotAtom, snap)
    set(bannerAtom, 'Session recovery state reset.')
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function resetAll(): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('recover.resetAll', {})
    set(snapshotAtom, snap)
    set(bannerAtom, 'All circuit breakers cleared.')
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

function statusBadge(
  status: SessionHealthStatus
): { label: string; tone: 'success' | 'warning' | 'danger' | 'accent' | 'neutral' } {
  switch (status) {
    case 'retrying':
      return { label: 'Retrying', tone: 'warning' }
    case 'fresh_restarted':
      return { label: 'Fresh Restart', tone: 'accent' }
    case 'handed_off':
      return { label: 'Handed Off', tone: 'accent' }
    case 'tripped':
      return { label: 'Tripped', tone: 'danger' }
    case 'muted':
      return { label: 'Muted', tone: 'neutral' }
    default:
      return { label: 'Healthy', tone: 'success' }
  }
}

function SessionCard(props: {
  session: SessionTrackView
  maxFilterRetries: number
  maxApiRetries: number
  busy: boolean
}) {
  const { session, maxFilterRetries, maxApiRetries, busy } = props
  const badge = statusBadge(session.status)
  const retrySummary = `Filter ${session.filterRetries}/${maxFilterRetries} · API ${session.apiRetries}/${maxApiRetries}${
    session.freshRestartUsed ? ' · Fresh used' : ''
  }`

  return (
    <Card title={session.title}>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <Badge tone="neutral">{session.agent}</Badge>
          </Row>
          {session.lastActionAt ? (
            <Text size="xs" muted>
              <RelativeTime at={session.lastActionAt} />
            </Text>
          ) : null}
        </Row>

        <Text size="xs" muted>
          {session.workspaceName ? `${session.workspaceName} · ` : ''}
          {retrySummary}
        </Text>

        {session.lastReason ? (
          <Text size="xs" tone={session.status === 'tripped' ? 'danger' : 'warning'}>
            Last trigger: {session.lastReason}
          </Text>
        ) : null}

        <Row gap="xs" justify="end">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onPress={() => toggleMute(session.key, !session.muted)}
          >
            {session.muted ? 'Unmute' : 'Mute'}
          </Button>
          {session.status !== 'healthy' ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => resetSession(session.key)}
            >
              Reset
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
              Handoff
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

function HistorySection(props: { history: RecoveryEventRecord[] }) {
  const { history } = props
  if (history.length === 0) return null
  return (
    <Collapsible title={`Recent recovery events (${history.length})`} defaultOpen={false}>
      <List label="Recent recovery events">
        {history.slice(0, 12).map((item, idx) => (
          <ListItem
            key={`${item.at}-${idx}`}
            title={`${item.title} (${item.action})`}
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

  if (!snap) {
    if (banner) {
      return (
        <Stack gap="md">
          <Heading level={2}>Agent Auto-Recover</Heading>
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
        <Spinner label="Loading Auto-Recover state..." />
      </Stack>
    )
  }

  const trippedCount = snap.sessions.filter((s) => s.status === 'tripped').length
  const chainText = snap.fallbackChain.map((t) => t.label).join(' -> ')
  const modeLabel =
    snap.escalateMode === 'fresh-then-fallback'
      ? 'Fresh 1x -> Fallback'
      : snap.escalateMode === 'fallback-only'
        ? 'Direct Fallback'
        : 'Notify Only'

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Agent Auto-Recover</Heading>
          <Badge tone={snap.enabled ? 'success' : 'neutral'}>
            {snap.enabled ? 'Active' : 'Paused'}
          </Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh sessions"
          tooltip="Sync live Orca sessions"
          size="sm"
          variant="ghost"
          disabled={busy}
          onPress={() => refreshSnapshot(true)}
        />
      </Row>

      <Row justify="between" align="center">
        <Switch
          label="Auto-recover stalled sessions"
          checked={snap.enabled}
          disabled={busy}
          onChange={setEnabled}
        />
        {trippedCount > 0 ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={resetAll}>
            Reset ({trippedCount})
          </Button>
        ) : null}
      </Row>

      <Card title="Escalation Policy">
        <Stack gap="xs">
          <Row gap="xs" align="center">
            <Badge tone="accent">{modeLabel}</Badge>
            <Text size="xs" muted>
              Filter {snap.maxFilterRetries}x · API {snap.maxApiRetries}x
            </Text>
          </Row>
          <Text size="xs">{chainText || 'No fallback chain configured'}</Text>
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
        <EmptyState
          icon="zap"
          title="No tracked sessions yet"
          description="Agent Auto-Recover watches agent.status.changed automatically. Click Refresh to import active sessions, or wait for any session to emit a status event."
        />
      ) : (
        <Stack gap="sm">
          {snap.sessions.slice(0, 12).map((session) => (
            <SessionCard
              key={session.key}
              session={session}
              maxFilterRetries={snap.maxFilterRetries}
              maxApiRetries={snap.maxApiRetries}
              busy={busy}
            />
          ))}
        </Stack>
      )}

      <Separator />

      <HistorySection history={snap.history} />

      <Text muted size="xs">
        Yields 5h/7d quota errors to Account Failover by default. Retries safety-filter false positives with escalating neutral engineering prompts, restarts once cleanly, then hands off down your fallback chain.
      </Text>
    </Stack>
  )
}
