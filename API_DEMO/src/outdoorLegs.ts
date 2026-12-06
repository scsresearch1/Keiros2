import type { NavigateResult } from './api'
import type { RouteTravelMode } from './googleRoute'

export type LatLngLit = { lat: number; lng: number }

export type OutdoorLeg = {
  id: string
  mode: RouteTravelMode
  from: LatLngLit
  to: LatLngLit
  label: string
  color: string
  /** Drawn on the map but not used for turn-by-turn (e.g. S → live after recalculate). */
  skipGuidance?: boolean
}

export type OutdoorWaypoint = {
  kind: 'parking' | 'entrance'
  position: LatLngLit
  label: string
  fill: string
}

export type OutdoorPlan = {
  legs: OutdoorLeg[]
  waypoints: OutdoorWaypoint[]
  policy: string
  toEntranceM: number
  /** True when Navigate used Via parking and a real parking stop exists. */
  viaParking: boolean
}

/** Already at the destination pin — no outdoor route (~10 ft for walk feel). */
export const AT_DESTINATION_M = 4

export const DRIVE_COLOR = '#1a73e8'
export const WALK_COLOR = '#0d9488'

/** @deprecated use AT_DESTINATION_M — kept for smartReroute import */
export const AT_ENTRANCE_M = 40

export function metersBetween(a: LatLngLit, b: LatLngLit) {
  const R = 6371000
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)))
}

function lit(lat: number, lng: number): LatLngLit {
  return { lat: Number(lat), lng: Number(lng) }
}

export function insideRouteLatLngs(result: NavigateResult): LatLngLit[] {
  const stops = result.insideRoute?.stops ?? []
  return stops
    .filter((stop) => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude))
    .map((stop) => lit(stop.latitude, stop.longitude))
}

/** How far a driver can step off the saved sidewalk and still snap onto it. */
export const SIDEWALK_SNAP_M = 150

/** Google walk joins the mapped sidewalk once it comes this close to a lock. */
export const SIDEWALK_JOIN_M = 55

function toLocalMeters(origin: LatLngLit, point: LatLngLit) {
  const cos = Math.cos((origin.lat * Math.PI) / 180) || 1
  return {
    x: (point.lng - origin.lng) * cos * 111320,
    y: (point.lat - origin.lat) * 111320,
  }
}

function fromLocalMeters(origin: LatLngLit, x: number, y: number): LatLngLit {
  const cos = Math.cos((origin.lat * Math.PI) / 180) || 1
  return {
    lat: origin.lat + y / 111320,
    lng: origin.lng + x / (cos * 111320),
  }
}

/**
 * Closest point on the saved sidewalk, including the span between two locks.
 * `segmentIndex` is the vertex the snap leaves behind.
 */
export function nearestSidewalkPoint(from: LatLngLit, path: LatLngLit[]) {
  if (path.length < 2) return null
  let best: { point: LatLngLit; distanceM: number; segmentIndex: number } | null = null
  for (let i = 0; i < path.length - 1; i += 1) {
    const a = toLocalMeters(from, path[i])
    const b = toLocalMeters(from, path[i + 1])
    const abx = b.x - a.x
    const aby = b.y - a.y
    const ab2 = abx * abx + aby * aby
    const t = ab2 < 0.25 ? 0 : Math.min(1, Math.max(0, (-a.x * abx + -a.y * aby) / ab2))
    const x = a.x + abx * t
    const y = a.y + aby * t
    const distanceM = Math.hypot(x, y)
    if (!best || distanceM < best.distanceM) {
      best = { point: fromLocalMeters(from, x, y), distanceM, segmentIndex: i }
    }
  }
  return best
}

/**
 * Drive has stopped. Join the nearest mapped sidewalk lock, then follow the
 * saved points ahead. The join starts at the car so the line does not jump.
 */
