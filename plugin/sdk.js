import { createHash } from 'node:crypto'
import { knownHeaders } from './headers.js'

const END = '\n```'
const FENCE = '\n```ts\n'
const BINDING = /^tools(?:\.([a-zA-Z_$][\w$]*)|\[("(?:[^"\\\n]|\\.)*")\]): \(args: /

/** FNV-1a over JS UTF-16 code units. No dependence on registration order or process state.
 * @param {string} name
 * @param {number} count
 */
export function bucketOf(name, count) {
  let hash = 0x811c9dc5
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193)
  return (hash >>> 0) % count
}

/** Read the actual TS property name, never a name found in prose.
 * @param {string} block
 * @returns {string | undefined}
 */
function bindingName(block) {
  const fence = block.indexOf(FENCE)
  if (fence < 0) return
  const body = block.slice(fence + FENCE.length)
  if (body.includes(END) || !body.includes(') => Promise<') || !body.endsWith('>')) return
  const match = BINDING.exec(body)
  if (!match) return
  let name = match[1]
  if (name === undefined) {
    try { name = JSON.parse(match[2]) } catch { return }
    if (JSON.stringify(name) !== match[2] || /^[a-zA-Z_$][\w$]*$/.test(name)) return
  }
  const [heading, blank, description, extra] = block.slice(0, fence).split('\n')
  if (blank !== undefined && (blank !== '' || !description || extra !== undefined)) return
  const label = name.replace(/\s+/g, ' ').trim().replaceAll('`', '\\`')
  if (heading !== 'Available `run_code` tool `' + label + '`:') return
  return name
}

/**
 * Use the already projected SDK. The renderer collapses all prose to one
 * line, escapes string literals and ends each TS fence on a line of its own.
 * Reject the entire split on an unknown preamble, boundary, name or order.
 * @param {string} text
 */
export function parseSdk(text) {
  if (!text.endsWith(END)) return
  const [prefix, ...blocks] = text.slice(0, -END.length).split(END + '\n\n')
  const header = prefix + END
  if (!knownHeaders.has(createHash('sha256').update(header).digest('hex'))) return
  const bindings = []
  let last
  for (const block of blocks) {
    const name = bindingName(block)
    if (name === undefined || (last !== undefined && name <= last)) return
    bindings.push({ name, text: block + END })
    last = name
  }
  return { header, bindings }
}
