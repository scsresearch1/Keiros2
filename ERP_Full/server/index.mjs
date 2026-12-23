import express from 'express'
import cors from 'cors'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import dotenv from 'dotenv'
import { loadCollection, loadDoc, upsert, isUsingLocalFallback, dataSourceLabel } from './lib/firebase.mjs'
import {
  authenticateApiKey,
  extractApiKey,
  mintAccessScanToken,
  requireScope,
  scanTokenExpiresAt,
} from './lib/auth.mjs'
import {
  buildIndoorExitJourney,
  buildIndoorJourney,
  buildIndoorSteps,
  buildPointJourney,
  haversineMeters,
  orderTourStops,
  serializeStop,
} from './lib/indoor.mjs'
import {
  clipStoredPath,
  fallbackSidewalkStops,
  journeyFromStops,
  pickSidewalkRoute,
  pickStoredRoute,
  resolveStoredStops,
} from './lib/insideRoute.mjs'
import {
  fetchDriveRoute,
  fetchWeather,
  offsetMiles,
  milesBetween,
  MILES_START,
  chooseArrival,
  choosePointToPoint,
  buildJourneySteps,
  alignDriveWithParking,
} from './lib/outdoor.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: resolve(__dirname, '.env') })
const deployEnv = resolve(__dirname, '..', '..', 'DeployCDCI', '.env')
if (existsSync(deployEnv)) dotenv.config({ path: deployEnv, override: false })

const PORT = Number(process.env.PORT || 8787)
const CORS_ORIGINS = String(
  process.env.CORS_ORIGINS ||
    'http://localhost:5174,http://127.0.0.1:5174,http://localhost:5175,http://127.0.0.1:5175',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const app = express()
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || CORS_ORIGINS.includes('*') || CORS_ORIGINS.includes(origin)) return cb(null, true)
      return cb(null, false)
    },
    exposedHeaders: ['X-Request-Id'],
  }),
)
app.use(express.json({ limit: '1mb' }))

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19)
}

/** Named mapped points only — no lat/lng, no GPS trail. */
function compactPathPoint(stop, kind) {
  if (!stop) return null
  const name = String(stop.name || stop.code || '').trim()
  if (!name) return null
  return {
    id: String(stop.id || name),
    name,
    floorLabel: String(stop.floorLabel || ''),
    buildingName: String(stop.buildingName || ''),
    kind: kind || 'inside',
  }
}

function buildSessionPathPoints({ startLabel, indoorExit, indoor, unit, at }) {
  const points = []
  const seen = new Set()
  function push(stop, kind) {
    const point = compactPathPoint(stop, kind)
    if (!point || seen.has(point.id)) return
    seen.add(point.id)
    points.push(point)
  }
  points.push({
    id: 'start',
    name: startLabel || 'Start',
    floorLabel: '',
    buildingName: '',
    kind: 'start',
    reachedAt: at,
  })
  seen.add('start')
  for (const stop of indoorExit?.stops || []) push(stop, 'exit')
  const inside = Array.isArray(indoor?.stops) ? indoor.stops : []
  inside.forEach((stop, index) => {
    push(stop, index === inside.length - 1 ? 'unit' : 'inside')
  })
  if (unit) push(unit, 'unit')
  return points
}

function stampPathPoints(pathPoints, throughIndex, at) {
  if (!Array.isArray(pathPoints) || !pathPoints.length) return pathPoints || []
  return pathPoints.map((point, index) => {
    if (index > throughIndex || point?.reachedAt) return point
    return { ...point, reachedAt: at }
  })
}

function requestId() {
  return `nav-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

async function logApiCall({ auth, method, path, status, durationMs, meta }) {
  const id = `al-${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
  await upsert('api_logs', id, {
    id,
    timestamp: stamp(),
    apiClientId: auth?.apiClientId ?? 'unknown',
    clientName: auth?.clientName ?? 'Unknown',
    method,
    path,
    status,
    durationMs,
    meta: meta ?? null,
    apiKeyId: auth?.apiKeyId ?? null,
  })

  if (auth?.apiClientId) {
    const usageRows = await loadCollection('api_usage_stats')
    const endpoint = path.split('?')[0]
    let row = usageRows.find((u) => u.apiClientId === auth.apiClientId && u.endpoint === endpoint)
    if (!row) {
      row = {
        id: `aus-${Date.now().toString(36)}`,
        apiClientId: auth.apiClientId,
        clientName: auth.clientName,
        endpoint,
        requests: 0,
        errors: 0,
        p95Ms: durationMs,
      }
    }
    row.requests += 1
    if (status >= 400) row.errors += 1
    row.p95Ms = Math.round(row.p95Ms * 0.85 + durationMs * 0.15)
    row.clientName = auth.clientName
    await upsert('api_usage_stats', row.id, row)
  }
}

async function withAuth(req, res, neededScope, handler) {
  const started = Date.now()
  const rid = requestId()
  res.setHeader('X-Request-Id', rid)
  let auth = null
  try {
    auth = await authenticateApiKey(extractApiKey(req))
    if (!auth.ok) {
      await logApiCall({
        auth: null,
        method: req.method,
        path: req.path,
        status: auth.status,
        durationMs: Date.now() - started,
        meta: { error: auth.error, requestId: rid },
      })
      return res.status(auth.status).json({ error: auth.error, requestId: rid })
    }
    if (neededScope && !requireScope(auth, neededScope)) {
      await logApiCall({
        auth,
        method: req.method,
        path: req.path,
        status: 403,
        durationMs: Date.now() - started,
        meta: { error: 'insufficient_scope', requestId: rid },
      })
      return res.status(403).json({ error: 'API key lacks required scope', requestId: rid })
    }
    const result = await handler(auth, rid)
    if (!result?.skipLog) {
      await logApiCall({
        auth,
        method: req.method,
        path: req.path,
        status: 200,
        durationMs: Date.now() - started,
        meta: {
          requestId: rid,
          apiKeyId: auth.apiKeyId,
          authMode: auth.authMode,
          ...(result?.logMeta || {}),
        },
      })
    }
    return res.json({ ...result.body, requestId: rid, durationMs: Date.now() - started })
  } catch (err) {
    const status = Number(err?.status) || 500
    if (status >= 500) console.error(err)
    await logApiCall({
      auth,
      method: req.method,
      path: req.path,
      status,
      durationMs: Date.now() - started,
      meta: { error: String(err instanceof Error ? err.message : err), requestId: rid },
    })
    return res.status(status).json({
      error:
        status === 503
          ? err instanceof Error
            ? err.message
            : 'Service temporarily unavailable'
          : status >= 500
            ? 'Internal server error'
            : err instanceof Error
              ? err.message
              : String(err),
      detail: err instanceof Error ? err.message : String(err),
      requestId: rid,
    })
  }
}

app.get('/api/health', (_req, res) => {
  const mode = typeof dataSourceLabel === 'function' ? dataSourceLabel() : isUsingLocalFallback() ? 'local-seed' : 'firestore'
  res.json({
    ok: true,
    service: 'keiros-erp-api',
    time: stamp(),
    startOffsetMiles: MILES_START,
    dataMode: mode,
    firestoreLive: mode === 'firestore' || mode === 'firestore-cache',
  })
})

function cleanVisitorLabel(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

function cleanOriginLabel(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
}

function normalizeAccessCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
}

function cleanPhone(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[^\d+().\-\s]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24)
}

/** A QR scan token may only open the property stored on that code. */
function propertyAllowed(auth, ids) {
  if (!auth?.propertyId) return true
  const allowed = String(auth.propertyId)
  return ids.filter((id) => id != null && String(id).length > 0).some((id) => String(id) === allowed)
}

/** Indoor exit and destination routing may only use pins from the trip property. */
function onTripProperty(loc, building, complex, unit, auth) {
  if (!loc) return false
  if (!propertyAllowed(auth, [loc.propertyId, loc.complexId, loc.buildingId])) return false
  const ids = [complex?.id, building?.complexId, building?.id, unit?.complexId, unit?.propertyId, unit?.buildingId]
    .filter((id) => id != null && String(id).length > 0)
    .map(String)
  return [loc.complexId, loc.propertyId, loc.buildingId].some((id) => id != null && ids.includes(String(id)))
}

function codeIsActive(row, now = Date.now()) {
  const status = String(row?.status || '')
  if (!row || status === 'Revoked' || status === 'Expired' || (status && status !== 'Active')) return false
  if (row.expiresAt) {
    const exp = new Date(`${row.expiresAt}T23:59:59`)
    if (!Number.isNaN(exp.getTime()) && exp.getTime() < now) return false
  }
  return Boolean(row.apiKeyId)
}

