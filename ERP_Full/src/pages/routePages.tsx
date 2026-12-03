import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { PageId } from '../app/nav'
import type { InsideRouteScope, Route, RouteStatus } from '../data/erpData'
import { useErpData } from '../data/ErpDataProvider'
import { BuildingBlueprint3D } from '../maps/BuildingBlueprint3D'
import {
  locationsForScope,
  parsePastedRoutes,
  pathMeters,
  resolveNodeNames,
} from '../maps/insideRoutes'
import {
  computeRouteStats,
  estimateWalkMinutes,
  hydrateRoutes,
  nextRouteId,
  pathDistanceMeters,
  routeStatuses,
} from '../maps/routeEngine'
import { RoutePreviewMap } from '../maps/RoutePreviewMap'
import {
  ActionBar,
  Badge,
  DataTable,
  EmptyHint,
  Field,
  KpiRow,
  PageHeader,
  Panel,
  SplitView,
  Toolbar,
} from '../ui/primitives'
import { ComplexSearch, type ComplexOption } from './ComplexSearch'
import './pages.css'
import './routePages.css'
import './WayfindingPage.css'

type PageProps = { onNavigate?: (page: PageId) => void }

type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral'

function tone(status: string): Tone {
  if (status === 'Active') return 'ok'
  if (status === 'Draft') return 'warn'
  if (status === 'Disabled') return 'danger'
  return 'neutral'
}

function Status({ value }: { value: string }) {
  return <Badge tone={tone(value)}>{value}</Badge>
}

