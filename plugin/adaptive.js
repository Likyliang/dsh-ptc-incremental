import { bucketOf, parseSdk } from './sdk.js'

/** @import { AssembleContext, AssembledSection } from '@deepseek-ai/dsh-system-prompt' */
/** @typedef {{name:string, text:string, order:number}} Committed */
/** @typedef {NonNullable<ReturnType<typeof parseSdk>>} Parsed */

/**
 * Only admitted sections are authoritative. Reading the host projection also
 * handles forks, replays and uncommitted or failed steps with no local cache.
 * Unknown layouts and rebuilds use the current full SDK.
 * @param {AssembleContext['session']} session
 * @returns {Committed[] | undefined}
 */
export function admitted(session) {
  if (!session) return
  const state = session.readonlyView().getState('systemSections')
  if (!state?.meta.registered || state.meta.error || state.meta.stateVersion !== 4) return
  const value = /** @type {{sections?: Committed[], complete?:boolean, needsRebuild?:boolean} | undefined} */ (state.value)
  if (value?.needsRebuild !== false || value.complete !== false || !Array.isArray(value.sections)) return
  if (!value.sections.every(s => s && typeof s.name === 'string' && typeof s.text === 'string' && Number.isFinite(s.order))) return
  return value.sections
}

/** @param {Parsed} parsed @param {number} count */
function partition(parsed, count) {
  /** @type {Parsed['bindings'][]} */
  const lists = Array.from({ length: count }, () => [])
  for (const b of parsed.bindings) lists[bucketOf(b.name, count)].push(b)
  return lists
}

/** @param {Parsed['bindings']} before @param {Parsed['bindings']} after */
function withdrawals(before, after) {
  const live = new Set(after.map(b => b.name))
  const gone = before.filter(b => !live.has(b.name)).map(b => b.name)
  return gone.length ? ' Unavailable tools: ' + JSON.stringify(gone) + '.' : ''
}

/**
 * Keep the original section so admission skips it. Supply every current
 * difference, not just the changes from the previous turn. A retry may
 * rebuild from this capture after compaction, without replacement notices.
 * @param {AssembledSection} sdk
 * @param {Committed[]} previous
 * @param {string[]} ids
 * @returns {{baseline: string, updates: AssembledSection[]} | undefined}
 */
export function overlay(sdk, previous, ids) {
  const original = previous.find(s => s.name === sdk.name)
  if (!original || original.order !== sdk.order) return
  const old = new Map(previous.filter(s => s.name.startsWith('tools:sdk:inc:g')).map(s => [s.name, s.text]))
  if (!old.size && original.text === sdk.text) return
  const base = parseSdk(original.text)
  const next = parseSdk(sdk.text)
  if (!base || !next || base.header !== next.header) return
  if ([...old.keys()].some(name => !ids.includes(name))) return

  const initial = partition(base, ids.length)
  const current = partition(next, ids.length)
  /** @type {AssembledSection[]} */
  const updates = []
  for (const [i, name] of ids.entries()) {
    const prior = old.get(name)
    const a = initial[i], b = current[i]
    const same = a.length === b.length && a.every((item, j) => item.text === b[j].text)
    if (same && !prior) continue
    const label = `[run_code group ${name.slice(-2)}/${ids.length}]`
    let removed = ''
    if (prior) {
      if (!prior.startsWith(label + ' ')) return
      const index = prior.indexOf('\n\nAvailable `run_code` tool ')
      const parsed = parseSdk(base.header + (index < 0 ? '' : prior.slice(index)))
      if (!parsed) return
      removed = withdrawals(parsed.bindings, b)
    }
    const list = b.map(item => '\n\n' + item.text).join('')
    const section = { name, order: sdk.order, interpolate: false }
    if (same) {
      // Explicitly name withdrawn additions. The baseline had no labels, so
      // the model cannot infer bucket membership from a group number.
      updates.push({ ...section, retire: true,
        text: label + ' Cancel every update to this group. ' + (list ? 'Restore its original tools below.' : 'This group is empty.') +
          ' Other groups stay unchanged.' + removed + list })
    } else {
      updates.push({ ...section,
        text: label + ' This update replaces all earlier updates to this group. Use the following declarations over the original SDK. All other tools stay unchanged.' + withdrawals(a, b) + list,
        replacement: removed.trim() })
    }
  }
  return { baseline: original.text, updates }
}
