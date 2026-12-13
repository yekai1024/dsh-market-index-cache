/**
 * Host half of dsh-market-index-cache.
 *
 * Problem: `@deepseek-ai/dsh-plugin-market` keeps its index document only in a
 * process-local Map with `cacheTtlMs` (10 min by default). A restart drops it,
 * so the first visit to Discover downloads the whole index again — the
 * community index configured on this machine is ~19 MB, over a link where that
 * is slow.
 *
 * What this plugin does, and what it deliberately does not do:
 *   - It keeps the fetched index on disk and reuses it for `maxAgeDays` (3)
 *     ACROSS restarts, so a restart inside the window costs no download.
 *   - It never answers from an expired entry: past the window it lets the stock
 *     fetch run. A stale catalog here is not a degraded answer but a wrong one
 *     (a plugin published today reads as "does not exist"), which is exactly
 *     why the stock service revalidates on every load.
 *   - The existing Refresh button keeps working. `search()` reads
 *     `query.refresh` on every call and bypasses the cached document when set;
 *     that path reaches the network because the wrapper only serves disk to a
 *     call the service did not mark as a refresh.
 *
 * Layout: `lib/settings.js` resolves the three settings, `lib/store.js` owns the
 * slots, `lib/patch.js` owns the wrapper around the live service, and
 * `lib/config-routes.js` owns the settings endpoint plus the profile write. This
 * file only wires them, so each piece is testable without the others.
 *
 * Fidelity: `fetchIndex` resolves to a validated `MarketIndex`, which is plain
 * JSON data (`format`, `title`, `description`, `metadata`, `plugins`) — the
 * search index (`MarketSearch`) is built by `fetchShared`, not here. So a
 * round-trip through JSON reproduces exactly what the service would have served,
 * with no second implementation of index format 1. Every unusable entry is a
 * miss that falls through to a normal download, never an error.
 */

import { registerConfigRoutes } from './lib/config-routes.js'
import { patchService } from './lib/patch.js'
import { DAY_MS, sweep } from './lib/store.js'
import { resolveCacheDir, resolveSettings } from './lib/settings.js'

export const name = 'market-index-cache'

/** `pluginMarket` is provided by the market bundle; the rest serve the config page.
 *  Every service read off `ctx` at apply time must be declared here — the host
 *  denies undeclared ones even for property reads ("cannot get property …
 *  without inject"): an undeclared profileContext left the config routes
 *  unregistered (bare 400), an undeclared configEditor failed every save (500).
 *  `connection` was dropped in the 0.3.0-rc.1 adaptation: the requestRejection
 *  hook it carried was removed and route authentication is the admission
 *  layer's job now, so reading the service here would only risk the deny. */
export const inject = ['pluginMarket', 'webServer', 'profileContext', 'configEditor']

export function apply(ctx, config) {
  const settings = resolveSettings(config)

  /** The live settings, shared by the wrapper and the config route. */
  let live = {
    enabled: settings.enabled,
    maxAgeDays: settings.maxAgeDays,
    fetchTimeoutSec: settings.fetchTimeoutSec,
    cacheDir: '',
  }

  let dir = null
  let failure
  try {
    dir = resolveCacheDir(ctx, settings.cacheDir)
  } catch (error) {
    // No profile and a relative path: there is nowhere to put a slot. Report it
    // instead of writing relative to the process's working directory, and keep
    // the settings route alive so the reason is visible in the UI.
    failure = error instanceof Error ? error.message : String(error)
    ctx.logger?.warn?.(`market-index-cache: cache disabled — ${failure}`)
  }

  if (dir !== null) {
    live.cacheDir = dir
    ctx.effect(() => {
      const patched = patchService(ctx, live)
      // A pre-existing wrapper keeps its own runtime; adopt it so the route and
      // the wrapper write to the same settings object.
      live = patched.runtime
      return patched.dispose
    }, 'market-index-cache: patch pluginMarket')
    void sweep(dir, { maxAgeMs: settings.maxAgeDays * DAY_MS }).catch((error) => {
      // Reclaiming space is housekeeping: a failure leaves stale bytes behind,
      // never a wrong answer, so it must not fail the load — but silence would
      // hide a permanently growing directory.
      ctx.logger?.warn?.(`market-index-cache: start-up sweep failed — ${error instanceof Error ? error.message : String(error)}`)
    })
    ctx.logger?.info?.(`market-index-cache: index bodies under ${dir}, reused for ${String(settings.maxAgeDays)} day(s)`)
  }

  registerConfigRoutes(ctx, () => live, { error: failure })
}
