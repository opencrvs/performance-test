/**
 * Random values for generated records. It does what the code used from faker, with less data.
 * See `words.ts`.
 */

import {
  COUNTRY_CODES,
  EMAIL_DOMAINS,
  FIRST_NAMES,
  LAST_NAMES,
  LOREM_WORDS,
  MIDDLE_NAMES,
  NOUNS,
  STREET_SUFFIXES,
} from "./words";

export function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** Returns an integer from `min` to `max`, both included. */
export function int(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** Returns `true` in the given share of the calls. */
export function chance(probability: number): boolean {
  return Math.random() < probability;
}

/** Returns a string of random digits. It can start with 0. */
export function digits(length: number): string {
  return Array.from({ length }, () => int(0, 9)).join("");
}

/** Returns a random version 4 UUID. */
export function uuid(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) =>
    (c === "x" ? int(0, 15) : int(8, 11)).toString(16),
  );
}

/** Returns a random date from `from` to `to`. */
export function dateBetween(from: Date, to: Date): Date {
  return new Date(from.getTime() + Math.random() * (to.getTime() - from.getTime()));
}

/** Returns a time of day as `HH:MM`. */
export function time(): string {
  const pad = (value: number) => String(value).padStart(2, "0");

  return `${pad(int(0, 23))}:${pad(int(0, 59))}`;
}

export const firstName = () => pick(FIRST_NAMES);
export const middleName = () => pick(MIDDLE_NAMES);
export const lastName = () => pick(LAST_NAMES);
export const countryCode = () => pick(COUNTRY_CODES);
export const noun = () => pick(NOUNS);

/** Returns an address such as `jane.smith42@gmail.com`. */
export function email(): string {
  return `${firstName()}.${lastName()}${int(0, 99)}@${pick(EMAIL_DOMAINS)}`.toLowerCase();
}

/** Returns a street such as `Smith Avenue`. */
export function street(): string {
  return `${pick([firstName, lastName])()} ${pick(STREET_SUFFIXES)}`;
}

/** Returns a sentence of 3 to 10 lorem words. */
export function sentence(): string {
  const text = Array.from({ length: int(3, 10) }, () => pick(LOREM_WORDS)).join(" ");

  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
