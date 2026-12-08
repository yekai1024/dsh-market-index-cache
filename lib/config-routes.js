/**
 * GET/POST the cache settings, and persist a save into the profile patch.
 *
 * The route lives under `/api/<name>`, the convention dsh-auto-memory uses and
 * the only shape proven reachable from the client page: a route at the bare
 * `/<name>` with a relative client-side fetch resolves against the page's URL
 * directory, misses the route, and leaves the form's initial GET failing.
 *
 * Security is not invented here: every request asks the composition's
 * `connection` service first (`requestRejection`), whose Host/Origin fence and
 * browser authentication gate the route exactly as they gate the host's own.
 */

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { MAX_DAYS, MAX_FETCH_TIMEOUT_SEC, readInteger } from './settings.js'
import { ROW_ID, replaceConfigLines } from './profile-patch.js'
import { applyLiveTimeout } from './patch.js'

export const CONFIG_PATH = '/api/market-index-cache/config'

/** The body is three scalars; anything larger is not a settings save. */
const MAX_BODY_BYTES = 8 * 1024

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/**
 * Read the request body, refusing rather than buffering past the cap.
 *
 * `tooLarge` is kept distinct from a read failure: a broken stream reported as
 * "body too large" would send the user looking for a payload problem that does
 * not exist.
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return { tooLarge: true }
    chunks.push(Buffer.from(chunk))
  }
  return { text: Buffer.concat(chunks).toString('utf8') }
}

function rejected(ctx, req, res) {
  const connection = Reflect.get(ctx, 'connection')
  const rejection = typeof connection?.requestRejection === 'function'
    ? connection.requestRejection(req)
    : undefined
  if (rejection === undefined) return false
  res.statusCode = rejection
  res.setHeader('x-content-type-options', 'nosniff')
  res.end()
  return true
}

/**
 * Write the settings into the profile patch.
 *
 * `configEditor.edit()` is the sanctioned path, tried first; when this row is
 * not exposed as profile-owned, the profile patch file is the same document a
 * settings edit would write, so the line rewrite keeps one source of truth.
 * The write is atomic (temp then rename) so a crash cannot truncate the profile,
 * and the temp name is unique so two concurrent saves cannot overwrite each
 * other's half-written file.
 */
