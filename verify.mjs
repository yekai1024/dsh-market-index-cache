/**
 * Offline verification for dsh-market-index-cache — one self-contained script.
 *
 * The scaffolding (stub `pluginMarket`, stub plugin context, check runner) sits
 * at the top; the scenarios come after it. No DSH host and no network: the only
 * traffic is through the stub, which counts calls.
 *
 * Three surfaces are covered:
 *
 *   1. cache behaviour — installed once, served from disk inside the window,
 *      network past it, original method restored on disposal, a damaged entry or
 *      a future-dated record never breaking the market, the start-up sweep
 *      reclaiming only what is dead;
 *   2. settings — precedence, clamping, and the bounds that keep a typo from
 *      pinning the index forever;
 *   3. the settings route — a save reaching the live wrapper without a restart,
 *      and a flow-style config row being refused rather than rewritten into
 *      duplicate keys (illegal YAML that would fail the next boot).
 *
 * Run: node verify.mjs   (from this directory)
 */

import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from './index.js'
import { CONFIG_PATH } from './lib/config-routes.js'
import { replaceConfigLines } from './lib/profile-patch.js'
import { MAX_DAYS, MAX_FETCH_TIMEOUT_SEC, resolveSettings } from './lib/settings.js'
import { readSlot, sweep, writeSlot } from './lib/store.js'

// ===================== scaffolding =====================

/** A minimal but structurally valid `MarketIndex`: what `fetchIndex` resolves to. */
function testIndex(overrides = {}) {
  return {
    format: 1,
    title: { en: 'Test index', zh: '测试索引' },
    metadata: { categories: {}, labels: {}, sortKeys: {} },
    plugins: [
      {
        name: 'demo-plugin',
        metadata: { keywords: [], labels: [], sortKeys: {} },
        versions: [{ version: '1.0.0', publishTimestamp: 1_700_000_000, source: { type: 'npm' }, engines: {} }],
      },
    ],
    ...overrides,
  }
}

