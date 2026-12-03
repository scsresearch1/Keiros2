import { useEffect, useMemo, useRef, useState } from 'react'
import { useErpData } from '../data/ErpDataProvider'
import type { MapLocation } from '../data/schema'
import { Badge, EmptyHint, PageHeader, Panel, Toolbar } from '../ui/primitives'
import { ComplexSearch, type ComplexOption } from './ComplexSearch'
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