export function RoutesPage({ onNavigate }: PageProps) {
  const { data, upsert, remove, logAudit } = useErpData()
  const { locations, complexes, buildings } = data
  const [scope, setScope] = useState<InsideRouteScope>('complex')
  const [ownerId, setOwnerId] = useState('')
  const [paste, setPaste] = useState('')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('All')
  const [selected, setSelected] = useState<string | null>(null)
  const [notice, setNotice] = useState('')

  const complexOptions = useMemo<ComplexOption[]>(() => {
    return complexes
      .map((complex) => {
        const buildingCount = buildings.filter((building) => building.complexId === complex.id).length
        const locationCount = locations.filter(
          (loc) =>
            loc.complexId === complex.id ||
            buildings.some((building) => building.id === loc.buildingId && building.complexId === complex.id),
        ).length
        return {
          id: complex.id,
          label: complex.name,
          hint: [`${buildingCount} buildings`, `${locationCount} locations`, complex.city].filter(Boolean).join(' · '),
          searchText: `${complex.name} ${complex.city ?? ''} ${complex.address ?? ''}`,
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [complexes, buildings, locations])

  const apartmentOptions = useMemo<ComplexOption[]>(() => {
    return buildings
      .map((building) => {
        const complex = complexes.find((item) => item.id === building.complexId)
        return {
          id: building.id,
          label: building.name,
          hint: [complex?.name || 'Independent', `${building.floors} floors`, complex?.city || building.city]
            .filter(Boolean)
            .join(' · '),
          searchText: `${building.name} ${complex?.name ?? ''} ${complex?.city ?? ''} ${building.city ?? ''} ${complex?.address ?? ''}`,
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [buildings, complexes])

  const pool = useMemo(
    () => locationsForScope(scope, ownerId, locations, buildings),
    [scope, ownerId, locations, buildings],
  )
  const parsed = useMemo(() => parsePastedRoutes(paste), [paste])
  const preview = useMemo(
    () =>
      parsed.map((row) => {
        const resolved = resolveNodeNames(row.nodes, pool)
        return {
          ...row,
          missing: resolved.missing,
          meters: resolved.missing.length ? 0 : pathMeters(resolved.stops),
        }
      }),
    [parsed, pool],
  )

  const stored = useMemo(
    () => data.routes.filter((route) => (route.nodeNames?.length ?? 0) >= 2),
    [data.routes],
  )
  const shown = stored.filter((route) => {
    const hay = `${route.propertyName} ${route.name} ${route.destinationName ?? ''} ${(route.nodeNames ?? []).join(' ')}`
    return (
      (status === 'All' || route.status === status) && hay.toLowerCase().includes(query.trim().toLowerCase())
    )
  })
  const current = (selected ? stored.find((route) => route.id === selected) : null) ?? null
  const currentResolved = useMemo(() => {
    if (!current?.nodeNames?.length) return null
    return resolveNodeNames(current.nodeNames, locations, current.complexId || null)
  }, [current, locations])

  function flash(msg: string) {
    setNotice(msg)
    window.setTimeout(() => setNotice(''), 3200)
  }

  function ownerMeta() {
    if (scope === 'complex') {
      const complex = complexes.find((item) => item.id === ownerId)
      return complex
        ? { propertyId: complex.id, propertyName: complex.name, complexId: complex.id, buildingId: null as string | null }
        : null
    }
    const building = buildings.find((item) => item.id === ownerId)
    if (!building) return null
    const complex = complexes.find((item) => item.id === building.complexId)
    return {
      propertyId: building.complexId || building.id,
      propertyName: complex ? `${building.name} · ${complex.name}` : building.name,
      complexId: building.complexId || '',
      buildingId: building.id,
    }
  }

  async function savePaste(event: FormEvent) {
    event.preventDefault()
    const meta = ownerMeta()
    if (!meta) {
      flash(scope === 'complex' ? 'Select a complex.' : 'Select an apartment.')
      return
    }
    if (!preview.length) {
      flash('Paste at least one path. Each line needs a destination and the points in order.')
      return
    }
    const existing = data.routes.filter((route) => (route.nodeNames?.length ?? 0) >= 2)
    const used: Route[] = [...data.routes]
    let drafts = 0
    const writes: Route[] = preview.map((row) => {
      const prior = existing.find(
        (route) =>
          route.scope === scope &&
          (route.destinationName || route.name).toUpperCase() === row.destination &&
          (scope === 'complex' ? route.complexId === meta.complexId && !route.buildingId : route.buildingId === meta.buildingId),
      )
      const resolved = resolveNodeNames(row.nodes, pool)
      const ready = resolved.missing.length === 0 && resolved.stops.length >= 2
      if (!ready) drafts += 1
      const from = resolved.stops[0]
      const to = resolved.stops[resolved.stops.length - 1]
      const next: Route = {
        id: prior?.id || nextRouteId(used),
        propertyId: meta.propertyId,
        propertyName: meta.propertyName,
        name: row.destination,
        waypoints: row.nodes.length,
        status: ready ? 'Active' : 'Draft',
        avgDurationMin: ready ? estimateWalkMinutes(pathMeters(resolved.stops), 0, false) : 0,
        fromLocationId: from?.id || '',
        toLocationId: to?.id || '',
        scope,
        complexId: meta.complexId,
        buildingId: meta.buildingId,
        destinationName: row.destination,
        nodeNames: row.nodes,
        missingNames: resolved.missing,
      }
      if (!prior) used.push(next)
      return next
    })
    try {
      await Promise.all(writes.map((route) => upsert('routes', route)))
      await logAudit({
        actorUserId: null,
        actor: 'ERP User',
        action: 'Inside routes stored',
        target: `${meta.propertyName} · ${writes.length}`,
      })
      setSelected(writes[0]?.id ?? null)
      flash(
        drafts
          ? `Stored ${writes.length} routes. ${drafts} saved as draft until every point exists in Firebase.`
          : `Stored ${writes.length} routes. Active paths are used inside this ${scope === 'complex' ? 'complex' : 'apartment'}.`,
      )
    } catch {
      flash('Saved locally — Firestore sync failed.')
    }
  }

  async function setRouteStatus(next: RouteStatus) {
    if (!current) return
    if (next === 'Active' && (currentResolved?.missing.length ?? 0) > 0) {
      flash('Add the missing points in Firebase before activating this path.')
      return
    }
    const updated: Route = { ...current, status: next, missingNames: currentResolved?.missing ?? current.missingNames }
    try {
      await upsert('routes', updated)
      await logAudit({ actorUserId: null, actor: 'ERP User', action: `Route marked ${next}`, target: current.name })
      flash(`Marked ${next}.`)
    } catch {
      flash('Saved locally — Firestore sync failed.')
    }
  }

  async function removeRoute() {
    if (!current) return
    const removed = current
    setSelected(null)
    try {
      await remove('routes', removed.id)
      await logAudit({ actorUserId: null, actor: 'ERP User', action: 'Route deleted', target: removed.name })
      flash('Route deleted.')
    } catch {
      flash('Removed locally — Firestore sync failed.')
    }
  }

  const activeCount = stored.filter((route) => route.status === 'Active').length

  return (
    <>
      <PageHeader
        title="Route Management"
        subtitle="Paste the path used inside a complex or an apartment. The approach from outside still uses Google and OpenStreetMap."
      />
      <aside className="k-help-note" aria-label="Inside route help">
        <strong>Inside paths</strong>
        <div>
          One line per destination. Example: D129 S01 → S02 → S03 → S15 → S16 → D129. Points that are
          not in Firebase yet are kept and the route stays a draft until they exist.
        </div>
      </aside>
      {notice ? <p className="k-inline-notice">{notice}</p> : null}

      <div className="k-route-picker">
      <Toolbar>
        <div className="k-segment" role="group" aria-label="Route scope">
          <button
            type="button"
            className={scope === 'complex' ? 'is-active' : ''}
            onClick={() => {
              setScope('complex')
              setOwnerId('')
            }}
          >
            Complex
          </button>
          <button
            type="button"
            className={scope === 'apartment' ? 'is-active' : ''}
            onClick={() => {
              setScope('apartment')
              setOwnerId('')
            }}
          >
            Apartment
          </button>
        </div>
        {scope === 'complex' ? (
          <ComplexSearch value={ownerId} options={complexOptions} onChange={setOwnerId} />
        ) : (
          <ComplexSearch
            label="Apartment"
            placeholder="Search apartment…"
            emptyText="No apartments match"
            value={ownerId}
            options={apartmentOptions}
            onChange={setOwnerId}
          />
        )}
      </Toolbar>
      </div>
      <Panel title="Store a path">
        <form onSubmit={savePaste}>
          <Field label="Route details">
            <textarea
              className="k-route-paste"
              rows={8}
              value={paste}
              placeholder={'D129    S01 → S02 → S03 → S08 → S09 → S15 → S16 → S19 → S20 → D129\nD229    S01 → S02 → S08 → S09 → S15 → S16 → S17 → S18 → S118 → S218 → D229'}
              onChange={(event) => setPaste(event.target.value)}
            />
          </Field>
          {preview.length ? (
            <ul className="k-route-parsed">
              {preview.map((row) => (
                <li key={row.destination}>
                  <strong>{row.destination}</strong>
                  <span>{row.nodes.join(' → ')}</span>
                  <small>
                    {row.missing.length
                      ? `Missing in Firebase: ${row.missing.join(', ')}`
                      : `${row.nodes.length} points · ${row.meters} m`}
                  </small>
                </li>
              ))}
            </ul>
          ) : null}
          <ActionBar>
            <button type="submit" className="k-btn k-btn--primary" disabled={!ownerId || !preview.length}>
              Store routes
            </button>
            <button type="button" className="k-btn k-btn--ghost" onClick={() => setPaste('')} disabled={!paste}>
              Clear
            </button>
          </ActionBar>
        </form>
      </Panel>

      <KpiRow
        items={[
          { label: 'Stored routes', value: stored.length },
          { label: 'Active', value: activeCount, tone: 'ok' },
          { label: 'Draft', value: stored.filter((route) => route.status === 'Draft').length, tone: 'warn' },
          { label: 'Points', value: stored.reduce((sum, route) => sum + (route.nodeNames?.length ?? 0), 0) },
        ]}
      />
      <Toolbar>
        <input
          className="k-search"
          placeholder="Search routes"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="k-compact-field">
          <span>Status</span>
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            {['All', ...routeStatuses].map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        </label>
      </Toolbar>
      <SplitView
        left={
          <Panel title="Stored inside routes">
            {shown.length === 0 ? (
              <EmptyHint text="No stored inside routes yet. Paste a path above." />
            ) : (
              <DataTable
                columns={['Place', 'Destination', 'Points', 'State', '']}
                rows={shown.map((route) => [
                  route.propertyName,
                  route.destinationName || route.name,
                  route.nodeNames?.length ?? route.waypoints,
                  <Status key={route.id} value={route.status} />,
                  <button
                    key={`o-${route.id}`}
                    type="button"
                    className="k-link-btn"
                    onClick={() => setSelected(route.id)}
                  >
                    Select
                  </button>,
                ])}
              />
            )}
          </Panel>
        }
        right={
          <Panel title="Selected route">
            {!current ? (
              <EmptyHint text="Select a stored route." />
            ) : (
              <div className="k-detail-list">
                <div>
                  <span>Place</span>
                  <strong>{current.propertyName}</strong>
                </div>
                <div>
                  <span>Scope</span>
                  <strong>{current.scope === 'apartment' ? 'Apartment' : 'Complex'}</strong>
                </div>
                <div>
                  <span>Destination</span>
                  <strong>{current.destinationName || current.name}</strong>
                </div>
                <div>
                  <span>Status</span>
                  <Status value={current.status} />
                </div>
                <p className="k-route-chain">{(current.nodeNames ?? []).join(' → ')}</p>
                {currentResolved?.missing.length ? (
                  <p className="k-route-missing">Missing in Firebase: {currentResolved.missing.join(', ')}</p>
                ) : (
                  <p className="k-muted">
                    {currentResolved ? `${currentResolved.stops.length} points on the map · ${pathMeters(currentResolved.stops)} m` : '—'}
                  </p>
                )}
                <ActionBar>
                  <button
                    type="button"
                    className="k-btn k-btn--primary"
                    onClick={() => {
                      sessionStorage.setItem('keiros.previewRouteId', current.id)
                      onNavigate?.('route-preview')
                    }}
                  >
                    Preview
                  </button>
                  {current.status !== 'Active' ? (
                    <button type="button" className="k-btn k-btn--ghost" onClick={() => void setRouteStatus('Active')}>
                      Activate
                    </button>
                  ) : (
                    <button type="button" className="k-btn k-btn--ghost" onClick={() => void setRouteStatus('Disabled')}>
                      Disable
                    </button>
                  )}
                  <button type="button" className="k-link-btn k-link-btn--danger" onClick={() => void removeRoute()}>
                    Delete
                  </button>
                </ActionBar>
              </div>
            )}
          </Panel>
        }
      />
    </>
  )
}

export function RoutePreviewPage({ onNavigate }: PageProps) {
  const { data } = useErpData()
  const { buildings, floors, locations } = data
  const hydrated = useMemo(
    () => hydrateRoutes(data.routes, locations).filter((route) => (route.nodeNames?.length ?? 0) >= 2),
    [data.routes, locations],
  )
  const [routeId, setRouteId] = useState(() => sessionStorage.getItem('keiros.previewRouteId') ?? '')
  const [accessible, setAccessible] = useState(false)
  const [step, setStep] = useState(0)
  const [tick, setTick] = useState(0)
  const [viewMode, setViewMode] = useState<'2D' | '3D'>('2D')

  const route = hydrated.find((item) => item.id === routeId) ?? hydrated[0]

  useEffect(() => {
    if (route?.nodeNames?.length) setViewMode('2D')
  }, [route?.id, route?.nodeNames?.length])

  const stats = useMemo(() => {
    if (route?.nodeNames?.length) {
      const resolved = resolveNodeNames(route.nodeNames, locations, route.complexId || null)
      const distanceM = pathDistanceMeters(resolved.stops)
      const floors = new Set(resolved.stops.map((stop) => stop.floorId)).size
      return {
        stops: resolved.stops,
        waypoints: route.nodeNames.length,
        distanceM: Math.round(distanceM),
        floors,
        floorChanges: Math.max(0, floors - 1),
        durationMin: estimateWalkMinutes(distanceM, Math.max(0, floors - 1), false),
        missing: resolved.missing,
      }
    }
    if (!route?.fromLocationId || !route?.toLocationId) return null
    const from = locations.find((l) => l.id === route.fromLocationId)
    const to = locations.find((l) => l.id === route.toLocationId)
    if (!from || !to) return null
    return { ...computeRouteStats(from, to, locations, accessible), missing: [] as string[] }
    // tick forces recompute button
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, accessible, tick, locations])

  const stops = stats?.stops ?? []
  const activeStop = stops[Math.min(step, Math.max(stops.length - 1, 0))]
  const previewBuilding = useMemo(() => {
    if (!activeStop) return buildings[0]
    return buildings.find((b) => b.id === activeStop.buildingId) ?? buildings[0]
  }, [activeStop, buildings])

  function exportSteps() {
    if (!route || !stats) return
    const lines = [
      `Route: ${route.name}`,
      `Property: ${route.propertyName}`,
      `Mode: ${accessible ? 'Accessible' : 'Standard'}`,
      `Distance: ${stats.distanceM} m`,
      `Estimate: ${stats.durationMin} min`,
      '',
      ...stops.map(
        (stop, index) =>
          `${index + 1}. ${stop.name} (${stop.buildingName}, ${stop.floorLabel}, ${stop.type}) [${stop.latitude.toFixed(5)}, ${stop.longitude.toFixed(5)}]`,
      ),
    ]
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${route.id}-steps.txt`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (!route) {
    return (
      <>
        <PageHeader title="Route Preview" subtitle="Step through a saved route." />
        <EmptyHint text="No routes available. Create one in Route Management." />
        <button type="button" className="k-btn" onClick={() => onNavigate?.('routes')}>
          Open Route Management
        </button>
      </>
    )
  }

  return (
    <>
      <PageHeader
        title="Route Preview"
        subtitle="Walk the path in 3D blueprint or 2D map."
        actions={
          <div className="k-route-preview-actions">
            <div className="k-segment">
              <button
                type="button"
                className={viewMode === '2D' ? 'is-active' : ''}
                onClick={() => setViewMode('2D')}
              >
                2D
              </button>
              <button
                type="button"
                className={viewMode === '3D' ? 'is-active' : ''}
                onClick={() => setViewMode('3D')}
              >
                3D
              </button>
            </div>
            <button type="button" className="k-btn k-btn--ghost" onClick={exportSteps} disabled={!stats}>
              Export steps
            </button>
          </div>
        }
      />
      <aside className="k-help-note" aria-label="Route preview help">
        <strong>Stored path</strong>
        <div>
          The map walks the points you pasted, in that order. Switch to 3D for the building blueprint.
        </div>
      </aside>
      <Toolbar>
        <label className="k-compact-field">
          <span>Route</span>
          <select
            value={route.id}
            onChange={(event) => {
              setRouteId(event.target.value)
              setStep(0)
            }}
          >
            {hydrated.map((item) => (
              <option key={item.id} value={item.id}>
                {item.propertyName} — {item.name}
              </option>
            ))}
          </select>
        </label>
        {route.nodeNames?.length ? null : (
          <label className="k-toggle">
            <input
              type="checkbox"
              checked={accessible}
              onChange={(event) => {
                setAccessible(event.target.checked)
                setStep(0)
              }}
            />
            Accessible
          </label>
        )}
        <button
          type="button"
          className="k-btn k-btn--primary"
          onClick={() => {
            setTick((n) => n + 1)
            setStep(0)
          }}
        >
          Recompute
        </button>
        <button type="button" className="k-btn k-btn--ghost" onClick={() => onNavigate?.('routes')}>
          Manage routes
        </button>
      </Toolbar>

      <SplitView
        left={
          <Panel
            title={`${route.propertyName} · ${viewMode} · ${previewBuilding?.name ?? 'Building'}`}
            className="k-route-map-panel"
          >
            {!stops.length ? (
              <EmptyHint text="Could not resolve endpoints for this route." />
            ) : viewMode === '3D' && previewBuilding ? (
              <BuildingBlueprint3D
                key={`${previewBuilding.id}-${route.id}`}
                building={previewBuilding}
                floors={floors}
                locations={locations}
                selectedFloorId={activeStop?.floorId ?? null}
                selectedUnitId={activeStop?.id ?? null}
                showLabels
                routeStops={stops}
                activeRouteIndex={Math.min(step, stops.length - 1)}
                onSelectRouteStep={setStep}
                onSelectFloor={(floorId) => {
                  const idx = stops.findIndex((s) => s.floorId === floorId)
                  if (idx >= 0) setStep(idx)
                }}
                onSelectUnit={(unitId) => {
                  const idx = stops.findIndex((s) => s.id === unitId)
                  if (idx >= 0) setStep(idx)
                }}
              />
            ) : (
              <RoutePreviewMap stops={stops} activeIndex={Math.min(step, stops.length - 1)} />
            )}
          </Panel>
        }
        right={
          <Panel title="Directions">
            <div className="k-route-summary">
              <div>
                <span>Distance</span>
                <strong>{stats ? `${stats.distanceM} m` : '—'}</strong>
              </div>
              <div>
                <span>Estimate</span>
                <strong>{stats ? `${stats.durationMin} min` : '—'}</strong>
              </div>
              <div>
                <span>Floors</span>
                <strong>{stats?.floors ?? '—'}</strong>
              </div>
              <div>
                <span>Mode</span>
                <strong>{route.nodeNames?.length ? 'Stored path' : accessible ? 'Accessible' : 'Standard'}</strong>
              </div>
              {stats && 'missing' in stats && stats.missing.length ? (
                <div>
                  <span>Missing</span>
                  <strong>{stats.missing.join(', ')}</strong>
                </div>
              ) : null}
            </div>
            {stops.length === 0 ? (
              <EmptyHint text="No steps." />
            ) : (
              <ol className="k-step-list">
                {stops.map((item, index) => {
                  const next = stops[index + 1]
                  const segmentM = next
                    ? Math.round(
                        Math.hypot(
                          (next.latitude - item.latitude) * 111320,
                          (next.longitude - item.longitude) *
                            111320 *
                            Math.cos((item.latitude * Math.PI) / 180),
                        ),
                      )
                    : 0
                  return (
                    <li
                      key={`${item.id}-${index}`}
                      className={index === step ? 'is-active' : ''}
                      onClick={() => setStep(index)}
                    >
                      <span>{index + 1}</span>
                      <div>
                        <strong>{item.name}</strong>
                        <small>
                          {index === stops.length - 1
                            ? 'Destination'
                            : `${segmentM} m · ${item.buildingName} · ${item.floorLabel}`}
                        </small>
                      </div>
                    </li>
                  )
                })}
              </ol>
            )}
            <ActionBar>
              <button
                type="button"
                className="k-btn k-btn--ghost"
                disabled={step <= 0}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
              >
                Prev
              </button>
              <button
                type="button"
                className="k-btn k-btn--primary"
                disabled={step >= stops.length - 1}
                onClick={() => setStep((s) => Math.min(stops.length - 1, s + 1))}
              >
                Next
              </button>
            </ActionBar>
          </Panel>
        }
      />
    </>
  )
}
