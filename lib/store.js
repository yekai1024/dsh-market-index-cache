/**
 * Disk store for fetched market indexes: one slot per index URL.
 *
 * A slot is a pair of files under `bodies/` — the index body and a record
 * naming its source, age and digest. Everything the store cannot vouch for is a
 * miss: the caller then fetches normally, which is always correct. This layer
 * can only save a download; it never changes a result.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const BODY_DIR = 'bodies'

export const DAY_MS = 24 * 60 * 60 * 1000
/** A record dated further ahead than this is not trusted; clock skew is not a licence to serve forever. */
const SKEW_MS = 5 * 60 * 1000
/** Leftover temp files and orphaned bodies older than this are swept on start. */
const ORPHAN_AGE_MS = DAY_MS
/** Even an unusable record is kept this long, so a re-enable or a longer window can still find it. */
const MIN_RETENTION_MS = 30 * DAY_MS
const RECORD_SUFFIX = '.record.json'
const BODY_SUFFIX = '.json'

/** One slot per index URL; the URL itself never becomes a file name. */
function slotKey(url) {
  return createHash('sha256').update(url).digest('hex')
}

function slotPaths(dir, url) {
  const key = slotKey(url)
  return {
    body: join(dir, BODY_DIR, `${key}${BODY_SUFFIX}`),
    record: join(dir, BODY_DIR, `${key}${RECORD_SUFFIX}`),
  }
}

function digestOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * A usable cached index for `url`, or null.
 *
 * Null covers every "not usable" case without distinguishing them: missing,
 * unreadable, written for another URL, dated in the future, a body that no
 * longer matches its record, or older than the window.
 */
export async function readSlot(dir, url, { maxAgeMs, now = Date.now } = {}) {
  // An unusable window must never read as "no expiry": the only safe reading is
  // zero, which falls through to the network and costs one download.
  const windowMs = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : 0
  const paths = slotPaths(dir, url)
  let record
  try {
    record = JSON.parse(await readFile(paths.record, 'utf8'))
  } catch {
    return null
  }
  if (record === null || typeof record !== 'object') return null
  // A record that does not name this source is not this source's entry, whatever
  // it is called, and one without a readable age cannot prove itself fresh.
  if (record.url !== url) return null
  if (typeof record.fetchedAt !== 'number' || !Number.isFinite(record.fetchedAt)) return null
  const at = now()
  if (record.fetchedAt > at + SKEW_MS) return null
  if (at - record.fetchedAt > windowMs) return null
  let bytes
  try {
    bytes = await readFile(paths.body)
  } catch {
    return null
  }
  // The record's own digest: a truncated or replaced body is a miss, not a crash.
  if (typeof record.sha256 !== 'string' || record.sha256 !== digestOf(bytes)) return null
  try {
    return { index: JSON.parse(bytes.toString('utf8')), fetchedAt: record.fetchedAt }
  } catch {
    return null
  }
}

/**
 * Persist an index atomically: write both temp files, then rename both.
 *
 * The record is renamed last, so a crash between the two renames leaves an
 * unreferenced body — swept later by `sweep`, never mistaken for a usable entry.
 */
export async function writeSlot(dir, url, bytes, now = Date.now) {
  const paths = slotPaths(dir, url)
  await mkdir(join(dir, BODY_DIR), { recursive: true, mode: 0o700 })
  const stamp = `${process.pid}-${now()}-${Math.random().toString(36).slice(2, 8)}`
  const tempBody = `${paths.body}.tmp-${stamp}`
  const tempRecord = `${paths.record}.tmp-${stamp}`
  try {
    await writeFile(tempBody, bytes, { mode: 0o600 })
    await writeFile(tempRecord, `${JSON.stringify({ url, fetchedAt: now(), bytes: bytes.length, sha256: digestOf(bytes) })}\n`, { mode: 0o600 })
    await rename(tempBody, paths.body)
    await rename(tempRecord, paths.record)
  } catch (error) {
    await rm(tempBody, { force: true }).catch(() => {})
    await rm(tempRecord, { force: true }).catch(() => {})
    throw error
  }
}

async function remove(...paths) {
  for (const path of paths) await rm(path, { force: true }).catch(() => {})
}

/**
 * Drop what will never be served again, on start.
 *
 * Three kinds of garbage, three rules, each conservative enough that a live
 * slot cannot be caught: a temp file is a killed write (1 day), a record older
 * than the retention period can no longer be inside any window (retention is
 * at least twice the window), and a body without a record is the trailing half
 * of a crash between two renames (1 day).
 *
 * Nothing here deletes a slot whose record still proves itself usable.
 */
export async function sweep(dir, { maxAgeMs, now = Date.now } = {}) {
  // Sweeping is destructive, so an unusable window stops it rather than being
  // guessed at: without a window there is no defensible retention period, and
  // deleting less than possible is the only safe error to make here.
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return
  const bodyDir = join(dir, BODY_DIR)
  let names
  try {
    names = await readdir(bodyDir)
  } catch {
    return
  }
  const retentionMs = Math.max(MIN_RETENTION_MS, maxAgeMs * 2)
  const kept = new Set()

  for (const name of names) {
    const full = join(bodyDir, name)
    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    if (name.includes('.tmp-')) {
      if (now() - info.mtimeMs > ORPHAN_AGE_MS) await remove(full)
      continue
    }
    if (!name.endsWith(RECORD_SUFFIX)) continue

    const key = name.slice(0, -RECORD_SUFFIX.length)
    let record = null
    try {
      record = JSON.parse(await readFile(full, 'utf8'))
    } catch {
      record = null
    }
    const stamped = record !== null && typeof record?.fetchedAt === 'number' && Number.isFinite(record.fetchedAt)
    const age = stamped ? now() - record.fetchedAt : now() - info.mtimeMs
    if (age > (stamped ? retentionMs : ORPHAN_AGE_MS)) {
      await remove(full, join(bodyDir, `${key}${BODY_SUFFIX}`))
      continue
    }
    kept.add(key)
  }

  // Bodies with no record at all: the half-written side of an interrupted slot.
  for (const name of names) {
    if (name.includes('.tmp-') || name.endsWith(RECORD_SUFFIX) || !name.endsWith(BODY_SUFFIX)) continue
    if (kept.has(name.slice(0, -BODY_SUFFIX.length))) continue
    const full = join(bodyDir, name)
    try {
      const info = await stat(full)
      if (now() - info.mtimeMs > ORPHAN_AGE_MS) await remove(full)
    } catch {
      // Another process cleaning the same file is not a failure.
    }
  }
}
