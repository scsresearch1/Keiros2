/** Stored inside-complex / inside-apartment paths. Outdoor Google/OSM stays outside this module. */

const INSIDE_M = 55

function norm(value) {
  return String(value || '').trim().toUpperCase()
}

export function haversineMeters(a, b) {
  const R = 6371000
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(b.latitude - a.latitude)
  const dLng = toRad(b.longitude - a.longitude)
  const lat1 = toRad(a.latitude)
  const lat2 = toRad(b.latitude)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

function hasCoords(loc) {
  return (
    Number.isFinite(loc?.latitude) &&
    Number.isFinite(loc?.longitude) &&
    !(loc.latitude === 0 && loc.longitude === 0)
  )
}

function pointToken(value) {
  const text = norm(value)
  const hit = text.match(/\b([SD]\d+)\b/)
  return hit ? hit[1] : text
}

function samePoint(loc, raw) {
  const code = norm(raw)
  if (!code || !loc) return false
  const token = pointToken(raw)
  const name = norm(loc.name)
  const locCode = norm(loc.code)
  if (name === code || locCode === code) return true
  if (loc.id && norm(loc.id) === code) return true
  if (token && (pointToken(loc.name) === token || pointToken(loc.code) === token)) return true
  return false
}

function samePlace(route, complexId) {
  const want = norm(complexId)
  if (!want) return false
  return norm(route?.complexId) === want || norm(route?.propertyId) === want
}

export function pickStoredRoute(routes, unit, complexId, buildingId) {
  const names = new Set(
    [norm(unit?.name), norm(unit?.code), pointToken(unit?.name), pointToken(unit?.code)].filter(Boolean),
  )
  const active = (routes || []).filter(
    (route) =>
      norm(route?.status) !== 'DISABLED' &&
      Array.isArray(route.nodeNames) &&
      route.nodeNames.length >= 2,
  )
  const hits = active.filter((route) => {
    const lastRaw = route.nodeNames[route.nodeNames.length - 1]
    const last = norm(lastRaw)
    const dest = norm(route.destinationName || route.name)
    const nameHit =
      names.has(last) ||
      names.has(pointToken(lastRaw)) ||
      names.has(dest) ||
      names.has(pointToken(dest)) ||
      route.toLocationId === unit?.id
    if (!nameHit) return false
    const scope = norm(route.scope)
    if (scope === 'APARTMENT') {
      if (buildingId && route.buildingId === buildingId) return true
      return samePlace(route, complexId)
    }
    if (scope === 'COMPLEX') return samePlace(route, complexId)
    return samePlace(route, complexId)
  })
  return (
    hits.find((route) => norm(route.scope) === 'APARTMENT' && route.buildingId === buildingId) ||
    hits.find((route) => norm(route.scope) === 'COMPLEX') ||
    hits[0] ||
    null
  )
}

function sidewalkNumber(loc) {
  const text = `${loc?.code || ''} ${loc?.name || ''}`
  const hit = text.match(/\bS(\d+)\b/i)
  return hit ? Number(hit[1]) : null
}

function isSidewalkLocation(loc, buildingName) {
  if (/^sidewalks?$/i.test(String(buildingName || '').trim())) return true
  if (norm(loc?.type) === 'SIDEWALK') return true
  return sidewalkNumber(loc) != null
}

/** Complex sidewalk route that passes the unit, when the destination name does not match a saved route. */
export function pickSidewalkRoute(routes, locations, unit, complexId) {
  if (!unit || !hasCoords(unit)) return null
  const active = (routes || []).filter(
    (route) =>
      norm(route?.status) !== 'DISABLED' &&
      Array.isArray(route.nodeNames) &&
      route.nodeNames.length >= 2 &&
      samePlace(route, complexId),
  )
  let best = null
  let bestD = Infinity
  for (const route of active) {
    const stops = resolveStoredStops(route.nodeNames, locations, complexId)
    if (!stops) continue
    for (const stop of stops) {
      const distanceM = haversineMeters(unit, stop)
      if (distanceM < bestD) {
        bestD = distanceM
        best = { route, stops }
      }
    }
  }
  return best && bestD <= 90 ? best : null
}

/**
 * Ordered sidewalk locks for this complex (S01, S02, …).
 * The unit is added only when a lock is already beside it, so the join stays on the path.
 */
export function fallbackSidewalkStops(locations, buildings, complexId, unit) {
  const buildingName = new Map((buildings || []).map((building) => [building.id, building.name]))
  const pool = (locations || []).filter(
    (loc) =>
      hasCoords(loc) &&
      (!complexId || loc.complexId === complexId || loc.propertyId === complexId) &&
      isSidewalkLocation(loc, buildingName.get(loc.buildingId)),
  )
  pool.sort((a, b) => {
    const na = sidewalkNumber(a)
    const nb = sidewalkNumber(b)
    if (na != null && nb != null && na !== nb) return na - nb
    if (na != null) return -1
    if (nb != null) return 1
    return String(a.name || '').localeCompare(String(b.name || ''))
  })
  let stops = []
  for (const loc of pool) {
    if (stops[stops.length - 1]?.id === loc.id) continue
    stops.push(loc)
  }
  if (unit && hasCoords(unit) && !stops.some((stop) => stop.id === unit.id)) {
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < stops.length; i += 1) {
      const distanceM = haversineMeters(unit, stops[i])
      if (distanceM < bestD) {
        bestD = distanceM
        best = i
      }
    }
    if (bestD <= 30) {
      stops = stops.slice(0, best + 1)
      stops.push(unit)
    }
  }
  return stops.length >= 2 ? stops : null
}