export function walkFromNearestMappedPoint(
  from: LatLngLit,
  path: LatLngLit[],
  maxM = 250,
): LatLngLit[] | null {
  if (!path.length) return null
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < path.length; i += 1) {
    const distanceM = metersBetween(from, path[i])
    if (distanceM < bestD) {
      bestD = distanceM
      best = i
    }
  }
  if (bestD > maxM) return null
  const out: LatLngLit[] = []
  const push = (point: LatLngLit) => {
    if (!out.length || metersBetween(out[out.length - 1], point) > 1.2) out.push(point)
  }
  push(from)
  for (const point of path.slice(best)) push(point)
  return out.length > 1 ? out : null
}

function projectOntoSegment(origin: LatLngLit, a: LatLngLit, b: LatLngLit, point: LatLngLit) {
  const A = toLocalMeters(origin, a)
  const B = toLocalMeters(origin, b)
  const P = toLocalMeters(origin, point)
  const abx = B.x - A.x
  const aby = B.y - A.y
  const ab2 = abx * abx + aby * aby
  const t = ab2 < 0.25 ? 0 : Math.min(1, Math.max(0, ((P.x - A.x) * abx + (P.y - A.y) * aby) / ab2))
  return {
    t,
    distanceM: Math.hypot(P.x - (A.x + abx * t), P.y - (A.y + aby * t)),
    point: fromLocalMeters(origin, A.x + abx * t, A.y + aby * t),
  }
}

/**
 * Keep the Google/OSRM walk only until it first reaches a mapped sidewalk lock.
 * From that lock, follow the saved points. The Google line must not continue
 * across the building.
 */
export function handoffWalkToSidewalk(
  approach: LatLngLit[],
  stored: LatLngLit[],
  joinM = SIDEWALK_JOIN_M,
): LatLngLit[] | null {
  if (approach.length < 2 || stored.length < 2) return null
  let cut: { index: number; t: number; lock: number; point: LatLngLit } | null = null
  for (let i = 0; i < approach.length - 1 && !cut; i += 1) {
    let bestT = Infinity
    let bestLock = 0
    let bestPoint = approach[i]
    let bestD = Infinity
    for (let j = 0; j < stored.length; j += 1) {
      const projected = projectOntoSegment(approach[0], approach[i], approach[i + 1], stored[j])
      if (projected.distanceM <= joinM && projected.t < bestT) {
        bestT = projected.t
        bestLock = j
        bestPoint = projected.point
        bestD = projected.distanceM
      }
    }
    if (bestD <= joinM) cut = { index: i, t: bestT, lock: bestLock, point: bestPoint }
  }
  if (!cut) return null
  const out = approach.slice(0, cut.index + 1).map((point) => ({ ...point }))
  const push = (point: LatLngLit) => {
    if (metersBetween(out[out.length - 1], point) > 1.2) out.push(point)
  }
  if (cut.t > 0.02) push(cut.point)
  for (const point of stored.slice(cut.lock)) push(point)
  return out.length > 1 ? out : null
}

function sidewalkBounds(stored: LatLngLit[], padM: number) {
  let minLat = Infinity
  let maxLat = -Infinity
  let minLng = Infinity
  let maxLng = -Infinity
  for (const point of stored) {
    minLat = Math.min(minLat, point.lat)
    maxLat = Math.max(maxLat, point.lat)
    minLng = Math.min(minLng, point.lng)
    maxLng = Math.max(maxLng, point.lng)
  }
  if (!Number.isFinite(minLat)) return null
  const padLat = padM / 111320
  const padLng = padM / (111320 * Math.cos((minLat * Math.PI) / 180) || 1)
  return {
    minLat: minLat - padLat,
    maxLat: maxLat + padLat,
    minLng: minLng - padLng,
    maxLng: maxLng + padLng,
  }
}

/**
 * Google’s walk leaves the pavement inside the complex. As soon as that line
 * enters the mapped sidewalk area, drop it and follow the saved points.
 */
