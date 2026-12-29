import { mountPlugin } from '../scripts/mount.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as plugin from '../index.js'
import { createHost } from './host.js'

const SDK = 'tools:sdk'
const BASE = 'tools:sdk:inc:base'
const G = 'tools:sdk:inc:g10'
const ONLY = 'tools:ptc-only'
const writes = updates => updates.flatMap(u => u.message.source.sections)
const names = updates => writes(updates).map(s => s.name)
const body = updates => updates.flatMap(u => u.message.content.map(b => b.text)).join('\n')
const turn = async h => h.commit(await h.assemble())
const mount = async (t, config = {}, options = {}) => {
  const h = await createHost(options.stock ? undefined : plugin, { adaptive: false, ...config }, options)
  t.after(() => h.dispose())
  return h
}

test('A A B B A A only updates group 10, preserving another binding and literal variables', async t => {
  const h = await mount(t)
  h.add('image', 'keep {{unexpanded}}')
  h.add('foo', 'never repeat')
  const a = await h.assemble()
  assert.deepEqual(a.tools.map(s => s.name), ['run_code'])
  const initial = h.commit(a)
  assert.deepEqual(names(initial), [ONLY, BASE, 'tools:sdk:inc:g07', G])
  assert.match(body(initial), /keep \{\{unexpanded\}\}/)
  assert.deepEqual(await turn(h), [])
  const remove = h.add('describe_image')
  const b = await turn(h)
  assert.deepEqual(names(b), [G])
  assert.match(body(b), /tools\.describe_image/)
  assert.match(body(b), /tools\.image/)
  assert.doesNotMatch(body(b), /never repeat/)
  assert.deepEqual(await turn(h), [])
  remove()
  const back = await h.assemble()
  const updates = h.commit(back)
  assert.deepEqual(names(updates), [G])
  assert.match(body(updates), /Omitted bindings/)
  assert.doesNotMatch(body(updates), /tools\.describe_image/)
  assert.equal(renderPrompt(back), renderPrompt(a))
  assert.deepEqual(await turn(h), [])
})

test('removed final binding retires once, then reappears without a stale notice', async t => {
  const h = await mount(t)
  const remove = h.add('describe_image')
  await turn(h)
  remove()
  const retired = await turn(h)
  assert.deepEqual(writes(retired).map(s => [s.name, s.state]), [[G, 'retired']])
  assert.match(body(retired), /group 10.*empty/)
  assert.deepEqual(await turn(h), [])
  h.add('describe_image')
  const update = await turn(h)
  assert.deepEqual(names(update), [G])
  assert.equal(writes(update)[0].noticeIndex, undefined)
})

test('description, argument schema and multi-group changes stay local', async t => {
  const h = await mount(t)
  let off = h.add('image', 'original')
  h.add('a')
  await turn(h)
  off()
  off = h.add('image', 'revised')
  assert.deepEqual(names(await turn(h)), [G])
  off()
  h.add('image', 'revised', { value: { type: 'number', required: true } })
  h.add('foo')
  const updated = await turn(h)
  assert.deepEqual(names(updated), ['tools:sdk:inc:g07', G])
  assert.match(body(updated), /value: number/)
  assert.deepEqual(await turn(h), [])
})

test('a conditional bash example updates its guide and group, leaving other groups active', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const remove = h.add('bash', 'Run', { command: { type: 'string', required: true } })
  const added = await turn(h)
  assert.equal(names(added).length, 2)
  assert.equal(names(added)[0], BASE)
  assert.match(body(added), /command: 'pwd'/)
  remove()
  const gone = await turn(h)
  assert.deepEqual(names(gone), names(added))
  assert.doesNotMatch(body(gone), /command: 'pwd'/)
  assert.deepEqual(await turn(h), [])
})

