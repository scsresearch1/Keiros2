import { useEffect, useMemo, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import type { PageId } from '../app/nav'
import {
  openSessionInNewTab,
  resolveSession,
  sessionsFromNavigation,
  typicalDwell,
  type ResolvedSession,
} from '../data/accessSessions'
import type { DwellMetric, Tour } from '../data/erpData'
import { useErpData } from '../data/ErpDataProvider'
import { useLocationClock } from '../time/LocationClockProvider'
import { ComplexSearch } from './ComplexSearch'
import {
  ActionBar,
  Badge,
  DataTable,
  EmptyHint,
  Field,
  FormGrid,
  KpiRow,
  MiniBars,
  PageHeader,
  Panel,
  SplitView,
  Toolbar,
} from '../ui/primitives'
import './pages.css'

type PageProps = { onNavigate?: (page: PageId) => void }
type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral'
type Period = 'Today' | '7 days' | '30 days' | 'Sep 1-4'

const PREVIEW_ROUTE_KEY = 'keiros.previewRouteId'
const PERIODS: Period[] = ['Today', '7 days', '30 days', 'Sep 1-4']

function completionTone(value: number): Tone {
  if (value >= 90) return 'ok'
  if (value >= 75) return 'warn'
  return 'danger'
}

function HelpNote({ title, children }: { title: string; children: ReactNode }) {
  return (
    <aside className="k-help-note" aria-label={`${title} help`}>
      <strong>{title}</strong>
      <div>{children}</div>
    </aside>
  )
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  options: string[]
}) {
  return (
    <label className="k-compact-field">
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </label>
  )
}

function flash(setNotice: (v: string) => void, msg: string) {
  setNotice(msg)
  window.setTimeout(() => setNotice(''), 2600)
}

/** Excel-safe CSV: UTF-8 BOM + CRLF + RFC4180 quoting */
function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number>>) {
  const escape = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`
  const lines = [headers, ...rows].map((row) => row.map(escape).join(','))
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[^\w.-]+/g, '_').toLowerCase()
  link.click()
  URL.revokeObjectURL(url)
}

function periodScale(period: string) {
  switch (period) {
    case 'Today':
    case '24 hours':
      return 0.12
    case '7 days':
      return 0.55
    case '30 days':
      return 1.35
    default:
      return 1
  }
}

function safeRate(completions: number, starts: number) {
  if (!starts) return 0
  return Math.round((completions / starts) * 100)
}

function nextId(prefix: string, items: { id: string }[]) {
  const nums = items.map((i) => Number(i.id.replace(/\D/g, ''))).filter((n) => !Number.isNaN(n))
  return `${prefix}-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, '0')}`
}

function setPreviewRoute(routeId: string) {
  try {
    sessionStorage.setItem(PREVIEW_ROUTE_KEY, routeId)
  } catch {
    /* ignore */
  }
}

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

function formatMinutes(min: number) {
  const totalSec = Math.max(0, Math.round(min * 60))
  if (totalSec < 60) return `${totalSec} sec`
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  if (!hours) return `${minutes} min`
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`
}

function formatClock(min: number) {
  const totalSec = Math.max(0, Math.round(min * 60))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function formatMinNumber(min: number) {
  return (Math.round(min * 10) / 10).toFixed(1)
}

/* ─── Live Sessions ─── */
function stampNow() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19)
}

function parsePathStamp(value: string | null | undefined) {
  if (!value) return NaN
  const trimmed = String(value).trim()
  if (!trimmed) return NaN
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)) {
    const withSec = trimmed.length === 16 ? `${trimmed}:00` : trimmed
    return Date.parse(`${withSec.replace(' ', 'T')}Z`)
  }
  return Date.parse(trimmed)
}

