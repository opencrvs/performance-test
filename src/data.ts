/**
 * Generates random values for declarations.
 *
 * No external libraries — uses only Math.random() so it works inside k6.
 */

// ─── Name pools ───────────────────────────────────────────────────────────────

const FIRST_NAMES = [
  'James',
  'Mary',
  'John',
  'Patricia',
  'Robert',
  'Jennifer',
  'Michael',
  'Linda',
  'William',
  'Barbara',
  'David',
  'Susan',
  'Richard',
  'Jessica',
  'Joseph',
  'Sarah',
  'Thomas',
  'Karen',
  'Charles',
  'Lisa',
  'Chanda',
  'Mweene',
  'Bwalya',
  'Mutale',
  'Naledi',
  'Thandiwe',
  'Sipho',
  'Nomsa',
  'Thabo',
  'Zanele'
]

const LAST_NAMES = [
  'Smith',
  'Johnson',
  'Williams',
  'Brown',
  'Jones',
  'Garcia',
  'Miller',
  'Davis',
  'Mwansa',
  'Phiri',
  'Banda',
  'Tembo',
  'Mulenga',
  'Chanda',
  'Kabwe',
  'Musonda',
  'Mutale',
  'Zulu',
  'Dlamini',
  'Khumalo'
]

/** Makes hundreds of names that are similar to the pools, but not the same. */
const NAME_ENDINGS = ['', 'a', 'o', 'i', 'el', 'en', 'ie', 'ina', 'ani', 'son']

const STREET_SUFFIXES = ['Street', 'Avenue', 'Road', 'Lane', 'Drive']
const WORDS = ['lorem', 'ipsum', 'dolor', 'sit', 'amet', 'consectetur', 'elit']

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}

export function pickWeighted<T extends { weight: number }>(items: T[]): T {
  let remaining =
    Math.random() * items.reduce((sum, { weight }) => sum + weight, 0)
  return (
    items.find(({ weight }) => (remaining -= weight) <= 0) ??
    items[items.length - 1]
  )
}

export function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min
}

export function chance(probability: number): boolean {
  return Math.random() < probability
}

export function digits(length: number): string {
  return Array.from({ length }, () => randInt(0, 9)).join('')
}

const UUID_TEMPLATE = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'
const UUID_PLACEHOLDER_PATTERN = /[xy]/g
const HYPHEN_PATTERN = /-/g

export function uuid(): string {
  return UUID_TEMPLATE.replace(UUID_PLACEHOLDER_PATTERN, (c) =>
    (c === 'x' ? randInt(0, 15) : randInt(8, 11)).toString(16)
  )
}

export function dateBetween(from: Date, to: Date): Date {
  return new Date(
    from.getTime() + Math.random() * (to.getTime() - from.getTime())
  )
}

export function randomTime(): string {
  return `${String(randInt(0, 23)).padStart(2, '0')}:${String(randInt(0, 59)).padStart(2, '0')}`
}

export function randomId(): string {
  return String(randInt(1_000_000_000, 9_999_999_999))
}

/** 60 random bits, so a value does not repeat in practice. */
export function uniqueCode(): string {
  return uuid().replace(HYPHEN_PATTERN, '').slice(0, 16).toUpperCase()
}

export const firstName = () => pick(FIRST_NAMES) + pick(NAME_ENDINGS)
export const lastName = () => pick(LAST_NAMES) + pick(NAME_ENDINGS)
const word = () => pick(WORDS)

export function email(): string {
  return `${firstName()}.${lastName()}${randInt(0, 99)}@example.com`.toLowerCase()
}

export function street(): string {
  return `${lastName()} ${pick(STREET_SUFFIXES)}`
}

export function sentence(): string {
  const text = Array.from({ length: randInt(3, 10) }, word).join(' ')
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
}
