import { createHash, createHmac } from 'node:crypto'
import { loadCollection, upsert } from './firebase.mjs'

const SCAN_PREFIX = 'keiros_scan_v1.'
const SCAN_TTL_SEC = 7 * 24 * 60 * 60

function scanMaterial(apiKeyRow) {
  return String(apiKeyRow?.keyHash || apiKeyRow?.prefix || apiKeyRow?.id || '')
}

function scanMac(codeId, apiKeyId, exp, apiKeyRow) {
  return createHmac('sha256', scanMaterial(apiKeyRow))
    .update(`${codeId}.${apiKeyId}.${exp}`)
    .digest('hex')
    .slice(0, 32)
}

export function mintAccessScanToken(codeId, apiKeyRow) {
  const exp = Math.floor(Date.now() / 1000) + SCAN_TTL_SEC
  const mac = scanMac(codeId, apiKeyRow.id, exp, apiKeyRow)
  return `${SCAN_PREFIX}${codeId}.${apiKeyRow.id}.${exp}.${mac}`
}

export function scanTokenExpiresAt(token) {
  const parsed = parseAccessScanToken(token)
  if (!parsed) return null
  return new Date(parsed.exp * 1000).toISOString()
}

function parseAccessScanToken(raw) {
  const key = String(raw || '').trim()
  if (!key.startsWith(SCAN_PREFIX)) return null
  const parts = key.slice(SCAN_PREFIX.length).split('.')
  if (parts.length !== 4) return null
  const [codeId, apiKeyId, expRaw, mac] = parts
  const exp = Number(expRaw)
  if (!codeId || !apiKeyId || !mac || !Number.isFinite(exp)) return null
  return { codeId, apiKeyId, exp, mac }
}

export function hashApiKey(rawKey) {
  return createHash('sha256').update(String(rawKey), 'utf8').digest('hex')
}

/**
 * Prefer exact SHA-256 match against `api_keys.keyHash` (real issued secrets).
 * Legacy Active rows without keyHash still accept prefix + ≥8 char suffix (demo keys).
 */
export async function authenticateApiKey(rawKey) {
  const key = String(rawKey ?? '').trim()
  if (!key || key.length < 12) {
    return { ok: false, status: 401, error: 'API key required' }
  }

  const scan = parseAccessScanToken(key)
  if (scan) {
    if (scan.exp * 1000 < Date.now()) {
      return { ok: false, status: 401, error: 'Access session expired. Scan the property QR again.' }
    }
    const [codes, keys] = await Promise.all([loadCollection('property_codes'), loadCollection('api_keys')])
    const codeRow = codes.find((row) => String(row.id) === scan.codeId)
    if (!codeRow || String(codeRow.apiKeyId || '') !== scan.apiKeyId) {
      return { ok: false, status: 401, error: 'Invalid or inactive API key' }
    }
    const status = String(codeRow.status || '')
    if (status === 'Revoked' || status === 'Expired' || (status && status !== 'Active')) {
      return { ok: false, status: 403, error: 'This property code is no longer active' }
    }
    const match = keys.find((row) => row.id === scan.apiKeyId && row.status === 'Active')
    if (!match || scanMac(scan.codeId, scan.apiKeyId, scan.exp, match) !== scan.mac) {
      return { ok: false, status: 401, error: 'Invalid or inactive API key' }
    }
    const now = new Date().toISOString().replace('T', ' ').slice(0, 16)
    try {
      await upsert('api_keys', match.id, { ...match, lastUsed: now })
    } catch {
      /* quota / offline — auth still succeeds */
    }
    return {
      ok: true,
      apiKey: match,
      apiKeyId: match.id,
      apiClientId: match.apiClientId,
      clientName: match.clientName,
      scopes: String(match.scopes ?? ''),
      authMode: 'property-scan',
      propertyCodeId: codeRow.id,
      propertyId: codeRow.propertyId || null,
    }
  }

  const keys = await loadCollection('api_keys')
  const digest = hashApiKey(key)

  let match =
    keys.find((row) => row.status === 'Active' && row.keyHash && row.keyHash === digest) ?? null

  if (!match) {
    match =
      keys.find(
        (row) =>
          row.status === 'Active' &&
          !row.keyHash &&
          typeof row.prefix === 'string' &&
          row.prefix.length > 0 &&
          key.startsWith(row.prefix) &&
          key.length >= row.prefix.length + 8,
      ) ?? null
  }

  if (!match) {
    return { ok: false, status: 401, error: 'Invalid or inactive API key' }
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 16)
  try {
    await upsert('api_keys', match.id, { ...match, lastUsed: now })
  } catch {
    /* quota / offline — auth still succeeds */
  }

  return {
    ok: true,
    apiKey: match,
    apiKeyId: match.id,
    apiClientId: match.apiClientId,
    clientName: match.clientName,
    scopes: String(match.scopes ?? ''),
    authMode: match.keyHash ? 'hash' : 'legacy-prefix',
  }
}

export function requireScope(auth, needed) {
  const scopes = auth.scopes.split(',').map((s) => s.trim()).filter(Boolean)
  if (!scopes.length) return true
  return scopes.some((s) => s === needed || s.startsWith(needed.split(':')[0]))
}

export function extractApiKey(req) {
  const header = req.headers.authorization || req.headers['x-api-key'] || ''
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim()
  }
  if (typeof header === 'string' && header && !header.toLowerCase().startsWith('bearer')) {
    return header.trim()
  }
  return String(req.query.apiKey || req.body?.apiKey || '').trim()
}
