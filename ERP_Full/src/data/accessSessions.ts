import type {
  ApiClient,
  DwellMetric,
  Journey,
  MapLocation,
  NavigationSession,
  Route,
  TenantActivity,
  Tour,
} from './schema'

export type AccessChannel = 'App' | 'API'
export type AccessStatus = 'Live' | 'Completed'

export type PathStop = {
  locationId: string
  name: string
  floorLabel: string
  buildingName: string
  plannedMin: number
  reachedAt?: string | null
  kind?: string
}

export type AccessSession = {
  id: string
  channel: AccessChannel
  propertyId: string
  propertyName: string
  operatorName: string
  routeId: string
  routeName: string
  plannedMin: number
  /** Elapsed minutes when a live visit is first observed. */
  seedElapsedMin: number
  live: boolean
  /** Set for finished visits. Live visits resolve a shared start time. */
  startedAt: string | null
  endedAt: string | null
  stops: PathStop[]
  tourId: string | null
  tourName: string | null
  tourSteps: number
  tenantId: string | null
  tenantName: string | null
  tenantDestination: string | null
  apiClientId: string | null
  apiClientName: string | null
}

export type ResolvedSession = AccessSession & {
  status: AccessStatus
  startedAtMs: number
  endedAtMs: number | null
  durationMin: number
  reachedCount: number
  /** Minutes spent at each stop. Null means the visitor has not reached it. */
  stopDwellMin: Array<number | null>
}

const ANCHOR_KEY = 'keiros.liveSessionStarts.v2'
const HASH_PREFIX = '#session='

const APP_CUSTOMERS = [
  'Maya Chen',
  'Jordan Hale',
  'Priya Shah',
  'Luis Ortega',
  'Elena Vogel',
  'Samir Adeyemi',
  'Nora Blake',
  'Chris Dalton',
  'Helen Cho',
  'Andre Silva',
  'Ruth Keller',
  'Owen Brooks',
]

type SessionSource = {
  journeys: Journey[]
  routes: Route[]
  locations: MapLocation[]
  tours: Tour[]
  tenantActivity: TenantActivity[]
  apiClients: ApiClient[]
}