test('a model step pins bindings and an uncommitted assembly does not alter later admissions', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const toolStep = ToolStep.capture(h.ctx.tools, h.agent)
  const a = await h.assemble({ toolStep })
  const off = h.add('describe_image')
  const b = await h.assemble()
  assert.equal(renderPrompt(a), renderPrompt(await h.assemble({ toolStep })))
  assert.deepEqual(names(b.systemUpdates(false)), [G])
  off()
  assert.deepEqual(await turn(h), [])
  assert.deepEqual(names(h.commit(b)), [G])
  assert.deepEqual(h.commit(b, true), [])
  assert.deepEqual(names(await turn(h)), [G])
})

test('stock upgrade, cold resume and groups=0 downgrade use the persisted section log', async t => {
  const stock = await mount(t, {}, { stock: true })
  stock.add('image')
  const original = await turn(stock)
  assert.deepEqual(names(original), [ONLY, SDK])
  const h = await mount(t, {}, { seed: stock.session.snapshotEvents() })
  h.add('image')
  const upgrade = await turn(h)
  assert.deepEqual(names(upgrade), [SDK, BASE, G])
  assert.equal(writes(upgrade)[0].state, 'retired')
  const same = await mount(t, {}, { seed: h.session.snapshotEvents() })
  same.add('image')
  assert.deepEqual(await turn(same), [])
  const rollback = await mount(t, { groups: 0 }, { seed: same.session.snapshotEvents() })
  rollback.add('image')
  const updates = await turn(rollback)
  assert.deepEqual(writes(updates).map(s => [s.name, s.state]), [[SDK, 'active'], [BASE, 'retired'], [G, 'retired']])
  assert.deepEqual(await turn(rollback), [])
  const final = await mount(t, {}, { stock: true, seed: rollback.session.snapshotEvents() })
  final.add('image')
  assert.deepEqual(await turn(final), [])
})

test('shrinking the group count retires high groups even after a cold restart', async t => {
  const wide = await mount(t, { groups: 32 })
  for (let i = 0; i < 200; i++) wide.add('t' + i)
  const previous = names(await turn(wide)).filter(n => n.includes(':g'))
  assert.equal(previous.length, 32)
  const narrow = await mount(t, { groups: 8 }, { seed: wide.session.snapshotEvents() })
  for (let i = 199; i >= 0; i--) narrow.add('t' + i)
  const update = writes(await turn(narrow))
  assert.deepEqual(update.filter(s => s.state === 'retired').map(s => s.name), previous.slice(8))
  assert.equal(update.filter(s => s.state === 'active').length, 8)
  assert.deepEqual(await turn(narrow), [])
})

test('PTC to native withdraws every group on the first step, hot and cold', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const cold = await mount(t, {}, { mode: 'native', seed: h.session.snapshotEvents() })
  cold.add('image')
  await h.switchRoot('native')
  for (const host of [h, cold]) {
    const a = await host.assemble()
    assert.deepEqual(a.tools.map(s => s.name), ['image'])
    assert.doesNotMatch(renderPrompt(a), /run_code/)
    const cleared = host.commit(a)
    assert.deepEqual(names(cleared), [ONLY, BASE, G])
    assert.ok(writes(cleared).every(s => s.state === 'retired'))
    assert.deepEqual(await turn(host), [])
    await host.switchRoot('ptc')
    assert.deepEqual(names(await turn(host)), [ONLY, BASE, G])
  }
})

test('native resume also retires the old stock monolith', async t => {
  const h = await mount(t, {}, { stock: true })
  h.add('image')
  await turn(h)
  const cold = await mount(t, {}, { mode: 'native', seed: h.session.snapshotEvents() })
  const cleared = await turn(cold)
  assert.deepEqual(names(cleared), [ONLY, SDK])
  assert.ok(writes(cleared).every(s => s.state === 'retired'))
  assert.deepEqual(await turn(cold), [])
})

test('hot unload restores the stock SDK, retiring only this plugin’s groups', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  await h.fiber.dispose()
  const updates = await turn(h)
  assert.deepEqual(names(updates), [SDK, BASE, G])
  assert.ok(writes(updates).slice(1).every(s => s.state === 'retired'))
  assert.deepEqual(await turn(h), [])
})

