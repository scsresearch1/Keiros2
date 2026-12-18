import type { ApiClient, ApiKey, Organization, PropertyCode, SiteProperty } from '../data/schema'
import { buildKeyPrefix, issueApiKeySecret, sha256Hex } from './apiKeys'

export const APP_ACCESS_SCOPES = 'maps:read, routes:read, codes:read'

export type PropertyKeyBind = {
  apiKeyId: string
  apiClientId: string
  apiClientName: string
  keyPrefix: string
  keyLastFour: string | null
}

export function bindApiKey(key: ApiKey): PropertyKeyBind {
  return {
    apiKeyId: key.id,
    apiClientId: key.apiClientId,
    apiClientName: key.clientName,
    keyPrefix: key.prefix,
    keyLastFour: key.lastFour ?? null,
  }
}

/** Active key already mapped to another code on this property. */
export function reuseKeyForProperty(
  codes: PropertyCode[],
  keys: ApiKey[],
  propertyId: string,
): ApiKey | null {
  for (const code of codes) {
    if (code.propertyId !== propertyId || !code.apiKeyId) continue
    const key = keys.find((row) => row.id === code.apiKeyId && row.status === 'Active')
    if (key) return key
  }
  return null
}

export function formatKeyLabel(key: ApiKey) {
  const tail = key.lastFour ? `…${key.lastFour}` : ''
  return `${key.clientName} · ${key.prefix}${tail}`
}

export async function issuePropertyAppKey(opts: {
  property: SiteProperty
  clients: ApiClient[]
  keys: ApiKey[]
  organizations: Organization[]
  nextClientId: string
  nextKeyId: string
}): Promise<{ client: ApiClient; key: ApiKey; createdClient: boolean }> {
  if (!opts.property) throw new Error('Unknown property.')
  const clientName = `${opts.property.name} · iOS App`
  let createdClient = false
  let client =
    opts.clients.find((row) => row.name === clientName && row.status === 'Active') ||
    opts.clients.find(
      (row) =>
        row.organizationId === opts.property.organizationId &&
        row.status === 'Active' &&
        /ios app|mobile app/i.test(row.name),
    )
  if (!client) {
    const org =
      opts.organizations.find((row) => row.id === opts.property.organizationId) ??
      opts.organizations[0]
    if (!org) throw new Error('No organization is available for an iOS app client.')
    createdClient = true
    client = {
      id: opts.nextClientId,
      name: clientName,
      organizationId: org.id,
      org: org.name,
      environment: 'Production',
      createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
      status: 'Active',
    }
  }
  const prefix = buildKeyPrefix(client.name, client.environment)
  const issued = issueApiKeySecret(prefix)
  const keyHash = await sha256Hex(issued.fullKey)
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
  const key: ApiKey = {
    id: opts.nextKeyId,
    apiClientId: client.id,
    clientName: client.name,
    prefix,
    keyHash,
    lastFour: issued.lastFour,
    scopes: APP_ACCESS_SCOPES,
    lastUsed: '—',
    createdAt: now,
    status: 'Active',
  }
  return { client, key, createdClient }
}
