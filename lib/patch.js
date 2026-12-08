/**
 * The wrapper around the live `pluginMarket` service.
 *
 * `fetchIndex` is the only function that turns a URL into a network request,
 * and both `fetchShared` (the memoized path) and `document` reach the network
 * through it. Wrapping it leaves the service's own `pending` map, memory cache,
 * `errors` reporting and `fetchedAt` bookkeeping untouched: an entry served
 * from disk looks to the rest of the service exactly like a fetch that happened.
 *
 * The runtime object is the single source of the live settings, stored on the
 * service under a `Symbol.for` marker instead of in module state. That makes a
 * second activation adopt the existing wrapper (no stacked wrappers, no
 * divergent settings) and disposal restore the original methods exactly.
 */

import { DAY_MS, readSlot, writeSlot } from './store.js'

const MARK = Symbol.for('dsh-market-index-cache/patched')

/**
 * Push the configured timeout into the market service.
 *
 * The stock service reads `this.config.fetchTimeoutMs` on every `fetchIndex`
 * (AbortSignal.timeout around the whole fetch + body) and for detail downloads,
 * so writing it here makes the setting live without a remount or a restart. The
 * original value is kept under a symbol so disposal restores it exactly rather
 * than guessing at a default.
 */
const TIMEOUT_MARK = Symbol.for('dsh-market-index-cache/original-timeout')

export function applyLiveTimeout(ctx, runtime) {
  const service = ctx.pluginMarket
  if (service === null || service === undefined) return
  applyFetchTimeout(service, runtime)
}

function applyFetchTimeout(service, runtime) {
  const config = service.config
  if (config === null || typeof config !== 'object') return
  if (Reflect.get(service, TIMEOUT_MARK) === undefined) {
    Reflect.set(service, TIMEOUT_MARK, config.fetchTimeoutMs)
  }
  const ms = runtime.fetchTimeoutSec * 1000
  if (config.fetchTimeoutMs !== ms) config.fetchTimeoutMs = ms
}

function restoreFetchTimeout(service) {
  const original = Reflect.get(service, TIMEOUT_MARK)
  if (original !== undefined && service.config !== null && typeof service.config === 'object') {
    service.config.fetchTimeoutMs = original
  }
  Reflect.deleteProperty(service, TIMEOUT_MARK)
}

/**
 * Install the wrapper.
 *
 * @param ctx the plugin context; `pluginMarket` must be mounted.
 * @param runtime `{ enabled, maxAgeDays, cacheDir }` — the live settings, read
 *   on every fetch so a save from the config page needs no remount.
 * @returns the runtime in effect (the pre-existing one when already patched)
 *   and a disposer.
 */
export function patchService(ctx, runtime) {
  const service = ctx.pluginMarket
  if (service === null || service === undefined) {
    ctx.logger?.warn?.('market-index-cache: pluginMarket is not mounted; nothing to wrap')
    return { runtime, dispose: () => {} }
  }

  const existing = Reflect.get(service, MARK)
  if (existing !== undefined && typeof existing === 'object') {
    // Already wrapped in this process: adopt its runtime so both the wrapper
    // and the config routes address the same settings object.
    existing.enabled = runtime.enabled
    existing.maxAgeDays = runtime.maxAgeDays
    existing.fetchTimeoutSec = runtime.fetchTimeoutSec
    if (runtime.cacheDir !== '') existing.cacheDir = runtime.cacheDir
    applyFetchTimeout(service, existing)
    return { runtime: existing, dispose: () => {} }
  }

  if (typeof service.fetchIndex !== 'function') {
    ctx.logger?.warn?.('market-index-cache: pluginMarket.fetchIndex is not a function; leaving it alone')
    return { runtime, dispose: () => {} }
  }

  const originalFetchIndex = service.fetchIndex
  const originalDocument = service.document
  const live = { ...runtime }

  // Apply the timeout at mount. `apply` skipped patching only when there was no
  // service at all; when the service exists but has no fetchIndex, the timeout
  // still applies harmlessly and dispose restores it.
  applyFetchTimeout(service, live)

  /**
   * How many callers asked for a refresh, so `fetchIndex` knows the network is
   * required. `document(url, refresh, …)` is the only place the service learns
   * that, and it calls `fetchShared` → `fetchIndex` from inside its own frame;
   * counting around that call keeps the Refresh button from being answered here.
   */
  let refreshing = 0

  if (typeof originalDocument === 'function') {
    service.document = async function patchedDocument(url, refresh, fetchedAt) {
      if (refresh !== true) return await originalDocument.call(this, url, refresh, fetchedAt)
      refreshing += 1
      try {
        return await originalDocument.call(this, url, refresh, fetchedAt)
      } finally {
        refreshing -= 1
      }
    }
  }

  service.fetchIndex = async function patchedFetchIndex(url) {
    // Read the live holder, never a value captured at patch time: a save from
    // the config page must reach the next call without a remount.
    const maxAgeMs = live.maxAgeDays * DAY_MS
    const bypass = !live.enabled || refreshing > 0
    if (!bypass) {
      const hit = await readSlot(live.cacheDir, url, { maxAgeMs })
      if (hit !== null) {
        const hours = Math.round((Date.now() - hit.fetchedAt) / 3_600_000)
        ctx.logger?.info?.(`market-index-cache: ${url} served from disk (${String(hours)}h old)`)
        // The same shape `fetchIndex` resolves to. `fetchShared` wraps it with
        // `fetchedAt` and builds the search index, so nothing is lost here.
        return hit.index
      }
    }
    const index = await originalFetchIndex.call(this, url)
    // Persist the validated document the service will serve — on a refresh too,
    // so a manual refresh replaces the saved copy rather than leaving it stale.
    // A failed write costs only the next download, so it never fails the fetch.
    // Disabled means hands off the disk entirely: no read above, no write here,
    // which is what "restore the stock behaviour" has to mean for a 16 MB file.
    if (live.enabled) {
      try {
        await writeSlot(live.cacheDir, url, Buffer.from(JSON.stringify(index)))
      } catch (error) {
        ctx.logger?.warn?.(`market-index-cache: could not persist ${url} — ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return index
  }

  Reflect.set(service, MARK, live)
  return {
    runtime: live,
    dispose: () => {
      service.fetchIndex = originalFetchIndex
      if (typeof originalDocument === 'function') service.document = originalDocument
      restoreFetchTimeout(service)
      Reflect.deleteProperty(service, MARK)
    },
  }
}
