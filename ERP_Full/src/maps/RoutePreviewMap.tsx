import { useEffect, useRef, useState } from 'react'
import type { Location, LocationType } from '../data/erpData'

const MAPS_KEY =
  String(import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim() ||
  'AIzaSyCnQijsiKFJtL39zOTCQfGUQ_Bkju5hWiY'

type GLatLng = { lat: () => number; lng: () => number }
type GMap = {
  fitBounds: (bounds: GBounds, padding?: number) => void
  panTo: (pos: { lat: number; lng: number }) => void
  setCenter: (pos: { lat: number; lng: number }) => void
  setZoom: (zoom: number) => void
}
type GBounds = { extend: (pos: { lat: number; lng: number }) => void }
type GOverlay = { setMap: (map: GMap | null) => void }
type GPolyline = { setMap: (map: GMap | null) => void }
type GMaps = {
  maps: {
    Map: new (el: HTMLElement, opts: Record<string, unknown>) => GMap
    LatLng: new (lat: number, lng: number) => GLatLng
    LatLngBounds: new () => GBounds
    OverlayView: new () => GOverlay & {
      getPanes: () => { overlayMouseTarget: HTMLElement } | null
      getProjection: () => { fromLatLngToDivPixel: (ll: GLatLng) => { x: number; y: number } | null } | null
      onAdd?: () => void
      draw?: () => void
      onRemove?: () => void
    }
    Polyline: new (opts: Record<string, unknown>) => GPolyline
  }
}

type PointKind = 'sidewalk' | 'stairs' | 'unit'

const KIND_COLOR: Record<PointKind, string> = {
  sidewalk: '#0f766e',
  stairs: '#d97706',
  unit: '#7c3aed',
}

function mapsGlobal(): GMaps | null {
  return (window as Window & { google?: GMaps }).google ?? null
}

function loadGoogleMaps(): Promise<GMaps> {
  const ready = mapsGlobal()
  if (ready?.maps?.Map && ready.maps.Polyline) return Promise.resolve(ready)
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

function pointKind(type: LocationType, name: string): PointKind {
  if (type === 'Stairs' || type === 'Elevator') return 'stairs'
  if (type === 'Unit' || type === 'Door' || type === 'Room' || /^d\d+$/i.test(name)) return 'unit'
  return 'sidewalk'
}

type Props = {
  stops: Location[]
  activeIndex: number
  onSelectIndex?: (index: number) => void
}

export function RoutePreviewMap({ stops, activeIndex, onSelectIndex }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<GMap | null>(null)
  const overlaysRef = useRef<GOverlay[]>([])
  const linesRef = useRef<GPolyline[]>([])
  const fittedKey = useRef('')
  const [mapError, setMapError] = useState('')
  const [mapReady, setMapReady] = useState(false)
  const stopKey = stops.map((stop) => `${stop.id}:${stop.latitude}:${stop.longitude}`).join('|')

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let cancelled = false
    void loadGoogleMaps()
      .then((google) => {
        if (cancelled || !hostRef.current) return
        setMapError('')
        if (!mapRef.current) {
          mapRef.current = new google.maps.Map(hostRef.current, {
            center: { lat: 36.7378, lng: -119.7871 },
            zoom: 17,
            mapTypeId: 'roadmap',
            mapTypeControl: true,
            streetViewControl: false,
            fullscreenControl: true,
          })
        }
        setMapReady(true)
      })
      .catch((err: unknown) => {
        if (!cancelled) setMapError(err instanceof Error ? err.message : 'Google Maps failed to load.')
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return
    const google = mapsGlobal()
    if (!google) return

    for (const overlay of overlaysRef.current) overlay.setMap(null)
    for (const line of linesRef.current) line.setMap(null)
    overlaysRef.current = []
    linesRef.current = []

    if (!stops.length) return

    for (let i = 1; i < stops.length; i += 1) {
      const from = stops[i - 1]
      const to = stops[i]
      const kind = pointKind(to.type, to.name) === 'stairs' || pointKind(from.type, from.name) === 'stairs'
        ? 'stairs'
        : pointKind(to.type, to.name) === 'unit'
          ? 'unit'
          : 'sidewalk'
      linesRef.current.push(
        new google.maps.Polyline({
          map,
          path: [
            { lat: from.latitude, lng: from.longitude },
            { lat: to.latitude, lng: to.longitude },
          ],
          strokeColor: KIND_COLOR[kind],
          strokeOpacity: 0.95,
          strokeWeight: kind === 'stairs' ? 6 : 5,
          zIndex: 2,
        }),
      )
    }

    const bounds = new google.maps.LatLngBounds()
    stops.forEach((stop, index) => {
      bounds.extend({ lat: stop.latitude, lng: stop.longitude })
      const kind = pointKind(stop.type, stop.name)
      const role = index === 0 ? 'start' : index === stops.length - 1 ? 'dest' : 'mid'
      overlaysRef.current.push(
        placePin(google, map, stop, {
          kind,
          role,
          active: index === activeIndex,
          onClick: () => onSelectIndex?.(index),
        }),
      )
    })

    if (fittedKey.current !== stopKey) {
      fittedKey.current = stopKey
      if (stops.length === 1) {
        map.setCenter({ lat: stops[0].latitude, lng: stops[0].longitude })
        map.setZoom(18)
      } else {
        map.fitBounds(bounds, 56)
      }
    } else {
      const active = stops[activeIndex]
      if (active) map.panTo({ lat: active.latitude, lng: active.longitude })
    }
  }, [activeIndex, mapReady, onSelectIndex, stopKey, stops])

  return (
    <div className="k-route-gmap">
      <div ref={hostRef} className="k-route-preview-map" role="application" aria-label="Route preview map" />
      <ul className="k-route-legend" aria-label="Point colors">
        <li><i className="is-start" /> S start</li>
        <li><i className="is-sidewalk" /> Sidewalk</li>
        <li><i className="is-stairs" /> Stairs</li>
        <li><i className="is-unit" /> Unit</li>
        <li><i className="is-dest" /> D unit</li>
      </ul>
      {mapError ? <p className="k-inline-notice k-inline-notice--danger">{mapError}</p> : null}
    </div>
  )
}

function placePin(
  google: GMaps,
  map: GMap,
  stop: Location,
  opts: { kind: PointKind; role: 'start' | 'dest' | 'mid'; active: boolean; onClick: () => void },
): GOverlay {
  const overlay = new google.maps.OverlayView()
  let root: HTMLButtonElement | null = null
  overlay.onAdd = () => {
    root = document.createElement('button')
    root.type = 'button'
    root.className = `k-route-pin k-route-pin--${opts.kind} k-route-pin--${opts.role}${opts.active ? ' is-active' : ''}`
    root.title = `${stop.name} · ${stop.type}`
    const mark = document.createElement('span')
    mark.className = opts.role === 'mid' ? 'k-route-pin__dot' : 'k-route-pin__badge'
    mark.textContent = opts.role === 'start' ? 'S' : opts.role === 'dest' ? 'D' : ''
    const name = document.createElement('span')
    name.className = 'k-route-pin__name'
    name.textContent = stop.name
    root.append(mark, name)
    root.addEventListener('click', opts.onClick)
    overlay.getPanes()?.overlayMouseTarget.appendChild(root)
  }
  overlay.draw = () => {
    if (!root) return
    const point = overlay.getProjection()?.fromLatLngToDivPixel(new google.maps.LatLng(stop.latitude, stop.longitude))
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