function propertyCard(code, complex, building) {
  const name = complex?.name || building?.name || code.propertyName || 'Property'
  const address = complex?.address || building?.address || ''
  const city = complex?.city || building?.city || ''
  return {
    propertyId: code.propertyId,
    name,
    address,
    city,
    code: code.code,
    label: code.label || null,
  }
}

async function resolveAccessCode(raw) {
  const code = normalizeAccessCode(raw)
  if (!code) {
    const err = new Error('Property code is required')
    err.status = 400
    throw err
  }

  const [codes, complexes] = await Promise.all([
    loadCollection('property_codes'),
    loadCollection('complexes'),
  ])

  const row = codes.find((c) => normalizeAccessCode(c.code) === code)
  if (!row) {
    const err = new Error('Invalid or inactive property code')
    err.status = 404
    throw err
  }

  const status = String(row.status || '')
  if (status === 'Revoked') {
    const err = new Error('This property code has been revoked')
    err.status = 403
    throw err
  }
  if (status === 'Expired') {
    const err = new Error('This property code has expired')
    err.status = 403
    throw err
  }

  if (row.expiresAt) {
    const exp = new Date(`${row.expiresAt}T23:59:59`)
    if (!Number.isNaN(exp.getTime()) && exp.getTime() < Date.now()) {
      const err = new Error('This property code has expired')
      err.status = 403
      throw err
    }
  }

  if (status && status !== 'Active') {
    const err = new Error('Invalid or inactive property code')
    err.status = 403
    throw err
  }

  const complex =
    complexes.find((c) => c.id === row.propertyId) ||
    complexes.find((c) => c.name === row.propertyName) ||
    null
  return { row, complex, code }
}

/** Scan sends a code. Search and recents send the property id of an active code. */
async function resolveAccessTarget(body) {
  const rawCode = body?.code
  if (rawCode && String(rawCode).trim()) return resolveAccessCode(rawCode)
  const propertyId = String(body?.propertyId || '').trim()
  if (!propertyId) {
    const err = new Error('Property code is required')
    err.status = 400
    throw err
  }
  const codes = await loadCollection('property_codes')
  const row = codes.find((item) => item.propertyId === propertyId && codeIsActive(item))
  if (!row) {
    const err = new Error('This property has no active access code')
    err.status = 404
    throw err
  }
  return resolveAccessCode(row.code)
}

async function bumpCodeUsage(row) {
  const usageRows = await loadCollection('code_usage')
  let usage = usageRows.find(
    (u) => u.propertyCodeId === row.id || normalizeAccessCode(u.code) === normalizeAccessCode(row.code),
  )
  if (!usage) {
    usage = {
      id: `cu-${Date.now().toString(36)}`,
      propertyCodeId: row.id,
      propertyId: row.propertyId,
      code: row.code,
      propertyName: row.propertyName,
      scans: 0,
      uniqueDevices: 0,
      lastUsed: stamp(),
    }
  }
  usage = {
    ...usage,
    scans: Number(usage.scans || 0) + 1,
    lastUsed: stamp(),
    propertyName: row.propertyName,
    code: row.code,
  }
  await upsert('code_usage', usage.id, usage)
}

function propertyAccessPayload(row, complex) {
  const address = complex?.address || ''
  const city = complex?.city || ''
  const stateMatch = address.match(/,\s*([A-Z]{2})\s*\d*$/i)
  return {
    code: row.code,
    propertyId: row.propertyId,
    complexId: complex?.id || row.propertyId,
    name: complex?.name || row.propertyName,
    city,
    state: stateMatch ? stateMatch[1].toUpperCase() : '',
    address,
    label: row.label || null,
    status: 'Active',
    expiresAt: row.expiresAt ?? null,
    apiClientName: row.apiClientName || null,
    apiKeyPrefix: row.keyPrefix || null,
  }
}

/**
 * Validate a Tour App / mobile property access code against ERP Property Codes.
 * Body: { code: string }
 */
app.post('/api/v1/access/validate', (req, res) =>
  withAuth(req, res, 'maps:read', async (auth, rid) => {
    const { row, complex } = await resolveAccessCode(req.body?.code)
    await bumpCodeUsage(row)
    return {
      body: {
        ok: true,
        requestId: rid,
        property: propertyAccessPayload(row, complex),
      },
      logMeta: { code: row.code, propertyId: row.propertyId, propertyName: row.propertyName },
    }
  }),
)

/**
 * iOS / Tour App scan bootstrap. No API key required — the property QR is the credential.
 * Body: { code?: string, propertyId?: string }
 * Returns a short-lived scan token bound to the API key assigned on the property code.
 */
app.post('/api/v1/access/open', async (req, res) => {
  const started = Date.now()
  const rid = requestId()
  res.setHeader('X-Request-Id', rid)
  try {
    const { row, complex } = await resolveAccessTarget(req.body || {})
    if (!row.apiKeyId) {
      const err = new Error('This property code has no API key. Assign one in Property Codes.')
      err.status = 403
      throw err
    }
    const keys = await loadCollection('api_keys')
    const mapped = keys.find((k) => k.id === row.apiKeyId)
    if (!mapped || mapped.status !== 'Active') {
      const err = new Error('The API key on this property code is inactive. Assign a new key in Property Codes.')
      err.status = 403
      throw err
    }
    await bumpCodeUsage(row)
    const apiKey = mintAccessScanToken(row.id, mapped)
    await logApiCall({
      auth: {
        apiClientId: mapped.apiClientId,
        clientName: mapped.clientName,
        apiKeyId: mapped.id,
      },
      method: 'POST',
      path: '/api/v1/access/open',
      status: 200,
      durationMs: Date.now() - started,
      meta: { requestId: rid, code: row.code, apiKeyId: mapped.id },
    })
    return res.json({
      ok: true,
      requestId: rid,
      durationMs: Date.now() - started,
      apiKey,
      expiresAt: scanTokenExpiresAt(apiKey),
      property: propertyAccessPayload(row, complex),
    })
  } catch (err) {
    const status = Number(err?.status) || 500
    if (status >= 500) console.error(err)
    await logApiCall({
      auth: null,
      method: 'POST',
      path: '/api/v1/access/open',
      status,
      durationMs: Date.now() - started,
      meta: { error: String(err instanceof Error ? err.message : err), requestId: rid },
    })
    return res.status(status).json({
      error: err instanceof Error ? err.message : String(err),
      requestId: rid,
    })
  }
})

