import test from 'node:test'
import assert from 'node:assert/strict'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createHost } from './host.js'
import * as plugin from '../index.js'
import { admitted } from '../adaptive.js'
import { mountPlugin } from '../scripts/mount.js'

const SDK = 'tools:sdk'
const G = 'tools:sdk:inc:g10'
const F = 'tools:sdk:inc:g07'
const sections = writes => writes.flatMap(u => u.message.source.sections)
const ids = writes => sections(writes).map(s => s.name)
const body = writes => writes.flatMap(u => u.message.content.map(b => b.text)).join('\n')
const step = async h => h.commit(await h.assemble())
async function mount(t, { stock, config, ...options } = {}) {
  const h = await createHost(stock ? undefined : plugin, config, options)
  t.after(() => h.dispose())
  return h
}

test('default initial SDK and stable follow-ups match stock with no model-visible markers', async t => {
  const stock = await mount(t, { stock: true })
  const h = await mount(t)
  for (const host of [stock, h]) {
    host.add('image')
    host.add('foo', 'literal {{unexpanded}}')
  }
  for (let i = 0; i < 4; i++) {
    const a = await stock.assemble(), b = await h.assemble()
    assert.equal(renderPrompt(b), renderPrompt(a))
    const left = stock.commit(a), right = h.commit(b)
    assert.deepEqual(sections(right), sections(left))
    assert.equal(body(right), body(left))
    assert.deepEqual(ids(right), i ? [] : ['tools:ptc-only', SDK])
  }
})

test('first change only emits its group, restart preserves it, restoring the baseline withdraws the addition', async t => {
  const h = await mount(t)
  h.add('foo', 'unrelated')
  h.add('image')
  await step(h)
  const remove = h.add('describe_image')
  // A discarded assembly must not promote a speculative tool.
  const pending = await h.assemble()
  remove()
  assert.deepEqual(await step(h), [])
  const change = h.commit(pending)
  assert.deepEqual(ids(change), [G])
  assert.match(body(change), /tools\.image:/)
  assert.match(body(change), /tools\.describe_image:/)
  assert.doesNotMatch(body(change), /unrelated/)
  const resumed = await mount(t, { seed: h.session.snapshotEvents() })
  resumed.add('image')
  resumed.add('foo', 'unrelated')
  const off = resumed.add('describe_image')
  assert.deepEqual(await step(resumed), [])
  off()
  const restore = await step(resumed)
  assert.deepEqual(ids(restore), [G])
  assert.equal(sections(restore)[0].state, 'retired')
  assert.match(body(restore), /Unavailable tools: \["describe_image"\]/)
  assert.match(body(restore), /tools\.image:/)
  assert.doesNotMatch(body(restore), /unrelated|tools\.describe_image:/)
  assert.deepEqual(await step(resumed), [])
  assert.deepEqual(admitted(resumed.session).map(s => s.name), ['tools:ptc-only', SDK])
})

test('overlapping changes preserve other groups and handle a removed final binding or a changed signature', async t => {
  const h = await mount(t)
  const image = h.add('image')
  const foo = h.add('foo')
  await step(h)
  image()
  const drop = await step(h)
  assert.deepEqual(ids(drop), [G])
  assert.match(body(drop), /Unavailable tools: \["image"\]/)
  foo()
  h.add('foo', 'updated', { x: {type: 'number', required: true} })
  const updated = await step(h)
  assert.deepEqual(ids(updated), [F])
  assert.match(body(updated), /x: number/)
  const off = h.add('describe_image')
  assert.deepEqual(ids(await step(h)), [G])
  off()
  const gone = await step(h)
  assert.deepEqual(ids(gone), [G])
  assert.match(body(gone), /Unavailable tools: \["describe_image"\]/)
  assert.match(body(gone), /Unavailable tools: \["image"\]/)
  assert.deepEqual(await step(h), [])
  h.add('image')
  assert.deepEqual(ids(await step(h)), [G])
  assert.deepEqual(admitted(h.session).map(s => s.name), ['tools:ptc-only', SDK, F])
})

test('a post-capture compaction retains overrides, a fresh capture rebuilds one current SDK', async t => {
  const h = await mount(t)
  h.add('foo')
  const off = h.add('image')
  await step(h)
  off()
  h.add('describe_image')
  const captured = await h.assemble()
  h.markCompaction()
  const rebuilt = h.commit(captured, true)
  assert.deepEqual(ids(rebuilt), ['tools:ptc-only', SDK, G])
  assert.match(body(rebuilt), /Unavailable tools: \["image"\]/)
  assert.match(body(rebuilt), /tools\.describe_image:/)
  assert.deepEqual(await step(h), [])
  h.markCompaction()
  const reset = h.commit(await h.assemble(), true)
  assert.deepEqual(ids(reset), ['tools:ptc-only', SDK])
  assert.doesNotMatch(body(reset), /tools\.image:|group 10/)
  assert.match(body(reset), /tools\.describe_image:/)
  assert.deepEqual(await step(h), [])
})

test('legacy grouped sessions stay incremental until rebuild and group changes rebase safely', async t => {
  const old = await mount(t, { config: { adaptive: false } })
  old.add('foo')
  await step(old)
  const h = await mount(t, { seed: old.session.snapshotEvents() })
  h.add('foo')
  assert.deepEqual(await step(h), [])
  const off = h.add('describe_image')
  assert.deepEqual(ids(await step(h)), [G])
  h.markCompaction()
  assert.deepEqual(ids(await step(h)), ['tools:ptc-only', SDK])
  off()
  assert.deepEqual(ids(await step(h)), [G])
  for (const config of [{ groups: 8 }, { groups: 0 }]) {
    const reset = await mount(t, { seed: h.session.snapshotEvents(), config })
    reset.add('foo')
    assert.deepEqual(ids(await step(reset)), [SDK, G])
    assert.deepEqual(await step(reset), [])
  }
})

test('custom layouts, changed guide, native mode and hot unload withdraw active overlays', async t => {
  const h = await mount(t)
  h.add('image')
  await step(h)
  h.add('describe_image')
  await step(h)
  const seed = h.session.snapshotEvents()
  for (const mode of ['custom', 'guide', 'native', 'unload']) {
    const next = await mount(t, { seed })
    next.add('image')
    next.add('describe_image')
    await step(next)
    if (mode === 'custom') next.ctx.systemPrompt.section({name: SDK, order: 1, text: 'custom SDK'})
    if (mode === 'guide') next.add('bash', 'run', {command: {type: 'string', required: true}})
    if (mode === 'native') await next.switchRoot('native')
    if (mode === 'unload') await next.fiber.dispose()
    const update = await step(next)
    assert.ok(sections(update).some(s => s.name === G && s.state === 'retired'), mode)
    assert.ok(ids(update).includes(SDK), mode)
    assert.deepEqual(await step(next), [])
  }
})

test('a second listener does not discard the first update', async t => {
  const h = await mount(t)
  const duplicate = await mountPlugin(h.ctx, plugin)
  h.add('image')
  await step(h)
  h.add('describe_image')
  assert.deepEqual(ids(await step(h)), [G])
  await duplicate.dispose()
  assert.deepEqual(await step(h), [])
})

test('unrecognized projection versions return no baseline', () => {
  const state = { meta: {registered: true, error: false, stateVersion: 5}, value: {sections: [], needsRebuild: false, complete: false} }
  assert.equal(admitted({ readonlyView: () => ({ getState: () => state }) }), undefined)
})
