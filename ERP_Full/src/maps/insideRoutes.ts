import type { Building, InsideRouteScope, Location } from '../data/schema'
import { haversineMeters } from './routeEngine'

const POINT_RE = /\b(S\d+|D\d+)\b/gi

export type ParsedInsideRoute = {
  destination: string
  nodes: string[]
}

export function parsePastedRoutes(text: string): ParsedInsideRoute[] {
  const lines: string[] = []
  let buf = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      if (buf) {
        lines.push(buf)
        buf = ''
      }
      continue
    }
    buf = buf ? `${buf} ${line}` : line
    if (!/(?:→|->|–|—|>)\s*$/.test(buf)) {
      lines.push(buf)
      buf = ''
    }
  }
  if (buf) lines.push(buf)

  const parsed: ParsedInsideRoute[] = []
  let pendingDest: string | null = null
  for (const line of lines) {
    const tokens = [...line.matchAll(POINT_RE)].map((match) => match[1].toUpperCase())
    if (tokens.length === 0) continue
    if (tokens.length === 1) {
      pendingDest = tokens[0]
      continue
    }
    let nodes = tokens
    if (nodes[0] === nodes[nodes.length - 1] && nodes.length > 2) nodes = nodes.slice(1)
    if (pendingDest && nodes[0] !== pendingDest && nodes[nodes.length - 1] !== pendingDest) {
      nodes = [...nodes, pendingDest]
    }
    pendingDest = null
    const destination = nodes[nodes.length - 1]
    if (!destination || nodes.length < 2) continue
    parsed.push({ destination, nodes })
  }

  const byDest = new Map<string, ParsedInsideRoute>()
  for (const row of parsed) byDest.set(row.destination, row)
  return [...byDest.values()]
}

export function hasCoords(loc: { latitude: number; longitude: number }) {
  return (
    Number.isFinite(loc.latitude) &&
    Number.isFinite(loc.longitude) &&
    !(loc.latitude === 0 && loc.longitude === 0)
  )
}

export function resolveNodeNames(names: string[], locations: Location[], complexId?: string | null) {
  const pool = complexId ? locations.filter((loc) => loc.complexId === complexId) : locations
  const stops: Location[] = []
  const missing: string[] = []
  for (const name of names) {
    const code = name.trim().toUpperCase()
    const hit = pool.find((loc) => loc.name.trim().toUpperCase() === code && hasCoords(loc))
    if (!hit) {
      missing.push(code)
      continue
    }
    stops.push(hit)
  }
  return { stops, missing }
}

export function locationsForScope(
  scope: InsideRouteScope,
  id: string,
  locations: Location[],
  buildings: Building[],
): Location[] {
  if (!id) return []
  if (scope === 'complex') return locations.filter((loc) => loc.complexId === id)
  const building = buildings.find((item) => item.id === id)
  if (!building) return []
  if (building.complexId) return locations.filter((loc) => loc.complexId === building.complexId)
  return locations.filter((loc) => loc.buildingId === building.id)
}

export function pathMeters(stops: { latitude: number; longitude: number }[]) {
  let sum = 0
  for (let i = 1; i < stops.length; i += 1) sum += haversineMeters(stops[i - 1], stops[i])
  return Math.round(sum)
}
