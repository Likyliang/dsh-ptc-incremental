import { bucketOf, parseSdk } from './sdk.js'

/** @import { Context } from '@deepseek-ai/cordis' */
/** @import { AssembledSection } from '@deepseek-ai/dsh-system-prompt' */

export const name = 'dsh-ptc-incremental'
export const inject = ['systemPrompt']

const SDK = 'tools:sdk'
const ONLY = 'tools:ptc-only'
const PREFIX = 'tools:sdk:inc:'
const BASE = PREFIX + 'base'
const GROUPS = Array.from({ length: 32 }, (_, i) => PREFIX + 'g' + String(i).padStart(2, '0'))
const OWNED = new Set([BASE, ...GROUPS])
const RULE = 'Use only the latest list for each labeled run_code group. A new list replaces every earlier list for that group. Unchanged groups stay in effect.'

/** @param {string} id */
function label(id) {
  return id === BASE ? '[run_code SDK guide]' : `[run_code group ${id.slice(-2)}]`
}

/** @param {string} id */
function retirement(id) {
  return id === BASE
    ? `Disregard the previous ${label(id)}.`
    : `${label(id)} is now empty. Disregard all earlier lists for this group.`
}

/**
 * Emit the current set, including all withdrawals. The host compares this
 * snapshot with *committed* per-session state at admission, even after replay.
 * @param {AssembledSection} sdk
 * @param {NonNullable<ReturnType<typeof parseSdk>>} parsed
 * @param {number} count
 */
function grouped(sdk, { header, bindings }, count) {
  /** @type {string[][]} */
  const lists = Array.from({ length: count }, () => [])
  for (const binding of bindings) lists[bucketOf(binding.name, count)].push(binding.text)
  const current = new Map([[BASE, `${label(BASE)}\n${RULE}\n\n${header}`]])
  for (const [index, list] of lists.entries()) {
    if (!list.length) continue
    const id = GROUPS[index]
    current.set(id, `${label(id)}\n\n${list.join('\n\n')}`)
  }
  return [...current].map(([name, text]) => ({
    name, text, order: sdk.order, interpolate: false,
    replacement: name === BASE
      ? 'Replace the previous SDK guide only. Existing group lists remain active unless updated.'
      : `This list replaces all earlier ${label(name)} lists. Omitted bindings in that group are withdrawn.`,
  }))
}

/**
 * The ordered names and explicit retirement messages are also registered
 * with SystemPrompt so hot-unloading this listener retires admitted groups.
 * @param {Context} ctx
 * @param {{ groups?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const count = config.groups ?? 16
  if (![0, 8, 16, 32].includes(count)) throw new RangeError('groups must be 0, 8, 16 or 32')
  const order = ctx.systemPrompt.getSectionOrder('TOOLS_SDK')
  const onlyOrder = ctx.systemPrompt.getSectionOrder('PTC_ONLY')
  for (const id of OWNED) {
    ctx.systemPrompt.section({ name: id, order, text: '', interpolate: false, retirement: retirement(id) })
  }

  ctx.on('system-prompt/assemble', async (input, context, next) => {
    const hadSdk = input.sections.some(s => s.name === SDK)
    const hadOnly = input.sections.some(s => s.name === ONLY)
    const view = await next()
    // A narrower scope might already have transformed this exact SDK.
    if (view.sections.some(s => s.complete || (s.name === BASE && !s.retire && s.text))) return view
    const sections = view.sections.filter(s => !OWNED.has(s.name))
    const sdk = sections.find(s => s.name === SDK)
    const only = sections.find(s => s.name === ONLY)
    // Only use the step as evidence of a PTC exit, never to infer bindings.
    const outsidePtc = context.toolStep && !context.toolStep.declarations.some(entry => {
      if (entry.name === 'run_code') return true
      for (let tool = entry.origin; tool; tool = tool.origin) if (tool.name === 'run_code') return true
      return false
    })
    // Middleware omission means "leave the committed contribution alone".
    if (!sdk && (hadSdk || (!outsidePtc && !only?.retire))) {
      return { ...view, sections }
    }
    const parsed = count && sdk && sdk.interpolate === false && !sdk.retire && sdk.replacement === undefined
      ? parseSdk(sdk.text) : undefined
    /** @type {AssembledSection[]} */
    const active = []
    if (sdk && parsed) {
      // Replace an already admitted monolith once when upgrading a session.
      sections.splice(sections.indexOf(sdk), 1, {
        name: SDK, order: sdk.order, interpolate: false, retire: true,
        text: 'Discard the earlier ungrouped run_code SDK. The labeled guide and group lists replace it.',
      })
      active.push(...grouped(sdk, parsed, count))
    } else if (outsidePtc && context.session) {
      // A native root on a cold resume has no previous PTC registrations.
      if (!only && !hadOnly) sections.push({
        name: ONLY, order: onlyOrder, interpolate: false, retire: true,
        text: 'The earlier run_code-only restriction no longer applies.',
      })
      if (!sdk) sections.push({
        name: SDK, order, interpolate: false, retire: true,
        text: 'The previous run_code SDK is no longer available.',
      })
    }
    sections.push(...active)
    if (context.session) {
      const live = new Set(active.map(s => s.name))
      for (const id of OWNED) {
        if (!live.has(id)) sections.push({ name: id, order, text: retirement(id), retire: true, interpolate: false })
      }
    }
    return { ...view, sections }
  }, { prepend: true })
}