function hash(value: string) {
  let h = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function allocate(total: number, weights: number[]) {
  const sum = weights.reduce((acc, weight) => acc + weight, 0) || 1
  const raw = weights.map((weight) => Math.round(((total * weight) / sum) * 10) / 10)
  const drift = Math.round((total - raw.reduce((acc, value) => acc + value, 0)) * 10) / 10
  raw[raw.length - 1] = Math.max(0.1, Math.round((raw[raw.length - 1] + drift) * 10) / 10)
  return raw
}

function buildStops(route: Route | undefined, locations: MapLocation[], propertyId: string, plannedMin: number, seed: number): PathStop[] {
  const onSite = locations.filter((location) => location.propertyId === propertyId)
  const byId = new Map(onSite.map((location) => [location.id, location]))
  const from = route ? byId.get(route.fromLocationId) : undefined
  const to = route ? byId.get(route.toLocationId) : undefined
  const used = new Set([from?.id, to?.id].filter((id): id is string => Boolean(id)))
  const pool = onSite.filter((location) => !used.has(location.id))
  const midCount = Math.min(3, pool.length, Math.max(0, (route?.waypoints ?? 4) - 2))
  const bag = [...pool]
  const mids: MapLocation[] = []
  let cursor = seed
  for (let i = 0; i < midCount && bag.length; i += 1) {
    cursor = (Math.imul(cursor, 1664525) + 1013904223) >>> 0
    const index = cursor % bag.length
    const [next] = bag.splice(index, 1)
    if (next) mids.push(next)
  }
  const chain = [from, ...mids, to].filter((location): location is MapLocation => Boolean(location))
  if (chain.length >= 2) {
    const weights = chain.map((_, index) => (index === chain.length - 1 ? 2.4 : 1))
    const minutes = allocate(plannedMin, weights)
    return chain.map((location, index) => ({
      locationId: location.id,
      name: location.name,
      floorLabel: location.floorLabel,
      buildingName: location.buildingName,
      plannedMin: minutes[index] ?? 0.1,
    }))
  }

  const labels = (route?.name ?? 'Entry to destination').split(/\s+to\s+/i).map((part) => part.trim()).filter(Boolean)
  const names = labels.length >= 2 ? labels : ['Entry', 'Destination']
  const minutes = allocate(plannedMin, names.map((_, index) => (index === names.length - 1 ? 2 : 1)))
  return names.map((name, index) => ({
    locationId: index === 0 ? route?.fromLocationId ?? '' : route?.toLocationId ?? '',
    name,
    floorLabel: '',
    buildingName: '',
    plannedMin: minutes[index] ?? 0.1,
  }))
}

export function buildAccessSessions(source: SessionSource): AccessSession[] {
  const routes = new Map(source.routes.map((route) => [route.id, route]))
  const clients = source.apiClients.filter((client) => client.status === 'Active')
  const sessions: AccessSession[] = []
  let sequence = 1

  source.journeys.forEach((journey, index) => {
    const route = routes.get(journey.routeId)
    const tour = source.tours.find((item) => item.propertyId === journey.propertyId) ?? null
    const tenant = source.tenantActivity.find((item) => item.propertyId === journey.propertyId) ?? null
    ;(['App', 'API'] as const).forEach((channel) => {
      const id = `as-${String(sequence).padStart(3, '0')}`
      sequence += 1
      const live = index < 6 && (channel === 'App' ? index % 2 === 0 : index % 2 === 1)
      const spread = hash(id) % 100
      const nudge = Math.min(8, Math.max(0, journey.avgDurationMin))
      const plannedMin =
        channel === 'API'
          ? Math.round((4 + (spread % 12) + nudge) * 10) / 10
          : Math.round((10 + (spread % 26) + nudge) * 10) / 10
      const client = channel === 'API' ? clients[index % Math.max(clients.length, 1)] : undefined
      const startedMs =
        Date.UTC(2026, 11, 8, 12, 30, 0) - ((index * 53 + (channel === 'API' ? 17 : 0)) % 540) * 60_000
      sessions.push({
        id,
        channel,
        propertyId: journey.propertyId,
        propertyName: journey.propertyName,
        operatorName: channel === 'App' ? APP_CUSTOMERS[index % APP_CUSTOMERS.length] : client?.name ?? 'API client',
        routeId: journey.routeId,
        routeName: journey.routeName,
        plannedMin,
        seedElapsedMin: Math.round(plannedMin * (0.28 + (spread % 35) / 100) * 10) / 10,
        live,
        startedAt: live ? null : new Date(startedMs).toISOString(),
        endedAt: null,
        stops: buildStops(route, source.locations, journey.propertyId, plannedMin, hash(id)),
        tourId: tour?.id ?? null,
        tourName: tour?.tourName ?? null,
        tourSteps: tour?.avgSteps ?? 0,
        tenantId: tenant?.id ?? null,
        tenantName: tenant?.tenant ?? null,
        tenantDestination: tenant?.topDestination ?? null,
        apiClientId: client?.id ?? null,
        apiClientName: client?.name ?? null,
      })
    })
  })

  return sessions
}

const LIVE_MAX_MS = 4 * 60 * 60 * 1000

function parseStamp(value: string | null | undefined): number {
  if (!value) return NaN
  const trimmed = String(value).trim()
  if (!trimmed) return NaN
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)) {
    const withSec = trimmed.length === 16 ? `${trimmed}:00` : trimmed
    return Date.parse(`${withSec.replace(' ', 'T')}Z`)
  }
  return Date.parse(trimmed)
}

function plannedMinutes(row: NavigationSession) {
  const walk = Number(row.walkDurationMin) || 0
  const indoor = Number(row.indoorWalkMin) || 0
  const outdoor = Number(row.outdoorDurationMin) || 0
  // Time on site — not the 20-mile demo drive. Some stored outdoor ETAs are thousands of minutes.
  if (walk > 0 || indoor > 0) return Math.max(0.1, Math.round((walk + indoor) * 10) / 10)
  if (outdoor > 0 && outdoor <= 120) return Math.max(0.1, Math.round(outdoor * 10) / 10)
  return 0.1
}