app.get('/api/v1/properties/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase()
    if (q.length < 2) return res.json({ results: [] })
    const [codes, complexes, buildings] = await Promise.all([
      loadCollection('property_codes'),
      loadCollection('complexes'),
      loadCollection('buildings'),
    ])
    const seen = new Set()
    const results = []
    for (const code of codes) {
      if (!codeIsActive(code) || seen.has(code.propertyId)) continue
      const complex = complexes.find((row) => row.id === code.propertyId) || null
      const building = buildings.find((row) => row.id === code.propertyId) || null
      const card = propertyCard(code, complex, building)
      const hay = `${card.name} ${card.address} ${card.city} ${code.propertyName || ''}`.toLowerCase()
      if (!hay.includes(q)) continue
      seen.add(code.propertyId)
      results.push(card)
      if (results.length >= 12) break
    }
    return res.json({ results })
  } catch (err) {
    const status = Number(err?.status) || 500
    return res.status(status).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/v1/properties/nearby', async (req, res) => {
  try {
    const lat = Number(req.body?.latitude)
    const lng = Number(req.body?.longitude)
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'latitude and longitude are required' })
    }
    const [codes, complexes, buildings, locations] = await Promise.all([
      loadCollection('property_codes'),
      loadCollection('complexes'),
      loadCollection('buildings'),
      loadCollection('locations'),
    ])
    const here = { latitude: lat, longitude: lng }
    let best = null
    const seen = new Set()
    for (const code of codes) {
      if (!codeIsActive(code) || seen.has(code.propertyId)) continue
      seen.add(code.propertyId)
      let nearest = Infinity
      for (const loc of locations) {
        const locLat = Number(loc.latitude)
        const locLng = Number(loc.longitude)
        if (!Number.isFinite(locLat) || !Number.isFinite(locLng) || (locLat === 0 && locLng === 0)) continue
        const onProperty =
          loc.complexId === code.propertyId ||
          loc.propertyId === code.propertyId ||
          loc.buildingId === code.propertyId
        if (!onProperty) continue
        const meters = milesBetween(here, { latitude: locLat, longitude: locLng }) * 1609.344
        if (meters < nearest) nearest = meters
      }
      if (nearest <= 100 && (!best || nearest < best.distanceM)) {
        const complex = complexes.find((row) => row.id === code.propertyId) || null
        const building = buildings.find((row) => row.id === code.propertyId) || null
        best = { ...propertyCard(code, complex, building), distanceM: Math.round(nearest) }
      }
    }
    return res.json({ match: best })
  } catch (err) {
    const status = Number(err?.status) || 500
    return res.status(status).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/v1/visitors', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim()
    const name = cleanVisitorLabel(req.body?.name)
    const phone = cleanPhone(req.body?.phone)
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) {
      return res.status(400).json({ error: 'A visitor id is required' })
    }
    if (!name) return res.status(400).json({ error: 'Name is required' })
    const existing = await loadDoc('visitors', id)
    const now = stamp()
    const row = {
      id,
      name,
      phone: phone || null,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    }
    await upsert('visitors', id, row)
    return res.json({ ok: true, visitor: { id, name, phone: row.phone } })
  } catch (err) {
    const status = Number(err?.status) || 500
    return res.status(status).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.get('/api/v1/hierarchy', (req, res) =>
  withAuth(req, res, 'maps:read', async (auth) => {
    let [complexes, buildings, floors, locations] = await Promise.all([
      loadCollection('complexes'),
      loadCollection('buildings'),
      loadCollection('floors'),
      loadCollection('locations'),
    ])

    if (auth.propertyId) {
      const pid = String(auth.propertyId)
      complexes = complexes.filter((row) => row.id === pid)
      buildings = buildings.filter((row) => row.complexId === pid || row.id === pid)
      const buildingIds = new Set(buildings.map((row) => row.id))
      floors = floors.filter((row) => row.complexId === pid || buildingIds.has(row.buildingId))
      locations = locations.filter(
        (row) =>
          row.complexId === pid ||
          row.propertyId === pid ||
          buildingIds.has(row.buildingId) ||
          row.buildingId === pid,
      )
    }

    // Include every location with coordinates so the nav demo can reach the full DB.
    // Prefer mapped units first; still expose drafts so nothing looks "missing".
    const units = locations
      .filter(
        (l) =>
          Number.isFinite(Number(l.latitude)) &&
          Number.isFinite(Number(l.longitude)) &&
          !(Number(l.latitude) === 0 && Number(l.longitude) === 0),
      )
      .map((l) => ({
        id: l.id,
        name: l.name,
        type: l.type,
        code: l.code,
        floorId: l.floorId,
        floorLabel: l.floorLabel,
        buildingId: l.buildingId,
        buildingName: l.buildingName,
        complexId: l.complexId,
        complexName: l.complexName,
        latitude: l.latitude,
        longitude: l.longitude,
        elevation: l.elevation,
        mapped: l.mapped !== false,
      }))
      .sort((a, b) => Number(b.mapped) - Number(a.mapped) || String(a.name).localeCompare(String(b.name)))

    const unitCountByComplex = new Map()
    const unitCountByBuilding = new Map()
    for (const u of units) {
      if (u.complexId) unitCountByComplex.set(u.complexId, (unitCountByComplex.get(u.complexId) || 0) + 1)
      if (u.buildingId) unitCountByBuilding.set(u.buildingId, (unitCountByBuilding.get(u.buildingId) || 0) + 1)
    }

    // One complex per display name — keep the populated record when imports created duplicates.
    const buildingsByComplex = new Map()
    for (const b of buildings) {
      if (!b.complexId) continue
      buildingsByComplex.set(b.complexId, (buildingsByComplex.get(b.complexId) || 0) + 1)
    }
    // Also credit complexes referenced by unit.complexName when ids drifted.
    for (const u of units) {
      if (u.complexId) continue
      const named = complexes.find(
        (c) =>
          String(c.name || '')
            .trim()
            .toLowerCase() ===
          String(u.complexName || '')
            .trim()
            .toLowerCase(),
      )
      if (named) unitCountByComplex.set(named.id, (unitCountByComplex.get(named.id) || 0) + 1)
    }
    const bestByName = new Map()
    for (const c of complexes) {
      const key = String(c.name || '')
        .trim()
        .toLowerCase()
      const score = (buildingsByComplex.get(c.id) || 0) * 1000 + (unitCountByComplex.get(c.id) || 0)
      const prev = bestByName.get(key)
      if (!prev || score > prev.score) bestByName.set(key, { id: c.id, score })
    }
    const keepComplexIds = new Set([...bestByName.values()].map((row) => row.id))
    // Never drop a complex that still has buildings or units.
    for (const c of complexes) {
      if ((buildingsByComplex.get(c.id) || 0) > 0 || (unitCountByComplex.get(c.id) || 0) > 0) {
        keepComplexIds.add(c.id)
      }
    }

    return {
      body: {
        dataMode: typeof dataSourceLabel === 'function' ? dataSourceLabel() : undefined,
        complexes: complexes
          .filter((c) => keepComplexIds.has(c.id))
          .map((c) => ({
            id: c.id,
            name: c.name,
            city: c.city,
            status: c.status,
            address: c.address,
            buildingCount: buildingsByComplex.get(c.id) || 0,
            unitCount: unitCountByComplex.get(c.id) || 0,
          })),
        buildings: buildings.map((b) => ({
          id: b.id,
          name: b.name,
          complexId: b.complexId,
          complexName: b.complexName,
          floors: b.floors,
          status: b.status,
          city: b.city,
          unitCount: unitCountByBuilding.get(b.id) || 0,
        })),
        floors: floors.map((f) => ({
          id: f.id,
          label: f.label,
          level: f.level,
          buildingId: f.buildingId,
          buildingName: f.buildingName,
          complexId: f.complexId,
          complexName: f.complexName,
        })),
        units,
      },
      logMeta: {
        complexes: keepComplexIds.size,
        buildings: buildings.length,
        floors: floors.length,
        units: units.length,
        locationsTotal: locations.length,
      },
    }
  }),
)

app.post('/api/v1/navigate', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'routes:read') && !requireScope(auth, 'maps:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const { complexId, buildingId, floorId, unitId, locationId } = req.body || {}
    const targetId = String(unitId || locationId || '').trim()
    if (!buildingId || !floorId || !targetId) {
      const err = new Error('buildingId, floorId, and unitId are required')
      err.status = 400
      throw err
    }

    const [buildings, floors, locations, complexes, routes] = await Promise.all([
      loadCollection('buildings'),
      loadCollection('floors'),
      loadCollection('locations'),
      loadCollection('complexes'),
      loadCollection('routes'),
    ])

    const building = buildings.find((b) => b.id === buildingId)
    const floor = floors.find((f) => f.id === floorId)
    const unit = locations.find((l) => l.id === targetId)

    if (!building || !floor || !unit) {
      const err = new Error('Complex / building / floor / unit not found in Firestore')
      err.status = 404
      throw err
    }
    if (unit.buildingId !== building.id || unit.floorId !== floor.id) {
      const err = new Error('Unit does not belong to the selected building/floor')
      err.status = 400
      throw err
    }
    if (complexId && building.complexId && building.complexId !== complexId) {
      const err = new Error('Building does not belong to the selected complex')
      err.status = 400
      throw err
    }
    if (
      !propertyAllowed(auth, [
        building.complexId,
        building.id,
        floor.complexId,
        floor.buildingId,
        unit.complexId,
        unit.propertyId,
        unit.buildingId,
      ])
    ) {
      const err = new Error('This access key is for a different property')
      err.status = 403
      throw err
    }

    const complex =
      complexes.find((c) => c.id === (complexId || building.complexId || unit.complexId)) ?? null

    // Prefer mapped locations on this property only. A nearby pin from another
    // building must not start the trip with that building's indoor exit.
    const indoorPool = locations.filter((l) => l.mapped !== false && onTripProperty(l, building, complex, unit, auth))
    const accessible = req.body?.accessible === true
    let indoor = buildIndoorJourney(unit, indoorPool, { accessible })
    const complexKey = complex?.id || building.complexId || unit.complexId || null
    let pickedRoute = pickStoredRoute(routes, unit, complexKey, building.id)
    let resolvedStops = pickedRoute ? resolveStoredStops(pickedRoute.nodeNames, locations, complexKey) : null
    if (!resolvedStops) {
      const near = pickSidewalkRoute(routes, locations, unit, complexKey)
      if (near) {
        pickedRoute = near.route
        resolvedStops = near.stops
      }
    }
    if (!resolvedStops) {
      resolvedStops = fallbackSidewalkStops(locations, buildings, complexKey, unit)
      if (resolvedStops) {
        pickedRoute = {
          id: `sidewalk-${complexKey || building.id}`,
          name: 'Sidewalk',
          scope: 'complex',
          destinationName: unit.name,
        }
      }
    }
    const startModeRaw = req.body?.startMode === 'custom' ? 'custom' : req.body?.startMode === 'live' ? 'live' : 'demo'
    const bodyLatEarly = Number(req.body?.originLatitude)
    const bodyLngEarly = Number(req.body?.originLongitude)
    const explicitOrigin =
      startModeRaw !== 'demo' &&
      Number.isFinite(bodyLatEarly) &&
      Number.isFinite(bodyLngEarly)
        ? { latitude: bodyLatEarly, longitude: bodyLngEarly }
        : null
    let insideRoute = null
    if (resolvedStops) {
      const clipped = clipStoredPath(explicitOrigin, resolvedStops)
      indoor = journeyFromStops(clipped.stops)
      insideRoute = {
        id: pickedRoute.id,
        name: pickedRoute.name || pickedRoute.destinationName,
        scope: pickedRoute.scope || 'complex',
        outside: clipped.outside,
        handoff: {
          latitude: clipped.handoff.latitude,
          longitude: clipped.handoff.longitude,
          name: clipped.handoff.name || 'Complex path',
        },
        stops: clipped.stops.map(serializeStop),
      }
    }
    const entry = indoor.entry || {
      latitude: unit.latitude,
      longitude: unit.longitude,
      name: 'Building entrance',
    }
    const destination = {
      latitude: unit.latitude,
      longitude: unit.longitude,
    }
    const bodyLat = Number(req.body?.originLatitude)
    const bodyLng = Number(req.body?.originLongitude)
    const coordsOk =
      Number.isFinite(bodyLat) &&
      Number.isFinite(bodyLng) &&
      Math.abs(bodyLat) <= 90 &&
      Math.abs(bodyLng) <= 180
    const requestedStart =
      req.body?.startMode === 'custom' ? 'custom' : req.body?.startMode === 'live' ? 'live' : 'demo'
    if (requestedStart !== 'demo' && !coordsOk) {
      const err = new Error(
        requestedStart === 'custom'
          ? 'A starting location is required'
          : 'Current location is required for Live',
      )
      err.status = 400
      throw err
    }
    const explicitStart = requestedStart !== 'demo'
    // Default: point-to-point start → unit. Parking only when explicitly requested.
    const viaParking =
      req.body?.viaParking === true ||
      req.body?.includeParking === true ||
      String(req.body?.arrivalMode || '').toLowerCase() === 'drive-park-walk'
    const entrancePoint = {
      latitude: entry.latitude,
      longitude: entry.longitude,
      name: entry.name || 'Building entrance',
    }
    // Indoor still starts at the entry door. Outdoor D / drive target is the unit
    // (building destination) — entrance pins can sit in a parking aisle (Fig Garden).
    const indoorContinues =
      (indoor.stops?.length ?? 0) > 1 ||
      (entry?.id && unit?.id && entry.id !== unit.id) ||
      String(unit.floorLabel || '').toUpperCase() !== 'L01'
    // Drive stays on Google all the way to the unit, including roads inside the complex.
    // Walking switches to the stored Firebase points at the gate (insideRoute.handoff).
    const routeTarget = viaParking
      ? {
          latitude: entrancePoint.latitude,
          longitude: entrancePoint.longitude,
        }
      : {
          latitude: unit.latitude,
          longitude: unit.longitude,
        }
    const origin = explicitStart
      ? { latitude: bodyLat, longitude: bodyLng }
      : offsetMiles(
          routeTarget.latitude,
          routeTarget.longitude,
          viaParking ? MILES_START : Math.min(MILES_START, 0.45),
          315,
        )
    const chosenLabel = cleanOriginLabel(req.body?.originLabel)
    const startMode = explicitStart ? requestedStart : 'demo'

    // If the live/custom start is inside a mapped building, plan exit indoor first.
    // Outdoor corridor then begins at that building's exit door (not the indoor pin).
    const indoorExit = explicitStart
      ? buildIndoorExitJourney(origin, indoorPool, { accessible })
      : null
    const outdoorStart =
      indoorExit?.exit &&
      Number.isFinite(indoorExit.exit.latitude) &&
      Number.isFinite(indoorExit.exit.longitude)
        ? {
            latitude: indoorExit.exit.latitude,
            longitude: indoorExit.exit.longitude,
          }
        : origin

    const weatherPromise = fetchWeather(destination.latitude, destination.longitude)
    let parking
    let drive
    let walk
    let arrivalMode
    let outdoorNote
    if (viaParking) {
      // Prefer Parking locations from our database (e.g. "Black truck"), not Google/OSM lots.
      const complexKey = complex?.id || building.complexId || unit.complexId || null
      const bodyParkId = req.body?.parkingId ? String(req.body.parkingId) : ''
      const bodyParkLat = Number(req.body?.parkingLatitude)
      const bodyParkLng = Number(req.body?.parkingLongitude)
      let dbParking = null
      if (
        Number.isFinite(bodyParkLat) &&
        Number.isFinite(bodyParkLng) &&
        Math.abs(bodyParkLat) <= 90 &&
        Math.abs(bodyParkLng) <= 180
      ) {
        dbParking = {
          id: bodyParkId || null,
          latitude: bodyParkLat,
          longitude: bodyParkLng,
          label: cleanOriginLabel(req.body?.parkingLabel) || 'Parking',
        }
      } else {
        const parkPool = locations.filter((l) => {
          if (String(l.type || '') !== 'Parking') return false
          if (!Number.isFinite(l.latitude) || !Number.isFinite(l.longitude)) return false
          if (bodyParkId && l.id === bodyParkId) return true
          if (l.buildingId === building.id) return true
          if (complexKey && l.complexId === complexKey) return true
          return false
        })
        const preferred = bodyParkId ? parkPool.find((l) => l.id === bodyParkId) : null
        const ranked = (preferred ? [preferred] : parkPool)
          .map((l) => ({
            id: l.id,
            latitude: l.latitude,
            longitude: l.longitude,
            label: l.name || 'Parking',
            buildingMatch: l.buildingId === building.id ? 0 : 1,
            dist: Math.hypot(
              (l.latitude - entrancePoint.latitude) * 111320,
              (l.longitude - entrancePoint.longitude) *
                111320 *
                Math.cos((entrancePoint.latitude * Math.PI) / 180),
            ),
          }))
          .sort((a, b) => a.buildingMatch - b.buildingMatch || a.dist - b.dist)
        if (ranked[0]) {
          dbParking = {
            id: ranked[0].id,
            latitude: ranked[0].latitude,
            longitude: ranked[0].longitude,
            label: ranked[0].label,
          }
        }
      }

      const arrival = await chooseArrival(entrancePoint, outdoorStart, dbParking)
      parking = arrival.parking
      drive = arrival.drive
      walk = arrival.walk
      arrivalMode = arrival.arrivalMode
      outdoorNote =
        arrivalMode === 'at-entrance'
          ? indoorExit
            ? 'Exit the building, then continue indoors at the destination.'
            : 'You are already at the entrance — continue indoors.'
          : arrivalMode === 'walk-from-origin'
            ? indoorExit
              ? 'Exit the building, then walk to the destination entrance.'
              : 'Close enough to walk from your start to the entrance (no parking detour).'
            : dbParking
              ? `Drive to ${dbParking.label} (database parking). Walk pathways to entrance, then indoors.`
              : 'Drive ends at parking. Walk from parking to entrance, then continue indoors.'
    } else {
      const travelMode = String(req.body?.travelMode || '').toLowerCase()
      const arrival = await choosePointToPoint(outdoorStart, routeTarget, {
        destLabel: unit.name || entrancePoint.name,
        continueInside: indoorContinues,
        preferWalk: travelMode === 'walk',
        forceDrive: travelMode === 'drive',
      })
      parking = arrival.parking
      drive = arrival.drive
      walk = arrival.walk
      arrivalMode = 'point-to-point'
      outdoorNote = indoorExit
        ? indoorContinues
          ? `Exit building → outdoors → enter at ${entrancePoint.name} → ${unit.name || 'unit'}.`
          : 'Exit building → outdoors to destination.'
        : indoorContinues
          ? `Drive/walk to ${unit.name || 'destination'}, then continue indoors from ${entrancePoint.name}.`
          : 'Point-to-point: start → destination.'
    }
    if (insideRoute) {
      outdoorNote = insideRoute.outside
        ? `Google and OpenStreetMap to ${insideRoute.handoff.name}. Walk the saved points from there to ${unit.name}.`
        : `Follow the stored path to ${unit.name}.`
    }
    const weather = await weatherPromise
    const originMiles = Math.round(milesBetween(origin, routeTarget) * 10) / 10

    const outdoor = {
      ...drive,
      walk,
      parking,
      entrance: {
        latitude: entry.latitude,
        longitude: entry.longitude,
        label: entry.name || 'Building entrance',
        type: entry.type || 'Entry',
      },
      note: outdoorNote,
      arrivalMode: arrivalMode || (viaParking ? 'drive-park-walk' : 'point-to-point'),
    }
    // Point-to-point walk-only: empty drive has a 1-point geometry — surface the walk line
    // as outdoor.geometry so the map always has a continuous start → entrance path.
    const driveGeomLen = outdoor.geometry?.coordinates?.length ?? 0
    const walkGeomLen = walk?.geometry?.coordinates?.length ?? 0
    if (
      (!viaParking || arrivalMode === 'walk-from-origin' || arrivalMode === 'point-to-point') &&
      walkGeomLen > 1 &&
      (driveGeomLen <= 1 || (drive.distanceM ?? 0) <= 0)
    ) {
      outdoor.geometry = walk.geometry
      outdoor.distanceM = walk.distanceM
      outdoor.distanceMiles = walk.distanceMiles
      outdoor.durationMinutes = walk.durationMinutes
      outdoor.provider = walk.provider || outdoor.provider
      outdoor.profile = walk.profile || 'foot'
      if (walk.traffic) outdoor.traffic = walk.traffic
    }

    const buildingUnits = locations.filter((l) => l.buildingId === building.id)
    const buildingFloors = floors.filter((f) => f.buildingId === building.id)
    const journeySteps = buildJourneySteps(drive, walk, indoor, unit.name, indoorExit)

    const sessionId = rid
    const visitorLabel = cleanVisitorLabel(req.body?.visitorLabel)
    const createdAt = stamp()
    const startLabel =
      startMode === 'live' ? 'Live start' : startMode === 'custom' ? 'Chosen start' : 'Start'
    const pathPoints = buildSessionPathPoints({
      startLabel,
      indoorExit,
      indoor,
      unit,
      at: createdAt,
    })
    const session = {
      id: sessionId,
      createdAt,
      status: 'Active',
      source: req.body?.source === 'TOUR_APP' ? 'TOUR_APP' : 'API_DEMO',
      apiClientId: auth.apiClientId,
      clientName: auth.clientName,
      visitorLabel: visitorLabel || null,
      complexId: complex?.id ?? building.complexId ?? null,
      complexName: complex?.name ?? building.complexName ?? unit.complexName ?? null,
      buildingId: building.id,
      buildingName: building.name,
      floorId: floor.id,
      floorLabel: floor.label,
      unitId: unit.id,
      unitName: unit.name,
      unitCode: unit.code,
      originMiles,
      startMode,
      outdoorDistanceMiles: outdoor.distanceMiles,
      outdoorDurationMin: outdoor.durationMinutes,
      walkDistanceM: walk.distanceM,
      walkDurationMin: walk.durationMinutes,
      indoorWalkMin: indoor.walkMinutes,
      trafficLevel: outdoor.traffic?.level ?? 'Unknown',
      weatherSummary: weather.summary ?? null,
      temperatureF: weather.temperatureF ?? null,
      requestPath: '/api/v1/navigate',
      pathPoints,
      reachedIndex: 0,
    }
    await upsert('navigation_sessions', sessionId, session)

    // Surface in Journey Tracking as well
    const journeyId = `jn-api-${unit.id}`
    const existingJourneys = await loadCollection('journeys')
    const prev = existingJourneys.find((j) => j.id === journeyId)
    await upsert('journeys', journeyId, {
      id: journeyId,
      propertyId: unit.propertyId || complex?.id || building.id,
      propertyName: complex?.name || building.complexName || building.name,
      routeId: `rt-api-${unit.id}`,
      routeName: `API · Entry → ${unit.name}`,
      sessions: (prev?.sessions ?? 0) + 1,
      completionRate: prev?.completionRate ?? 100,
      avgDurationMin: Math.round(((prev?.avgDurationMin ?? outdoor.durationMinutes) * 0.7 + outdoor.durationMinutes * 0.3) * 10) / 10,
    })

    return {
      body: {
        sessionId,
        selection: {
          complex: complex
            ? { id: complex.id, name: complex.name, city: complex.city, address: complex.address }
            : null,
          building: {
            id: building.id,
            name: building.name,
            floors: building.floors,
            status: building.status,
          },
          floor: { id: floor.id, label: floor.label, level: floor.level },
          unit: serializeStop(unit),
        },
        origin: {
          ...origin,
          label:
            startMode === 'custom'
              ? chosenLabel || `Chosen start (${bodyLat.toFixed(5)}, ${bodyLng.toFixed(5)})`
              : startMode === 'live'
                ? `Current location (${bodyLat.toFixed(5)}, ${bodyLng.toFixed(5)})`
                : `Start (~${viaParking ? MILES_START : Math.min(MILES_START, 0.45)} mi from destination)`,
          // Backend property address (complex) — start pin is relative to this destination site
          address:
            complex?.address ||
            [complex?.name, complex?.city].filter(Boolean).join(', ') ||
            null,
          offsetMiles: originMiles,
          startMode,
          viaParking,
        },
        parking,
        entrance: outdoor.entrance,
        destination: {
          latitude: unit.latitude,
          longitude: unit.longitude,
          label: unit.name,
          // Prefer unit physical address from Firestore/ERP, then complex address
          address:
            unit.physicalAddress ||
            unit.address ||
            complex?.address ||
            [building.name, complex?.name, complex?.city].filter(Boolean).join(' · ') ||
            null,
        },
        outdoor,
        walk,
        weather,
        journey: {
          totalSteps: journeySteps.length,
          driveSteps: drive.steps?.length ?? 0,
          walkSteps: walk.steps?.length ?? 0,
          indoorSteps:
            (indoor.stops?.length ?? 0) + (indoorExit?.stops?.length ?? 0),
          outdoorSteps: drive.steps?.length ?? 0,
          phases: [
            ...(indoorExit ? ['indoor'] : []),
            ...((drive.steps?.length ?? 0) > 0 ? ['drive'] : []),
            ...((walk.steps?.length ?? 0) > 0 ? ['walk'] : []),
            'indoor',
          ],
          summary: indoorExit
            ? viaParking
              ? 'Exit building → drive to parking → walk to entrance → inside to the unit.'
              : 'Exit building → outdoors → entrance → unit.'
            : viaParking
              ? 'Drive to parking → walk to building entrance → navigate inside to the unit.'
              : 'Point-to-point: start → entrance → unit (no parking).',
          steps: journeySteps,
        },
        insideRoute,
        indoor: {
          distanceM: indoor.distanceM,
          walkMinutes: indoor.walkMinutes,
          floorChanges: indoor.floorChanges,
          entry: indoor.entry ? serializeStop(indoor.entry) : null,
          stops: indoor.stops.map(serializeStop),
          exit: indoorExit
            ? {
                distanceM: indoorExit.distanceM,
                walkMinutes: indoorExit.walkMinutes,
                floorChanges: indoorExit.floorChanges,
                entry: indoorExit.exit ? serializeStop(indoorExit.exit) : null,
                start: indoorExit.start ? serializeStop(indoorExit.start) : null,
                stops: indoorExit.stops.map(serializeStop),
              }
            : null,
        },
        map3d: {
          building,
          floors: buildingFloors,
          locations: buildingUnits.map(serializeStop),
          selectedFloorId: floor.id,
          selectedUnitId: unit.id,
          routeStops: indoor.stops.map(serializeStop),
          exitRouteStops: indoorExit ? indoorExit.stops.map(serializeStop) : [],
        },
      },
      logMeta: {
        sessionId,
        unitId: unit.id,
        outdoorMiles: outdoor.distanceMiles,
        traffic: outdoor.traffic?.level,
        journeySteps: journeySteps.length,
      },
    }
  }),
)