export function enterMappedSidewalk(approach: LatLngLit[], stored: LatLngLit[]): LatLngLit[] | null {
  if (approach.length < 2 || stored.length < 2) return null
  const bounds = sidewalkBounds(stored, 15)
  if (!bounds) return null
  for (let i = 0; i < approach.length; i += 1) {
    const point = approach[i]
    const inside =
      point.lat >= bounds.minLat &&
      point.lat <= bounds.maxLat &&
      point.lng >= bounds.minLng &&
      point.lng <= bounds.maxLng
    if (!inside) continue
    const tail = walkFromNearestMappedPoint(point, stored, 80)
    if (!tail) return null
    const out = approach.slice(0, i).map((p) => ({ ...p }))
    for (const next of tail) {
      if (!out.length || metersBetween(out[out.length - 1], next) > 1.2) out.push(next)
    }
    return out.length > 1 ? out : null
  }
  return null
}

/**
 * Walk after the car stops. Join the nearest saved point only when it is beside
 * the stop. A longer straight line cuts across the building, so the line stays
 * on the saved points.
 */
export function walkInsideOnSavedPoints(from: LatLngLit, stored: LatLngLit[], maxJoinM = 25): LatLngLit[] {
  if (stored.length < 2) return stored.map((point) => ({ ...point }))
  const joined = walkFromNearestMappedPoint(from, stored, 500)
  if (!joined || joined.length < 2) return stored.map((point) => ({ ...point }))
  // A long straight join is the roof cut. Draw the saved route from its first point.
  if (metersBetween(joined[0], joined[1]) > maxJoinM) return stored.map((point) => ({ ...point }))
  return joined
}

/**
 * Google only outside the saved route. Inside, the line is the saved points in order.
 * A traveler already among those points follows them from the nearest one.
 */
export function lineOutsideThenSaved(
  from: LatLngLit,
  approach: LatLngLit[] | null | undefined,
  stored: LatLngLit[],
): LatLngLit[] {
  if (stored.length < 2) {
    return approach && approach.length > 1 ? approach.map((point) => ({ ...point })) : [{ ...from }]
  }
  const bounds = sidewalkBounds(stored, 20)
  const fromInside =
    bounds != null &&
    from.lat >= bounds.minLat &&
    from.lat <= bounds.maxLat &&
    from.lng >= bounds.minLng &&
    from.lng <= bounds.maxLng
  if (fromInside) return walkInsideOnSavedPoints(from, stored)
  const gate = stored[0]
  const out: LatLngLit[] = []
  const push = (point: LatLngLit) => {
    if (!out.length || metersBetween(out[out.length - 1], point) > 1.2) out.push({ ...point })
  }
  if (approach && approach.length > 1 && bounds) {
    let cut = approach.length
    for (let i = 0; i < approach.length; i += 1) {
      const point = approach[i]
      const inside =
        point.lat >= bounds.minLat &&
        point.lat <= bounds.maxLat &&
        point.lng >= bounds.minLng &&
        point.lng <= bounds.maxLng
      if (inside || metersBetween(point, gate) <= 40) {
        cut = i
        break
      }
    }
    for (const point of approach.slice(0, cut)) push(point)
  } else if (!bounds) {
    push(from)
  }
  // The saved route, from its first point. S1 is that first point.
  for (const point of stored) push(point)
  return out
}

/** Already on a mapped lock, or the Google walk trimmed onto the saved sidewalk. */
export function joinWalkAtSidewalk(
  from: LatLngLit,
  approach: LatLngLit[] | null | undefined,
  stored: LatLngLit[],
): LatLngLit[] | null {
  if (stored.length < 2) return null
  const beside = walkFromNearestMappedPoint(from, stored, 40)
  if (beside) return beside
  if (approach && approach.length > 1) {
    return enterMappedSidewalk(approach, stored) ?? handoffWalkToSidewalk(approach, stored)
  }
  return null
}

