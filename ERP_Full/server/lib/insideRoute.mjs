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
      norm(route?.status) === 'ACTIVE' &&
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

export function resolveStoredStops(nodeNames, locations, complexId) {
  const pool = (locations || []).filter(
    (loc) => !complexId || loc.complexId === complexId || loc.propertyId === complexId,
  )
  const stops = []
  for (const raw of nodeNames || []) {
    const hit = pool.find((loc) => samePoint(loc, raw) && hasCoords(loc))
    if (!hit) return null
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
    cues: stops.map((stop, i) => ({
      instruction:
        i === 0
          ? `Follow the complex path from ${stop.name}`
          : i === stops.length - 1
            ? `Arrive at ${stop.name}`
            : `Continue to ${stop.name}`,
      title: `Inside · ${stop.name}`,
      maneuver: i === stops.length - 1 ? 'arrive' : 'straight',
      distanceM: i === 0 ? 0 : Math.round(haversineMeters(stops[i - 1], stop)),
    })),
  }
}
