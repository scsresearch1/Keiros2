import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  completeNavigationSession,
  fetchHealth,
  fetchHierarchy,
  navigate,
  reportNavigationProgress,
  phaseLabel,
  splitIndoorByKind,
  stitchOutdoorWithIndoor,
  withEntranceHandoff,
  type Hierarchy,
  type IndoorKind,
  type NavigateResult,
} from './api'
import { OutdoorMap } from './components/OutdoorMap'
import { IndoorFloorMap } from './components/IndoorFloorMap'
import { StartLocationPanel } from './components/StartLocationPanel'
import { NavGuidanceBanner } from './components/NavGuidanceBanner'
import { AutocompleteField, type AutocompleteOption } from './components/AutocompleteField'
import {
  resetVoiceDedupe,
  speakDirection,
  unlockVoiceFromGesture,
  useDirectionVoice,
} from './voiceGuide'
import { withLiveDrive } from './liveDrive'
// import { attachLotToResult, withLiveDrive } from './liveDrive' // Via parking
import {
  corridorTravelMode,
  inferTravelMode,
  matchLiveProgress,
  requestCompassPermission,
  useGeolocationWatch,
  WALK_ARRIVE_M,
  type LiveFix,
  type LiveProgress,
  type TravelMode,
} from './liveNavigation'
import { rerouteFromLiveFix } from './smartReroute'
import { currentBuildId, hardRefreshIfStale, watchBuildOnGate } from './buildRefresh'
import type { StartPoint } from './startLocation'

/** Prefill on the gate (issued ERP secret for testing). */
const DEFAULT_API_KEY = 'keiros_live_ot_6ba6e6cb4bfa7085ac5e063dcfdf4e03c9df5f511497ad33'
const RETIRED_DEFAULT_API_KEY = 'keiros_live_ot_69fc05d1ed415f342d367f68fa7100309a2febd1b5a4818b'
/** Legacy demo prefix — shown as a hint only. */
const DEMO_KEY = 'keiros_live_ot_demo_map_nav_2026'
const KEY_STORAGE = 'keiros_api_demo_key'
const OPERATOR_STORAGE = 'keiros_api_demo_operator'

type StartMode = 'demo' | 'live' | 'custom'

function buildVersionLabel() {
  const id = currentBuildId().trim()
  if (/^[0-9a-f]{7,}$/i.test(id)) return id.slice(0, 7)
  return id || 'dev'
}

function approxMeters(aLat: number, aLng: number, bLat: number, bLng: number) {
  return Math.hypot(
    (aLat - bLat) * 111_320,
    (aLng - bLng) * 111_320 * Math.cos((aLat * Math.PI) / 180),
  )
}

/** Center the campus button when the traveler is within 2 feet of any mapped indoor point. */
const CAMPUS_SWITCH_M = 0.61
const CAMPUS_SWITCH_CLEAR_M = 1.22

function indoorMappedPoints(result: NavigateResult) {
  const points: { latitude: number; longitude: number; name: string }[] = []
  const push = (lat?: number | null, lng?: number | null, name?: string | null) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return
    points.push({
      latitude: lat as number,
      longitude: lng as number,
      name: String(name || '').trim() || 'mapped point',
    })
  }
  for (const stop of result.insideRoute?.stops ?? []) push(stop.latitude, stop.longitude, stop.name)
  for (const stop of result.indoor?.stops ?? []) push(stop.latitude, stop.longitude, stop.name)
  for (const stop of result.indoor?.exit?.stops ?? []) push(stop.latitude, stop.longitude, stop.name)
  for (const loc of result.map3d?.locations ?? []) push(loc.latitude, loc.longitude, loc.name)
  for (const stop of result.map3d?.routeStops ?? []) push(stop.latitude, stop.longitude, stop.name)
  for (const stop of result.map3d?.exitRouteStops ?? []) push(stop.latitude, stop.longitude, stop.name)
  for (const step of result.journey?.steps ?? []) {
    if (step.phase === 'indoor') push(step.latitude, step.longitude, step.stopName)
  }
  return points
}

function nearestIndoorPoint(
  result: NavigateResult,
  here: { latitude: number; longitude: number },
) {
  let best: { latitude: number; longitude: number; name: string; distanceM: number } | null = null
  for (const point of indoorMappedPoints(result)) {
    const distanceM = approxMeters(here.latitude, here.longitude, point.latitude, point.longitude)
    if (!best || distanceM < best.distanceM) best = { ...point, distanceM }
  }
  return best
}

/** Inject outdoor/walk LineString coords into journey steps so off-route uses the drawn path. */
function enrichStepsWithRouteGeometry(
  result: NavigateResult,
  corridor?: { drive?: [number, number][]; walk?: [number, number][] },
) {
  const steps = result.journey.steps.map((s) => ({ ...s }))
  const outdoorCoords =
    (corridor?.drive && corridor.drive.length > 1
      ? corridor.drive
      : result.outdoor?.geometry?.coordinates) ?? null
  const walkCoords =
    (corridor?.walk && corridor.walk.length > 1
      ? corridor.walk
      : result.walk?.geometry?.coordinates) ?? null

  if (outdoorCoords && outdoorCoords.length > 1) {
    const driveIdx = steps.findIndex((s) => s.phase === 'drive' || s.phase === 'outdoor')
    if (driveIdx >= 0) {
      const existing = steps[driveIdx].geometry?.length ?? 0
      if (existing < outdoorCoords.length) {
        steps[driveIdx] = { ...steps[driveIdx], geometry: outdoorCoords }
      }
    } else {
      steps.unshift({
        id: 'live-drive-corridor',
        phase: 'drive',
        index: 0,
        instruction: 'Follow the drive route',
        latitude: outdoorCoords[0][1],
        longitude: outdoorCoords[0][0],
        geometry: outdoorCoords,
      })
    }
  }

  if (walkCoords && walkCoords.length > 1) {
    const walkIdx = steps.findIndex((s) => s.phase === 'walk')
    if (walkIdx >= 0) {
      const existing = steps[walkIdx].geometry?.length ?? 0
      if (existing < walkCoords.length) {
        steps[walkIdx] = { ...steps[walkIdx], geometry: walkCoords }
      }
    }
  }

  return steps
}

function readCurrentLocation(): Promise<{ latitude: number; longitude: number }> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('This browser cannot read the current location.'))
      return
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      (err) =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? 'Allow location for this site in the phone browser, then tap Live again.'
              : 'Could not read GPS. Turn on Location and try Live again.',
          ),
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    )
  })
}

function initialStoredApiKey() {
  const saved = localStorage.getItem(KEY_STORAGE) || ''
  if (!saved || saved === RETIRED_DEFAULT_API_KEY) return ''
  return saved
}