export function resolveStoredStops(nodeNames, locations, complexId) {
  const pool = (locations || []).filter(
    (loc) => !complexId || loc.complexId === complexId || loc.propertyId === complexId,
  )
  const stops = []
  for (const raw of nodeNames || []) {
    const hit = pool.find((loc) => samePoint(loc, raw) && hasCoords(loc))
    if (!hit) continue
    if (stops[stops.length - 1]?.id === hit.id) continue
    stops.push(hit)
  }
  return stops.length >= 2 ? stops : null
}

export function clipStoredPath(origin, stops) {
  if (!origin || !Number.isFinite(origin.latitude) || !Number.isFinite(origin.longitude)) {
    return { stops, outside: true, handoff: stops[0] }
  }
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < stops.length; i += 1) {
    const d = haversineMeters(origin, stops[i])
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  if (bestD <= INSIDE_M) {
    let sliced = stops.slice(best)
    if (sliced.length < 2) sliced = stops.slice(Math.max(0, stops.length - 2))
    return { stops: sliced, outside: false, handoff: sliced[0] }
  }
  return { stops, outside: true, handoff: stops[0] }
}

/** S118 / S218: one floor digit plus the stair column. S18 stays a sidewalk point. */
function stairLanding(name) {
  const hit = String(name || '')
    .toUpperCase()
    .match(/\bS(\d)(\d{2})\b/)
  if (!hit) return null
  return { floor: Number(hit[1]), column: hit[2] }
}

function stopCode(stop) {
  return `${stop?.code || ''} ${stop?.name || ''}`
}

function bearingDeg(a, b) {
  const toRad = (d) => (d * Math.PI) / 180
  const φ1 = toRad(a.latitude)
  const φ2 = toRad(b.latitude)
  const Δλ = toRad(b.longitude - a.longitude)
  const y = Math.sin(Δλ) * Math.cos(φ2)
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ)
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

function signedTurn(fromBearing, toBearing) {
  return ((toBearing - fromBearing + 540) % 360) - 180
}

function straightDistancePhrase(distanceM) {
  const meters = Number(distanceM) || 0
  const miles = meters / 1609.344
  if (miles >= 0.1) {
    if (miles < 10) return `${miles.toFixed(1)} miles`
    return `${Math.round(miles)} miles`
  }
  const feet = Math.max(5, Math.round((meters * 3.280839895) / 5) * 5)
  return `${feet} feet`
}

/** Cue for a saved point. Stair landings say to use the stairs. Other points speak like a map. */
function cueForStoredStop(stops, i) {
  const stop = stops[i]
  const prev = stops[i - 1]
  const next = stops[i + 1]
  const here = stairLanding(stopCode(stop))
  const prevStair = prev ? stairLanding(stopCode(prev)) : null
  const nextStair = next ? stairLanding(stopCode(next)) : null
  if (here && i > 0 && i < stops.length - 1) {
    if (!prevStair || prevStair.column !== here.column) {
      return { instruction: 'Take the stairs', title: 'Inside · Stairs', maneuver: 'stairs' }
    }
    if (here.floor > prevStair.floor) {
      return { instruction: 'Continue up the stairs', title: 'Inside · Stairs', maneuver: 'stairs' }
    }
    if (here.floor < prevStair.floor) {
      return { instruction: 'Continue down the stairs', title: 'Inside · Stairs', maneuver: 'stairs' }
    }
    return { instruction: 'Continue on the stairs', title: 'Inside · Stairs', maneuver: 'stairs' }
  }
  if (!here && nextStair && i > 0 && i < stops.length - 1) {
    return { instruction: 'Continue to the stairs', title: 'Inside · Stairs', maneuver: 'stairs' }
  }
  if (i === stops.length - 1) {
    return { instruction: 'Arrive at your destination', title: 'Inside · Arrive', maneuver: 'arrive' }
  }
  const dist = i === 0 && next ? haversineMeters(stop, next) : prev ? haversineMeters(prev, stop) : 0
  if (i >= 2 && prev && stops[i - 2]) {
    const delta = signedTurn(bearingDeg(stops[i - 2], prev), bearingDeg(prev, stop))
    if (delta >= 25) return { instruction: 'Turn right', title: 'Inside · Right', maneuver: 'right' }
    if (delta <= -25) return { instruction: 'Turn left', title: 'Inside · Left', maneuver: 'left' }
  }
  return {
    instruction: `Go straight for ${straightDistancePhrase(dist)}`,
    title: 'Inside · Straight',
    maneuver: 'straight',
  }
}

export function journeyFromStops(stops) {
  let distanceM = 0
  for (let i = 1; i < stops.length; i += 1) distanceM += haversineMeters(stops[i - 1], stops[i])
  distanceM = Math.round(distanceM)
  const floors = new Set(stops.map((stop) => stop.floorId)).size
  const floorChanges = Math.max(0, floors - 1)
  const walkMinutes = Math.round(((distanceM / 1.25) / 60 + floorChanges * 0.55) * 10) / 10
  return {
    stops,
    distanceM,
    walkMinutes,
    floorChanges,
    entry: stops[0],
    cues: stops.map((stop, i) => {
      const stair = cueForStoredStop(stops, i)
      return {
        instruction: stair.instruction,
        title: stair.title,
        maneuver: stair.maneuver,
        distanceM: i === 0 ? 0 : Math.round(haversineMeters(stops[i - 1], stop)),
      }
    }),
  }
}