/**
 * Mark a navigation session completed. Compact write only — no geometry, no GPS trail.
 * Body: { event: 'arrived' | 'superseded', visitorLabel?: string }
 * Called once when API_DEMO arrives or starts a new route.
 */
app.post('/api/v1/navigate/:sessionId/complete', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'routes:read') && !requireScope(auth, 'maps:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      const err = new Error('sessionId is required')
      err.status = 400
      throw err
    }
    const existing = await loadDoc('navigation_sessions', sessionId)
    if (!existing) {
      const err = new Error('Navigation session not found')
      err.status = 404
      throw err
    }
    if (existing.apiClientId && existing.apiClientId !== auth.apiClientId) {
      const err = new Error('Session belongs to a different API client')
      err.status = 403
      throw err
    }
    if (existing.status === 'Completed') {
      return {
        body: { sessionId, status: 'Completed', endedAt: existing.endedAt ?? null, alreadyComplete: true },
        logMeta: { sessionId, skipped: true },
      }
    }
    const eventRaw = String(req.body?.event || 'arrived').toLowerCase()
    const completeEvent = eventRaw === 'superseded' ? 'superseded' : 'arrived'
    const endedAt = stamp()
    const visitorLabel = cleanVisitorLabel(req.body?.visitorLabel)
    const pathPoints = Array.isArray(existing.pathPoints) ? existing.pathPoints : []
    const lastIndex = Math.max(0, pathPoints.length - 1)
    await upsert('navigation_sessions', sessionId, {
      ...existing,
      id: sessionId,
      status: 'Completed',
      endedAt,
      completeEvent,
      ...(visitorLabel ? { visitorLabel } : {}),
      ...(completeEvent === 'arrived' && pathPoints.length
        ? {
            pathPoints: stampPathPoints(pathPoints, lastIndex, endedAt),
            reachedIndex: lastIndex,
          }
        : {}),
    })
    return {
      body: { sessionId, status: 'Completed', endedAt, completeEvent },
      logMeta: { sessionId, completeEvent },
    }
  }),
)