/**
 * Walk just started beside the car: a short join onto the nearest sidewalk point,
 * then the saved points ahead. Null when the sidewalk is still far away.
 */
export function snapWalkOntoSidewalk(
  from: LatLngLit,
  path: LatLngLit[],
  maxM = SIDEWALK_SNAP_M,
): LatLngLit[] | null {
  const snap = nearestSidewalkPoint(from, path)
  if (!snap || snap.distanceM > maxM) return null
  const out: LatLngLit[] = [from]
  const push = (point: LatLngLit) => {
    if (metersBetween(out[out.length - 1], point) > 1.2) out.push(point)
  }
  push(snap.point)
  for (const point of path.slice(snap.segmentIndex + 1)) push(point)
  return out.length > 1 ? out : null
}

/** From the traveler, keep the stored points ahead. Far from every point, return the full path. */
export function remainingInsidePath(from: LatLngLit, path: LatLngLit[], nearM = 55): LatLngLit[] {
  const snapped = snapWalkOntoSidewalk(from, path, nearM)
  if (snapped) return snapped
  return path.length >= 2 ? path : [from, ...path]
}

function isRealParkingStop(result: NavigateResult, origin: LatLngLit): LatLngLit | null {
  const p = result.parking
  if (!p || !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude)) return null
  const label = p.label || ''
  // Client on-site shortcuts — not a drive-to-parking stop.
  if (/already on site|start here|walk to entrance/i.test(label)) return null
  const pos = lit(p.latitude, p.longitude)
  if (metersBetween(origin, pos) <= 40) return null
  // Only when Navigate "Via parking" is on (stamped on origin by the demo app).
  if (result.origin.viaParking !== true) return null
  // Prefer Keiros DB parking (mode=database); still accept server parking when stamped viaParking.
  return pos
}

/**
 * Outdoor legs:
 * - Via parking: drive → lot, then walk pathways to the unit/building (entrance waypoint kept)
 * - Otherwise: drive toward the unit pin (brown-building destination), not a parking-lot entry
 */
