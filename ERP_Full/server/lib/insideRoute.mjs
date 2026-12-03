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

export function pickStoredRoute(routes, unit, complexId, buildingId) {
  const names = new Set([norm(unit?.name), norm(unit?.code)].filter(Boolean))
  const active = (routes || []).filter(
    (route) => route?.status === 'Active' && Array.isArray(route.nodeNames) && route.nodeNames.length >= 2,
  )
  const hits = active.filter((route) => {
    const last = norm(route.nodeNames[route.nodeNames.length - 1])
    const dest = norm(route.destinationName)
    const nameHit = names.has(last) || names.has(dest) || route.toLocationId === unit?.id
    if (!nameHit) return false
    if (route.scope === 'apartment') return Boolean(buildingId) && route.buildingId === buildingId
    if (route.scope === 'complex') return Boolean(complexId) && route.complexId === complexId
    return route.complexId === complexId
  })
  return hits.find((route) => route.scope === 'apartment') || hits.find((route) => route.scope === 'complex') || null
}

export function resolveStoredStops(nodeNames, locations, complexId) {
  const pool = (locations || []).filter((loc) => !complexId || loc.complexId === complexId)
  const stops = []
  for (const raw of nodeNames || []) {
    const code = norm(raw)
    const hit = pool.find((loc) => norm(loc.name) === code && hasCoords(loc))
    if (!hit) return null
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