/** A check runner that prints as it goes and exits non-zero on any failure. */
function createRunner() {
  const results = []
  return {
    check(name, ok, detail = '') {
      results.push({ name, ok })
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : ` — ${detail}`}`)
    },
    finish() {
      const failed = results.filter(result => !result.ok)
      console.log(`\n${String(results.length - failed.length)}/${String(results.length)} passed`)
      if (failed.length > 0) {
        console.log('FAILURES:')
        for (const result of failed) console.log(` - ${result.name}`)
        process.exitCode = 1
      }
      return failed.length === 0
    },
  }
}

/** A temp directory that the caller removes at the end. */
function tempDir(prefix, base = tmpdir()) {
  return mkdtemp(join(base, prefix))
}

/**
 * A stub of the real `pluginMarket` service.
 *
 * `fetchShared` memoizes and `document` owns the refresh flag, exactly as the
 * shipped module does — the wrapper is only correct against that shape, so the
 * stub keeps it rather than flattening everything into one method.
 */
function makeMarket({ index = testIndex(), fetchTimeoutMs = 15_000 } = {}) {
  const fetched = []
  const service = {
    config: { fetchTimeoutMs },
    async fetchIndex(url) {
      fetched.push(url)
      return structuredClone(index)
    },
    async fetchShared(url) {
      const document = await this.fetchIndex(url)
      return { index: document, fetchedAt: Date.now(), search: null }
    },
    async document(url, refresh, fetchedAt) {
      void refresh
      void fetchedAt
      return await this.fetchShared(url)
    },
  }
  return { service, fetched }
}

/**
 * A stub plugin context.
 *
 * `webServer` is present by default and records handlers by path. The profile
 * arrives through `get('profileContext')`, which is one of the two ways the
 * plugin reads it in production.
 */
function makeContext({ market, dir, patchPath, configEditor } = {}) {
  const cleanups = []
  const warnings = []
  const routes = new Map()
  const ctx = {
    pluginMarket: market?.service,
    configEditor,
    logger: {
      info() {},
      warn(message) { warnings.push(String(message)) },
    },
    get(name) {
      if (name === 'profileContext') return dir === undefined ? undefined : { dir, patchPath }
      return undefined
    },
    effect(fn) {
      cleanups.push(fn())
    },
    warnings,
    routes,
    dispose() {
      for (const fn of cleanups.splice(0)) if (typeof fn === 'function') fn()
    },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
  }
  return ctx
}

/** Drive a registered route with a minimal request/response pair. */
async function callRoute(ctx, path, method, body, headers = {}) {
  const handler = ctx.routes.get(path)
  if (handler === undefined) throw new Error(`route not registered: ${path}`)

  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(key, value) { this.headers[key.toLowerCase()] = value },
    end(payload = '') { this.body = String(payload) },
  }
  const req = {
    method,
    url: path,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield body
    },
  }
  await handler(req, res)
  return { status: res.statusCode, json: res.body === '' ? null : JSON.parse(res.body), headers: res.headers }
}

// ===================== fixtures and helpers =====================

const { check, finish } = createRunner()

const URL_A = 'https://example.test/index.json'
const URL_B = 'https://example.test/another-index.json'
const DAY = 86_400_000

const root = await tempDir('mic-')

/**
 * Install the plugin on a fresh service and a fresh cache directory.
 *
 * Each scenario gets its own directory: a shared one would let one scenario's
 * saved entry answer another's "first run", which is the cache working rather
 * than a test passing.
 */
async function install(overrides = {}) {
  const dir = overrides.cacheDir ?? await tempDir('slot-', root)
  const market = makeMarket({ fetchTimeoutMs: overrides.stockTimeoutMs ?? 15_000 })
  const original = market.service.fetchIndex
  const ctx = makeContext({ market, dir })
  plugin.apply(ctx, { enabled: true, maxAgeDays: 3, ...overrides, cacheDir: dir })
  return { ...market, ctx, dir, original }
}

async function bodyFiles(dir) {
  return await readdir(join(dir, 'bodies')).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))
}

async function recordPath(dir) {
  const name = (await bodyFiles(dir)).find(file => file.endsWith('.record.json'))
  return join(dir, 'bodies', name)
}

async function setRecord(dir, patch) {
  const path = await recordPath(dir)
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...patch }))
}

// ===================== scenarios =====================

// ---- 0. the Refresh button must still reach the network -----------------
{
  console.log('\n# manual refresh')
  const { service, fetched, ctx } = await install()
  // Opening Discover: `search()` → `document(url, false)`.
  await service.document(URL_A, false, undefined)
  check('opening downloads once', fetched.length === 1, `fetches=${fetched.length}`)
  await service.document(URL_A, false, undefined)
  check('a second open is served from disk', fetched.length === 1, `fetches=${fetched.length}`)
  // The Refresh button: `search({ refresh: true })` → `document(url, true)`.
  await service.document(URL_A, true, undefined)
  check('a manual refresh bypasses the cache', fetched.length === 2, `fetches=${fetched.length}`)
  // And the refreshed copy becomes the saved one.
  await service.document(URL_A, false, undefined)
  check('after a refresh, opens reuse the new copy', fetched.length === 2, `fetches=${fetched.length}`)
  ctx.dispose()
}

// ---- 1. first run: one download, entry persisted ------------------------
{
  console.log('\n# first run')
  const { service, fetched, original, dir, ctx } = await install()
  const first = await service.fetchIndex(URL_A)
  check('first call downloads exactly once', fetched.length === 1, `fetches=${fetched.length}`)
  check('first call returns the index', first?.plugins?.[0]?.name === 'demo-plugin')
  check('wrapper replaced the method', service.fetchIndex !== original)
  check('body and record both written', (await bodyFiles(dir)).length === 2)

  const second = await service.fetchIndex(URL_A)
  check('second call is served from disk', fetched.length === 1, `fetches=${fetched.length}`)
  check('disk copy equals the network result', JSON.stringify(second) === JSON.stringify(first))

  ctx.dispose()
  check('dispose restored the original method', service.fetchIndex === original)
  const third = await service.fetchIndex(URL_A)
  check('after disposal the network is asked again', fetched.length === 2, `fetches=${fetched.length}`)
  check('after disposal the result is still valid', third?.format === 1)

  // ---- 2. restart inside the window: no download, same directory --------
  console.log('\n# restart within 3 days (same profile directory)')
  const restarted = await install({ cacheDir: dir })
  const restored = await restarted.service.fetchIndex(URL_A)
  check('no download after a restart', restarted.fetched.length === 0, `fetches=${restarted.fetched.length}`)
  check('restarted service gets the cached index', restored?.plugins?.[0]?.name === 'demo-plugin')
  restarted.ctx.dispose()

  // ---- 3. past the window: downloads again ------------------------------
  console.log('\n# past the 3-day window')
  await setRecord(dir, { fetchedAt: Date.now() - 4 * DAY })
  const expired = await install({ cacheDir: dir })
  const fresh = await expired.service.fetchIndex(URL_A)
  check('the network is asked once the entry expires', expired.fetched.length === 1, `fetches=${expired.fetched.length}`)
  check('the refreshed result is valid', fresh?.format === 1)
  expired.ctx.dispose()

  // ---- 4. a corrupt body is a miss, never a breakage --------------------
  console.log('\n# corrupt body')
  const bodyName = (await bodyFiles(dir)).find(name => !name.includes('.record.'))
  await writeFile(join(dir, 'bodies', bodyName), 'not json at all')
  const corrupt = await install({ cacheDir: dir })
  const got = await corrupt.service.fetchIndex(URL_A)
  check('a corrupt body falls through to the network', corrupt.fetched.length === 1, `fetches=${corrupt.fetched.length}`)
  check('a corrupt body does not break the market', got?.format === 1)
  corrupt.ctx.dispose()

  // ---- 5. an entry dated in the future is not fresh --------------------
  console.log('\n# record dated in the future')
  await setRecord(dir, { fetchedAt: Date.now() + 60 * 60 * 1000 })
  const skewed = await install({ cacheDir: dir })
  const afterSkew = await skewed.service.fetchIndex(URL_A)
  check('a future-dated record is a miss', skewed.fetched.length === 1, `fetches=${skewed.fetched.length}`)
  check('a future-dated record does not break the market', afterSkew?.format === 1)
  skewed.ctx.dispose()
}

// ---- 6. one URL's body is never served for another ----------------------
{
  console.log('\n# url isolation')
  const { service, fetched, ctx } = await install()
  const other = await service.fetchIndex(URL_B)
  check('a different URL is fetched, not answered from a neighbour', fetched.length === 1 && fetched[0] === URL_B, `fetches=${fetched.join(',')}`)
  check('the different URL gets a document', other?.format === 1)
  ctx.dispose()
}

// ---- 7. maxAgeDays: 0 always asks the network ---------------------------
{
  console.log('\n# maxAgeDays 0')
  const { service, fetched, ctx } = await install({ maxAgeDays: 0 })
  await service.fetchIndex(URL_A)
  const again = await service.fetchIndex(URL_A)
  check('zero days means no reuse', fetched.length === 2, `fetches=${fetched.length}`)
  check('zero days still returns a valid index', again?.format === 1)
  ctx.dispose()
}

// ---- 8. enabled: false leaves the behaviour stock ------------------------
{
  console.log('\n# disabled')
  const { service, fetched, dir, ctx } = await install({ enabled: false })
  // The wrapper stays installed (so the config page can re-enable it without a
  // remount) but must neither answer from disk nor write to it.
  check('disabled still fetches normally', (await service.fetchIndex(URL_A))?.format === 1)
  await service.fetchIndex(URL_A)
  check('disabled never answers from disk', fetched.length === 2, `fetches=${fetched.length}`)
  check('disabled made no disk entry', (await bodyFiles(dir)).length === 0)
  ctx.dispose()
}

// ---- 9. a failing write must not break a good fetch ---------------------
{
  console.log('\n# unwritable cache directory')
  const { service, fetched, ctx } = await install({ cacheDir: join(root, 'nope', '\u0000invalid') })
  let threw = null
  let value = null
  try {
    value = await service.fetchIndex(URL_B)
  } catch (error) {
    threw = error
  }
  check('a bad cache path does not fail the fetch', threw === null && value?.format === 1,
    threw === null ? `fetches=${fetched.length}` : String(threw.message).slice(0, 120))
  ctx.dispose()
}

// ---- 10. the start-up sweep reclaims only what is dead ------------------
{
  console.log('\n# start-up sweep')
  const dir = await tempDir('sweep-', root)
  const bodies = join(dir, 'bodies')
  const live = await install({ cacheDir: dir })
  await live.service.fetchIndex(URL_A)
  live.ctx.dispose()

  const liveName = (await bodyFiles(dir)).find(name => !name.includes('.record.'))
  // A killed write: a temp file and a body without a record.
  await writeFile(join(bodies, `${liveName}.tmp-1-2-abc`), 'partial')
  await writeFile(join(bodies, 'orphan.json'), '{"format":1}')
  const old = new Date(Date.now() - 40 * DAY)
  for (const name of [`${liveName}.tmp-1-2-abc`, 'orphan.json']) {
    await utimes(join(bodies, name), old, old)
  }

  await sweep(dir, { maxAgeMs: 3 * DAY })
  const left = await bodyFiles(dir)
  check('the sweep removes stale temp files', !left.some(name => name.includes('.tmp-')), left.join(','))
  check('the sweep removes a body with no record', !left.includes('orphan.json'), left.join(','))
  check('the sweep keeps a slot inside its window', left.includes(liveName), left.join(','))

  // A record far beyond any window is reclaimed with its body.
  await setRecord(dir, { fetchedAt: Date.now() - 400 * DAY })
  await sweep(dir, { maxAgeMs: 3 * DAY })
  check('the sweep reclaims an expired record and its body', (await bodyFiles(dir)).length === 0)
}

// ---- 11. settings: precedence and the bounds that protect the window ----
{
  console.log('\n# settings bounds')
  const row = resolveSettings({ maxAgeDays: 14 }, { DSH_MARKET_INDEX_CACHE_DAYS: '30' })
  check('the profile row beats the environment', row.maxAgeDays === 14, `days=${row.maxAgeDays}`)
  check('a day count above the ceiling is clamped',
    resolveSettings({ maxAgeDays: 10_000 }, {}).maxAgeDays === MAX_DAYS,
    `days=${resolveSettings({ maxAgeDays: 10_000 }, {}).maxAgeDays}`)
  check('an unreadable row value falls through to the environment',
    resolveSettings({ maxAgeDays: 'abc' }, { DSH_MARKET_INDEX_CACHE_DAYS: '9' }).maxAgeDays === 9)
  check('the default is 3 days and enabled',
    resolveSettings({}, {}).maxAgeDays === 3 && resolveSettings({}, {}).enabled === true)
}

// ---- 11b. fetch timeout: default, mount, live update, restore -----------
{
  console.log('\n# fetch timeout')

  // The default is 600 seconds, applied to the market service at mount.
  const mounted = await install()
  check('default timeout is 600 seconds', resolveSettings({}, {}).fetchTimeoutSec === 600)
  check('mount writes 600s into the market config', mounted.service.config.fetchTimeoutMs === 600_000,
    `ms=${mounted.service.config.fetchTimeoutMs}`)

  // A configured value wins over the default and is converted to milliseconds.
  const custom = await install({ fetchTimeoutSec: 900, stockTimeoutMs: 15_000 })
  check('configured timeout reaches the market config', custom.service.config.fetchTimeoutMs === 900_000,
    `ms=${custom.service.config.fetchTimeoutMs}`)
  custom.ctx.dispose()
  check('dispose restores the stock timeout', custom.service.config.fetchTimeoutMs === 15_000,
    `ms=${custom.service.config.fetchTimeoutMs}`)

  // A non-default stock timeout is also restored exactly, not guessed.
  const other = await install({ fetchTimeoutSec: 300, stockTimeoutMs: 42_000 })
  check('a non-default stock timeout is applied over', other.service.config.fetchTimeoutMs === 300_000)
  other.ctx.dispose()
  check('a non-default stock timeout is restored exactly', other.service.config.fetchTimeoutMs === 42_000,
    `ms=${other.service.config.fetchTimeoutMs}`)

  // Precedence and bounds: profile row > environment > default, clamped.
  check('timeout profile row beats the environment',
    resolveSettings({ fetchTimeoutSec: 120 }, { DSH_MARKET_INDEX_CACHE_TIMEOUT_SEC: '300' }).fetchTimeoutSec === 120)
  check('a timeout above the ceiling is clamped',
    resolveSettings({ fetchTimeoutSec: 999_999 }, {}).fetchTimeoutSec === MAX_FETCH_TIMEOUT_SEC)
  check('a zero timeout falls through to the environment',
    resolveSettings({ fetchTimeoutSec: 0 }, { DSH_MARKET_INDEX_CACHE_TIMEOUT_SEC: '45' }).fetchTimeoutSec === 45)
  for (const bad of ['', null, false, 1.5, 'abc', [], '  ']) {
    check(`an unreadable timeout falls through (${JSON.stringify(bad)})`,
      resolveSettings({ fetchTimeoutSec: bad }, { DSH_MARKET_INDEX_CACHE_TIMEOUT_SEC: '77' }).fetchTimeoutSec === 77)
  }

  // A save through the settings route updates the live market config at once.
  const routeDir = await tempDir('timeout-route-', root)
  const patchPath = join(routeDir, 'cordis.patch.yml')
  await writeFile(patchPath, [
    '- id: market-index-cache',
    "  name: '@local/dsh-market-index-cache'",
    '',
  ].join('\n'), 'utf8')
  const live = makeMarket({ fetchTimeoutMs: 15_000 })
  const liveCtx = makeContext({ market: live, dir: routeDir, patchPath })
  plugin.apply(liveCtx, { enabled: true, maxAgeDays: 3, fetchTimeoutSec: 600, cacheDir: routeDir })
  const saved = await callRoute(liveCtx, CONFIG_PATH, 'POST',
    JSON.stringify({ fetchTimeoutSec: 1200 }), { 'content-type': 'application/json' })
  check('saving a timeout answers ok', saved.status === 200 && saved.json?.ok === true, JSON.stringify(saved.json))
  check('a saved timeout reaches the market config without a restart', live.service.config.fetchTimeoutMs === 1_200_000,
    `ms=${live.service.config.fetchTimeoutMs}`)
  check('the timeout is written into the profile patch', /fetchTimeoutSec: 1200/u.test(await readFile(patchPath, 'utf8')))

  const badSave = await callRoute(liveCtx, CONFIG_PATH, 'POST',
    JSON.stringify({ fetchTimeoutSec: 0 }), { 'content-type': 'application/json' })
  check('a zero timeout is refused by the route', badSave.status === 400, `status=${badSave.status}`)
  const hugeSave = await callRoute(liveCtx, CONFIG_PATH, 'POST',
    JSON.stringify({ fetchTimeoutSec: 999_999 }), { 'content-type': 'application/json' })
  check('an out-of-range timeout is refused by the route', hugeSave.status === 400, `status=${hugeSave.status}`)

  // A disabled cache still applies the timeout: it is a separate concern from
  // disk reuse, and disabling the cache must not silently shrink the timeout.
  const disabled = await install({ enabled: false, fetchTimeoutSec: 700 })
  check('a disabled cache still applies the timeout', disabled.service.config.fetchTimeoutMs === 700_000,
    `ms=${disabled.service.config.fetchTimeoutMs}`)
  disabled.ctx.dispose()
  liveCtx.dispose()
  mounted.ctx.dispose()
}

// ---- 12. the settings route: a save reaches the live wrapper ------------
{
  console.log('\n# settings route')
  const dir = await tempDir('route-', root)
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, [
    '- insert:',
    '    - id: plugin-market',
    "      name: '@deepseek-ai/dsh-plugin-market'",
    '    - id: market-index-cache',
    "      name: '@local/dsh-market-index-cache'",
    '',
  ].join('\n'), 'utf8')

  const market = makeMarket()
  const ctx = makeContext({ market, dir, patchPath })
  plugin.apply(ctx, { enabled: true, maxAgeDays: 3, cacheDir: dir })

  await market.service.fetchIndex(URL_A)
  const before = market.fetched.length
  const saved = await callRoute(ctx, CONFIG_PATH, 'POST',
    JSON.stringify({ enabled: true, maxAgeDays: 14 }), { 'content-type': 'application/json' })
  check('a save answers ok', saved.status === 200 && saved.json?.ok === true, JSON.stringify(saved.json))
  check('the patch gained the new day count', /maxAgeDays: 14/u.test(await readFile(patchPath, 'utf8')))

  // Raising the window must take effect at once: an entry aged 5 days (outside
  // 3, inside 14) is answered from disk without a refetch.
  await setRecord(dir, { fetchedAt: Date.now() - 5 * DAY })
  await market.service.fetchIndex(URL_A)
  check('a raised window applies without a restart', market.fetched.length === before,
    `fetches=${market.fetched.length}`)

  const refused = await callRoute(ctx, CONFIG_PATH, 'POST',
    JSON.stringify({ maxAgeDays: 999 }), { 'content-type': 'application/json' })
  check('an out-of-range save is refused', refused.status === 400, `status=${refused.status}`)
  ctx.dispose()
}

// ---- 12b. configEditor lock timeout falls back to a direct patch write ---
// The real host exposes configEditor, but its edit() also syncs package.json
// through an atomic write that can time out on package.json.lock. A save must
// still succeed by writing the patch row directly instead of surfacing an error.
{
  console.log('\n# configEditor lock-timeout fallback')
  const dir = await tempDir('editor-fallback-', root)
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, [
    '- id: market-index-cache',
    "  name: 'dsh-market-index-cache'",
    '  config:',
    '    enabled: true',
    '    maxAgeDays: 3',
    '    fetchTimeoutSec: 600',
    '    cacheDir: C:/cache',
    '',
  ].join('\n'), 'utf8')

  // An editor that always fails with the exact lock message seen in the UI.
  const failingEditor = {
    entries: () => [{ options: { id: 'market-index-cache' } }],
    async edit() { throw new Error('atomic-write: timed out waiting for the writer lock at package.json.lock') },
    documentPath: patchPath,
  }
  const market = makeMarket()
  const ctx = makeContext({ market, dir, patchPath, configEditor: failingEditor })
  plugin.apply(ctx, { enabled: true, maxAgeDays: 3, fetchTimeoutSec: 600, cacheDir: dir })

  const saved = await callRoute(ctx, CONFIG_PATH, 'POST',
    JSON.stringify({ fetchTimeoutSec: 900 }), { 'content-type': 'application/json' })
  check('a lock timeout does not fail the save', saved.status === 200 && saved.json?.ok === true, JSON.stringify(saved.json))
  check('the fallback reports via patch', saved.json?.via === 'patch', `via=${saved.json?.via}`)
  check('the new timeout is written into the patch row', /fetchTimeoutSec: 900/u.test(await readFile(patchPath, 'utf8')))
  check('the lock failure is logged, not hidden', ctx.warnings.some(w => w.includes('configEditor.edit failed')))
  ctx.dispose()

  // When the editor works, it is still preferred and reported as 'editor'.
  const workingEditor = {
    entries: () => [{ options: { id: 'market-index-cache' } }],
    async edit() {},
    documentPath: patchPath,
  }
  const ctx2 = makeContext({ market: makeMarket(), dir, patchPath, configEditor: workingEditor })
  plugin.apply(ctx2, { enabled: true, maxAgeDays: 3, fetchTimeoutSec: 600, cacheDir: dir })
  const saved2 = await callRoute(ctx2, CONFIG_PATH, 'POST',
    JSON.stringify({ fetchTimeoutSec: 700 }), { 'content-type': 'application/json' })
  check('a working editor is still preferred', saved2.json?.via === 'editor', `via=${saved2.json?.via}`)
  ctx2.dispose()
}

// ---- 13. a flow-style config row must never be rewritten ----------------
// Writing a second `config:` key into that row would produce duplicate keys —
// YAML that parses to the last one and fails the next boot. Refusing is the
// only safe answer.
{
  console.log('\n# flow-style config row')
  const dir = await tempDir('flow-', root)
  const patchPath = join(dir, 'cordis.patch.yml')
  const original = [
    '- insert:',
    '    - id: market-index-cache',
    "      name: '@local/dsh-market-index-cache'",
    '      config: { enabled: true, maxAgeDays: 3 }',
    '',
  ].join('\n')
  await writeFile(patchPath, original, 'utf8')

  const market = makeMarket()
  const ctx = makeContext({ market, dir, patchPath })
  plugin.apply(ctx, { enabled: true, maxAgeDays: 3, cacheDir: dir })
  const { status, json } = await callRoute(ctx, CONFIG_PATH, 'POST',
    JSON.stringify({ enabled: true, maxAgeDays: 9 }), { 'content-type': 'application/json' })
  check('a flow-style row is refused with a reason',
    status === 500 && String(json?.reason).includes('flow-style'), JSON.stringify(json))
  check('the flow-style row is left byte-identical',
    (await readFile(patchPath, 'utf8')) === original)
  ctx.dispose()
}

// ---- 14. a day count that cannot be read is skipped, never read as 0 ------
// `Number('')`, `Number(null)`, `Number(false)` and `Number([])` are all 0, so a
// loose coercion turns a blank field into "always fetch" — and, because it looks
// readable, it wins over the environment variable behind it.
{
  console.log('\n# unreadable day counts')
  const env = { DSH_MARKET_INDEX_CACHE_DAYS: '30' }
  for (const value of ['', null, false, 1.5, 'abc', [], '  ']) {
    const resolved = resolveSettings({ maxAgeDays: value }, env).maxAgeDays
    check(`${JSON.stringify(value)} falls through to the environment`, resolved === 30, `days=${resolved}`)
  }
  check("an explicit '0' is still honoured", resolveSettings({ maxAgeDays: '0' }, env).maxAgeDays === 0)
}

// ---- 15. a partial save must not flip the switch it did not mention ------
{
  console.log('\n# settings route: partial bodies')
  const dir = await tempDir('partial-', root)
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, [
    '- id: market-index-cache',
    "  name: '@local/dsh-market-index-cache'",
    '  config:',
    '    enabled: false',
    '    maxAgeDays: 3',
    '',
  ].join('\n'), 'utf8')

  const market = makeMarket()
  const ctx = makeContext({ market, dir, patchPath })
  plugin.apply(ctx, { enabled: false, maxAgeDays: 3, cacheDir: dir })

  const get = await callRoute(ctx, CONFIG_PATH, 'GET')
  check('GET advertises the ceiling', get.json?.maxDays === MAX_DAYS, JSON.stringify(get.json))

  const partial = await callRoute(ctx, CONFIG_PATH, 'POST',
    JSON.stringify({ maxAgeDays: 8 }), { 'content-type': 'application/json' })
  check('saving only the day count leaves the cache disabled', partial.json?.enabled === false, JSON.stringify(partial.json))
  check('the day count itself still takes effect', partial.json?.maxAgeDays === 8, JSON.stringify(partial.json))

  for (const bad of ['', null, 'abc', 1.5]) {
    const answer = await callRoute(ctx, CONFIG_PATH, 'POST',
      JSON.stringify({ maxAgeDays: bad }), { 'content-type': 'application/json' })
    check(`a blank or fractional day count is refused (${JSON.stringify(bad)})`, answer.status === 400, `status=${answer.status}`)
  }
  const array = await callRoute(ctx, CONFIG_PATH, 'POST', JSON.stringify([1]), { 'content-type': 'application/json' })
  check('a non-object body is refused', array.status === 400, `status=${array.status}`)
  ctx.dispose()
}

// ---- 16. the line rewrite follows the row's own indentation ---------------
// A row under `- insert:` is indented four columns. Writing fixed four-space
// keys there puts them beside the row instead of inside `config:`, which parses
// to a different document than the one intended.
{
  console.log('\n# profile patch indentation')
  const values = { enabled: true, maxAgeDays: 5, fetchTimeoutSec: 600, cacheDir: 'C:/cache' }

  const top = replaceConfigLines(['- id: market-index-cache', '  name: x', ''].join('\n'), values)
  check('a top-level row gets config at 2 and keys at 4',
    top.includes('\n  config:\n    enabled: true\n    maxAgeDays: 5\n    fetchTimeoutSec: 600\n'), JSON.stringify(top))

  const nested = replaceConfigLines(['- insert:', '    - id: market-index-cache', '      name: x', ''].join('\n'), values)
  check('a row under insert: gets config at 6 and keys at 8',
    nested.includes('\n      config:\n        enabled: true\n        maxAgeDays: 5\n        fetchTimeoutSec: 600\n'), JSON.stringify(nested))

  const existing = replaceConfigLines([
    '- insert:',
    '    - id: market-index-cache',
    '      config:',
    '        enabled: false',
    '        maxAgeDays: 1',
    '        keep: me',
    '',
  ].join('\n'), values)
  check('an existing nested block keeps its depth and its other keys',
    existing.includes('        enabled: true') && existing.includes('        keep: me'), JSON.stringify(existing))

  let refused = ''
  try {
    replaceConfigLines(['- id: market-index-cache', '  config: { enabled: true }', ''].join('\n'), values)
  } catch (error) {
    refused = error.message
  }
  check('a flow-style row is refused', refused.includes('flow-style'), refused)
}

// ---- 17. an unusable window can never mean "no expiry" -------------------
{
  console.log('\n# store without a window')
  const dir = await tempDir('nowin-', root)
  const fetchedAt = Date.now()
  const now = () => fetchedAt
  await writeSlot(dir, URL_A, Buffer.from(JSON.stringify(testIndex())), now)
  check('an unspecified window does not serve a just-written entry', await readSlot(dir, URL_A, { now }) === null)
  check('a zero window does not serve a just-written entry', await readSlot(dir, URL_A, { maxAgeMs: 0, now }) === null)

  const same = await readSlot(dir, URL_A, { maxAgeMs: 3 * DAY })
  check('a real window serves the same entry', same?.index?.format === 1)
}

await rm(root, { recursive: true, force: true })
finish()
