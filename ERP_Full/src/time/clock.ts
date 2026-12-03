export type ClockLocation = {
  id: string
  name: string
  city: string
  timeZone: string
}

const CITY_TIME_ZONES: Record<string, string> = {
  // US — Pacific
  fresno: 'America/Los_Angeles',
  sacramento: 'America/Los_Angeles',
  oakland: 'America/Los_Angeles',
  'los angeles': 'America/Los_Angeles',
  'san diego': 'America/Los_Angeles',
  'san jose': 'America/Los_Angeles',
  'san francisco': 'America/Los_Angeles',
  seattle: 'America/Los_Angeles',
  portland: 'America/Los_Angeles',
  'las vegas': 'America/Los_Angeles',
  // US — Mountain
  denver: 'America/Denver',
  phoenix: 'America/Phoenix',
  'salt lake city': 'America/Denver',
  // US — Central
  chicago: 'America/Chicago',
  austin: 'America/Chicago',
  dallas: 'America/Chicago',
  houston: 'America/Chicago',
  'san antonio': 'America/Chicago',
  minneapolis: 'America/Chicago',
  // US — Eastern
  boston: 'America/New_York',
  miami: 'America/New_York',
  'new york': 'America/New_York',
  atlanta: 'America/New_York',
  philadelphia: 'America/New_York',
  washington: 'America/New_York',
  orlando: 'America/New_York',
  // India
  hyderabad: 'Asia/Kolkata',
  bengaluru: 'Asia/Kolkata',
  bangalore: 'Asia/Kolkata',
  mumbai: 'Asia/Kolkata',
  delhi: 'Asia/Kolkata',
  'new delhi': 'Asia/Kolkata',
  chennai: 'Asia/Kolkata',
  pune: 'Asia/Kolkata',
  kolkata: 'Asia/Kolkata',
}

/** US state / region → IANA zone (used when city is unknown). */
const REGION_TIME_ZONES: Record<string, string> = {
  ca: 'America/Los_Angeles',
  california: 'America/Los_Angeles',
  or: 'America/Los_Angeles',
  oregon: 'America/Los_Angeles',
  wa: 'America/Los_Angeles',
  washington: 'America/Los_Angeles',
  nv: 'America/Los_Angeles',
  nevada: 'America/Los_Angeles',
  az: 'America/Phoenix',
  arizona: 'America/Phoenix',
  co: 'America/Denver',
  colorado: 'America/Denver',
  ut: 'America/Denver',
  utah: 'America/Denver',
  tx: 'America/Chicago',
  texas: 'America/Chicago',
  il: 'America/Chicago',
  illinois: 'America/Chicago',
  ny: 'America/New_York',
  'new york': 'America/New_York',
  fl: 'America/New_York',
  florida: 'America/New_York',
  ma: 'America/New_York',
  massachusetts: 'America/New_York',
  ga: 'America/New_York',
  georgia: 'America/New_York',
}

export const CLOCK_LOCATION_KEY = 'keiros-erp-clock-location'

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function normalizePlace(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
}

/**
 * Resolve IANA timezone from city and optional address (e.g. "Fresno" / "…, CA 93720").
 * Topbar location picker uses this so the clock follows the selected property.
 */
export function timeZoneForCity(city: string, address = '', fallback = browserTimeZone()): string {
  const haystack = normalizePlace([city, address].filter(Boolean).join(' '))
  if (!haystack) return fallback

  for (const [name, zone] of Object.entries(CITY_TIME_ZONES)) {
    if (haystack === name || haystack.startsWith(`${name} `) || haystack.includes(` ${name} `)) {
      return zone
    }
  }

  const stateMatch =
    haystack.match(
      /\b(california|oregon|washington|nevada|arizona|colorado|utah|texas|illinois|florida|massachusetts|georgia)\b/,
    ) || haystack.match(/\b([a-z]{2})\b(?:\s+\d{5})?(?:\s|$)/)
  if (stateMatch) {
    const zone = REGION_TIME_ZONES[stateMatch[1]]
    if (zone) return zone
  }

  for (const [region, zone] of Object.entries(REGION_TIME_ZONES)) {
    if (region.length > 2 && haystack.includes(region)) return zone
  }

  return fallback
}

type ZonedParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? '0')
  const hour = read('hour')
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: hour === 24 ? 0 : hour,
    minute: read('minute'),
    second: read('second'),
  }
}

export function hourInTimeZone(date: Date, timeZone: string): number {
  return zonedParts(date, timeZone).hour
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - date.getTime()
}

/** Wall-clock time in `timeZone` as a UTC instant. */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0)
  let instant = utcGuess - timeZoneOffsetMs(new Date(utcGuess), timeZone)
  instant = utcGuess - timeZoneOffsetMs(new Date(instant), timeZone)
  return new Date(instant)
}

export function formatZonedDate(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date)
}

export function formatZonedTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

export function formatZonedDateTime(date: Date, timeZone: string): string {
  return `${formatZonedDate(date, timeZone)} · ${formatZonedTime(date, timeZone)}`
}

export function formatZonedISODate(date: Date, timeZone: string): string {
  const parts = zonedParts(date, timeZone)
  const month = String(parts.month).padStart(2, '0')
  const day = String(parts.day).padStart(2, '0')
  return `${parts.year}-${month}-${day}`
}

export function calendarYear(date: Date, timeZone: string): number {
  return zonedParts(date, timeZone).year
}

export function sameLocations(a: ClockLocation[], b: ClockLocation[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, index) => {
    const other = b[index]
    return (
      item.id === other.id &&
      item.name === other.name &&
      item.city === other.city &&
      item.timeZone === other.timeZone
    )
  })
}