function fallbackStops(row: NavigationSession, plannedMin: number): PathStop[] {
  const startLabel =
    row.startMode === 'live' ? 'Live start' : row.startMode === 'custom' ? 'Chosen start' : 'Start'
  const unitLabel = row.unitName || row.unitCode || 'Unit'
  return [
    {
      locationId: `${row.id}-start`,
      name: startLabel,
      floorLabel: '',
      buildingName: '',
      plannedMin: Math.max(0.1, Math.round(plannedMin * 0.7 * 10) / 10),
    },
    {
      locationId: row.unitId || `${row.id}-unit`,
      name: unitLabel,
      floorLabel: row.floorLabel || '',
      buildingName: row.buildingName || '',
      plannedMin: Math.max(0.1, Math.round(plannedMin * 0.3 * 10) / 10),
    },
  ]
}

function stopsFromPathPoints(row: NavigationSession, plannedMin: number): PathStop[] {
  const points = row.pathPoints
  if (!Array.isArray(points) || points.length < 2) return fallbackStops(row, plannedMin)
  const weights = points.map((_, index) => (index === 0 ? 1 : index === points.length - 1 ? 2.4 : 1))
  const minutes = allocate(plannedMin, weights)
  return points.map((point, index) => ({
    locationId: point.id || `${row.id}-p${index}`,
    name: point.name || `Point ${index + 1}`,
    floorLabel: point.floorLabel || '',
    buildingName: point.buildingName || '',
    plannedMin: minutes[index] ?? 0.1,
    reachedAt: point.reachedAt || null,
    kind: point.kind || '',
  }))
}

/** Map compact Firestore navigation_sessions into the Live Sessions table. */
export function sessionsFromNavigation(rows: NavigationSession[]): AccessSession[] {
  return rows.map((row) => {
    const startedAtMs = parseStamp(row.createdAt)
    const endedAtMs = parseStamp(row.endedAt ?? null)
    const plannedMin = plannedMinutes(row)
    const live = row.status === 'Active' && !Number.isFinite(endedAtMs)
    const channel: AccessChannel = row.source === 'TOUR_APP' ? 'App' : 'API'
    const propertyId = row.complexId || row.buildingId || row.unitId
    const propertyName = row.complexName || row.buildingName || 'Unknown property'
    const unitLabel = row.unitName || row.unitCode || 'Unit'
    const operatorName = (row.visitorLabel || '').trim() || row.clientName || 'API client'
    const durationMin = Number.isFinite(endedAtMs) && Number.isFinite(startedAtMs)
      ? Math.max(0.1, Math.round(((endedAtMs - startedAtMs) / 60_000) * 10) / 10)
      : plannedMin
    return {
      id: row.id,
      channel,
      propertyId,
      propertyName,
      operatorName,
      routeId: row.unitId || row.id,
      routeName: `Entry → ${unitLabel}`,
      plannedMin: live ? plannedMin : durationMin,
      seedElapsedMin: plannedMin,
      live,
      startedAt: Number.isFinite(startedAtMs) ? new Date(startedAtMs).toISOString() : row.createdAt,
      endedAt: Number.isFinite(endedAtMs) ? new Date(endedAtMs).toISOString() : null,
      stops: stopsFromPathPoints(row, live ? plannedMin : durationMin),
      tourId: null,
      tourName: null,
      tourSteps: 0,
      tenantId: null,
      tenantName: null,
      tenantDestination: null,
      apiClientId: row.apiClientId || null,
      apiClientName: row.clientName || null,
    }
  })
}

function readAnchor(id: string, seedElapsedMin: number, nowMs: number) {
  try {
    const raw = localStorage.getItem(ANCHOR_KEY)
    const map = raw ? (JSON.parse(raw) as Record<string, number>) : {}
    const existing = map[id]
    if (typeof existing === 'number' && Number.isFinite(existing)) return existing
    const start = nowMs - seedElapsedMin * 60_000
    map[id] = start
    localStorage.setItem(ANCHOR_KEY, JSON.stringify(map))
    return start
  } catch {
    return nowMs - seedElapsedMin * 60_000
  }
}

function dwellBetween(fromMs: number, toMs: number) {
  return Math.max(0.1, Math.round(((toMs - fromMs) / 60_000) * 10) / 10)
}