export function JourneyTrackingPage(_props: PageProps) {
  const { data, refresh, upsert } = useErpData()
  const { formatDateTime } = useLocationClock()
  const now = useNow()
  const [propertyId, setPropertyId] = useState('all')
  const [channel, setChannel] = useState<'All' | 'App' | 'API'>('All')
  const [status, setStatus] = useState<'All' | 'Live' | 'Completed'>('All')
  const [notice, setNotice] = useState('')
  const [endingId, setEndingId] = useState<string | null>(null)

  const blueprints = useMemo(
    () => sessionsFromNavigation(data.navigationSessions),
    [data.navigationSessions],
  )

  const propertyOptions = useMemo(() => {
    const seen = new Map<string, { id: string; label: string; hint: string }>()
    for (const row of data.navigationSessions) {
      const id = row.complexId || row.buildingId
      const label = row.complexName || row.buildingName
      if (id && label && !seen.has(id)) seen.set(id, { id, label, hint: row.buildingName || '' })
    }
    for (const site of data.siteProperties) {
      if (!seen.has(site.id)) seen.set(site.id, { id: site.id, label: site.name, hint: site.city })
    }
    return [
      { id: 'all', label: 'All properties', hint: 'Every site' },
      ...[...seen.values()].sort((a, b) => a.label.localeCompare(b.label)),
    ]
  }, [data.navigationSessions, data.siteProperties])

  const shown = useMemo(() => {
    return blueprints
      .map((session) => resolveSession(session, now))
      .filter((session) => propertyId === 'all' || session.propertyId === propertyId)
      .filter((session) => channel === 'All' || session.channel === channel)
      .filter((session) => status === 'All' || session.status === status)
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'Live' ? -1 : 1
        return b.startedAtMs - a.startedAtMs
      })
  }, [blueprints, now, propertyId, channel, status])

  const live = shown.filter((session) => session.status === 'Live')
  const completed = shown.filter((session) => session.status === 'Completed')
  const appCount = shown.filter((session) => session.channel === 'App').length
  const apiCount = shown.filter((session) => session.channel === 'API').length
  const avg = shown.length ? shown.reduce((sum, session) => sum + session.durationMin, 0) / shown.length : 0
  const longest = live.slice().sort((a, b) => b.durationMin - a.durationMin)[0] ?? null
  const propertyLabel = propertyOptions.find((option) => option.id === propertyId)?.label ?? 'All properties'

  function openPath(session: ResolvedSession) {
    openSessionInNewTab(session.id)
  }

  async function endVisit(session: ResolvedSession, event: MouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    if (session.status !== 'Live' || endingId) return
    const row = data.navigationSessions.find((item) => item.id === session.id)
    if (!row) {
      flash(setNotice, 'This visit is not in Firebase.')
      return
    }
    setEndingId(session.id)
    try {
      const endedAt = stampNow()
      const pathPoints = Array.isArray(row.pathPoints) ? row.pathPoints : []
      const lastIndex = Math.max(0, pathPoints.length - 1)
      await upsert('navigationSessions', {
        ...row,
        status: 'Completed',
        endedAt,
        completeEvent: 'erp-admin',
        ...(pathPoints.length
          ? {
              pathPoints: pathPoints.map((point) =>
                point.reachedAt ? point : { ...point, reachedAt: endedAt },
              ),
              reachedIndex: lastIndex,
            }
          : {}),
      })
      flash(setNotice, `Ended ${session.operatorName} at ${session.propertyName}.`)
    } catch {
      flash(setNotice, 'Could not end this visit.')
    } finally {
      setEndingId(null)
    }
  }

  function exportReport() {
    downloadCsv(
      'live-sessions.csv',
      [
        'Start',
        'End',
        'Property',
        'Operator / Customer',
        'Access',
        'Duration',
        'Status',
        'Duration (min)',
        'Route',
      ],
      shown.map((session) => [
        formatDateTime(new Date(session.startedAtMs)),
        session.endedAtMs ? formatDateTime(new Date(session.endedAtMs)) : 'In progress',
        session.propertyName,
        session.operatorName,
        session.channel,
        session.status === 'Live' ? formatClock(session.durationMin) : formatMinutes(session.durationMin),
        session.status,
        formatMinNumber(session.durationMin),
        session.routeName,
      ]),
    )
    flash(setNotice, `Exported ${shown.length} sessions.`)
  }

  return (
    <>
      <PageHeader
        title="Live Sessions"
        subtitle="Each App or API visit written to Firebase, with start, end, and time on site."
        actions={
          <ActionBar>
            <button
              type="button"
              className="k-btn k-btn--ghost"
              onClick={() => {
                void refresh().then(() => flash(setNotice, 'Session list updated.'))
              }}
            >
              Refresh
            </button>
            <button type="button" className="k-btn k-btn--ghost" onClick={exportReport} disabled={!shown.length}>
              Export CSV
            </button>
          </ActionBar>
        }
      />
      <HelpNote title="Session log">
        One row is one real visit from API_DEMO or the tour app. App rows are the tour app. API rows are
        integrations. Use End to close a live visit. Select a row for start, end, and destination.
      </HelpNote>
      <KpiRow
        items={[
          { label: 'Live now', value: live.length, tone: live.length ? 'ok' : 'neutral', hint: 'Still on site' },
          { label: 'Completed', value: completed.length, hint: 'Finished visits' },
          { label: 'Average time', value: `${formatMinNumber(avg)} min`, hint: propertyLabel },
          { label: 'App', value: appCount, tone: 'info', hint: 'Tour app' },
          { label: 'API', value: apiCount, hint: 'Integrations' },
        ]}
      />
      <p className="k-session-summary">
        {shown.length
          ? `${live.length} ${live.length === 1 ? 'visit is' : 'visits are'} still in progress and ${completed.length} ${completed.length === 1 ? 'has' : 'have'} finished. Average time on site is ${formatMinNumber(avg)} min.`
          : 'No visits match these filters.'}
        {longest ? ` Longest live visit: ${longest.operatorName} at ${longest.propertyName} (${formatClock(longest.durationMin)}).` : ''}
      </p>
      {notice ? <p className="k-inline-notice">{notice}</p> : null}
      <Toolbar>
        <ComplexSearch
          label="Property"
          placeholder="Search property"
          emptyText="No properties match"
          value={propertyId === 'all' ? 'all' : propertyId}
          options={propertyOptions}
          onChange={(id) => setPropertyId(id || 'all')}
        />
        <Select label="Access" value={channel} onChange={(value) => setChannel(value as 'All' | 'App' | 'API')} options={['All', 'App', 'API']} />
        <Select
          label="Status"
          value={status}
          onChange={(value) => setStatus(value as 'All' | 'Live' | 'Completed')}
          options={['All', 'Live', 'Completed']}
        />
        <span className="k-toolbar__meta">{shown.length} visits</span>
      </Toolbar>

      <div className="k-page-grid k-page-grid--wide">
        <Panel title="Live visits">
          {live.length ? (
            <div className="k-stat-stack">
              {live.slice(0, 5).map((session) => (
                <div key={session.id}>
                  <span>
                    {session.operatorName}
                    <br />
                    {session.propertyName}
                  </span>
                  <strong>{formatClock(session.durationMin)}</strong>
                </div>
              ))}
            </div>
          ) : (
            <EmptyHint text="No live visits in this view." />
          )}
        </Panel>
        <Panel title="Access mix">
          <div className="k-stat-stack">
            <div>
              <span>App average</span>
              <strong>
                {appCount
                  ? `${formatMinNumber(
                      shown.filter((session) => session.channel === 'App').reduce((sum, session) => sum + session.durationMin, 0) /
                        appCount,
                    )} min`
                  : '—'}
              </strong>
            </div>
            <div>
              <span>API average</span>
              <strong>
                {apiCount
                  ? `${formatMinNumber(
                      shown.filter((session) => session.channel === 'API').reduce((sum, session) => sum + session.durationMin, 0) /
                        apiCount,
                    )} min`
                  : '—'}
              </strong>
            </div>
            <div>
              <span>Properties</span>
              <strong>{new Set(shown.map((session) => session.propertyId)).size}</strong>
            </div>
          </div>
        </Panel>
      </div>

      <Panel title="Session log">
        {shown.length === 0 ? (
          <EmptyHint text="No visits match these filters." />
        ) : (
          <DataTable
            columns={[
              'Start',
              'End',
              'Property',
              'Operator / Customer',
              'Access',
              'Duration',
              'Status',
              'Duration (min)',
              'Action',
            ]}
            rowClassNames={shown.map((session) => (session.status === 'Live' ? 'k-row-live' : ''))}
            onRowClick={(index) => {
              const session = shown[index]
              if (session) openPath(session)
            }}
            rows={shown.map((session) => [
              <span key={`${session.id}-s`} className="k-nowrap">
                {formatDateTime(new Date(session.startedAtMs))}
              </span>,
              <span key={`${session.id}-e`} className="k-nowrap">
                {session.endedAtMs ? formatDateTime(new Date(session.endedAtMs)) : 'In progress'}
              </span>,
              session.propertyName,
              session.operatorName,
              <Badge key={`${session.id}-c`} tone={session.channel === 'App' ? 'info' : 'neutral'}>
                {session.channel}
              </Badge>,
              session.status === 'Live' ? formatClock(session.durationMin) : formatMinutes(session.durationMin),
              <Badge key={`${session.id}-st`} tone={session.status === 'Live' ? 'ok' : 'neutral'}>
                {session.status}
              </Badge>,
              formatMinNumber(session.durationMin),
              session.status === 'Live' ? (
                <button
                  key={`${session.id}-end`}
                  type="button"
                  className="k-btn k-btn--ghost k-btn--sm"
                  disabled={endingId === session.id}
                  onClick={(event) => {
                    void endVisit(session, event)
                  }}
                >
                  {endingId === session.id ? 'Ending…' : 'End'}
                </button>
              ) : (
                <span key={`${session.id}-end`} className="k-muted">
                  —
                </span>
              ),
            ])}
          />
        )}
      </Panel>
    </>
  )
}