/**
 * Mark a mapped inside-complex point reached. Compact write only — point id, no GPS.
 * Body: { pointId?: string, indoorIndex?: number, visitorLabel?: string }
 */
app.post('/api/v1/navigate/:sessionId/progress', (req, res) =>
  withAuth(req, res, null, async (auth) => {
    if (!requireScope(auth, 'routes:read') && !requireScope(auth, 'maps:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const sessionId = String(req.params.sessionId || '').trim()
    if (!sessionId) {
      const err = new Error('sessionId is required')
      err.status = 400
      throw err
    }
    const existing = await loadDoc('navigation_sessions', sessionId)
    if (!existing) {
      const err = new Error('Navigation session not found')
      err.status = 404
      throw err
    }
    if (existing.apiClientId && existing.apiClientId !== auth.apiClientId) {
      const err = new Error('Session belongs to a different API client')
      err.status = 403
      throw err
    }
    const pathPoints = Array.isArray(existing.pathPoints) ? existing.pathPoints : []
    if (!pathPoints.length || existing.status === 'Completed') {
      return {
        body: { sessionId, ignored: true, reachedIndex: existing.reachedIndex ?? 0 },
        skipLog: true,
      }
    }
    const pointId = String(req.body?.pointId || '').trim()
    const indoorIndexRaw = Number(req.body?.indoorIndex)
    let idx = -1
    if (pointId) idx = pathPoints.findIndex((point) => String(point?.id || '') === pointId)
    if (idx < 0 && Number.isFinite(indoorIndexRaw) && indoorIndexRaw >= 0) {
      const inside = pathPoints
        .map((point, index) => ({ point, index }))
        .filter((row) => row.point?.kind !== 'start')
      idx = inside[Math.floor(indoorIndexRaw)]?.index ?? -1
    }
    const prev = Number.isFinite(Number(existing.reachedIndex)) ? Number(existing.reachedIndex) : 0
    const reachedIndex = Math.max(prev, idx)
    if (reachedIndex <= prev && pathPoints[reachedIndex]?.reachedAt) {
      return {
        body: { sessionId, reachedIndex: prev, unchanged: true },
        skipLog: true,
      }
    }
    const at = stamp()
    const visitorLabel = cleanVisitorLabel(req.body?.visitorLabel)
    await upsert('navigation_sessions', sessionId, {
      ...existing,
      id: sessionId,
      pathPoints: stampPathPoints(pathPoints, reachedIndex, at),
      reachedIndex,
      ...(visitorLabel ? { visitorLabel } : {}),
    })
    return {
      body: { sessionId, reachedIndex, pointId: pathPoints[reachedIndex]?.id ?? null },
      skipLog: true,
    }
  }),
)

app.get('/api/v1/conditions', (req, res) =>
  withAuth(req, res, 'maps:read', async () => {
    const lat = Number(req.query.lat)
    const lng = Number(req.query.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      const err = new Error('lat and lng query params required')
      err.status = 400
      throw err
    }
    const originLat = Number(req.query.originLat)
    const originLng = Number(req.query.originLng)
    const originMiles = Number(req.query.originMiles) || MILES_START
    const origin =
      Number.isFinite(originLat) &&
      Number.isFinite(originLng) &&
      Math.abs(originLat) <= 90 &&
      Math.abs(originLng) <= 180
        ? { latitude: originLat, longitude: originLng }
        : offsetMiles(lat, lng, originMiles, 315)
    const parkLat = Number(req.query.parkLat)
    const parkLng = Number(req.query.parkLng)
    const destination = { latitude: lat, longitude: lng }
    const driveTarget =
      Number.isFinite(parkLat) &&
      Number.isFinite(parkLng) &&
      Math.abs(parkLat) <= 90 &&
      Math.abs(parkLng) <= 180
        ? { latitude: parkLat, longitude: parkLng }
        : destination
    const hasParking =
      driveTarget !== destination &&
      Number.isFinite(parkLat) &&
      Number.isFinite(parkLng)
    const [routed, weather] = await Promise.all([
      fetchDriveRoute(origin, driveTarget),
      fetchWeather(lat, lng),
    ])
    const outdoor = hasParking ? (await alignDriveWithParking(routed, null, driveTarget)).drive : routed
    return {
      body: {
        origin,
        destination,
        outdoor: {
          distanceM: outdoor.distanceM,
          distanceMiles: outdoor.distanceMiles,
          durationMinutes: outdoor.durationMinutes,
          geometry: outdoor.geometry,
          traffic: outdoor.traffic,
          steps: outdoor.steps,
          provider: outdoor.provider,
        },
        weather,
        refreshedAt: new Date().toISOString(),
      },
      logMeta: { lat, lng, traffic: outdoor.traffic?.level },
    }
  }),
)

const TOUR_PLACE_TYPES = new Set(['Unit', 'Room', 'Amenity', 'Pool', 'Gym'])

function scopedPlaces(auth, locations) {
  return locations.filter(
    (row) =>
      row &&
      row.mapped !== false &&
      Number.isFinite(Number(row.latitude)) &&
      Number.isFinite(Number(row.longitude)) &&
      propertyAllowed(auth, [row.propertyId, row.complexId, row.buildingId]),
  )
}

function snapPlace(locations, body) {
  const originId = String(body.originLocationId || '').trim()
  if (originId) {
    const chosen = locations.find((row) => row.id === originId)
    if (chosen) return { place: chosen, confidence: 'high', distanceM: 0 }
  }
  const latitude = Number(body.latitude ?? body.originLatitude)
  const longitude = Number(body.longitude ?? body.originLongitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { place: null, confidence: 'low', distanceM: null }
  }
  let place = null
  let distanceM = Infinity
  for (const row of locations) {
    const meters = haversineMeters({ latitude, longitude }, row)
    if (meters < distanceM) {
      distanceM = meters
      place = row
    }
  }
  if (!place) return { place: null, confidence: 'low', distanceM: null }
  const confidence = distanceM <= 12 ? 'high' : distanceM <= 30 ? 'medium' : 'low'
  return { place, confidence, distanceM: Math.round(distanceM) }
}

function floorMaps(stops, locations, floors) {
  const ids = []
  for (const stop of stops) {
    if (stop?.floorId && !ids.includes(stop.floorId)) ids.push(stop.floorId)
  }
  return ids.map((id) => {
    const floor = floors.find((item) => item.id === id)
    const points = locations.filter((row) => row.floorId === id).map(serializeStop)
    return {
      id,
      label: floor?.label || points[0]?.floorLabel || '',
      buildingId: floor?.buildingId || points[0]?.buildingId || '',
      buildingName: floor?.buildingName || points[0]?.buildingName || '',
      floorPlanUrl: String(floor?.floorPlanUrl || points.find((point) => point.floorPlanUrl)?.floorPlanUrl || ''),
      points,
    }
  })
}

function indoorBody({ journey, locations, floors, origin, destination, confidence }) {
  return {
    askConfirm: confidence !== 'high',
    confidence,
    snapped: serializeStop(origin),
    destination: serializeStop(destination),
    distanceM: journey.distanceM,
    walkMinutes: journey.walkMinutes,
    floorChanges: journey.floorChanges,
    accessible: Boolean(journey.accessible),
    steps: buildIndoorSteps(journey, destination.name, 0, 'enter'),
    floors: floorMaps(journey.stops, locations, floors),
  }
}

function propertyStory(complex, building) {
  const source = complex || building || {}
  return {
    name: source.name || building?.name || '',
    details: String(source.details || ''),
    instructions: String(source.instructions || building?.instructions || ''),
    amenities: String(source.amenities || ''),
    photoUrl: String(source.photoUrl || building?.photoUrl || ''),
  }
}

app.get('/api/v1/places', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'maps:read') && !requireScope(auth, 'routes:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const [locations, floors, complexes, buildings] = await Promise.all([
      loadCollection('locations'),
      loadCollection('floors'),
      loadCollection('complexes'),
      loadCollection('buildings'),
    ])
    const places = scopedPlaces(auth, locations).map((row) => {
      const card = serializeStop(row)
      const floor = floors.find((item) => item.id === row.floorId)
      if (!card.floorPlanUrl && floor?.floorPlanUrl) card.floorPlanUrl = String(floor.floorPlanUrl)
      return card
    })
    const sample = places[0]
    const complex = complexes.find((item) => propertyAllowed(auth, [item.id])) || complexes.find((item) => item.id === sample?.complexId)
    const building = buildings.find((item) => propertyAllowed(auth, [item.id, item.complexId])) || buildings.find((item) => item.id === sample?.buildingId)
    return {
      body: { places, property: propertyStory(complex, building) },
      logMeta: { places: places.length, requestId: rid },
    }
  }),
)

