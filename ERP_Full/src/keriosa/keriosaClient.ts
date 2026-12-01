import { getKeriosaRtdbUrl } from '../firebase/config'
import type { KeriosaLockRaw } from './keriosaMap'

export type KeriosaLockedEntry = { lockKey: string; data: KeriosaLockRaw }

async function fetchJson<T>(path: string): Promise<T> {
  const base = getKeriosaRtdbUrl()
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`Keriosa RTDB ${res.status}: ${url}`)
  }
  const text = await res.text()
  if (!text || text === 'null') return null as T
  return JSON.parse(text) as T
}

/** List lock timestamp keys under keiros/locked (cheap shallow query). */
export async function listKeriosaLockKeys(): Promise<string[]> {
  const shallow = await fetchJson<Record<string, true> | null>('/keiros/locked.json?shallow=true')
  if (!shallow || typeof shallow !== 'object') return []
  return Object.keys(shallow).sort().reverse()
}

export async function fetchKeriosaLock(lockKey: string): Promise<KeriosaLockRaw | null> {
  const encoded = encodeURIComponent(lockKey)
  return fetchJson<KeriosaLockRaw | null>(`/keiros/locked/${encoded}.json`)
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const out: R[] = new Array(items.length)
  let next = 0
  async function run() {
    while (next < items.length) {
      const i = next
      next += 1
      out[i] = await worker(items[i])
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => run())
  await Promise.all(runners)
  return out
}

/**
 * Fetch only locks not already known to ERP.
 * Shallow key list first, then parallel GET for missing keys — seconds for a phone lock,
 * not minutes downloading the whole RTDB tree.
 */
export async function fetchNewKeriosaLocks(
  knownLockKeys: Iterable<string>,
): Promise<KeriosaLockedEntry[]> {
  const known = new Set(knownLockKeys)
  const keys = await listKeriosaLockKeys()
  const missing = keys.filter((k) => !known.has(k))
  if (!missing.length) return []

  const fetched = await mapPool(missing, 10, async (lockKey) => {
    const data = await fetchKeriosaLock(lockKey)
    return data && typeof data === 'object' ? ({ lockKey, data } as KeriosaLockedEntry) : null
  })
  return fetched.filter((row): row is KeriosaLockedEntry => row != null)
}

/** @deprecated Prefer fetchNewKeriosaLocks — kept for rare full dumps. */
export async function fetchAllKeriosaLocks(): Promise<KeriosaLockedEntry[]> {
  return fetchNewKeriosaLocks([])
}