export function resolveOutdoorLegs(result: NavigateResult): OutdoorPlan {
  // Session start (S pin) — never moved by live recalculation.
  const sessionOrigin = lit(result.origin.latitude, result.origin.longitude)
  // Remaining corridor may start at current GPS after a live recalculate.
  const lf = result.origin.liveFrom
  const corridorFrom =
    lf && Number.isFinite(lf.latitude) && Number.isFinite(lf.longitude)
      ? lit(lf.latitude, lf.longitude)
      : sessionOrigin
  const unit = lit(
    Number(result.destination.latitude ?? result.selection?.unit?.latitude),
    Number(result.destination.longitude ?? result.selection?.unit?.longitude),
  )
  const entrance = result.entrance
    ? lit(result.entrance.latitude, result.entrance.longitude)
    : unit

  const indoorContinues = Boolean(
    result.entrance &&
      ((result.map3d?.routeStops?.length ?? 0) > 1 || metersBetween(entrance, unit) > 8),
  )
  // Saved complex path. Walking uses it after the gate. Driving stays on Google to the unit.
  const handoff = result.insideRoute?.handoff
  const handoffLit =
    handoff && Number.isFinite(handoff.latitude) && Number.isFinite(handoff.longitude)
      ? lit(handoff.latitude, handoff.longitude)
      : null
  const parking = isRealParkingStop(result, sessionOrigin)
  const viaParking = Boolean(parking)
  // Live GPS mode is exclusive: walk → footpaths only; drive → roads/driveways only.
  const liveWalking =
    result.origin.liveTravelMode === 'walk' ||
    /live recalculate · walk/i.test(String(result.outdoor?.provider || ''))
  const liveDriving =
    result.origin.liveTravelMode === 'drive' ||
    /live recalculate · drive/i.test(String(result.outdoor?.provider || ''))
  // withLiveDrive on-site / short trips stamp walk geometry and zero drive steps.
  // Must NOT open a DRIVE leg (that re-fetched Google and painted a crow-flies chord).
  // Explicit Drive selection always wins over leftover walk geometry.
  const walkOnlyTrip =
    !liveDriving &&
    !liveWalking &&
    ((result.journey.driveSteps ?? 0) === 0 &&
      ((result.journey.walkSteps ?? 0) > 0 ||
        (result.walk?.geometry?.coordinates?.length ?? 0) > 1 ||
        /on-site|walk/i.test(String(result.outdoor?.provider || '')) ||
        /on-site walk|OSRM foot|pedestrian|street network/i.test(
          String(result.walk?.provider || ''),
        )))

  const walkingNow = liveWalking || walkOnlyTrip
  // Walk stops at the complex gate. Drive continues on Google roads inside the complex.
  const outdoorEnd =
    walkingNow && handoffLit
      ? result.insideRoute?.outside
        ? handoffLit
        : corridorFrom
      : unit
  const toEntranceM = Math.round(metersBetween(corridorFrom, outdoorEnd))

  const waypoints: OutdoorWaypoint[] = []
  if (parking && !liveWalking && !walkOnlyTrip) {
    waypoints.push({
      kind: 'parking',
      position: parking,
      label: result.parking?.label || 'Parking',
      fill: '#a855f7',
    })
  }
  if (indoorContinues && metersBetween(entrance, unit) > 5) {
    waypoints.push({
      kind: 'entrance',
      position: entrance,
      label: result.entrance?.label || 'Entry door',
      fill: '#22c55e',
    })
  }

  const legs: OutdoorLeg[] = []

  // Do NOT Google-route S → live GPS as a second blue drive (that forked with the
  // recalculated remaining path). OutdoorMap keeps the *actual* traveled corridor muted.

  if (liveWalking || walkOnlyTrip) {
    if (metersBetween(corridorFrom, outdoorEnd) > 8) {
      legs.push({
        id: liveWalking ? 'walk-live-to-destination' : 'walk-to-destination',
        mode: 'WALK',
        from: corridorFrom,
        to: outdoorEnd,
        label: 'Walk on sidewalks / pathways',
        color: WALK_COLOR,
      })
    }
  } else if (viaParking && parking) {
    legs.push({
      id: 'drive-to-parking',
      mode: 'DRIVE',
      from: corridorFrom,
      to: parking,
      label: 'Drive to parking',
      color: DRIVE_COLOR,
    })
    // Walk after parking — never while live-driving (that painted red on the blue road).
    if (
      !liveDriving &&
      metersBetween(parking, outdoorEnd) > AT_DESTINATION_M
    ) {
      legs.push({
        id: 'walk-parking-to-destination',
        mode: 'WALK',
        from: parking,
        to: outdoorEnd,
        label: 'Walk pathways to destination',
        color: WALK_COLOR,
      })
    }
  } else if (metersBetween(corridorFrom, outdoorEnd) > AT_DESTINATION_M) {
    legs.push({
      id: 'drive-to-destination',
      mode: 'DRIVE',
      from: corridorFrom,
      to: outdoorEnd,
      label: 'Drive toward destination',
      color: DRIVE_COLOR,
    })
  } else if (metersBetween(corridorFrom, outdoorEnd) > 8) {
    legs.push({
      id: 'walk-to-destination',
      mode: 'WALK',
      from: corridorFrom,
      to: outdoorEnd,
      label: 'Walk to destination',
      color: WALK_COLOR,
    })
  }

  return {
    legs,
    waypoints,
    viaParking: viaParking && !liveWalking,
    policy: liveWalking
      ? 'live-walk-sidewalks'
      : viaParking
        ? 'drive-to-parking-then-walk-pathways'
        : legs.length === 0
          ? 'at-destination'
          : indoorContinues
            ? 'drive-then-walk-to-entrance'
            : 'drive-then-walk-to-destination',
    toEntranceM,
  }
}