export default function App() {
  const [apiKey, setApiKey] = useState(initialStoredApiKey)
  const [keyInput, setKeyInput] = useState(() => initialStoredApiKey() || DEFAULT_API_KEY)
  const [operatorName, setOperatorName] = useState(
    () => localStorage.getItem(OPERATOR_STORAGE) || '',
  )
  const [operatorInput, setOperatorInput] = useState(
    () => localStorage.getItem(OPERATOR_STORAGE) || '',
  )
  const [apiOk, setApiOk] = useState<boolean | null>(null)
  const [dataMode, setDataMode] = useState<string | null>(null)
  const [hierarchy, setHierarchy] = useState<Hierarchy | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [complexId, setComplexId] = useState('')
  const [buildingId, setBuildingId] = useState('')
  const [floorId, setFloorId] = useState('')
  const [unitId, setUnitId] = useState('')
  const [result, setResult] = useState<NavigateResult | null>(null)
  const [journeyIndex, setJourneyIndex] = useState(0)
  const [startMode, setStartMode] = useState<StartMode>('live')
  /** Via parking UI/flow disabled for now — always point-to-point to the unit. */
  // const [viaParking, setViaParking] = useState(false)
  /** Outdoor mode before Navigate — Walk is default. */
  const [routeMode, setRouteMode] = useState<'walk' | 'drive'>('walk')
  /** Live is the default start — GPS is read when the user taps Navigate. */
  const [startReady, setStartReady] = useState(true)
  const [liveSelected, setLiveSelected] = useState(true)
  const [customOrigin, setCustomOrigin] = useState<StartPoint | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [locating, setLocating] = useState(false)
  /**
   * Indoor 2D only after an explicit tap — never auto.
   * `exit` = leave start building; `enter` = go to destination unit.
   */
  const [indoorSession, setIndoorSession] = useState<IndoorKind | null>(null)
  /** Outdoor walk: puck is within ~5–10 ft of destination D. */
  const [outdoorArrived, setOutdoorArrived] = useState(false)
  const completedSessionRef = useRef<string | null>(null)
  const reportedPointRef = useRef<string | null>(null)
  /** Traveler is beside the first saved point — show the centered campus prompt. */
  const [nearCampusSwitch, setNearCampusSwitch] = useState(false)
  /** User chose On Campus navigation, so the outdoor map keeps the saved route. */
  const [campusNav, setCampusNav] = useState(false)
  const [campusPromptHidden, setCampusPromptHidden] = useState(false)
  const campusDismissed = useRef(false)
  const campusSpokenFor = useRef<string | null>(null)
  /** Google Maps–style live GPS follow. Next/Previous stay available as optional manual control. */
  const [liveNav, setLiveNav] = useState(true)
  const [liveProgress, setLiveProgress] = useState<LiveProgress | null>(null)
  const [recalculating, setRecalculating] = useState(false)
  const manualHoldUntil = useRef(0)
  const liveResumeTimer = useRef(0)
  const [liveFollowTick, setLiveFollowTick] = useState(0)
  /** The step list the Next / Previous counter is showing. */
  const displayedStepsRef = useRef<NavigateResult['journey']['steps']>([])
  const rerouteLockUntil = useRef(0)
  const lastOffRouteAt = useRef(0)
  /** Google-like: require consecutive off-route fixes before recalculating. */
  const offRouteStreak = useRef(0)
  const rerouteInFlight = useRef(false)
  /** Bumped so a walk recalculate can supersede an in-flight drive request. */
  const rerouteGen = useRef(0)
  /** GPS walk vs drive — hysteresis in inferTravelMode; streak confirms a switch. */
  const travelModeRef = useRef<TravelMode | null>(null)
  const travelModeSwitchStreak = useRef(0)
  const [travelMode, setTravelMode] = useState<TravelMode | null>(null)
  /**
   * After Navigate (or toggling Walk/Drive), honor the user's choice and do not let a
   * slow GPS sample immediately repaint Drive as red walk dots.
   */
  const userModeHoldUntil = useRef(0)
  /** Prior GPS sample — derive speed when the OS leaves coords.speed null. */
  const prevMotionFixRef = useRef<LiveFix | null>(null)
  /** Dense map polylines from OutdoorMap (lng,lat) — preferred for off-route. */
  const routeCorridorRef = useRef<{
    drive?: [number, number][]
    walk?: [number, number][]
  }>({})
  /** Guidance steps that match the painted blue/red path (fixes left/right vs map). */
  const [mapGuidance, setMapGuidance] = useState<NavigateResult['journey']['steps'] | null>(null)
  const mapGuidanceSig = useRef('')

  useEffect(() => {
    void fetchHealth()
      .then((h) => {
        setApiOk(true)
        setDataMode(h.dataMode ?? null)
      })
      .catch(() => {
        setApiOk(false)
        setDataMode(null)
      })
  }, [])

  // Gate screen: detect Netlify deploys and hard-refresh so open tabs leave the old bundle.
  const onGateScreen = !apiKey || !hierarchy
  useEffect(() => {
    if (!onGateScreen) return
    return watchBuildOnGate(8_000)
  }, [onGateScreen])

  async function unlock(e: FormEvent) {
    e.preventDefault()
    // Pull the newest deploy before continuing (covers tabs that missed the poll).
    if (await hardRefreshIfStale()) return
    const key = keyInput.trim()
    const operator = operatorInput.trim()
    if (!operator) {
      setError('Enter an operator name to continue.')
      return
    }
    if (!key) {
      setError('Enter an API key to continue.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const health = await fetchHealth().catch(() => null)
      if (health?.dataMode) setDataMode(health.dataMode)
      const h = await fetchHierarchy(key)
      setHierarchy(h)
      setApiKey(key)
      setOperatorName(operator)
      localStorage.setItem(KEY_STORAGE, key)
      localStorage.setItem(OPERATOR_STORAGE, operator)
      setComplexId('')
      setBuildingId('')
      setFloorId('')
      setUnitId('')
      setResult(null)
      if (health?.dataMode === 'local-seed') {
        setError(
          'API is on local-seed (not Firestore). Cameron Crossing and live sites are missing until the API reconnects to Firebase — restart the Render API service.',
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to authenticate')
      setHierarchy(null)
      setApiKey('')
    } finally {
      setLoading(false)
    }
  }

  const buildings = useMemo(() => {
    if (!hierarchy || !complexId) return []
    return hierarchy.buildings.filter(
      (b) => b.complexId === complexId && !/^sidewalks?$/i.test(b.name.trim()),
    )
  }, [hierarchy, complexId])

  const floors = useMemo(() => {
    if (!hierarchy || !buildingId) return []
    return hierarchy.floors.filter((f) => f.buildingId === buildingId)
  }, [hierarchy, buildingId])

  const units = useMemo(() => {
    if (!hierarchy || !floorId) return []
    return hierarchy.units.filter((u) => u.floorId === floorId)
  }, [hierarchy, floorId])

  const complexOptions = useMemo<AutocompleteOption[]>(() => {
    if (!hierarchy) return []
    const rows = hierarchy.complexes.map((c) => {
      const buildingCount = hierarchy.buildings.filter((b) => b.complexId === c.id).length
      const unitCount = hierarchy.units.filter((u) => u.complexId === c.id).length
      return {
        id: c.id,
        label: c.name,
        hint: [`${buildingCount} buildings`, `${unitCount} locations`, c.city].filter(Boolean).join(' · '),
        searchText: `${c.name} ${c.city ?? ''} ${c.address ?? ''}`,
        unitCount,
      }
    })
    // Alphabetical by name; same-name duplicates keep the richer (more units) entry first.
    return rows
      .sort(
        (a, b) =>
          a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) ||
          b.unitCount - a.unitCount,
      )
      .map(({ unitCount: _unitCount, ...option }) => option)
  }, [hierarchy])

  const buildingOptions = useMemo<AutocompleteOption[]>(() => {
    if (!hierarchy) return []
    return buildings
      .map((b) => {
        const floorCount = hierarchy.floors.filter((f) => f.buildingId === b.id).length
        const unitCount = hierarchy.units.filter((u) => u.buildingId === b.id).length
        return {
          id: b.id,
          label: b.name,
          hint: `${floorCount} floors · ${unitCount} locations`,
          searchText: `${b.name} ${b.complexName ?? ''}`,
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [buildings, hierarchy])

  const floorOptions = useMemo<AutocompleteOption[]>(() => {
    if (!hierarchy) return []
    return floors.map((f) => {
      const unitCount = hierarchy.units.filter((u) => u.floorId === f.id).length
      return {
        id: f.id,
        label: `${f.label} (L${f.level})`,
        hint: `${unitCount} locations`,
        searchText: `${f.label} L${f.level} ${f.buildingName}`,
      }
    })
  }, [floors, hierarchy])

  /** Unit list is scoped to the selected floor (cascade). */
  const unitOptions = useMemo<AutocompleteOption[]>(() => {
    return units
      .map((u) => ({
        id: u.id,
        label: u.name,
        hint: u.type,
        searchText: `${u.name} ${u.type} ${u.code}`,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
  }, [units])

  /** Via parking: Parking from Keiros DB (type=Parking). Stubbed while via parking is off (Hooks order). */
  const databaseParking = useMemo(() => {
    // if (!hierarchy || !buildingId) return null
    // const near =
    //   hierarchy.units.find((u) => u.id === unitId) ||
    //   hierarchy.units.find((u) => u.buildingId === buildingId && /entry/i.test(u.type))
    // const pool = hierarchy.units.filter((u) => {
    //   if (!/^parking$/i.test(u.type)) return false
    //   if (!Number.isFinite(u.latitude) || !Number.isFinite(u.longitude)) return false
    //   if (u.buildingId === buildingId) return true
    //   if (complexId && u.complexId === complexId) return true
    //   return false
    // })
    // if (!pool.length) return null
    // const ranked = [...pool].sort((a, b) => {
    //   const aB = a.buildingId === buildingId ? 0 : 1
    //   const bB = b.buildingId === buildingId ? 0 : 1
    //   if (aB !== bB) return aB - bB
    //   if (!near) return a.name.localeCompare(b.name)
    //   const dA = Math.hypot(a.latitude - near.latitude, a.longitude - near.longitude)
    //   const dB = Math.hypot(b.latitude - near.latitude, b.longitude - near.longitude)
    //   return dA - dB
    // })
    // const p = ranked[0]
    // return { id: p.id, latitude: p.latitude, longitude: p.longitude, label: p.name || 'Parking' }
    void hierarchy
    void buildingId
    void complexId
    void unitId
    return null as {
      id: string
      latitude: number
      longitude: number
      label: string
    } | null
  }, [hierarchy, buildingId, complexId, unitId])
  void databaseParking

  /** Drop a building that is no longer in the destination list (sidewalk containers). */
  useEffect(() => {
    if (!buildingId || !hierarchy || !complexId) return
    if (buildings.some((b) => b.id === buildingId)) return
    setBuildingId('')
    setFloorId('')
    setUnitId('')
    setResult(null)
  }, [buildingId, buildings, hierarchy, complexId])

  /** When a parent is chosen and only one child exists, auto-select that child. */
  useEffect(() => {
    if (!complexId || buildingId) return
    if (buildings.length === 1) {
      setBuildingId(buildings[0].id)
      setFloorId('')
      setUnitId('')
      setResult(null)
    }
  }, [complexId, buildingId, buildings])

  useEffect(() => {
    if (!buildingId || floorId) return
    if (floors.length === 1) {
      setFloorId(floors[0].id)
      setUnitId('')
      setResult(null)
    }
  }, [buildingId, floorId, floors])

  useEffect(() => {
    if (!floorId || unitId) return
    if (units.length === 1) {
      setUnitId(units[0].id)
      setResult(null)
    }
  }, [floorId, unitId, units])

  function selectComplex(id: string) {
    setComplexId(id)
    setBuildingId('')
    setFloorId('')
    setUnitId('')
    setResult(null)
  }

  function selectBuilding(id: string) {
    setBuildingId(id)
    setFloorId('')
    setUnitId('')
    setResult(null)
  }

  function selectFloor(id: string) {
    setFloorId(id)
    setUnitId('')
    setResult(null)
  }

  function selectUnit(id: string) {
    setUnitId(id)
    setResult(null)
  }

  function selectionReady() {
    return Boolean(apiKey && complexId && buildingId && floorId && unitId)
  }

  async function planRoute(
    mode: StartMode,
    origin?: { latitude: number; longitude: number; label?: string },
  ) {
    if (!selectionReady()) {
      setError('Select complex, building, floor, and unit.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const explicit = mode !== 'demo' && origin
      // --- Via parking (disabled) ---
      // const dbParking = viaParking ? databaseParking : null
      // if (viaParking && !dbParking) {
      //   setError('No parking is marked in the database for this property. Add a Parking location (e.g. Black truck) or turn off Via parking.')
      //   setLoading(false)
      //   return
      // }
      const previousSessionId = result?.sessionId
      const nav = await navigate(apiKey, {
        complexId,
        buildingId,
        floorId,
        unitId,
        startMode: mode,
        viaParking: false,
        source: 'API_DEMO',
        ...(operatorName.trim() ? { visitorLabel: operatorName.trim() } : {}),
        // ...(dbParking
        //   ? {
        //       parkingId: dbParking.id,
        //       parkingLatitude: dbParking.latitude,
        //       parkingLongitude: dbParking.longitude,
        //       parkingLabel: dbParking.label,
        //     }
        //   : {}),
        ...(explicit
          ? {
              originLatitude: origin.latitude,
              originLongitude: origin.longitude,
              ...(origin.label ? { originLabel: origin.label } : {}),
            }
          : {}),
      })
      if (previousSessionId && previousSessionId !== nav.sessionId) {
        void completeNavigationSession(apiKey, previousSessionId, 'superseded', operatorName)
      }
      // Prefer DB parking pin. Skip OSM lot align when we already have Keiros parking.
      let routed = nav
      // if (viaParking && dbParking) {
      //   routed = {
      //     ...nav,
      //     parking: {
      //       latitude: dbParking.latitude,
      //       longitude: dbParking.longitude,
      //       label: dbParking.label,
      //       offsetMeters: nav.parking?.offsetMeters ?? 0,
      //       mode: 'database',
      //     },
      //   }
      //   if (explicit && origin) {
      //     routed = await withLiveDrive(routed, origin, {
      //       label: origin.label,
      //       startMode: mode === 'custom' ? 'custom' : 'live',
      //     })
      //     if (routed.origin.viaParking !== false && routed.parking?.mode !== 'on-site' && routed.parking?.mode !== 'walk-from-origin') {
      //       routed = {
      //         ...routed,
      //         parking: {
      //           latitude: dbParking.latitude,
      //           longitude: dbParking.longitude,
      //           label: dbParking.label,
      //           offsetMeters: routed.parking?.offsetMeters ?? 0,
      //           mode: 'database',
      //         },
      //       }
      //     }
      //   }
      // } else if (viaParking) {
      //   routed = explicit
      //     ? await withLiveDrive(nav, origin!, {
      //         label: origin?.label,
      //         startMode: mode === 'custom' ? 'custom' : 'live',
      //       })
      //     : await attachLotToResult(nav)
      // }
      if (explicit && origin) {
        routed = await withLiveDrive(nav, origin, {
          label: origin.label,
          startMode: mode === 'custom' ? 'custom' : 'live',
          travelMode: routeMode,
        })
      }
      // Stamp viaParking false — outdoor map goes straight toward destination (no parking stop).
      // Keep the user's Walk/Drive choice as liveTravelMode so the map paints the right corridor.
      setResult({
        ...routed,
        origin: {
          ...routed.origin,
          viaParking: false,
          liveFrom: undefined,
          liveTravelMode: routeMode,
        },
        // ...(dbParking && routed.parking?.mode === 'database'
        //   ? {
        //       parking: {
        //         latitude: dbParking.latitude,
        //         longitude: dbParking.longitude,
        //         label: dbParking.label,
        //         offsetMeters: routed.parking?.offsetMeters ?? 0,
        //         mode: 'database',
        //       },
        //     }
        //   : {}),
      })
      // Prefer outdoor index so the map paints before any Indoor navigation tap.
      // Exit/enter indoor stay available but never auto-start.
      const planned = routed.journey.steps
      const outdoorStart = planned.findIndex(
        (s) => s.phase === 'drive' || s.phase === 'walk' || s.phase === 'outdoor',
      )
      setJourneyIndex(outdoorStart >= 0 ? outdoorStart : 0)
      setIndoorSession(null)
      setCampusNav(false)
      setOutdoorArrived(false)
      // Live / custom: keep GPS follow + re-route on. Demo: leave live off (simulated start).
      setLiveNav(mode === 'live' || mode === 'custom')
      setLiveProgress(null)
      setRecalculating(false)
      setMapGuidance(null)
      mapGuidanceSig.current = ''
      offRouteStreak.current = 0
      rerouteInFlight.current = false
      travelModeRef.current = routeMode
      travelModeSwitchStreak.current = 0
      setTravelMode(routeMode)
      userModeHoldUntil.current = Date.now() + 90_000
      prevMotionFixRef.current = null
      resetVoiceDedupe()
      // Short hold so step voice settles — do not block off-route recalculation for long.
      manualHoldUntil.current = Date.now() + (mode === 'demo' ? 4000 : 1500)
      rerouteLockUntil.current = 0
      routeCorridorRef.current = {}
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Navigate failed')
    } finally {
      setLoading(false)
    }
  }

  async function chooseStartMode(next: 'demo' | 'live') {
    if (next === 'demo') {
      setStartMode('demo')
      setStartReady(true)
      setLiveSelected(false)
      setError('')
      if (selectionReady()) await planRoute('demo')
      return
    }
    setLocating(true)
    setError('')
    try {
      void requestCompassPermission()
      const coords = await readCurrentLocation()
      setLiveSelected(true)
      setStartMode('live')
      setStartReady(true)
      if (selectionReady()) await planRoute('live', coords)
    } catch (err) {
      setStartMode('demo')
      setLiveSelected(false)
      setError(err instanceof Error ? err.message : 'Could not read the current location.')
    } finally {
      setLocating(false)
    }
  }

  async function runNavigate(e: FormEvent) {
    e.preventDefault()
    // Phones require a tap before speechSynthesis will play.
    unlockVoiceFromGesture()
    if (!startReady) {
      setError('Choose a starting position first.')
      return
    }
    if (!selectionReady()) {
      setError('Select the destination: complex, building, floor, and unit.')
      return
    }
    if (startMode === 'custom') {
      if (!customOrigin) {
        setError('Set a starting point, or switch to Demo Mode or Live.')
        return
      }
      await planRoute('custom', customOrigin)
      return
    }
    if (startMode === 'live') {
      setLocating(true)
      try {
        void requestCompassPermission()
        const coords = await readCurrentLocation()
        await planRoute('live', coords)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not read the current location.')
      } finally {
        setLocating(false)
      }
      return
    }
    await planRoute('demo')
  }

  function signOut() {
    localStorage.removeItem(KEY_STORAGE)
    setApiKey('')
    setHierarchy(null)
    setResult(null)
    setComplexId('')
    setBuildingId('')
    setFloorId('')
    setUnitId('')
    setKeyInput(DEFAULT_API_KEY)
    setOperatorInput(operatorName || localStorage.getItem(OPERATOR_STORAGE) || '')
    setStartMode('live')
    setStartReady(true)
    setLiveSelected(true)
    setLiveNav(true)
    setRouteMode('walk')
    setCustomOrigin(null)
    setPickerOpen(false)
  }

  async function applyCustomStart(point: StartPoint) {
    setCustomOrigin(point)
    setStartMode('custom')
    setStartReady(true)
    setPickerOpen(false)
    setError('')
    if (selectionReady()) await planRoute('custom', point)
  }

  async function clearCustomStart() {
    setCustomOrigin(null)
    setPickerOpen(false)
    await chooseStartMode(liveSelected ? 'live' : 'demo')
  }

  const voiceSteps = useMemo(() => {
    const base = result?.journey.steps ?? []
    // Live walk recalculate owns guidance — ignore stale drive mapGuidance.
    if (result?.origin.liveTravelMode === 'walk') return withEntranceHandoff(base)
    if (!mapGuidance?.length) return withEntranceHandoff(base)
    return withEntranceHandoff(
      stitchOutdoorWithIndoor(
        mapGuidance.map((s, i) => ({ ...s, index: i })),
        base,
      ),
    )
  }, [result, mapGuidance])
  // Speak every step through the last one. Arrival replaces a cue only there.
  const voiceStepRaw = voiceSteps[journeyIndex] ?? null
  const voiceStepAllowed = Boolean(voiceStepRaw)
  const onFinalStep = voiceSteps.length > 0 && journeyIndex >= voiceSteps.length - 1
  const indoorStillAhead = voiceSteps.some((step, index) => index > journeyIndex && step.phase === 'indoor')
  const arrivedLabel = result?.destination?.label
    ? `You have arrived at ${result.destination.label}`
    : 'You have arrived'
  const voiceCurrent = outdoorArrived && onFinalStep && !indoorStillAhead
    ? {
        id: `${result?.sessionId ?? 'route'}:arrived-outdoor`,
        phase: 'walk' as const,
        index: journeyIndex,
        instruction: arrivedLabel,
        latitude: result?.destination.latitude ?? 0,
        longitude: result?.destination.longitude ?? 0,
      }
    : voiceStepAllowed
      ? {
          ...voiceStepRaw,
          id: `${result?.sessionId ?? 'route'}:i${journeyIndex}:${String(
            voiceStepRaw.instruction || '',
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 72)
            .toLowerCase()}`,
        }
      : null
  const voice = useDirectionVoice(
    voiceCurrent,
    outdoorArrived && onFinalStep ? null : voiceSteps[journeyIndex + 1] ?? null,
  )

  const activePhase = voiceSteps[journeyIndex]?.phase
  const outdoorActive =
    activePhase === 'drive' || activePhase === 'walk' || activePhase === 'outdoor'

  // Phone live: watch GPS outdoors and indoors whenever Live is on.
  const wantsLiveGps =
    liveNav || startMode === 'live' || (startMode === 'custom' && liveSelected)
  const indoorActive = activePhase === 'indoor'
  const liveWatchOn = Boolean(result && wantsLiveGps && (outdoorActive || indoorActive))
  // Freeze on session start coords only — live recalculate must not re-seed GPS.
  const liveGpsAnchor = useMemo(
    () =>
      result
        ? { latitude: result.origin.latitude, longitude: result.origin.longitude }
        : null,
    [result?.origin.latitude, result?.origin.longitude],
  )
  const { fix: liveFix, error: liveGpsError, watching: liveWatching } = useGeolocationWatch(
    liveWatchOn,
    liveGpsAnchor,
  )

  // Keep the toggle in sync when user chose Live as the start mode.
  useEffect(() => {
    if (startMode === 'live' || (startMode === 'custom' && liveSelected)) {
      setLiveNav(true)
    }
  }, [startMode, liveSelected])

  useEffect(() => {
    if (!liveWatchOn || !liveFix || !result) {
      setLiveProgress(null)
      offRouteStreak.current = 0
      return
    }

    const phaseNow = voiceSteps[journeyIndex]?.phase ?? result.journey.steps[journeyIndex]?.phase
    const now = Date.now()

    // Saved campus points continue the same trip. Speak each one until the last step.
    if (phaseNow === 'indoor') {
      const sessionKind = indoorSession || voiceSteps[journeyIndex]?.indoorKind || 'enter'
      const guided = voiceSteps.length ? voiceSteps : result.journey.steps
      let nextIdx = journeyIndex
      const arriveR = Math.max(12, Math.min(35, (liveFix.accuracy || 15) * 1.2))
      for (let i = journeyIndex + 1; i < guided.length; i += 1) {
        const step = guided[i]
        const sameIndoor = step.phase === 'indoor' && (step.indoorKind || 'enter') === sessionKind
        if (!sameIndoor) {
          const here = guided[nextIdx]
          const atHere =
            here && Number.isFinite(here.latitude) && Number.isFinite(here.longitude)
              ? approxMeters(liveFix.latitude, liveFix.longitude, here.latitude, here.longitude)
              : Infinity
          if (atHere <= arriveR) nextIdx = i
          break
        }
        if (!Number.isFinite(step.latitude) || !Number.isFinite(step.longitude)) break
        const dist = approxMeters(liveFix.latitude, liveFix.longitude, step.latitude, step.longitude)
        if (dist > arriveR) break
        nextIdx = i
      }
      const here = guided[nextIdx]
      const hereDist =
        here && Number.isFinite(here.latitude) && Number.isFinite(here.longitude)
          ? approxMeters(liveFix.latitude, liveFix.longitude, here.latitude, here.longitude)
          : Infinity
      setLiveProgress({
        stepIndex: nextIdx,
        distanceToRouteM: hereDist,
        remainingM: hereDist,
        remainingSec: Math.round(hereDist / 1.2),
        toNextManeuverM: hereDist,
        snapped: { latitude: liveFix.latitude, longitude: liveFix.longitude },
        offRoute: hereDist > Math.max(40, arriveR * 2),
        routeHeadingDeg: null,
      })
      if (now >= manualHoldUntil.current && liveFix.accuracy < 35) {
        if (nextIdx !== journeyIndex) setJourneyIndex(nextIdx)
        if (nextIdx >= guided.length - 1 && hereDist <= arriveR) setOutdoorArrived(true)
      }
      return
    }

    // Walk vs drive from GPS speed (not from the current journey step alone).
    // Many phones leave coords.speed null — estimate from successive fixes.
    const prevMotion = prevMotionFixRef.current
    let derivedSpeed: number | null = null
    if (prevMotion && liveFix.timestamp > prevMotion.timestamp) {
      const dt = (liveFix.timestamp - prevMotion.timestamp) / 1000
      if (dt >= 0.4 && dt <= 12) {
        const dist = approxMeters(
          prevMotion.latitude,
          prevMotion.longitude,
          liveFix.latitude,
          liveFix.longitude,
        )
        derivedSpeed = dist / dt
      }
    }
    prevMotionFixRef.current = liveFix

    const inferred = inferTravelMode(liveFix.speed, travelModeRef.current, derivedSpeed)
    const holdUserMode = Date.now() < userModeHoldUntil.current
    // While the user hold is active, keep their Walk/Drive toggle — ignore slow GPS flips.
    if (holdUserMode) {
      travelModeRef.current = routeMode
      if (travelMode !== routeMode) setTravelMode(routeMode)
      travelModeSwitchStreak.current = 0
    } else if (travelModeRef.current == null) {
      travelModeRef.current = inferred
      setTravelMode(inferred)
      travelModeSwitchStreak.current = 0
    } else if (inferred !== travelModeRef.current) {
      travelModeSwitchStreak.current += 1
    } else {
      travelModeSwitchStreak.current = 0
    }
    // Walk switch: act on first confirmed slow sample (parking-lot walk). Drive needs 2 ticks.
    // Never auto-flip during the post-Navigate user-mode hold.
    const confirmedModeSwitch =
      !holdUserMode &&
      inferred !== travelModeRef.current &&
      (inferred === 'walk'
        ? travelModeSwitchStreak.current >= 1
        : travelModeSwitchStreak.current >= 2)
    // Painted corridor lags motion mode when a prior recalculate failed — keep retrying.
    const corridorMode = corridorTravelMode(result)
    const stuckModeMismatch =
      !holdUserMode &&
      travelModeRef.current != null &&
      travelModeRef.current !== corridorMode
    // First GPS already said walk but Navigate still painted a drive corridor — force walk now.
    // Do not override an explicit Drive selection.
    const initialWalkNeedsCorridor =
      !holdUserMode &&
      routeMode === 'walk' &&
      travelModeRef.current === 'walk' &&
      corridorMode === 'drive' &&
      !result.origin.liveTravelMode

    // Match the SAME turn-by-turn list the banner shows (mapGuidance), so D / instruction
    // update as you drive. Fall back to server steps + drawn corridor when guidance isn't ready.
    const matchSteps = mapGuidance?.length
      ? voiceSteps
      : enrichStepsWithRouteGeometry(result, routeCorridorRef.current)
    const dest = {
      latitude: result.destination.latitude,
      longitude: result.destination.longitude,
    }
    const progress = matchLiveProgress(matchSteps, liveFix, journeyIndex, dest)
    setLiveProgress(progress)

    // Prefer snapped corridor position (what the blue puck shows) over raw GPS for arrival.
    const snap = progress.snapped
    const toDestRaw = approxMeters(
      liveFix.latitude,
      liveFix.longitude,
      dest.latitude,
      dest.longitude,
    )
    const toDestSnap = snap
      ? approxMeters(snap.latitude, snap.longitude, dest.latitude, dest.longitude)
      : Infinity
    const toDestM = Math.min(toDestRaw, toDestSnap)
    const walkLike =
      routeMode === 'walk' ||
      travelMode === 'walk' ||
      travelModeRef.current === 'walk' ||
      result.origin.liveTravelMode === 'walk'
    // ~5–10 ft at D (use the closer of raw GPS vs snapped puck).
    const arriveGateM = Math.max(WALK_ARRIVE_M, 3.5)
    const indoorStillAhead = matchSteps.some((step, index) => index >= progress.stepIndex && step.phase === 'indoor')
    const atDestination = walkLike && !indoorStillAhead && toDestM <= arriveGateM

    // Step auto-advance can wait; off-route recalculation must not.
    if (now >= manualHoldUntil.current) {
      const target = matchSteps[progress.stepIndex]
      if (target?.phase === 'indoor') {
        if (progress.stepIndex !== journeyIndex) setJourneyIndex(progress.stepIndex)
        if (progress.stepIndex >= matchSteps.length - 1 && progress.distanceToRouteM <= arriveGateM) {
          setOutdoorArrived(true)
        }
      } else if (target) {
        const current = matchSteps[journeyIndex]
        const onEntrance = /building entrance|continue inside/i.test(current?.instruction || '')
        if (onEntrance && Number.isFinite(current?.latitude) && Number.isFinite(current?.longitude)) {
          const nextIndoor = matchSteps.findIndex((step, index) => index > journeyIndex && step.phase === 'indoor')
          const toEntrance = approxMeters(
            liveFix.latitude,
            liveFix.longitude,
            current.latitude,
            current.longitude,
          )
          if (nextIndoor >= 0 && toEntrance <= Math.max(arriveGateM, 15)) {
            setJourneyIndex(nextIndoor)
          }
        } else if (atDestination) {
          let lastOut = -1
          for (let i = matchSteps.length - 1; i >= 0; i -= 1) {
            if (matchSteps[i].phase !== 'indoor') {
              lastOut = i
              break
            }
          }
          if (lastOut >= 0 && journeyIndex !== lastOut) setJourneyIndex(lastOut)
          if (!outdoorArrived) setOutdoorArrived(true)
        } else if (progress.stepIndex !== journeyIndex && progress.distanceToRouteM < 120) {
          // Walk "arrived" voice only when within ~10 ft of D — not 40–50 ft early.
          const entranceHandoff = /building entrance|continue inside/i.test(target.instruction || '')
          const arriveCue =
            !entranceHandoff && /arriv|reached destination|you have arrived/i.test(target.instruction || '')
          if (arriveCue && (target.phase === 'walk' || routeMode === 'walk')) {
            const pinLat = Number.isFinite(target.latitude)
              ? target.latitude
              : dest.latitude
            const pinLng = Number.isFinite(target.longitude)
              ? target.longitude
              : dest.longitude
            const toPinRaw = approxMeters(
              liveFix.latitude,
              liveFix.longitude,
              pinLat,
              pinLng,
            )
            const toPinSnap = snap
              ? approxMeters(snap.latitude, snap.longitude, pinLat, pinLng)
              : Infinity
            if (Math.min(toPinRaw, toPinSnap) > arriveGateM) {
              /* hold current step until the marker is at D */
            } else {
              setJourneyIndex(progress.stepIndex)
              setOutdoorArrived(true)
            }
          } else {
            setJourneyIndex(progress.stepIndex)
          }
        } else if (outdoorArrived && toDestM > arriveGateM * 3) {
          setOutdoorArrived(false)
        }
      }
    }
    const origin = {
      latitude: result.origin.latitude,
      longitude: result.origin.longitude,
    }
    const toOriginM = approxMeters(liveFix.latitude, liveFix.longitude, origin.latitude, origin.longitude)
    // Ignore GPS that is nowhere near this trip (e.g. wrong continent vs Fresno demo).
    if (toDestRaw > 25000 && toOriginM > 25000) return

    if (progress.offRoute) {
      offRouteStreak.current += 1
    } else {
      offRouteStreak.current = 0
    }

    // Recalculate when off-route OR walk↔drive flips OR corridor still mismatches motion mode.
    // Walk: confirm on 1 fix (must feel faster than Google). Drive: 1 fix at speed, else 2.
    const speedMps =
      liveFix.speed != null && Number.isFinite(liveFix.speed) ? liveFix.speed : derivedSpeed ?? 0
    const likelyWalk = travelModeRef.current === 'walk' || inferred === 'walk'
    const offRouteNeed = likelyWalk || speedMps >= 6 ? 1 : 2
    const confirmedOff = offRouteStreak.current >= offRouteNeed
    const wantsReroute =
      confirmedOff || confirmedModeSwitch || stuckModeMismatch || initialWalkNeedsCorridor
    // Commit motion mode for this attempt (walk preempts an in-flight drive recalculate).
    const mode: TravelMode = holdUserMode
      ? routeMode
      : confirmedModeSwitch
        ? inferred
        : initialWalkNeedsCorridor || stuckModeMismatch
          ? (travelModeRef.current as TravelMode)
          : (travelModeRef.current ?? inferred)
    const preemptForWalk = mode === 'walk' && rerouteInFlight.current
    const shouldReroute =
      wantsReroute &&
      (!rerouteInFlight.current || preemptForWalk) &&
      now > rerouteLockUntil.current
    if (shouldReroute) {
      lastOffRouteAt.current = now
      const gen = ++rerouteGen.current
      rerouteInFlight.current = true
      setRecalculating(true)
      // Drop stale drive guidance immediately so the UI cannot stay on "Drive" while Walking.
      if (mode === 'walk') {
        setMapGuidance(null)
        mapGuidanceSig.current = ''
        routeCorridorRef.current = { walk: routeCorridorRef.current.walk }
      }
      const phaseHint = mode === 'walk' ? 'walk' : 'drive'
      void rerouteFromLiveFix(result, liveFix, { phaseHint, travelMode: mode })
        .then((next) => {
          if (gen !== rerouteGen.current) return
          if (!next) {
            rerouteLockUntil.current = Date.now() + 300
            return
          }
          travelModeRef.current = mode
          setTravelMode(mode)
          travelModeSwitchStreak.current = 0
          // Always replace painted drive guidance after a mode recalculate.
          setMapGuidance(null)
          mapGuidanceSig.current = ''
          routeCorridorRef.current = {}
          setResult(next)
          setJourneyIndex(0)
          manualHoldUntil.current = 0
          offRouteStreak.current = 0
          // Walk lock shorter than drive — footpath leave-route must feel instant.
          rerouteLockUntil.current = Date.now() + (mode === 'walk' ? 350 : 650)
        })
        .finally(() => {
          if (gen === rerouteGen.current) {
            rerouteInFlight.current = false
            setRecalculating(false)
          }
        })
    }
  }, [
    liveWatchOn,
    liveFix,
    result,
    journeyIndex,
    mapGuidance,
    voiceSteps,
    indoorSession,
    routeMode,
    travelMode,
    outdoorArrived,
    liveFollowTick,
  ])

  useEffect(() => {
    setNearCampusSwitch(false)
    setCampusNav(false)
    setCampusPromptHidden(false)
    campusDismissed.current = false
    campusSpokenFor.current = null
    reportedPointRef.current = null
  }, [result?.sessionId])

  useEffect(() => {
    const sessionId = result?.sessionId
    if (!sessionId || !apiKey) return
    const step = voiceSteps[journeyIndex]
    if (!step || step.phase !== 'indoor') return
    const pointId = String(step.stopId || '').trim()
    const indoorIndex = Number.isFinite(step.indoorIndex) ? step.indoorIndex : undefined
    if (!pointId && indoorIndex == null) return
    const key = `${sessionId}:${pointId || indoorIndex}`
    if (reportedPointRef.current === key) return
    reportedPointRef.current = key
    void reportNavigationProgress(apiKey, sessionId, {
      ...(pointId ? { pointId } : {}),
      ...(indoorIndex != null ? { indoorIndex } : {}),
      visitorLabel: operatorName,
    })
  }, [apiKey, journeyIndex, operatorName, result?.sessionId, voiceSteps])

  useEffect(() => {
    const sessionId = result?.sessionId
    if (!outdoorArrived || !sessionId || !apiKey) return
    const indoorStillAhead = voiceSteps.some(
      (step, index) => index > journeyIndex && step.phase === 'indoor',
    )
    if (indoorStillAhead) return
    if (completedSessionRef.current === sessionId) return
    completedSessionRef.current = sessionId
    void completeNavigationSession(apiKey, sessionId, 'arrived', operatorName)
  }, [outdoorArrived, result?.sessionId, voiceSteps, journeyIndex, apiKey, operatorName])

  useEffect(() => {
    if (!result) return
    const here = liveFix
      ? { latitude: liveFix.latitude, longitude: liveFix.longitude }
      : { latitude: result.origin.latitude, longitude: result.origin.longitude }
    const nearest = nearestIndoorPoint(result, here)
    if (!nearest) {
      setNearCampusSwitch(false)
      return
    }
    const distanceM = nearest.distanceM
    const arrived = distanceM <= CAMPUS_SWITCH_M
    if (!arrived && distanceM > CAMPUS_SWITCH_CLEAR_M) {
      campusDismissed.current = false
      setNearCampusSwitch(false)
      return
    }
    if (!arrived || campusDismissed.current) {
      if (!arrived) setNearCampusSwitch(false)
      return
    }
    setNearCampusSwitch(true)
    const spokenKey = `${result.sessionId}:campus-switch`
    if (campusSpokenFor.current === spokenKey || !voice.on) return
    campusSpokenFor.current = spokenKey
    speakDirection('On campus navigation', { dedupeKey: spokenKey })
  }, [result, liveFix, voice.on])

  function holdStepsForLiveFollow() {
    manualHoldUntil.current = Date.now() + 800
    window.clearTimeout(liveResumeTimer.current)
    liveResumeTimer.current = window.setTimeout(() => {
      setLiveFollowTick((tick) => tick + 1)
    }, 800)
  }

  function bumpJourney(delta: number) {
    holdStepsForLiveFollow()
    const list = displayedStepsRef.current
    const max = Math.max(0, list.length - 1)
    const next = Math.min(max, Math.max(0, journeyIndex + delta))
    if (next === journeyIndex) return
    setJourneyIndex(next)
  }

  function jumpJourney(index: number) {
    holdStepsForLiveFollow()
    setJourneyIndex(index)
  }

  if (!apiKey || !hierarchy) {
    return (
      <div className="demo-shell demo-shell--gate">
        <div className="demo-gate">
          <p className="demo-brand">Keiros</p>
          <h1>Map Navigation API Demo</h1>
          <p className="demo-lede">
            Client-only app. Enter an ERP API key, pick Complex → Building → Floor → Unit, and choose Demo
            Mode, Live, or a custom start. Activity appears live in ERP under API Logs & API Navigation Live.
          </p>
          <form onSubmit={unlock} className="demo-gate__form">
            <label>
              Operator name
              <input
                value={operatorInput}
                onChange={(e) => setOperatorInput(e.target.value)}
                placeholder="Your name"
                autoComplete="name"
                spellCheck={false}
              />
            </label>
            <label>
              API key
              <input
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder="keiros_live_ot_…"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="demo-hint">
              Prefer a secret issued in ERP (API Keys → Issue secret). Legacy demo prefix key:{' '}
              <code>{DEMO_KEY}</code>
            </p>
            <button type="submit" disabled={loading}>
              {loading ? 'Validating…' : 'Continue'}
            </button>
          </form>
          <p className={`demo-api-status ${apiOk === false ? 'is-bad' : apiOk ? 'is-ok' : ''}`}>
            API server:{' '}
            {apiOk === null ? 'checking…' : apiOk ? 'reachable on :8787' : 'offline — run ERP_Full/server'}
          </p>
          <p className="demo-api-status">Build Version: {buildVersionLabel()}</p>
          {error ? <p className="demo-error">{error}</p> : null}
        </div>
      </div>
    )
  }

  // Prefer turn-by-turn from the painted Google path so left/right matches the blue line.
  // (Plain const — must stay after the gate return; do not use hooks here.)
  const baseSteps = result?.journey.steps ?? []
  const liveWalkMode = result?.origin.liveTravelMode === 'walk'
  const liveDriveMode = result?.origin.liveTravelMode === 'drive'
  // Never keep a stale drive mapGuidance over a live walk recalculation (Walking + Drive bug).
  const guidanceUsable =
    Boolean(mapGuidance?.length) &&
    !liveWalkMode &&
    !(liveDriveMode && mapGuidance!.every((s) => s.phase === 'walk'))
  const steps = withEntranceHandoff(
    guidanceUsable && result
      ? stitchOutdoorWithIndoor(
          mapGuidance!.map((s, i) => ({ ...s, index: i })),
          baseSteps,
        )
      : baseSteps,
  )
  const { exit: exitIndoorSteps, enter: enterIndoorSteps } = splitIndoorByKind(steps)
  const active = steps[journeyIndex] ?? null
  displayedStepsRef.current = steps
  const indoorStep = active?.phase === 'indoor' ? (active.indoorIndex ?? 0) : 0
  const firstEnterIndex = steps.findIndex(
    (s) => s.phase === 'indoor' && (s.indoorKind === 'enter' || !s.indoorKind),
  )
  const firstOutdoorIndex = steps.findIndex(
    (s) => s.phase === 'drive' || s.phase === 'walk' || s.phase === 'outdoor',
  )
  // Campus navigation stays on the outdoor map and follows the saved points.
  const showOutdoorMap = indoorSession == null || campusNav
  const atInsideHandoff = /now continue inside/i.test(active?.instruction || '')
  const showCampusCenter =
    Boolean(result) &&
    !campusNav &&
    !campusPromptHidden &&
    (nearCampusSwitch || atInsideHandoff)
  const canNavigate = Boolean(complexId && buildingId && floorId && unitId)

  function startCampusNavigation() {
    unlockVoiceFromGesture()
    campusDismissed.current = true
    setCampusPromptHidden(true)
    setCampusNav(true)
    setNearCampusSwitch(false)
    userModeHoldUntil.current = Date.now() + 90_000
    travelModeRef.current = 'walk'
    setTravelMode('walk')
    setRouteMode('walk')
    setResult((prev) =>
      prev
        ? { ...prev, origin: { ...prev.origin, liveTravelMode: 'walk' } }
        : prev,
    )
    if (firstEnterIndex >= 0) {
      setIndoorSession('enter')
      jumpJourney(firstEnterIndex)
      return
    }
    const walkIdx = steps.findIndex((s) => s.phase === 'walk')
    if (walkIdx >= 0) jumpJourney(walkIdx)
  }

  function leaveIndoorToOutdoor() {
    setIndoorSession(null)
    if (firstOutdoorIndex >= 0) jumpJourney(firstOutdoorIndex)
  }
  const selectedUnit =
    (hierarchy?.units.find((unit) => unit.id === unitId) ?? null) ||
    (units.find((unit) => unit.id === unitId) ?? null)
  const unitFocus =
    selectedUnit &&
    Number.isFinite(selectedUnit.latitude) &&
    Number.isFinite(selectedUnit.longitude) &&
    Math.abs(selectedUnit.latitude) <= 90 &&
    Math.abs(selectedUnit.longitude) <= 180
      ? { latitude: selectedUnit.latitude, longitude: selectedUnit.longitude, label: selectedUnit.name }
      : null
  const switchShowsLive = startMode === 'live' || (startMode === 'custom' && liveSelected)

  return (
    <div className="demo-shell">
      <header className="demo-top">
        <div>
          <p className="demo-brand">
            Keiros · API Demo
            {operatorName ? (
              <>
                {' · '}
                <span className="demo-operator">{operatorName}</span>
              </>
            ) : null}
          </p>
          <h1>Navigate to unit</h1>
        </div>
        <button type="button" className="demo-ghost" onClick={signOut}>
          Change API key
        </button>
      </header>
      {dataMode === 'local-seed' ? (
        <p className="demo-error">
          API data mode is <code>local-seed</code> — live Firebase sites (e.g. Cameron Crossing) will not appear.
          Restart the Render API (<code>keiros-erp-api</code>) so it reconnects to Firestore.
        </p>
      ) : dataMode ? (
        <p className="demo-hint">
          Data source: <code>{dataMode}</code> · {hierarchy?.complexes.length ?? 0} complexes loaded ·
          Build Version: {buildVersionLabel()}
        </p>
      ) : null}

      <form className="demo-controls" onSubmit={runNavigate}>
        <section className="demo-step">
          <p className="demo-step__title">1 · Starting position</p>
          <div className="demo-start__bar">
            <div
              className={`demo-mode${startMode === 'custom' && startReady ? ' is-held' : ''}`}
              role="group"
              aria-label="Starting position"
            >
              <button
                type="button"
                className={startReady && startMode === 'demo' ? 'is-active' : ''}
                disabled={locating || loading}
                onClick={() => void chooseStartMode('demo')}
              >
                Demo Mode
              </button>
              <button
                type="button"
                role="switch"
                className={`demo-mode__switch${switchShowsLive ? ' is-live' : ''}`}
                aria-checked={startReady && switchShowsLive}
                aria-label={
                  startReady && startMode === 'custom'
                    ? 'Custom start is in use. Activate to return to Demo Mode or Live.'
                    : startReady && switchShowsLive
                      ? 'Live, current location'
                      : 'Demo Mode, simulated start'
                }
                disabled={locating || loading}
                onClick={() => {
                  if (startMode === 'custom') {
                    void chooseStartMode(liveSelected ? 'live' : 'demo')
                    return
                  }
                  if (!startReady) {
                    void chooseStartMode('demo')
                    return
                  }
                  void chooseStartMode(startMode === 'live' ? 'demo' : 'live')
                }}
              >
                <span className="demo-mode__knob" />
              </button>
              <button
                type="button"
                className={startReady && startMode === 'live' ? 'is-active' : ''}
                disabled={locating || loading}
                onClick={() => void chooseStartMode('live')}
              >
                Live
              </button>
            </div>
            {startMode === 'custom' && customOrigin ? (
              <div className="demo-start__chip">
                <strong>{customOrigin.label}</strong>
                <span>
                  {customOrigin.latitude.toFixed(5)}, {customOrigin.longitude.toFixed(5)}
                </span>
                <button
                  type="button"
                  className="demo-ghost demo-ghost--small"
                  onClick={() => setPickerOpen((open) => !open)}
                >
                  {pickerOpen ? 'Close' : 'Change'}
                </button>
                <button
                  type="button"
                  className="demo-ghost demo-ghost--small"
                  onClick={() => void clearCustomStart()}
                  disabled={loading || locating}
                >
                  Clear
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="demo-ghost demo-ghost--small"
                onClick={() => setPickerOpen((open) => !open)}
              >
                {pickerOpen ? 'Close map' : 'Set a point'}
              </button>
            )}
            <span className="demo-hint">
              {startMode === 'custom' && startReady
                ? 'Custom map point is the drive start.'
                : startMode === 'live' && startReady
                  ? 'Using this device as the start.'
                  : 'Live uses this device as the start. Switch to Demo Mode or set a point anytime.'}
            </span>
          </div>
          {pickerOpen ? (
            <StartLocationPanel
              initial={customOrigin}
              unit={unitFocus}
              busy={loading || locating}
              onUse={(point) => void applyCustomStart(point)}
              onClose={() => setPickerOpen(false)}
            />
          ) : null}
        </section>
        <section className="demo-step demo-step--dest">
          <p className="demo-step__title">2 · Destination</p>
          <div className="demo-dest">
            <AutocompleteField
              label="Complex"
              value={complexId}
              options={complexOptions}
              placeholder="Search complex…"
              onChange={selectComplex}
            />
            <AutocompleteField
              label="Building"
              value={buildingId}
              options={buildingOptions}
              placeholder={complexId ? 'Search building…' : 'Pick a complex first'}
              disabled={!complexId}
              emptyText={complexId ? 'No buildings match' : 'Select a complex first'}
              onChange={selectBuilding}
            />
            <AutocompleteField
              label="Floor"
              value={floorId}
              options={floorOptions}
              placeholder={buildingId ? 'Search floor…' : 'Pick a building first'}
              disabled={!buildingId}
              emptyText={buildingId ? 'No floors match' : 'Select a building first'}
              onChange={selectFloor}
            />
            <AutocompleteField
              label="Unit"
              value={unitId}
              options={unitOptions}
              placeholder={floorId ? 'Search unit, aisle, room…' : 'Pick a floor first'}
              disabled={!floorId}
              emptyText={floorId ? 'No units on this floor' : 'Select a floor first'}
              onChange={selectUnit}
            />
            <div className="demo-controls__go">
              <div
                className="demo-route-mode"
                role="group"
                aria-label="Travel mode"
              >
                <button
                  type="button"
                  className={routeMode === 'walk' ? 'is-active' : ''}
                  disabled={loading || locating}
                  onClick={() => {
                    setRouteMode('walk')
                    userModeHoldUntil.current = Date.now() + 90_000
                    travelModeRef.current = 'walk'
                    setTravelMode('walk')
                    setResult((prev) =>
                      prev
                        ? {
                            ...prev,
                            origin: { ...prev.origin, liveTravelMode: 'walk' },
                          }
                        : prev,
                    )
                  }}
                >
                  Walk
                </button>
                <button
                  type="button"
                  role="switch"
                  className={`demo-route-mode__switch${routeMode === 'drive' ? ' is-drive' : ''}`}
                  aria-checked={routeMode === 'drive'}
                  aria-label={
                    routeMode === 'drive' ? 'Drive selected' : 'Walk selected'
                  }
                  disabled={loading || locating}
                  onClick={() => {
                    setRouteMode((m) => {
                      const next = m === 'walk' ? 'drive' : 'walk'
                      userModeHoldUntil.current = Date.now() + 90_000
                      travelModeRef.current = next
                      setTravelMode(next)
                      setResult((prev) =>
                        prev
                          ? {
                              ...prev,
                              origin: { ...prev.origin, liveTravelMode: next },
                            }
                          : prev,
                      )
                      return next
                    })
                  }}
                >
                  <span className="demo-route-mode__knob" />
                </button>
                <button
                  type="button"
                  className={routeMode === 'drive' ? 'is-active' : ''}
                  disabled={loading || locating}
                  onClick={() => {
                    setRouteMode('drive')
                    userModeHoldUntil.current = Date.now() + 90_000
                    travelModeRef.current = 'drive'
                    setTravelMode('drive')
                    setResult((prev) =>
                      prev
                        ? {
                            ...prev,
                            origin: { ...prev.origin, liveTravelMode: 'drive' },
                          }
                        : prev,
                    )
                  }}
                >
                  Drive
                </button>
              </div>
              <button type="submit" disabled={loading || locating || !canNavigate}>
                {loading ? 'Calling API…' : 'Navigate'}
              </button>
            </div>
          </div>
          <p className="demo-hint demo-hint--tight">
            {routeMode === 'walk'
              ? 'Walk along streets / pathways: your start → entrance → unit.'
              : 'Drive on roads: your start → destination.'}
          </p>
        </section>
      </form>
      {error ? <p className="demo-error">{error}</p> : null}

      {result ? (
        <>
          {showOutdoorMap ? (
            <>
              <div className="demo-live-bar demo-live-bar--top">
                <button
                  type="button"
                  className={`demo-live-toggle${wantsLiveGps ? ' is-on' : ''}`}
                  aria-pressed={wantsLiveGps}
                  onClick={() => {
                    unlockVoiceFromGesture()
                    void requestCompassPermission()
                    if (startMode === 'live') {
                      setLiveNav(true)
                      return
                    }
                    setLiveNav((v) => !v)
                  }}
                >
                  <span className="demo-live-toggle__pulse" aria-hidden />
                  {wantsLiveGps ? 'Live GPS on' : 'Live GPS off'}
                </button>
                <span className="demo-hint">
                  {recalculating
                    ? 'Recalculating from your phone…'
                    : wantsLiveGps
                      ? liveWatching && liveFix
                        ? liveProgress?.offRoute
                          ? 'Off route — finding a better path…'
                          : `Following you · ${travelMode === 'walk' ? 'Walking' : travelMode === 'drive' ? 'Driving' : '…'}`
                        : liveGpsError || 'Waiting for GPS — allow location in the browser'
                      : 'Turn on to follow GPS and re-route when you leave the path'}
                </span>
              </div>
              <div className="demo-outdoor-stage">
                <OutdoorMap
                  result={result}
                  activeStep={
                    active?.phase === 'indoor' && firstOutdoorIndex >= 0
                      ? steps[firstOutdoorIndex]
                      : active
                  }
                  weather={result.weather}
                  traffic={result.outdoor.traffic}
                  liveFix={wantsLiveGps ? liveFix : null}
                  liveProgress={wantsLiveGps ? liveProgress : null}
                  travelMode={wantsLiveGps ? travelMode : null}
                  followLive={wantsLiveGps}
                  onRouteCorridor={(corridor) => {
                    routeCorridorRef.current = corridor
                  }}
                  onRouteGuidance={(guideSteps) => {
                    const sig = guideSteps.map((s) => `${s.instruction}|${s.distanceM ?? 0}`).join('·')
                    if (sig === mapGuidanceSig.current) return
                    const replacing = mapGuidanceSig.current !== ''
                    mapGuidanceSig.current = sig
                    setMapGuidance(guideSteps)
                    if (!replacing && Date.now() >= manualHoldUntil.current) setJourneyIndex(0)
                  }}
                />
                {showCampusCenter ? (
                  <div className="demo-campus-prompt is-center" role="dialog" aria-label="On Campus navigation">
                    <p className="demo-campus-prompt__kicker">Campus navigation</p>
                    <strong>On Campus navigation</strong>
                    <span>
                      {atInsideHandoff
                        ? 'Now continue inside navigation. Follow the campus route from here.'
                        : `You are at ${nearestIndoorPoint(
                            result,
                            liveFix
                              ? { latitude: liveFix.latitude, longitude: liveFix.longitude }
                              : { latitude: result.origin.latitude, longitude: result.origin.longitude },
                          )?.name || 'a mapped point'}. Follow the campus route from here.`}
                    </span>
                    <div className="demo-campus-prompt__actions">
                      <button
                        type="button"
                        className="demo-indoor-next"
                        onClick={startCampusNavigation}
                      >
                        On Campus navigation
                      </button>
                      <button
                        type="button"
                        className="demo-ghost demo-ghost--small"
                        onClick={() => {
                          campusDismissed.current = true
                          setCampusPromptHidden(true)
                          setNearCampusSwitch(false)
                        }}
                      >
                        Not now
                      </button>
                    </div>
                  </div>
                ) : null}
                {!showCampusCenter ? (
                  <div className="demo-campus-prompt is-docked">
                    <button type="button" className="demo-indoor-next" onClick={startCampusNavigation}>
                      On Campus navigation
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <div className="demo-indoor-wrap">
              <div className="demo-indoor-head">
                <p className="demo-indoor-banner">
                  {indoorSession === 'exit'
                    ? 'Exit building — plain map (you + exit) · full text directions'
                    : 'Inside — plain map (you + unit) · full text directions'}
                </p>
              </div>
              <div className="demo-indoor-actions">
                <button
                  type="button"
                  className="demo-indoor-next"
                  onClick={() => {
                    unlockVoiceFromGesture()
                    if (indoorSession === 'exit') {
                      leaveIndoorToOutdoor()
                      return
                    }
                    leaveIndoorToOutdoor()
                  }}
                >
                  {indoorSession === 'exit' ? 'Continue outdoors' : 'Done — back to map'}
                </button>
                <button
                  type="button"
                  className="demo-ghost demo-ghost--small"
                  onClick={leaveIndoorToOutdoor}
                >
                  Back to outdoor
                </button>
                <span className="demo-hint">
                  All indoor steps are listed at once — follow the blue marker to the red pin
                </span>
              </div>
              <IndoorFloorMap
                map3d={result.map3d}
                activeStep={indoorStep}
                instruction={active?.instruction}
                directions={(indoorSession === 'exit' ? exitIndoorSteps : enterIndoorSteps)
                  .map((s) => s.instruction)
                  .filter(Boolean)}
                liveFix={wantsLiveGps ? liveFix : null}
                mode={indoorSession === 'exit' ? 'exit' : 'enter'}
              />
            </div>
          )}

          {active && showOutdoorMap ? (
            <div className="demo-map-guidance">
              <NavGuidanceBanner
                active={
                  outdoorArrived && journeyIndex >= steps.length - 1
                    ? {
                        ...active,
                        phase: active.phase === 'drive' ? 'walk' : active.phase,
                        instruction: result.destination.label
                          ? `You have arrived at ${result.destination.label}`
                          : 'You have arrived',
                      }
                    : active
                }
                upcoming={
                  outdoorArrived && journeyIndex >= steps.length - 1
                    ? null
                    : steps[journeyIndex + 1] ?? null
                }
                progress={wantsLiveGps ? liveProgress : null}
                recalculating={recalculating}
                live={wantsLiveGps && Boolean(liveFix)}
              />
            </div>
          ) : null}

          <div className="demo-journey">
            <div className="demo-steps">
              <button type="button" disabled={journeyIndex <= 0} onClick={() => bumpJourney(-1)}>
                Previous
              </button>
              <span>
                Step {journeyIndex + 1} / {steps.length}
                {active ? ` · ${phaseLabel(active.phase)}` : ''}
                {wantsLiveGps ? ' · auto' : ''}
              </span>
              <button
                type="button"
                disabled={journeyIndex >= steps.length - 1}
                onClick={() => bumpJourney(1)}
              >
                Next
              </button>
            </div>
            <p className="demo-hint demo-hint--tight">
              Next / Previous are optional — use them to preview steps. Live navigation advances as you
              walk or drive.
            </p>
            {active ? (
              <div className={`demo-step-card is-${active.phase === 'outdoor' ? 'drive' : active.phase}${liveNav && liveFix ? ' is-live-nav' : ''}`}>
                <div className="demo-voice">
                  <strong>{active.title ?? `Step ${journeyIndex + 1}`}</strong>
                  {voice.supported ? (
                    <div>
                      <button type="button" aria-pressed={voice.on} onClick={voice.toggle}>
                        {voice.on ? 'Voice on' : 'Voice off'}
                      </button>
                      <button type="button" onClick={voice.replay} disabled={!voice.on}>
                        Hear again
                      </button>
                    </div>
                  ) : (
                    <span className="demo-hint">Voice not supported in this browser</span>
                  )}
                </div>
                {voice.supported && voice.on && !voice.unlocked ? (
                  <p className="demo-hint demo-hint--voice">
                    On phones, tap <strong>Voice on</strong> or <strong>Hear again</strong> once to allow spoken
                    directions (browser audio lock).
                  </p>
                ) : null}
                <p>{active.instruction}</p>
                <p className="demo-hint">
                  {active.phase === 'drive' || active.phase === 'outdoor' ? (
                    <>
                      {active.roadName ? `${active.roadName} · ` : ''}
                      {Math.round(
                        wantsLiveGps && liveProgress
                          ? liveProgress.toNextManeuverM
                          : (active.distanceM ?? 0),
                      )}{' '}
                      m
                      {wantsLiveGps && liveProgress
                        ? ` · ${Math.round(liveProgress.remainingM)} m trip`
                        : active.durationSec != null
                          ? ` · ${active.durationSec}s`
                          : ''}
                      {active.trafficLevel ? (
                        <>
                          {' '}
                          · traffic <strong>{active.trafficLevel}</strong>
                        </>
                      ) : null}
                      {active.speedMph != null ? ` · ${active.speedMph} mph` : ''}
                    </>
                  ) : active.phase === 'walk' ? (
                    <>
                      Pedestrian ·{' '}
                      {Math.round(
                        wantsLiveGps && liveProgress
                          ? liveProgress.toNextManeuverM
                          : (active.distanceM ?? 0),
                      )}{' '}
                      m
                      {active.roadName ? ` · ${active.roadName}` : ''}
                      {' · leave vehicle at parking'}
                    </>
                  ) : (
                    <>
                      {active.floorLabel || 'Inside'}
                      {active.stopType && !/^(sidewalk|s\d+)$/i.test(active.stopType) ? ` · ${active.stopType}` : ''}
                      {active.distanceM ? ` · ~${Math.round(active.distanceM)} m` : ''}
                    </>
                  )}
                </p>
              </div>
            ) : null}

            <ol className="demo-step-list">
              {steps.map((s, i) => (
                <li key={s.id}>
                  <button
                    type="button"
                    className={i === journeyIndex ? 'is-active' : ''}
                    onClick={() => jumpJourney(i)}
                  >
                    <span className="demo-step-list__n">{i + 1}</span>
                    <span>
                      <em className={`phase-tag phase-tag--${s.phase === 'outdoor' ? 'drive' : s.phase}`}>
                        {phaseLabel(s.phase)}
                      </em>{' '}
                      {s.instruction}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </>
      ) : (
        <p className="demo-placeholder">
          Select Complex → Building → Floor → Unit, then press Navigate. Live (this device) is the default start.
        </p>
      )}
    </div>
  )
}
