/**
 * Rewrite this plugin's row inside the profile patch, by line.
 *
 * The same line-oriented edit open-in-zed uses: comments, key order and the
 * quoting of every other row stay byte-identical, and the edit never leaves
 * this row. It is a fallback, not the preferred path — `configEditor.edit()`
 * is tried first — and it is deliberately narrow: a row it cannot rewrite
 * safely is reported instead of being rewritten into invalid YAML.
 *
 * Indentation is read off the document, never assumed. A profile patch has two
 * shapes in the wild — a top-level array of `- id:` rows, and rows nested under
 * `- insert:` — and the second one is indented four columns. Writing fixed
 * four-space bodies there would place the keys as siblings of the row instead
 * of children of `config:`, producing a structurally wrong file that the next
 * boot cannot read.
 */

export const ROW_ID = 'market-index-cache'

const KEYS = ['enabled', 'maxAgeDays', 'fetchTimeoutSec', 'cacheDir']
const ROW_START = new RegExp(`^\\s*-\\s*id:\\s*['"]?${ROW_ID}['"]?\\s*$`, 'u')
const CONFIG_BLOCK = /^\s*config:\s*$/u
const CONFIG_INLINE = /^\s*config:\s*\S/u

function leadingSpaces(line) {
  const match = /^ */u.exec(line)
  return match === null ? 0 : match[0].length
}

/** The known key on this line, if it sits exactly at `indent`. */
function keyAt(line, indent) {
  return KEYS.find(key => line.startsWith(`${key}:`, indent))
}

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function bodyLines(values, indent) {
  const pad = ' '.repeat(indent)
  return [
    `${pad}enabled: ${values.enabled ? 'true' : 'false'}`,
    `${pad}maxAgeDays: ${String(values.maxAgeDays)}`,
    `${pad}fetchTimeoutSec: ${String(values.fetchTimeoutSec)}`,
    `${pad}cacheDir: ${quote(values.cacheDir)}`,
  ]
}

/**
 * @returns the rewritten document, or null when this row is absent.
 * @throws when the row exists but its `config` is a flow mapping (`config: {…}`),
 *   which this line-oriented writer cannot edit without producing a duplicate key.
 */
export function replaceConfigLines(text, values) {
  const lines = text.split('\n')

  let rowStart = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (ROW_START.test(lines[i])) { rowStart = i; break }
  }
  if (rowStart < 0) return null

  // The row ends at the next list item or any line starting at column 0.
  let rowEnd = lines.length
  for (let i = rowStart + 1; i < lines.length; i += 1) {
    if (/^\s*-\s+\S/u.test(lines[i]) || /^\S/u.test(lines[i])) { rowEnd = i; break }
  }
  // Trailing blank lines separate rows; they are not part of this one. Backing
  // off keeps an appended block hugging the row rather than landing after them.
  while (rowEnd > rowStart + 1 && lines[rowEnd - 1].trim() === '') rowEnd -= 1

  let configAt = -1
  for (let i = rowStart; i < rowEnd; i += 1) {
    if (CONFIG_INLINE.test(lines[i])) throw new Error(`row ${ROW_ID} uses a flow-style config; edit it by hand`)
    if (CONFIG_BLOCK.test(lines[i])) { configAt = i; break }
  }

  // No `config:` yet: it belongs at the row's key column — two columns in from
  // `- ` — with its keys two columns further in, whatever indentation the
  // profile uses. A row nested under `- insert:` is indented four columns.
  if (configAt < 0) {
    const configIndent = leadingSpaces(lines[rowStart]) + 2
    lines.splice(rowEnd, 0,
      `${' '.repeat(configIndent)}config:`,
      ...bodyLines(values, configIndent + 2))
    return lines.join('\n')
  }

  const configIndent = leadingSpaces(lines[configAt])
  const bodyIndent = configIndent + 2

  // The block ends at the first non-blank line back at or above `config:`.
  let configEnd = rowEnd
  for (let i = configAt + 1; i < rowEnd; i += 1) {
    if (lines[i].trim() === '') continue
    if (leadingSpaces(lines[i]) <= configIndent) { configEnd = i; break }
  }

  // Replace the known keys in place, keep every other key and comment.
  const body = bodyLines(values, bodyIndent)
  const seen = new Set()
  const out = lines.slice(0, configAt + 1)
  for (let i = configAt + 1; i < configEnd; i += 1) {
    const key = keyAt(lines[i], bodyIndent)
    if (key === undefined) {
      out.push(lines[i])
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    out.push(body[KEYS.indexOf(key)])
  }
  for (const [index, key] of KEYS.entries()) {
    if (!seen.has(key)) out.push(body[index])
  }
  out.push(...lines.slice(configEnd))
  return out.join('\n')
}