app.post('/api/v1/indoor/route', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'maps:read') && !requireScope(auth, 'routes:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const [locations, floors, complexes, buildings] = await Promise.all([
      loadCollection('locations'),
      loadCollection('floors'),
      loadCollection('complexes'),
      loadCollection('buildings'),
    ])
    const pool = scopedPlaces(auth, locations)
    const destination = pool.find((row) => row.id === String(req.body?.destinationLocationId || req.body?.unitId || '').trim())
    if (!destination) {
      const err = new Error('Choose a mapped place in this property')
      err.status = 400
      throw err
    }
    const snapped = snapPlace(pool, req.body || {})
    const origin = snapped.place || pool.find((row) => row.id !== destination.id)
    if (!origin) {
      const err = new Error('This property needs at least two mapped places')
      err.status = 400
      throw err
    }
    const accessible = req.body?.accessible === true
    const journey = buildPointJourney(origin, destination, pool, { accessible })
    const complex = complexes.find((item) => item.id === (destination.complexId || destination.propertyId))
    const building = buildings.find((item) => item.id === destination.buildingId)
    let sessionId = String(req.body?.sessionId || '').trim()
    if (!sessionId) {
      sessionId = rid
      await upsert('navigation_sessions', sessionId, {
        id: sessionId,
        createdAt: stamp(),
        status: 'Active',
        source: 'TOUR_APP',
        apiClientId: auth.apiClientId,
        clientName: auth.clientName,
        visitorLabel: cleanVisitorLabel(req.body?.visitorLabel) || null,
        complexId: destination.complexId || complex?.id || null,
        buildingId: destination.buildingId,
        buildingName: destination.buildingName,
        floorId: destination.floorId,
        floorLabel: destination.floorLabel,
        unitId: destination.id,
        unitName: destination.name,
        requestPath: '/api/v1/indoor/route',
        mode: 'indoor',
      })
    }
    return {
      body: {
        sessionId,
        property: propertyStory(complex, building),
        ...indoorBody({
          journey,
          locations: pool,
          floors,
          origin,
          destination,
          confidence: snapped.confidence,
        }),
      },
      logMeta: { destinationId: destination.id, confidence: snapped.confidence, requestId: rid },
    }
  }),
)