function resolveTrackedPath(
  session: AccessSession,
  nowMs: number,
  startedAtMs: number,
  endedAtMs: number | null,
  completed: boolean,
): { reachedCount: number; stopDwellMin: Array<number | null> } {
  const lastReached = completed
    ? session.stops.length
    : Math.max(
        1,
        session.stops.reduce((count, stop, index) => (stop.reachedAt ? index + 1 : count), 0),
      )
  const stopDwellMin: Array<number | null> = session.stops.map((stop, index) => {
    if (index >= lastReached) return null
    const here = parseStamp(stop.reachedAt)
    const startMs = Number.isFinite(here) ? here : startedAtMs
    const next = session.stops[index + 1]
    const nextMs = next?.reachedAt
      ? parseStamp(next.reachedAt)
      : completed && endedAtMs
        ? endedAtMs
        : nowMs
    if (!Number.isFinite(nextMs) || nextMs <= startMs) return stop.plannedMin
    return dwellBetween(startMs, nextMs)
  })
  return { reachedCount: lastReached, stopDwellMin }
}

export function resolveSession(session: AccessSession, nowMs: number): ResolvedSession {
  const parsedStart = Date.parse(session.startedAt ?? '')
  const staleLive =
    session.live && Number.isFinite(parsedStart) && nowMs - parsedStart >= LIVE_MAX_MS
  const tracked = session.stops.some((stop) => Boolean(stop.reachedAt) || Boolean(stop.kind))
  if (!session.live || staleLive) {
    const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : nowMs
    const parsedEnd = Date.parse(session.endedAt ?? '')
    const endedAtMs = Number.isFinite(parsedEnd)
      ? parsedEnd
      : startedAtMs + session.plannedMin * 60_000
    const durationMin = Math.max(0.1, Math.round(((endedAtMs - startedAtMs) / 60_000) * 10) / 10)
    const trackedPath = tracked
      ? resolveTrackedPath(session, nowMs, startedAtMs, endedAtMs, true)
      : {
          reachedCount: session.stops.length,
          stopDwellMin: session.stops.map((stop) => stop.plannedMin),
        }
    return {
      ...session,
      status: 'Completed',
      startedAtMs,
      endedAtMs,
      durationMin,
      ...trackedPath,
    }
  }

  const startedAtMs = Number.isFinite(parsedStart)
    ? parsedStart
    : readAnchor(session.id, session.seedElapsedMin, nowMs)
  const durationMin = Math.max(0.1, (nowMs - startedAtMs) / 60_000)
  if (tracked) {
    return {
      ...session,
      status: 'Live',
      startedAtMs,
      endedAtMs: null,
      durationMin,
      ...resolveTrackedPath(session, nowMs, startedAtMs, null, false),
    }
  }

  const stopDwellMin: Array<number | null> = session.stops.map(() => null)
  let remain = durationMin
  let reachedCount = 0
  for (let index = 0; index < session.stops.length; index += 1) {
    const planned = session.stops[index]?.plannedMin ?? 0.1
    const last = index === session.stops.length - 1
    if (last || remain <= planned) {
      stopDwellMin[index] = Math.max(0.1, Math.round(remain * 10) / 10)
      reachedCount = index + 1
      break
    }
    stopDwellMin[index] = planned
    remain = Math.round((remain - planned) * 10) / 10
    reachedCount = index + 1
  }
  if (!reachedCount && session.stops.length) {
    stopDwellMin[0] = Math.round(durationMin * 10) / 10
    reachedCount = 1
  }

  return {
    ...session,
    status: 'Live',
    startedAtMs,
    endedAtMs: null,
    durationMin,
    reachedCount,
    stopDwellMin,
  }
}

export function readSessionIdFromHash() {
  const hash = window.location.hash
  if (!hash.startsWith(HASH_PREFIX)) return null
  try {
    const id = decodeURIComponent(hash.slice(HASH_PREFIX.length)).trim()
    return id || null
  } catch {
    return null
  }
}

export function openSessionInNewTab(id: string) {
  const next = `session=${encodeURIComponent(id)}`
  const hash = `#${next}`
  if (window.location.hash === hash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    return window
  }
  window.location.hash = next
  return window
}

export function clearSessionHash() {
  if (!window.location.hash.startsWith(HASH_PREFIX)) return
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

export function typicalDwell(metrics: DwellMetric[], propertyId: string, stopName: string) {
  const name = stopName.toLowerCase()
  return (
    metrics.find((metric) => {
      if (metric.propertyId !== propertyId) return false
      const zone = metric.zone.toLowerCase()
      return zone.includes(name) || name.includes(zone)
    }) ?? null
  )
}
