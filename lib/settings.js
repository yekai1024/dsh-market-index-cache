/**
 * Settings resolution: the profile row first, then the environment, then the
 * defaults. Pure, so the precedence is testable without a host.
 */

import { isAbsolute, join, resolve } from 'node:path'

/** The window is bounded on both ends: 0 means always fetch, 365 is the ceiling the form enforces. */
export const MAX_DAYS = 365

export const DEFAULT_DAYS = 3
const DEFAULT_DIR = join('.plugin-market', 'index-cache')

/** A day count written as text: digits only, no sign, no decimal point. */
const DIGITS = /^\d+$/u

/**
 * The integer a value denotes, or null when it denotes none. No clamping.
 *
 * Only a real integer or a string made entirely of digits counts. `Number()` is
 * deliberately not used: it maps '', null, false and [] all to 0, so a blank
 * field would read as "always fetch" and — worse — would win over the next
 * source in the precedence ladder, silently pinning the cache off.
 */
export function readInteger(value) {
  let days
  if (typeof value === 'number') days = value
  else if (typeof value === 'string' && DIGITS.test(value.trim())) days = Number(value.trim())
  else return null
  if (!Number.isInteger(days) || days < 0) return null
  return days
}

/**
 * A day count read from configuration, clamped to `[0, MAX_DAYS]`.
 *
 * Clamping rather than rejecting is right for a file a human edits by hand: a
 * row asking for 10 000 days should mean "the longest window allowed", not a
 * plugin that refuses to start. A submitted form value is a different case —
 * see `readInteger`, which the route uses so an out-of-range save is reported
 * instead of quietly rewritten.
 */
function parseDays(value) {
  const days = readInteger(value)
  return days === null ? null : Math.min(MAX_DAYS, days)
}

/**
 * Resolve the live settings.
 *
 * A value that cannot be read is skipped rather than guessed at, so the next
 * source decides — the same "unusable means fall through" rule the cache itself
 * follows.
 */
export function resolveSettings(row, env = process.env) {
  const source = row !== null && typeof row === 'object' ? row : {}
  const days = parseDays(source.maxAgeDays)
    ?? parseDays(env.DSH_MARKET_INDEX_CACHE_DAYS)
    ?? DEFAULT_DAYS
  const dir = typeof source.cacheDir === 'string' && source.cacheDir !== ''
    ? source.cacheDir
    : typeof env.DSH_MARKET_INDEX_CACHE_DIR === 'string' && env.DSH_MARKET_INDEX_CACHE_DIR !== ''
      ? env.DSH_MARKET_INDEX_CACHE_DIR
      : DEFAULT_DIR
  const disabled = env.DSH_MARKET_INDEX_CACHE_DISABLED
  const enabled = source.enabled !== false && disabled !== '1' && disabled !== 'true'
  return { enabled, maxAgeDays: days, cacheDir: dir }
}

/**
 * Resolve the cache directory against the profile, as the market resolves its own.
 *
 * An absolute path stands alone; a relative one needs a profile to be relative
 * to. Without either the plugin cannot place a slot, and the caller must say so
 * rather than write relative to the process's working directory.
 */
export function resolveCacheDir(ctx, configured) {
  if (typeof configured === 'string' && isAbsolute(configured)) return configured
  const profile = ctx.profileContext ?? (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined)
  if (profile !== undefined && typeof profile.dir === 'string') {
    return resolve(profile.dir, typeof configured === 'string' && configured !== '' ? configured : DEFAULT_DIR)
  }
  throw new Error('cacheDir must be an absolute path when running without a profile')
}
