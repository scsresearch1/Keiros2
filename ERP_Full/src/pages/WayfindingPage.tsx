import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useErpData } from '../data/ErpDataProvider'
import type { MapLocation } from '../data/schema'
import { Badge, EmptyHint, PageHeader, Panel, Toolbar } from '../ui/primitives'
import './WayfindingPage.css'

const MAPS_KEY =
  String(import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim() ||
  'AIzaSyCnQijsiKFJtL39zOTCQfGUQ_Bkju5hWiY'

type GLatLng = { lat: () => number; lng: () => number }
type GMap = {
  fitBounds: (bounds: GBounds, padding?: number) => void
  setCenter: (pos: { lat: number; lng: number }) => void
  setZoom: (zoom: number) => void
}
type GBounds = { extend: (pos: { lat: number; lng: number }) => void }
type GOverlay = {
  setMap: (map: GMap | null) => void
  getPanes: () => { overlayMouseTarget: HTMLElement } | null
  getProjection: () => { fromLatLngToDivPixel: (ll: GLatLng) => { x: number; y: number } | null } | null
  onAdd?: () => void
  draw?: () => void
  onRemove?: () => void
}
type GMaps = {
  maps: {
    Map: new (el: HTMLElement, opts: Record<string, unknown>) => GMap
    LatLng: new (lat: number, lng: number) => GLatLng
    LatLngBounds: new () => GBounds
    OverlayView: new () => GOverlay
  }
}

function mapsGlobal(): GMaps | null {
  return (window as Window & { google?: GMaps }).google ?? null
}

function loadGoogleMaps(): Promise<GMaps> {
  const ready = mapsGlobal()
  if (ready?.maps?.Map) return Promise.resolve(ready)
  const w = window as Window & { __keirosErpMaps?: Promise<GMaps> }
  if (w.__keirosErpMaps) return w.__keirosErpMaps
  w.__keirosErpMaps = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.dataset.keirosMaps = 'erp'
    script.async = true
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(MAPS_KEY)}&v=weekly`
    script.onload = () => {
      const g = mapsGlobal()
      if (g?.maps?.Map) resolve(g)
      else reject(new Error('Google Maps loaded without a map constructor.'))
    }
    script.onerror = () => reject(new Error('Google Maps failed to load.'))
    document.head.appendChild(script)
  })
  return w.__keirosErpMaps
}

type ComplexOption = {
  id: string
  label: string
  hint?: string
  searchText?: string
}

function normalize(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function scoreOption(option: ComplexOption, query: string) {
  const q = normalize(query)
  if (!q) return 1
  const hay = normalize(`${option.label} ${option.hint || ''} ${option.searchText || ''}`)
  if (hay === q) return 100
  if (hay.startsWith(q)) return 80
  if (hay.includes(` ${q}`)) return 60
  if (hay.includes(q)) return 50
  const words = hay.split(' ').filter(Boolean)
  if (words.some((word) => word.startsWith(q))) return 45
  const tokens = q.split(' ').filter(Boolean)
  if (tokens.length && tokens.every((token) => hay.includes(token) || words.some((word) => word.startsWith(token)))) {
    return 30
  }
  return 0
}

function ComplexSearch({
  value,
  options,
  onChange,
}: {
  value: string
  options: ComplexOption[]
  onChange: (id: string) => void
}) {
  const listId = useId()
  const wrapRef = useRef<HTMLLabelElement>(null)
  const selected = options.find((option) => option.id === value) ?? null
  const [text, setText] = useState(selected?.label ?? '')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    setText(selected?.label ?? '')
  }, [selected?.id, selected?.label])

  useEffect(() => {
    function onDoc(event: MouseEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const filtered = useMemo(() => {
    const browsing = !normalize(text) || (selected && normalize(text) === normalize(selected.label))
    if (browsing) return options.slice(0, 200)
    return options
      .map((option) => ({ option, score: scoreOption(option, text) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.option.label.localeCompare(b.option.label))
      .slice(0, 200)
      .map((row) => row.option)
  }, [options, selected, text])

  useEffect(() => {
    setActiveIndex(0)
  }, [text, open])

  function pick(option: ComplexOption) {
    setText(option.label)
    setOpen(false)
    onChange(option.id)
  }

  function clear() {
    setText('')
    setOpen(true)
    onChange('')
  }

  return (
    <label className="k-complex-search" ref={wrapRef}>
      <span>Complex</span>
      <div className="k-complex-search__box">
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          value={text}
          placeholder="Search complex…"
          autoComplete="off"
          spellCheck={false}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setText(event.target.value)
            setOpen(true)
            if (!event.target.value) onChange('')
          }}
          onKeyDown={(event) => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              setOpen(true)
              return
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActiveIndex((index) => Math.min(filtered.length - 1, index + 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActiveIndex((index) => Math.max(0, index - 1))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              const hit = filtered[activeIndex]
              if (hit) pick(hit)
            } else if (event.key === 'Escape') {
              setOpen(false)
              setText(selected?.label ?? '')
            }
          }}
        />
        {value || text ? (
          <button type="button" className="k-complex-search__clear" aria-label="Clear complex" onClick={clear}>
            ×
          </button>
        ) : null}
      </div>
      {open ? (
        <ul id={listId} className="k-complex-search__list" role="listbox">
          {filtered.length ? (
            filtered.map((option, index) => (
              <li key={option.id} role="option" aria-selected={option.id === value}>
                <button
                  type="button"
                  className={index === activeIndex || option.id === value ? 'is-active' : ''}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => pick(option)}
                >
                  <strong>{option.label}</strong>
                  {option.hint ? <span>{option.hint}</span> : null}
                </button>
              </li>
            ))
          ) : (
            <li className="k-complex-search__empty">No complexes match</li>
          )}
        </ul>
      ) : null}
    </label>
  )
}

function hasCoords(loc: MapLocation) {
  return (
    Number.isFinite(loc.latitude) &&
    Number.isFinite(loc.longitude) &&
    !(loc.latitude === 0 && loc.longitude === 0)
  )
}

function placeDot(google: GMaps, map: GMap, loc: MapLocation): GOverlay {
  const overlay = new google.maps.OverlayView()
  let root: HTMLDivElement | null = null
  overlay.onAdd = () => {
    root = document.createElement('div')
    root.className = 'k-mapview-dot'
    const pin = document.createElement('span')
    pin.className = 'k-mapview-dot__pin'
    const name = document.createElement('span')
    name.className = 'k-mapview-dot__name'
    name.textContent = loc.name
    root.title = [loc.name, loc.type, loc.buildingName, loc.floorLabel].filter(Boolean).join(' · ')
    root.append(pin, name)
    overlay.getPanes()?.overlayMouseTarget.appendChild(root)
  }
  overlay.draw = () => {
    if (!root) return
    const point = overlay.getProjection()?.fromLatLngToDivPixel(new google.maps.LatLng(loc.latitude, loc.longitude))
    if (!point) return
    root.style.left = `${point.x}px`
    root.style.top = `${point.y}px`
  }
  overlay.onRemove = () => {
    root?.remove()
    root = null
  }
  overlay.setMap(map)
  return overlay
}

export function WayfindingPage() {
  const { data } = useErpData()
  const [complexId, setComplexId] = useState('')
  const [mapError, setMapError] = useState('')
  const mapHost = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<GMap | null>(null)
  const overlaysRef = useRef<GOverlay[]>([])

  const complex = data.complexes.find((item) => item.id === complexId) ?? null
  const complexOptions = useMemo<ComplexOption[]>(() => {
    return data.complexes
      .map((item) => {
        const buildingCount = data.buildings.filter((building) => building.complexId === item.id).length
        const locationCount = data.locations.filter(
          (loc) => loc.complexId === item.id || data.buildings.some((building) => building.id === loc.buildingId && building.complexId === item.id),
        ).length
        return {
          id: item.id,
          label: item.name,
          hint: [`${buildingCount} buildings`, `${locationCount} locations`, item.city].filter(Boolean).join(' · '),
          searchText: `${item.name} ${item.city ?? ''} ${item.address ?? ''}`,
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [data.buildings, data.complexes, data.locations])
  const buildingIds = useMemo(() => {
    const ids = new Set<string>()
    if (!complexId) return ids
    for (const building of data.buildings) {
      if (building.complexId === complexId) ids.add(building.id)
    }
    return ids
  }, [complexId, data.buildings])

  const pins = useMemo(() => {
    if (!complexId) return []
    return data.locations
      .filter(
        (loc) =>
          hasCoords(loc) &&
          (loc.complexId === complexId || buildingIds.has(loc.buildingId)),
      )
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [buildingIds, complexId, data.locations])

  const pinKey = pins.map((loc) => `${loc.id}:${loc.latitude}:${loc.longitude}:${loc.name}`).join('|')

  useEffect(() => {
    if (!complexId) {
      for (const overlay of overlaysRef.current) overlay.setMap(null)
      overlaysRef.current = []
      return
    }
    const host = mapHost.current
    if (!host) return
    let cancelled = false

    void loadGoogleMaps()
      .then((google) => {
        if (cancelled || !mapHost.current) return
        setMapError('')
        for (const overlay of overlaysRef.current) overlay.setMap(null)
        overlaysRef.current = []

        const first = pins[0]
        const center = first
          ? { lat: first.latitude, lng: first.longitude }
          : { lat: 36.7378, lng: -119.7871 }
        if (!mapRef.current) {
          mapRef.current = new google.maps.Map(mapHost.current, {
            center,
            zoom: 17,
            mapTypeId: 'roadmap',
            mapTypeControl: true,
            streetViewControl: false,
            fullscreenControl: true,
          })
        }

        const map = mapRef.current
        if (!pins.length) {
          map.setCenter(center)
          map.setZoom(16)
          return
        }

        const bounds = new google.maps.LatLngBounds()
        for (const loc of pins) {
          bounds.extend({ lat: loc.latitude, lng: loc.longitude })
          overlaysRef.current.push(placeDot(google, map, loc))
        }
        if (pins.length === 1) {
          map.setCenter({ lat: pins[0].latitude, lng: pins[0].longitude })
          map.setZoom(18)
        } else {
          map.fitBounds(bounds, 48)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setMapError(err instanceof Error ? err.message : 'Google Maps failed to load.')
      })

    return () => {
      cancelled = true
    }
    // pinKey captures coordinate/name changes from Firestore.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [complexId, pinKey])

  useEffect(() => {
    return () => {
      for (const overlay of overlaysRef.current) overlay.setMap(null)
      overlaysRef.current = []
      mapRef.current = null
    }
  }, [])

  return (
    <>
      <PageHeader
        title="Map View"
        subtitle="Every locked coordinate for the selected complex, plotted on Google Maps."
      />
      <Toolbar>
        <ComplexSearch value={complexId} options={complexOptions} onChange={setComplexId} />
        <Badge tone={pins.length ? 'info' : 'neutral'}>
          {complexId ? `${pins.length} locked points` : 'No complex selected'}
        </Badge>
      </Toolbar>
      <Panel title={complex ? complex.name : 'Map'}>
        {mapError ? <p className="k-inline-notice k-inline-notice--danger">{mapError}</p> : null}
        <div className="k-mapview">
          <div ref={mapHost} className="k-mapview__canvas" />
          {!complexId ? <EmptyHint text="Select a complex to plot its locked coordinates." /> : null}
          {complexId && !pins.length && !mapError ? (
            <EmptyHint text="This complex has no locked coordinates in Firestore yet." />
          ) : null}
        </div>
      </Panel>
    </>
  )
}