app.post('/api/v1/tours', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'maps:read') && !requireScope(auth, 'routes:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const [locations, floors, complexes, buildings, tours] = await Promise.all([
      loadCollection('locations'),
      loadCollection('floors'),
      loadCollection('complexes'),
      loadCollection('buildings'),
      loadCollection('tours'),
    ])
    const pool = scopedPlaces(auth, locations)
    const requested = Array.isArray(req.body?.locationIds) ? req.body.locationIds.map(String) : []
    let targets = pool.filter(
      (row) => row.available !== false && (requested.length ? requested.includes(row.id) : TOUR_PLACE_TYPES.has(row.type)),
    )
    targets = targets.slice(0, 24)
    if (!targets.length) {
      const err = new Error('No mapped places are available for a tour')
      err.status = 400
      throw err
    }
    const snapped = snapPlace(pool, req.body || {})
    const origin = snapped.place || targets[0]
    const accessible = req.body?.accessible === true
    const ordered = orderTourStops(origin, targets.filter((row) => row.id !== origin.id), pool, { accessible })
    const stops = (origin && TOUR_PLACE_TYPES.has(origin.type) && !ordered.some((row) => row.id === origin.id) ? [origin, ...ordered] : ordered)
    const sequence = stops.length ? stops : ordered
    const runId = `run-${rid}`
    const destination = sequence[0]
    const complex = complexes.find((item) => item.id === (destination.complexId || destination.propertyId))
    const building = buildings.find((item) => item.id === destination.buildingId)
    const propertyId = destination.propertyId || complex?.id || building?.id || auth.propertyId || 'property'
    const propertyName = complex?.name || building?.complexName || building?.name || 'Property'
    const run = {
      id: runId,
      propertyId,
      propertyName,
      visitorLabel: cleanVisitorLabel(req.body?.visitorLabel) || null,
      sessionId: String(req.body?.sessionId || '').trim() || null,
      status: 'active',
      accessible,
      startedAt: stamp(),
      completedAt: null,
      currentIndex: 0,
      stops: sequence.map((row) => ({
        locationId: row.id,
        name: row.name,
        floorId: row.floorId,
        floorLabel: row.floorLabel,
        buildingId: row.buildingId,
        buildingName: row.buildingName,
        status: 'pending',
        dwellSec: 0,
      })),
    }
    await upsert('tour_runs', runId, run)
    const aggregateId = `tour-live-${propertyId}`
    const prev = tours.find((item) => item.id === aggregateId)
    const starts = (prev?.starts || 0) + 1
    await upsert('tours', aggregateId, {
      id: aggregateId,
      propertyId,
      propertyName,
      tourName: prev?.tourName || `${propertyName} tour`,
      starts,
      completions: prev?.completions || 0,
      avgSteps: Math.round((((prev?.avgSteps || sequence.length) * (starts - 1) + sequence.length) / starts) * 10) / 10,
    })
    const legOrigin = snapped.place && snapped.place.id !== destination.id ? snapped.place : origin
    const journey = buildPointJourney(legOrigin, destination, pool, { accessible })
    return {
      body: {
        tour: publicTour(run),
        property: propertyStory(complex, building),
        ...indoorBody({
          journey,
          locations: pool,
          floors,
          origin: legOrigin,
          destination,
          confidence: snapped.confidence,
        }),
      },
      logMeta: { tourId: runId, stops: sequence.length, requestId: rid },
    }
  }),
)

app.post('/api/v1/tours/:id/event', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'maps:read') && !requireScope(auth, 'routes:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }
    const runs = await loadCollection('tour_runs')
    const run = runs.find((item) => item.id === req.params.id)
    if (!run) {
      const err = new Error('Tour not found')
      err.status = 404
      throw err
    }
    if (auth.propertyId && !propertyAllowed(auth, [run.propertyId])) {
      const err = new Error('This access key is for a different property')
      err.status = 403
      throw err
    }
    const action = String(req.body?.action || 'arrive').toLowerCase()
    const locationId = String(req.body?.locationId || '').trim()
    const stops = Array.isArray(run.stops) ? run.stops.map((stop) => ({ ...stop })) : []
    const index = stops.findIndex((stop) => stop.locationId === locationId)
    if (index >= 0) {
      if (action === 'skip') stops[index].status = 'skipped'
      else if (action === 'revisit') stops[index].status = 'pending'
      else {
        stops[index].status = 'completed'
        stops[index].dwellSec = Math.max(0, Number(req.body?.dwellSec) || stops[index].dwellSec || 0)
      }
    }
    const nextIndex = stops.findIndex((stop, stopIndex) => stop.status === 'pending' && stopIndex >= (action === 'revisit' ? index : index + 1))
    const pendingIndex = nextIndex >= 0 ? nextIndex : stops.findIndex((stop) => stop.status === 'pending')
    const done = pendingIndex < 0
    const nextRun = {
      ...run,
      stops,
      currentIndex: done ? stops.length : pendingIndex,
      status: done ? 'complete' : 'active',
      completedAt: done ? stamp() : null,
    }
    await upsert('tour_runs', run.id, nextRun)
    if (done) {
      const tours = await loadCollection('tours')
      const aggregateId = `tour-live-${run.propertyId}`
      const prev = tours.find((item) => item.id === aggregateId)
      await upsert('tours', aggregateId, {
        id: aggregateId,
        propertyId: run.propertyId,
        propertyName: run.propertyName,
        tourName: prev?.tourName || `${run.propertyName || 'Property'} tour`,
        starts: prev?.starts || 1,
        completions: (prev?.completions || 0) + 1,
        avgSteps: prev?.avgSteps || stops.length,
        lastCompletedAt: stamp(),
      })
    }
    if (done) {
      return {
        body: { tour: publicTour(nextRun), leg: null },
        logMeta: { tourId: run.id, action, requestId: rid },
      }
    }
    const [locations, floors] = await Promise.all([loadCollection('locations'), loadCollection('floors')])
    const pool = scopedPlaces(auth, locations)
    const destination = pool.find((row) => row.id === stops[pendingIndex].locationId)
    const originId = locationId && action !== 'revisit' ? locationId : stops[Math.max(0, pendingIndex - 1)]?.locationId
    const origin = pool.find((row) => row.id === originId) || destination
    const journey = buildPointJourney(origin, destination, pool, { accessible: run.accessible === true })
    return {
      body: {
        tour: publicTour(nextRun),
        leg: indoorBody({
          journey,
          locations: pool,
          floors,
          origin,
          destination,
          confidence: 'high',
        }),
      },
      logMeta: { tourId: run.id, action, requestId: rid },
    }
  }),
)