test('fallback retains unknown source text verbatim and retires groups', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const off = h.ctx.systemPrompt.section({ name: SDK, text: 'Other {{sdk}} format', order: 1, interpolate: false })
  const fallback = await turn(h)
  assert.deepEqual(names(fallback), [SDK, BASE, G])
  assert.match(body(fallback), /Other \{\{sdk\}\} format/)
  assert.deepEqual(await turn(h), [])
  off()
  assert.deepEqual(names(await turn(h)), [SDK, BASE, G])
})

test('complete override and compaction rebuild contain only current declarations', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const reset = h.ctx.systemPrompt.section({ name: 'custom', order: 0, complete: true, text: 'Use this only' })
  const complete = await h.assemble()
  assert.equal(renderPrompt(complete), 'Use this only')
  assert.deepEqual(names(h.commit(complete)), ['custom'])
  reset()
  const restored = await turn(h)
  assert.deepEqual(names(restored), ['custom', ONLY, BASE, G])
  assert.equal(writes(restored)[0].state, 'retired')
  const off = h.add('describe_image')
  await turn(h)
  off()
  h.markCompaction()
  const recovery = h.commit(await h.assemble(), true)
  const head = recovery.at(-1).message
  assert.equal(head.source.reset, true)
  assert.deepEqual(names(recovery), [ONLY, BASE, G])
  assert.doesNotMatch(body(recovery), /describe_image|Omitted bindings/)
  assert.match(body(recovery), /tools\.image/)
  assert.deepEqual(await turn(h), [])
})

test('a regular middleware can remove SDK text either side of plugin registration', async t => {
  for (const first of [true, false]) {
    const h = await mount(t, {}, { stock: true })
    h.add('image', 'must be hidden')
    if (first) await mountPlugin(h.ctx, plugin, { adaptive: false })
    let redact = false
    h.ctx.on('system-prompt/assemble', async (_input, _context, next) => {
      const result = await next()
      if (redact) result.sections.find(s => s.name === SDK).text = ''
      return result
    })
    if (!first) await mountPlugin(h.ctx, plugin, { adaptive: false })
    assert.ok(names(await turn(h)).includes(G))
    redact = true
    const a = await h.assemble()
    assert.doesNotMatch(renderPrompt(a), /must be hidden/)
    const update = h.commit(a)
    assert.deepEqual(names(update), [BASE, G])
    assert.ok(writes(update).every(s => s.state === 'retired'))
    assert.deepEqual(await turn(h), [])
  }
})

test('middleware omission preserves admitted groups and leaves room for an explicit withdrawal', async t => {
  const h = await mount(t)
  const off = h.add('image')
  await turn(h)
  off()
  const restore = h.ctx.on('system-prompt/assemble', async (_input, _context, next) => {
    const view = await next()
    return { ...view, sections: view.sections.filter(s => s.name !== SDK) }
  })
  assert.deepEqual(await turn(h), [])
  restore()
  assert.deepEqual(names(await turn(h)), [G])
})

test('loading the plugin twice does not hide, repeat or prematurely retire bindings', async t => {
  const h = await mount(t)
  const other = await mountPlugin(h.ctx, plugin, { adaptive: false })
  h.add('image')
  const initial = await turn(h)
  assert.deepEqual(names(initial), [ONLY, BASE, G])
  assert.equal(body(initial).match(/tools\.image:/g).length, 1)
  await other.dispose()
  assert.deepEqual(await turn(h), [])
})

test('cold native resume respects a custom replacement of either PTC section', async t => {
  const h = await mount(t)
  h.add('image')
  await turn(h)
  const seed = h.session.snapshotEvents()
  for (const custom of [ONLY, SDK]) {
    const next = await mount(t, {}, { mode: 'native', seed })
    next.ctx.systemPrompt.section({ name: custom, order: 1, text: 'Custom text' })
    const updates = writes(await turn(next))
    assert.equal(updates.find(s => s.name === custom).state, 'active')
    const expected = [BASE, G, ...(custom === SDK ? [ONLY] : [])]
    assert.deepEqual(updates.filter(s => s.state === 'retired').map(s => s.name).sort(), expected.sort())
    assert.deepEqual(await turn(next), [])
  }
})