async function writeConfigToProfile(ctx, values) {
  const editor = Reflect.get(ctx, 'configEditor')
  const all = typeof editor?.entries === 'function' ? editor.entries() : []
  const entry = all.find(candidate => candidate.options.id === ROW_ID)

  // `configEditor.edit()` also syncs the row into package.json through an
  // atomic write that locks `package.json.lock`. On this profile that lock is
  // held for longer than the editor's wait, so the sanctioned path fails with
  // "timed out waiting for the writer lock". Try it first, but fall back to a
  // direct line rewrite of the patch file — the same document, without the
  // package.json sync — instead of surfacing a spurious save failure.
  if (entry !== undefined && typeof editor?.edit === 'function') {
    try {
      await editor.edit(entry, current => ({ ...current, ...values }))
      return 'editor'
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`market-index-cache: configEditor.edit failed (${reason}); falling back to a direct patch write`)
    }
  }

  const profile = ctx.profileContext ?? (typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined)
  const patchPath = typeof editor?.documentPath === 'string'
    ? editor.documentPath
    : Reflect.get(profile ?? {}, 'patchPath')
  if (typeof patchPath !== 'string' || patchPath === '') throw new Error('profile patch path unavailable')

  const raw = await readFile(patchPath, 'utf8')
  // A BOM would be re-emitted at the head of every rewritten row if left in.
  const before = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
  const next = replaceConfigLines(before, values)
  if (next === null) throw new Error(`profile patch has no ${ROW_ID} row`)

  const temp = `${patchPath}.${String(process.pid)}-${Date.now().toString(36)}.tmp`
  await writeFile(temp, next, 'utf8')
  try {
    await rename(temp, patchPath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  return 'patch'
}

/**
 * Register the route.
 *
 * `read` returns the runtime in effect, so the form always sees the settings the
 * wrapper is actually using — including after an adoption by a second mount.
 * `error` (when the cache directory could not be resolved) is reported rather
 * than hidden: without it the form's GET would fail and the fields would stay
 * disabled with no explanation.
 */
export function registerConfigRoutes(ctx, read, context = {}) {
  const webServer = ctx.webServer
  if (webServer === undefined || typeof webServer.register !== 'function') {
    // A host without a web server (tests, headless) has no page to serve the
    // form on; the profile-patch writer still works from outside if ever needed.
    ctx.logger?.warn?.('market-index-cache: webServer unavailable; config routes not registered')
    return
  }
  if (typeof Reflect.get(ctx, 'connection')?.requestRejection !== 'function') {
    // Not fatal — the route stays usable in a host that has no connection
    // service at all — but an unguarded settings writer deserves a loud note.
    ctx.logger?.warn?.('market-index-cache: connection service unavailable; the config route is unguarded')
  }

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: CONFIG_PATH,
    handler: async (req, res) => {
      if (rejected(ctx, req, res)) return

      if (req.method === 'GET') {
        const runtime = read()
        sendJson(res, 200, {
          enabled: runtime.enabled,
          maxAgeDays: runtime.maxAgeDays,
          maxDays: MAX_DAYS,
          fetchTimeoutSec: runtime.fetchTimeoutSec,
          maxFetchTimeoutSec: MAX_FETCH_TIMEOUT_SEC,
          cacheDir: runtime.cacheDir,
          ...(context.error === undefined ? {} : { error: context.error }),
        })
        return
      }

      if (req.method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'GET, POST')
        res.end()
        return
      }

      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type' })
        return
      }

      let body
      try {
        body = await readBody(req)
      } catch (error) {
        sendJson(res, 400, { code: 'bad-request', reason: String(error?.message ?? error) })
        return
      }
      if (body.tooLarge === true) {
        sendJson(res, 413, { code: 'body-too-large', reason: `body must not exceed ${String(MAX_BODY_BYTES)} bytes` })
        return
      }

      let parsed
      try {
        parsed = JSON.parse(body.text)
      } catch {
        sendJson(res, 400, { code: 'bad-request' })
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { code: 'bad-request', reason: 'body must be a JSON object' })
        return
      }

      // Each field is optional and falls back to the live value. Reading an
      // absent `enabled` as "true" would quietly switch a cache the user had
      // turned off back on, every time they edited the day count.
      const runtime = read()
      const enabled = parsed.enabled === undefined ? runtime.enabled : parsed.enabled
      if (typeof enabled !== 'boolean') {
        sendJson(res, 400, { code: 'bad-enabled', reason: 'enabled must be a boolean' })
        return
      }
      // The same reader the plugin uses at boot, so a value accepted here can
      // never resolve differently after a restart. A blank field is refused
      // rather than read as 0 — "always fetch" must be asked for explicitly —
      // and a value past the ceiling is reported instead of silently clamped,
      // because the form would then show a number the user did not type.
      const submitted = parsed.maxAgeDays === undefined ? null : readInteger(parsed.maxAgeDays)
      if (parsed.maxAgeDays !== undefined && (submitted === null || submitted > MAX_DAYS)) {
        sendJson(res, 400, { code: 'bad-days', reason: `maxAgeDays must be an integer from 0 to ${String(MAX_DAYS)}` })
        return
      }
      const days = submitted ?? runtime.maxAgeDays

      // Same strict reader as the day count: a blank or fractional timeout is
      // refused, and the ceiling is reported rather than silently clamped.
      const timeout = parsed.fetchTimeoutSec === undefined ? null : readInteger(parsed.fetchTimeoutSec)
      if (parsed.fetchTimeoutSec !== undefined && (timeout === null || timeout < 1 || timeout > MAX_FETCH_TIMEOUT_SEC)) {
        sendJson(res, 400, { code: 'bad-timeout', reason: `fetchTimeoutSec must be an integer from 1 to ${String(MAX_FETCH_TIMEOUT_SEC)}` })
        return
      }
      const fetchTimeoutSec = timeout ?? runtime.fetchTimeoutSec

      const next = { enabled, maxAgeDays: days, fetchTimeoutSec, cacheDir: runtime.cacheDir }
      try {
        const via = await writeConfigToProfile(ctx, next)
        // Live: the wrapper reads the runtime on every fetch, so the next one
        // uses the new value without a remount. A disabled cache keeps the
        // patch intact, and a re-enable picks the saved copy back up.
        runtime.enabled = next.enabled
        runtime.maxAgeDays = next.maxAgeDays
        runtime.fetchTimeoutSec = next.fetchTimeoutSec
        applyLiveTimeout(ctx, runtime)
        sendJson(res, 200, {
          ok: true,
          via,
          enabled: runtime.enabled,
          maxAgeDays: runtime.maxAgeDays,
          maxDays: MAX_DAYS,
          fetchTimeoutSec: runtime.fetchTimeoutSec,
          maxFetchTimeoutSec: MAX_FETCH_TIMEOUT_SEC,
          cacheDir: runtime.cacheDir,
        })
      } catch (error) {
        sendJson(res, 500, { code: 'save-failed', reason: String(error?.message ?? error) })
      }
    },
  }), 'market-index-cache: GET/POST ' + CONFIG_PATH)
}