function publicTour(run) {
  const stops = run.stops || []
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    stops: stops.map((stop) => ({
      id: stop.locationId,
      name: stop.name,
      floorLabel: stop.floorLabel || '',
      buildingName: stop.buildingName || '',
      status: stop.status,
      dwellSec: stop.dwellSec || 0,
    })),
    completed: stops.filter((stop) => stop.status === 'completed').length,
    pending: stops.filter((stop) => stop.status === 'pending').length,
    skipped: stops.filter((stop) => stop.status === 'skipped').length,
  }
}

/**
 * Realtime dwell / zone occupancy from Tour App.
 * Upserts Firestore `dwell_metrics` so ERP Dwell-Time page can show live values.
 */
app.post('/api/v1/tracking/dwell', (req, res) =>
  withAuth(req, res, null, async (auth, rid) => {
    if (!requireScope(auth, 'routes:read') && !requireScope(auth, 'maps:read')) {
      const err = new Error('API key lacks maps:read or routes:read scope')
      err.status = 403
      throw err
    }

    const body = req.body || {}
    const locationId = String(body.locationId || body.unitId || '').trim()
    const zone = String(body.zone || body.label || '').trim()
    const sessionId = String(body.sessionId || '').trim()
    const event = String(body.event || 'heartbeat').toLowerCase()
    const dwellSec = Math.max(0, Number(body.dwellSec) || 0)

    if (!locationId || !zone) {
      const err = new Error('locationId and zone are required')
      err.status = 400
      throw err
    }

    const [locations, complexes, buildings, existing] = await Promise.all([
      loadCollection('locations'),
      loadCollection('complexes'),
      loadCollection('buildings'),
      loadCollection('dwell_metrics'),
    ])

    const loc = locations.find((l) => l.id === locationId)
    const building = loc ? buildings.find((b) => b.id === loc.buildingId) : null
    const complex = loc
      ? complexes.find((c) => c.id === (loc.complexId || building?.complexId))
      : null

    const propertyId =
      String(body.propertyId || loc?.propertyId || complex?.id || building?.id || 'unknown')
    if (auth.propertyId && !propertyAllowed(auth, [propertyId, loc?.complexId, loc?.buildingId, building?.complexId, building?.id])) {
      const err = new Error('This access key is for a different property')
      err.status = 403
      throw err
    }
    const propertyName =
      String(
        body.propertyName ||
          complex?.name ||
          building?.complexName ||
          building?.name ||
          'Tour property',
      )

    const metricId = `dm-live-${locationId}`
    const prev = existing.find((d) => d.id === metricId)
    const sampleMin = Math.round((dwellSec / 60) * 10) / 10
    const hour = new Date().getHours()
    const peakHour = `${((hour + 11) % 12) + 1}${hour >= 12 ? ' PM' : ' AM'}–${((hour + 12) % 12) + 1}${
      hour + 1 >= 12 ? ' PM' : ' AM'
    }`

    let visits = prev?.visits ?? 0
    let avgDwellMin = prev?.avgDwellMin ?? 0
    let activeVisitors = prev?.activeVisitors ?? 0

    if (event === 'enter') {
      activeVisitors = Math.max(0, activeVisitors) + 1
    } else if (event === 'leave' || event === 'complete') {
      activeVisitors = Math.max(0, activeVisitors - 1)
      visits += 1
      avgDwellMin =
        visits <= 1
          ? sampleMin
          : Math.round((((prev?.avgDwellMin ?? sampleMin) * (visits - 1) + sampleMin) / visits) * 10) / 10
    } else {
      // heartbeat — keep rolling preview avg without double-counting visits
      avgDwellMin =
        visits > 0
          ? Math.round((((prev?.avgDwellMin ?? 0) * visits + sampleMin) / (visits + 1)) * 10) / 10
          : Math.max(prev?.avgDwellMin ?? 0, sampleMin)
      if (activeVisitors < 1) activeVisitors = 1
    }

    const metric = {
      id: metricId,
      propertyId,
      propertyName,
      locationId,
      zone,
      avgDwellMin: Math.max(0, avgDwellMin),
      visits,
      peakHour: prev?.peakHour || peakHour,
      liveDwellSec: dwellSec,
      liveUpdatedAt: new Date().toISOString(),
      activeVisitors,
      source: 'TOUR_APP',
      lastSessionId: sessionId || prev?.lastSessionId || null,
      lastEvent: event,
      latitude: body.latitude ?? loc?.latitude ?? null,
      longitude: body.longitude ?? loc?.longitude ?? null,
    }
    await upsert('dwell_metrics', metricId, metric)
    const levels = []
    if (loc?.floorId) {
      levels.push({ id: `dm-floor-${loc.floorId}`, zone: `Floor ${loc.floorLabel || ''}`.trim(), scope: 'floor', locationId: loc.floorId })
    }
    if (loc?.buildingId) {
      levels.push({
        id: `dm-bldg-${loc.buildingId}`,
        zone: `Building ${loc.buildingName || building?.name || ''}`.trim(),
        scope: 'building',
        locationId: loc.buildingId,
      })
    }
    for (const level of levels) {
      const levelPrev = existing.find((row) => row.id === level.id)
      let levelVisits = levelPrev?.visits ?? 0
      let levelActive = levelPrev?.activeVisitors ?? 0
      let levelAvg = levelPrev?.avgDwellMin ?? 0
      if (event === 'enter') levelActive += 1
      else if (event === 'leave' || event === 'complete') {
        levelActive = Math.max(0, levelActive - 1)
        levelVisits += 1
        levelAvg = levelVisits <= 1 ? sampleMin : Math.round(((levelAvg * (levelVisits - 1) + sampleMin) / levelVisits) * 10) / 10
      } else if (levelActive < 1) levelActive = 1
      await upsert('dwell_metrics', level.id, {
        ...metric,
        id: level.id,
        locationId: level.locationId,
        zone: level.zone,
        scope: level.scope,
        visits: levelVisits,
        avgDwellMin: levelAvg,
        activeVisitors: levelActive,
      })
    }

    if (sessionId) {
      const sessions = await loadCollection('navigation_sessions')
      const session = sessions.find((s) => s.id === sessionId)
      if (session) {
        await upsert('navigation_sessions', sessionId, {
          ...session,
          lastDwellZone: zone,
          lastDwellSec: dwellSec,
          lastDwellAt: stamp(),
          lastDwellLocationId: locationId,
          status: event === 'complete' ? 'Completed' : session.status || 'Active',
          source: session.source === 'API_DEMO' ? 'TOUR_APP' : session.source,
        })
      }
    }

    // lightweight event log for ops
    const eventId = `je-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    await upsert('journey_events', eventId, {
      id: eventId,
      createdAt: stamp(),
      sessionId: sessionId || null,
      event,
      locationId,
      zone,
      dwellSec,
      propertyId,
      propertyName,
      apiClientId: auth.apiClientId,
      clientName: auth.clientName,
      source: 'TOUR_APP',
    })

    return {
      body: {
        ok: true,
        requestId: rid,
        metric,
      },
      logMeta: {
        locationId,
        zone,
        event,
        dwellSec,
        sessionId: sessionId || null,
      },
    }
  }),
)

// Express error for status-bearing errors in navigate validation
app.use((err, _req, res, _next) => {
  if (err?.status) {
    return res.status(err.status).json({ error: err.message })
  }
  console.error(err)
  res.status(500).json({ error: 'Unhandled error' })
})

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Keiros ERP API listening on http://0.0.0.0:${PORT}`)
  console.log(`Health: http://localhost:${PORT}/api/health`)
  console.log(`Demo key example: keiros_live_ot_demo_map_nav_2026`)
})

process.on('unhandledRejection', (reason) => {
  console.error('[api] unhandledRejection (kept alive):', reason)
})
process.on('uncaughtException', (err) => {
  console.error('[api] uncaughtException (kept alive):', err)
})