export function SessionPathPage({ sessionId, onNavigate }: PageProps & { sessionId: string }) {
  const { data, error, loading, refresh, source } = useErpData()
  const { formatDateTime } = useLocationClock()
  const now = useNow()

  const session = useMemo(() => {
    const match = sessionsFromNavigation(data.navigationSessions).find((item) => item.id === sessionId)
    return match ? resolveSession(match, now) : null
  }, [data.navigationSessions, sessionId, now])

  useEffect(() => {
    if (session?.status !== 'Live') return
    const id = window.setInterval(() => {
      void refresh()
    }, 5000)
    return () => window.clearInterval(id)
  }, [session?.status, refresh])

  const dwellRows = data.dwellMetrics.filter((metric) => metric.propertyId === session?.propertyId)
  const tenants = data.tenantActivity.filter((item) => item.propertyId === session?.propertyId)
  const tour = data.tours.find((item) => item.id === session?.tourId) ?? null
  const latestStop = session ? session.stops[Math.max(0, session.reachedCount - 1)] : null

  if (!session) {
    const blocked = Boolean(error) || source === 'seed'
    return (
      <>
        <PageHeader
          title="Session path"
          subtitle={
            blocked
              ? 'Firestore did not load this visit. Refresh after you are signed in.'
              : 'This visit is not in the current session log.'
          }
        />
        <EmptyHint
          text={
            blocked
              ? 'Sign in again or refresh Live Sessions, then open the row once more.'
              : 'The session id does not match a visit.'
          }
        />
        <ActionBar>
          <button
            type="button"
            className="k-btn k-btn--ghost"
            disabled={loading}
            onClick={() => {
              void refresh()
            }}
          >
            {loading ? 'Loading…' : 'Retry'}
          </button>
          <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('journey-tracking')}>
            Live sessions
          </button>
        </ActionBar>
      </>
    )
  }

  const timeOnStops = session.stopDwellMin.reduce<number>((sum, value) => sum + (value ?? 0), 0)

  return (
    <>
      <PageHeader
        title={session.operatorName}
        subtitle={`${session.propertyName} · ${session.stops.length} mapped points · ${session.routeName}`}
        actions={
          <ActionBar>
            <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('journey-tracking')}>
              Live sessions
            </button>
            <button
              type="button"
              className="k-btn k-btn--ghost"
              onClick={() => {
                setPreviewRoute(session.routeId)
                onNavigate?.('route-preview')
              }}
            >
              Route preview
            </button>
          </ActionBar>
        }
      />
      <KpiRow
        items={[
          { label: 'Status', value: session.status, tone: session.status === 'Live' ? 'ok' : 'neutral' },
          { label: 'Duration', value: `${formatMinNumber(session.durationMin)} min`, hint: formatMinutes(session.durationMin) },
          { label: 'Points reached', value: `${session.reachedCount} of ${session.stops.length}` },
          { label: 'Access', value: session.channel, tone: session.channel === 'App' ? 'info' : 'neutral', hint: session.apiClientName ?? 'Tour app' },
        ]}
      />
      <p className="k-session-summary">
        {session.status === 'Live'
          ? `${session.operatorName} is still on site at ${latestStop?.name ?? session.propertyName}. Time so far ${formatClock(session.durationMin)}.`
          : `${session.operatorName} finished this visit in ${formatMinutes(session.durationMin)}, with ${formatMinNumber(timeOnStops)} min recorded at stops.`}
      </p>

      <Panel title="Visit">
        <div className="k-detail-list">
          <div>
            <span>Start</span>
            <strong>{formatDateTime(new Date(session.startedAtMs))}</strong>
          </div>
          <div>
            <span>End</span>
            <strong>{session.endedAtMs ? formatDateTime(new Date(session.endedAtMs)) : 'In progress'}</strong>
          </div>
          <div>
            <span>Property</span>
            <strong>{session.propertyName}</strong>
          </div>
          <div>
            <span>Operator / customer</span>
            <strong>{session.operatorName}</strong>
          </div>
          <div>
            <span>Access</span>
            <strong>{session.channel === 'API' ? `API · ${session.apiClientName ?? 'Integration'}` : 'App'}</strong>
          </div>
          <div>
            <span>Route</span>
            <strong>{session.routeName}</strong>
          </div>
          <div>
            <span>Duration (min)</span>
            <strong>{formatMinNumber(session.durationMin)}</strong>
          </div>
        </div>
      </Panel>

      <Panel title="Path">
        <ol className="k-path">
          {session.stops.map((stop, index) => {
            const dwell = session.stopDwellMin[index]
            const state = dwell == null ? 'ahead' : index === session.reachedCount - 1 && session.status === 'Live' ? 'live' : 'done'
            const arrivedMs = parsePathStamp(stop.reachedAt)
            const arrived = Number.isFinite(arrivedMs)
              ? new Date(arrivedMs)
              : new Date(
                  session.startedAtMs +
                    session.stops.slice(0, index).reduce((sum, item) => sum + item.plannedMin, 0) * 60_000,
                )
            return (
              <li key={`${stop.locationId}-${index}`} className={`k-path__item is-${state}`}>
                <span className="k-path__dot" aria-hidden />
                <div>
                  <div className="k-path__name">{stop.name}</div>
                  <div className="k-path__meta">
                    {[stop.buildingName, stop.floorLabel].filter(Boolean).join(' · ') || 'On site'}
                    {state === 'ahead' ? ' · Not reached' : ` · Arrived ${formatDateTime(arrived)}`}
                  </div>
                </div>
                <div className="k-path__time">{dwell == null ? '—' : formatMinutes(dwell)}</div>
              </li>
            )
          })}
        </ol>
      </Panel>

      <div className="k-page-grid k-session-grid">
        <Panel title="Time at each stop">
          <DataTable
            columns={['Stop', 'This visit', 'Typical', 'Peak']}
            rows={session.stops.map((stop, index) => {
              const dwell = session.stopDwellMin[index]
              const typical = typicalDwell(dwellRows, session.propertyId, stop.name)
              return [
                stop.name,
                dwell == null ? 'Not reached' : formatMinutes(dwell),
                typical ? `${typical.avgDwellMin} min` : '—',
                typical?.peakHour ?? '—',
              ]
            })}
          />
          {!dwellRows.length ? <EmptyHint text="No zone history is stored for this property." /> : null}
        </Panel>
        <Panel title="Guided tour">
          {tour && session.tourName ? (
            <div className="k-detail-list">
              <div>
                <span>Tour</span>
                <strong>{session.tourName}</strong>
              </div>
              <div>
                <span>This visit</span>
                <strong>
                  {session.status === 'Completed' ? 'Finished' : 'In progress'} · {session.reachedCount} stops
                </strong>
              </div>
              <div>
                <span>Usual steps</span>
                <strong>{tour.avgSteps}</strong>
              </div>
              <div>
                <span>Tour starts</span>
                <strong>{tour.starts.toLocaleString()}</strong>
              </div>
              <div>
                <span>Tour completions</span>
                <strong>{tour.completions.toLocaleString()}</strong>
              </div>
              <div>
                <span>Completion</span>
                <Badge tone={completionTone(safeRate(tour.completions, tour.starts))}>
                  {safeRate(tour.completions, tour.starts)}%
                </Badge>
              </div>
            </div>
          ) : (
            <EmptyHint text="No guided tour is linked to this property." />
          )}
        </Panel>
        <Panel title="Tenant visits">
          {tenants.length ? (
            <div className="k-detail-list">
              {tenants.map((tenant) => {
                const here =
                  latestStop &&
                  (latestStop.name.toLowerCase().includes(tenant.topDestination.toLowerCase()) ||
                    tenant.topDestination.toLowerCase().includes(latestStop.name.toLowerCase()))
                return (
                  <div key={tenant.id}>
                    <span>
                      {tenant.tenant}
                      <br />
                      {tenant.topDestination}
                      {here ? ' · On this visit' : ''}
                    </span>
                    <strong>
                      {tenant.visits.toLocaleString()} visits
                      <br />
                      {tenant.lastVisit}
                    </strong>
                  </div>
                )
              })}
            </div>
          ) : (
            <EmptyHint text="No tenant visits are recorded for this property." />
          )}
        </Panel>
      </div>
    </>
  )
}

/* ─── Dwell-Time ─── */
export function DwellTimePage({ onNavigate }: PageProps) {
  const { data, upsert, refresh, loading } = useErpData()
  const rows = data.dwellMetrics
  const [threshold, setThreshold] = useState(0)
  const [property, setProperty] = useState('All')
  const [period, setPeriod] = useState<Period>('7 days')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [configuring, setConfiguring] = useState(false)
  const [notice, setNotice] = useState('')
  const [liveOnly, setLiveOnly] = useState(false)
  const [lastRefresh, setLastRefresh] = useState('')
  const { formatTime, formatDateTime } = useLocationClock()

  useEffect(() => {
    const tick = window.setInterval(() => {
      void refresh().then(() => setLastRefresh(formatTime()))
    }, 5000)
    return () => window.clearInterval(tick)
  }, [refresh, formatTime])

  const propertyOptions = useMemo(
    () => ['All', ...Array.from(new Set(rows.map((r) => r.propertyName))).sort()],
    [rows],
  )
  const scale = periodScale(period)

  const liveCount = rows.filter((r) => (r.activeVisitors ?? 0) > 0 || r.source === 'TOUR_APP').length

  const shown = useMemo(() => {
    return rows
      .filter(
        (metric) =>
          metric.avgDwellMin >= threshold &&
          (property === 'All' || metric.propertyName === property) &&
          (!liveOnly || metric.source === 'TOUR_APP' || (metric.activeVisitors ?? 0) > 0) &&
          `${metric.zone} ${metric.propertyName} ${metric.locationId}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      )
      .map((metric) => ({
        ...metric,
        visits: Math.max(metric.visits || 0, metric.source === 'TOUR_APP' ? metric.visits : Math.max(1, Math.round(metric.visits * scale))),
      }))
      .sort((a, b) => {
        const aLive = a.activeVisitors ?? 0
        const bLive = b.activeVisitors ?? 0
        if (aLive !== bLive) return bLive - aLive
        const aTs = a.liveUpdatedAt ? Date.parse(a.liveUpdatedAt) : 0
        const bTs = b.liveUpdatedAt ? Date.parse(b.liveUpdatedAt) : 0
        return bTs - aTs
      })
  }, [rows, threshold, property, query, scale, liveOnly])

  const current = shown.find((m) => m.id === selected) ?? shown[0] ?? null
  const totalVisits = shown.reduce((sum, m) => sum + m.visits, 0)
  const avgDwell = shown.length
    ? shown.reduce((sum, m) => sum + m.avgDwellMin, 0) / shown.length
    : 0
  const longest = shown.length ? Math.max(...shown.map((m) => m.avgDwellMin)) : 0

  function exportCsv() {
    downloadCsv(
      `dwell-time-${period}.csv`,
      ['Property ID', 'Property', 'Location ID', 'Zone', 'Avg dwell (min)', 'Visits', 'Peak hour', 'Period', 'Min dwell filter'],
      shown.map((m) => [
        m.propertyId,
        m.propertyName,
        m.locationId,
        m.zone,
        m.avgDwellMin,
        m.visits,
        m.peakHour,
        period,
        threshold,
      ]),
    )
    flash(setNotice, `Exported ${shown.length} zone rows.`)
  }

  async function toggleZoneWatch(id: string) {
    const base = rows.find((item) => item.id === id)
    if (!base) return
    const next: DwellMetric = {
      ...base,
      zone: base.zone.endsWith(' ★') ? base.zone.replace(/ ★$/, '') : `${base.zone} ★`,
    }
    try {
      await upsert('dwellMetrics', next)
      flash(setNotice, 'Zone watchlist updated.')
    } catch {
      flash(setNotice, 'Watchlist update could not be saved.')
    }
  }

  async function renameZone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!current) return
    const form = new FormData(event.currentTarget)
    const name = String(form.get('zone') ?? '').trim()
    if (!name) {
      flash(setNotice, 'Zone name is required.')
      return
    }
    const base = rows.find((item) => item.id === current.id)
    if (!base) return
    try {
      await upsert('dwellMetrics', { ...base, zone: name })
      flash(setNotice, 'Zone label saved.')
      setConfiguring(false)
    } catch {
      flash(setNotice, 'Zone label could not be saved.')
    }
  }

  return (
    <>
      <PageHeader
        title="Time on site"
        subtitle="How long people stay in each zone, including live tour app updates."
        actions={
          <ActionBar>
            <button type="button" className="k-btn k-btn--ghost" onClick={() => void refresh()} disabled={loading}>
              {loading ? 'Refreshing…' : 'Refresh now'}
            </button>
            <button type="button" className="k-btn k-btn--ghost" onClick={() => setConfiguring((v) => !v)}>
              {configuring ? 'Close zones' : 'Configure zones'}
            </button>
            <button type="button" className="k-btn k-btn--ghost" onClick={exportCsv} disabled={!shown.length}>
              Export CSV
            </button>
          </ActionBar>
        }
      />
      <HelpNote title="Time on site">
        Tour App posts dwell enter / heartbeat / leave to <code>POST /api/v1/tracking/dwell</code>. This page
        auto-refreshes every 5s from Firestore. Live rows show current zone dwell seconds and active visitors.
        {lastRefresh ? ` Last refresh ${lastRefresh}.` : ''}
      </HelpNote>
      <KpiRow
        items={[
          { label: 'Tracked visits', value: totalVisits.toLocaleString(), tone: 'info' },
          { label: 'Avg dwell', value: `${avgDwell.toFixed(1)} min` },
          { label: 'Longest', value: `${longest} min`, tone: longest > 20 ? 'warn' : 'ok' },
          { label: 'Live tour zones', value: liveCount, tone: liveCount ? 'ok' : 'neutral' },
        ]}
      />
      {notice ? <p className="k-inline-notice">{notice}</p> : null}
      <Toolbar>
        <input
          className="k-search"
          placeholder="Search zone or property"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Select label="Property" value={property} onChange={setProperty} options={propertyOptions} />
        <Select label="Period" value={period} onChange={(v) => setPeriod(v as Period)} options={PERIODS} />
        <label className="k-range">
          Min dwell
          <input
            type="range"
            min={0}
            max={40}
            step={1}
            value={threshold}
            onChange={(e) => setThreshold(Number(e.target.value))}
          />
          <strong>{threshold} min</strong>
        </label>
        <label className="k-check">
          <input type="checkbox" checked={liveOnly} onChange={(e) => setLiveOnly(e.target.checked)} />
          Tour App live only
        </label>
        <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('locations')}>
          Locations
        </button>
      </Toolbar>

      {configuring && current ? (
        <Panel title="Configure selected zone">
          <form onSubmit={(event) => void renameZone(event)}>
            <FormGrid>
              <Field label="Zone label">
                <input name="zone" defaultValue={current.zone.replace(/ ★$/, '')} key={current.id} />
              </Field>
              <Field label="Location ID">
                <input value={current.locationId} readOnly />
              </Field>
            </FormGrid>
            <ActionBar>
              <button type="submit" className="k-btn k-btn--primary">
                Save label
              </button>
              <button type="button" className="k-btn k-btn--ghost" onClick={() => void toggleZoneWatch(current.id)}>
                {current.zone.includes('★') ? 'Unwatch' : 'Watch zone'}
              </button>
            </ActionBar>
          </form>
        </Panel>
      ) : null}

      <div className="k-page-grid k-page-grid--wide">
        <Panel title="Dwell by zone">
          {shown.length ? (
            <MiniBars
              values={shown.map((m) => m.avgDwellMin)}
              labels={shown.map((m) => m.zone.replace(/ ★$/, '').split(' ')[0])}
            />
          ) : (
            <EmptyHint text="No zones meet this threshold." />
          )}
        </Panel>
        <Panel title="Peak windows">
          <div className="k-stat-stack">
            {shown.slice(0, 4).map((metric) => (
              <div key={metric.id}>
                <span>{metric.zone}</span>
                <strong>{metric.peakHour}</strong>
              </div>
            ))}
            {!shown.length ? <EmptyHint text="No peak data." /> : null}
          </div>
        </Panel>
      </div>

      <SplitView
        left={
          <Panel title="Zones above threshold">
            {shown.length ? (
              <DataTable
                columns={['Property', 'Zone', 'Avg dwell', 'Live now', 'Visits', 'Peak hour', 'Flag', '']}
                rows={shown.map((metric) => [
                  metric.propertyName,
                  metric.zone,
                  `${metric.avgDwellMin} min`,
                  (metric.activeVisitors ?? 0) > 0 || metric.liveDwellSec != null ? (
                    <span key={`live-${metric.id}`}>
                      <Badge tone="ok">Live</Badge>{' '}
                      {Math.floor((metric.liveDwellSec ?? 0) / 60)}m {(metric.liveDwellSec ?? 0) % 60}s
                      {(metric.activeVisitors ?? 0) > 0 ? ` · ${metric.activeVisitors} active` : ''}
                    </span>
                  ) : (
                    '—'
                  ),
                  metric.visits.toLocaleString(),
                  metric.peakHour,
                  <Badge key={metric.id} tone={metric.avgDwellMin > 20 ? 'warn' : metric.source === 'TOUR_APP' ? 'ok' : 'info'}>
                    {metric.source === 'TOUR_APP' ? 'Tour' : metric.avgDwellMin > 20 ? 'Long' : 'Normal'}
                  </Badge>,
                  <button
                    key={`o-${metric.id}`}
                    type="button"
                    className="k-link-btn"
                    onClick={() => setSelected(metric.id)}
                  >
                    Open
                  </button>,
                ])}
              />
            ) : (
              <EmptyHint text="No zones meet this threshold." />
            )}
          </Panel>
        }
        right={
          <Panel title="Selected zone">
            {!current ? (
              <EmptyHint text="Select a zone." />
            ) : (
              <>
                <div className="k-detail-list">
                  <div>
                    <span>Zone</span>
                    <strong>{current.zone}</strong>
                  </div>
                  <div>
                    <span>Property</span>
                    <strong>{current.propertyName}</strong>
                  </div>
                  <div>
                    <span>Location ID</span>
                    <code className="k-code">{current.locationId}</code>
                  </div>
                  <div>
                    <span>Live dwell</span>
                    <strong>
                      {current.liveDwellSec != null
                        ? `${Math.floor(current.liveDwellSec / 60)}m ${current.liveDwellSec % 60}s`
                        : '—'}
                    </strong>
                  </div>
                  <div>
                    <span>Active visitors</span>
                    <strong>{current.activeVisitors ?? 0}</strong>
                  </div>
                  <div>
                    <span>Last update</span>
                    <strong>
                      {current.liveUpdatedAt && !Number.isNaN(Date.parse(current.liveUpdatedAt))
                        ? formatDateTime(new Date(current.liveUpdatedAt))
                        : current.liveUpdatedAt || '—'}
                    </strong>
                  </div>
                  <div>
                    <span>Avg dwell</span>
                    <strong>{current.avgDwellMin} min</strong>
                  </div>
                  <div>
                    <span>Visits</span>
                    <strong>{current.visits.toLocaleString()}</strong>
                  </div>
                  <div>
                    <span>Peak hour</span>
                    <strong>{current.peakHour}</strong>
                  </div>
                </div>
                <ActionBar>
                  <button type="button" className="k-btn k-btn--ghost" onClick={() => setConfiguring(true)}>
                    Configure
                  </button>
                  <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('locations')}>
                    Open locations
                  </button>
                </ActionBar>
              </>
            )}
          </Panel>
        }
      />
    </>
  )
}

/* ─── Tour Activity ─── */
export function TourActivityPage({ onNavigate }: PageProps) {
  const { data, upsert, logAudit } = useErpData()
  const rows = data.tours
  const siteProperties = data.siteProperties
  const [selected, setSelected] = useState('')
  const [property, setProperty] = useState('All')
  const [period, setPeriod] = useState<Period>('7 days')
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const [form, setForm] = useState({
    tourName: '',
    propertyId: siteProperties[0]?.id ?? '',
    avgSteps: 6,
  })

  const propertyOptions = useMemo(
    () => ['All', ...Array.from(new Set(rows.map((r) => r.propertyName))).sort()],
    [rows],
  )
  const scale = periodScale(period)

  const shown = useMemo(() => {
    return rows
      .filter(
        (tour) =>
          (property === 'All' || tour.propertyName === property) &&
          `${tour.tourName} ${tour.propertyName}`.toLowerCase().includes(query.trim().toLowerCase()),
      )
      .map((tour) => ({
        ...tour,
        starts: Math.max(1, Math.round(tour.starts * scale)),
        completions: Math.max(0, Math.round(tour.completions * scale)),
      }))
  }, [rows, property, query, scale])

  const current = shown.find((t) => t.id === selected) ?? shown[0] ?? null
  const totalStarts = shown.reduce((sum, t) => sum + t.starts, 0)
  const totalCompletions = shown.reduce((sum, t) => sum + t.completions, 0)
  const avgSteps = shown.length
    ? Math.round(shown.reduce((sum, t) => sum + t.avgSteps, 0) / shown.length)
    : 0

  async function createTour(event: FormEvent) {
    event.preventDefault()
    const site = siteProperties.find((p) => p.id === form.propertyId)
    if (!form.tourName.trim() || !site) {
      flash(setNotice, 'Tour name and property are required.')
      return
    }
    const id = nextId('tr', rows)
    const item: Tour = {
      id,
      propertyId: site.id,
      propertyName: site.name,
      tourName: form.tourName.trim(),
      starts: 0,
      completions: 0,
      avgSteps: Math.max(1, form.avgSteps),
    }
    try {
      await upsert('tours', item)
      await logAudit({ actorUserId: null, actor: 'ERP operator', action: 'tour.create', target: item.id })
      setSelected(id)
      setCreating(false)
      setForm({ tourName: '', propertyId: siteProperties[0]?.id ?? '', avgSteps: 6 })
      flash(setNotice, `Tour “${item.tourName}” created.`)
    } catch {
      flash(setNotice, 'Tour could not be saved.')
    }
  }

  function exportCsv() {
    downloadCsv(
      `tour-activity-${period}.csv`,
      ['Tour ID', 'Tour', 'Property ID', 'Property', 'Starts', 'Completions', 'Completion %', 'Avg steps', 'Period'],
      shown.map((t) => [
        t.id,
        t.tourName,
        t.propertyId,
        t.propertyName,
        t.starts,
        t.completions,
        safeRate(t.completions, t.starts),
        t.avgSteps,
        period,
      ]),
    )
    flash(setNotice, `Exported ${shown.length} tour rows.`)
  }

  return (
    <>
      <PageHeader
        title="Guided tours"
        subtitle="Guided tour starts and completion."
        actions={
          <ActionBar>
            <button type="button" className="k-btn k-btn--ghost" onClick={exportCsv} disabled={!shown.length}>
              Export CSV
            </button>
            <button type="button" className="k-btn k-btn--primary" onClick={() => setCreating(true)}>
              Create tour
            </button>
          </ActionBar>
        }
      />
      <HelpNote title="Guided tours">
        Guided tours are curated paths (distinct from free-form routes). Track starts vs completions
        to spot drop-off; create a tour here for planning, then wire waypoints in Route Management.
      </HelpNote>
      <KpiRow
        items={[
          { label: 'Starts', value: totalStarts.toLocaleString(), tone: 'info' },
          { label: 'Completions', value: totalCompletions.toLocaleString(), tone: 'ok' },
          { label: 'Tours', value: shown.length },
          { label: 'Avg steps', value: avgSteps },
        ]}
      />
      {notice ? <p className="k-inline-notice">{notice}</p> : null}
      <Toolbar>
        <input
          className="k-search"
          placeholder="Search tour or property"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Select label="Property" value={property} onChange={setProperty} options={propertyOptions} />
        <Select label="Period" value={period} onChange={(v) => setPeriod(v as Period)} options={PERIODS} />
        <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('routes')}>
          Routes
        </button>
      </Toolbar>

      {creating ? (
        <Panel title="Create tour">
          <form onSubmit={(event) => void createTour(event)}>
            <FormGrid>
              <Field label="Tour name">
                <input
                  value={form.tourName}
                  onChange={(e) => setForm((f) => ({ ...f, tourName: e.target.value }))}
                  placeholder="e.g. Amenity orientation"
                />
              </Field>
              <Field label="Property">
                <select
                  value={form.propertyId}
                  onChange={(e) => setForm((f) => ({ ...f, propertyId: e.target.value }))}
                >
                  {siteProperties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Avg steps">
                <input
                  type="number"
                  min={1}
                  value={form.avgSteps}
                  onChange={(e) => setForm((f) => ({ ...f, avgSteps: Number(e.target.value) || 1 }))}
                />
              </Field>
            </FormGrid>
            <ActionBar>
              <button type="submit" className="k-btn k-btn--primary">
                Save tour
              </button>
              <button type="button" className="k-btn k-btn--ghost" onClick={() => setCreating(false)}>
                Cancel
              </button>
            </ActionBar>
          </form>
        </Panel>
      ) : null}

      <SplitView
        left={
          <Panel title="Tour performance">
            {shown.length === 0 ? (
              <EmptyHint text="No tours match." />
            ) : (
              <DataTable
                columns={['Tour', 'Property', 'Starts', 'Completion', '']}
                rows={shown.map((item) => {
                  const rate = safeRate(item.completions, item.starts)
                  return [
                    item.tourName,
                    item.propertyName,
                    item.starts.toLocaleString(),
                    <Badge key={item.id} tone={completionTone(rate)}>
                      {rate}%
                    </Badge>,
                    <button
                      key={`v-${item.id}`}
                      type="button"
                      className="k-link-btn"
                      onClick={() => setSelected(item.id)}
                    >
                      Inspect
                    </button>,
                  ]
                })}
              />
            )}
          </Panel>
        }
        right={
          <Panel title="Tour summary">
            {!current ? (
              <EmptyHint text="Select a tour." />
            ) : (
              <>
                <div className="k-detail-list">
                  <div>
                    <span>Tour</span>
                    <strong>{current.tourName}</strong>
                  </div>
                  <div>
                    <span>Property</span>
                    <strong>{current.propertyName}</strong>
                  </div>
                  <div>
                    <span>Property ID</span>
                    <code className="k-code">{current.propertyId}</code>
                  </div>
                  <div>
                    <span>Starts</span>
                    <strong>{current.starts.toLocaleString()}</strong>
                  </div>
                  <div>
                    <span>Completions</span>
                    <strong>{current.completions.toLocaleString()}</strong>
                  </div>
                  <div>
                    <span>Completion</span>
                    <Badge tone={completionTone(safeRate(current.completions, current.starts))}>
                      {safeRate(current.completions, current.starts)}%
                    </Badge>
                  </div>
                  <div>
                    <span>Average steps</span>
                    <strong>{current.avgSteps}</strong>
                  </div>
                </div>
                <MiniBars values={[current.starts, current.completions]} labels={['Starts', 'Complete']} />
                <ActionBar>
                  <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('routes')}>
                    Manage routes
                  </button>
                  <button
                    type="button"
                    className="k-btn k-btn--ghost"
                    onClick={() => onNavigate?.('journey-tracking')}
                  >
                    Journey tracking
                  </button>
                </ActionBar>
              </>
            )}
          </Panel>
        }
      />
    </>
  )
}

/* ─── Tenant Activity ─── */
export function TenantActivityPage({ onNavigate }: PageProps) {
  const { data } = useErpData()
  const rows = data.tenantActivity
  const [query, setQuery] = useState('')
  const [period, setPeriod] = useState('7 days')
  const [property, setProperty] = useState('All')
  const [minVisits, setMinVisits] = useState(10)
  const [anonymization, setAnonymization] = useState<'Tenant only' | 'Full'>('Tenant only')
  const [selected, setSelected] = useState('')
  const [notice, setNotice] = useState('')

  const propertyOptions = useMemo(
    () => ['All', ...Array.from(new Set(rows.map((r) => r.propertyName))).sort()],
    [rows],
  )
  const scale = periodScale(period)

  const shown = useMemo(() => {
    return rows
      .filter(
        (item) =>
          (property === 'All' || item.propertyName === property) &&
          item.visits * scale >= minVisits &&
          `${item.tenant} ${item.propertyName} ${item.topDestination}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      )
      .map((item) => {
        const visits = Math.max(1, Math.round(item.visits * scale))
        const tenantLabel =
          anonymization === 'Full' ? `Tenant ${item.id.replace(/\D/g, '')}` : item.tenant
        return { ...item, visits, tenantLabel }
      })
  }, [rows, property, minVisits, query, scale, anonymization])

  const current = shown.find((t) => t.id === selected) ?? shown[0] ?? null
  const totalVisits = shown.reduce((sum, item) => sum + item.visits, 0)

  function exportCsv() {
    downloadCsv(
      `tenant-activity-${period}.csv`,
      [
        'Tenant ID',
        'Tenant',
        'Property ID',
        'Property',
        'Visits',
        'Last visit',
        'Top destination ID',
        'Top destination',
        'Period',
        'Anonymization',
      ],
      shown.map((item) => [
        item.id,
        item.tenantLabel,
        item.propertyId,
        item.propertyName,
        item.visits,
        item.lastVisit,
        item.topDestinationLocationId,
        item.topDestination,
        period,
        anonymization,
      ]),
    )
    flash(setNotice, `Exported ${shown.length} tenant rows.`)
  }

  function applyControls(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setMinVisits(Math.max(0, Number(data.get('minVisits')) || 0))
    setAnonymization((data.get('anonymization') as 'Tenant only' | 'Full') || 'Tenant only')
    flash(setNotice, 'Data controls applied.')
  }

  return (
    <>
      <PageHeader
        title="Tenant visits"
        subtitle="Tenant visits and where people go most often."
        actions={
          <button type="button" className="k-btn k-btn--ghost" onClick={exportCsv} disabled={!shown.length}>
            Export CSV
          </button>
        }
      />
      <HelpNote title="Tenant visits">
        Demand by tenant and top indoor destination. Period scales visit volume; raise Minimum visits
        to hide noise. Full anonymization replaces tenant names in the UI and CSV.
      </HelpNote>
      <KpiRow
        items={[
          { label: 'Visits', value: totalVisits.toLocaleString(), tone: 'info' },
          { label: 'Tenants', value: shown.length },
          {
            label: 'Properties',
            value: new Set(shown.map((item) => item.propertyName)).size,
            tone: 'ok',
          },
          {
            label: 'Top volume',
            value: shown.length ? Math.max(...shown.map((item) => item.visits)).toLocaleString() : 0,
            tone: 'warn',
          },
        ]}
      />
      {notice ? <p className="k-inline-notice">{notice}</p> : null}
      <Toolbar>
        <input
          className="k-search"
          placeholder="Search tenant or property"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Select label="Property" value={property} onChange={setProperty} options={propertyOptions} />
        <Select
          label="Period"
          value={period}
          onChange={setPeriod}
          options={['24 hours', '7 days', '30 days']}
        />
        <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('properties')}>
          Properties
        </button>
      </Toolbar>

      <div className="k-page-grid k-page-grid--wide">
        <Panel title={`Visits · ${period}`}>
          {shown.length ? (
            <MiniBars
              values={shown.map((item) => item.visits)}
              labels={shown.map((item) => item.tenantLabel.split(' ')[0])}
            />
          ) : (
            <EmptyHint text="No tenants match." />
          )}
        </Panel>
        <Panel title="Destination share">
          <div className="k-stat-stack">
            {shown.slice(0, 4).map((item) => (
              <div key={item.id}>
                <span>{item.topDestination}</span>
                <strong>{Math.round((item.visits / Math.max(totalVisits, 1)) * 100)}%</strong>
              </div>
            ))}
            {!shown.length ? <EmptyHint text="No destination share." /> : null}
          </div>
        </Panel>
      </div>

      <SplitView
        left={
          <Panel title="Tenant directory">
            {shown.length ? (
              <DataTable
                columns={['Tenant', 'Property', 'Visits', 'Last visit', 'Top destination', '']}
                rows={shown.map((item) => [
                  item.tenantLabel,
                  item.propertyName,
                  item.visits.toLocaleString(),
                  item.lastVisit,
                  item.topDestination,
                  <button
                    key={`o-${item.id}`}
                    type="button"
                    className="k-link-btn"
                    onClick={() => setSelected(item.id)}
                  >
                    Open
                  </button>,
                ])}
              />
            ) : (
              <EmptyHint text="No tenant activity found." />
            )}
          </Panel>
        }
        right={
          <Panel title="Selected tenant">
            {!current ? (
              <EmptyHint text="Select a tenant." />
            ) : (
              <div className="k-detail-list">
                <div>
                  <span>Tenant</span>
                  <strong>{current.tenantLabel}</strong>
                </div>
                <div>
                  <span>Property</span>
                  <strong>{current.propertyName}</strong>
                </div>
                <div>
                  <span>Property ID</span>
                  <code className="k-code">{current.propertyId}</code>
                </div>
                <div>
                  <span>Visits</span>
                  <strong>{current.visits.toLocaleString()}</strong>
                </div>
                <div>
                  <span>Last visit</span>
                  <strong>{current.lastVisit}</strong>
                </div>
                <div>
                  <span>Top destination</span>
                  <strong>{current.topDestination}</strong>
                </div>
                <div>
                  <span>Location ID</span>
                  <code className="k-code">{current.topDestinationLocationId}</code>
                </div>
              </div>
            )}
          </Panel>
        }
      />

      <Panel title="Data controls">
        <form onSubmit={applyControls}>
          <FormGrid>
            <Field label="Minimum visits">
              <input name="minVisits" type="number" min={0} defaultValue={minVisits} key={minVisits} />
            </Field>
            <Field label="Anonymization">
              <select name="anonymization" defaultValue={anonymization} key={anonymization}>
                <option>Tenant only</option>
                <option>Full</option>
              </select>
            </Field>
          </FormGrid>
          <ActionBar>
            <button type="submit" className="k-btn k-btn--primary">
              Apply
            </button>
          </ActionBar>
        </form>
      </Panel>
    </>
  )
}
