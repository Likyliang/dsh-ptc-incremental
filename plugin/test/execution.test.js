import test from 'node:test'
import assert from 'node:assert/strict'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as plugin from '../index.js'
import { createHost } from './host.js'

// Exercise real dispatch through a test callback. Never evaluate program text.
class BindingRuntime extends PtcRuntime {
  language = 'typescript'
  isolation = 'fixture'
  resolve(request) { return { ...request, timeoutMs: 120_000 } }
  async run({ bindings }) {
    assert.equal(bindings[0].global, 'tools')
    await this.check(bindings[0].functions)
    return { output: [{ type: 'text', text: 'checked' }] }
  }
}

test('incremental SDK and PTC execution share step bindings across updates and revocations', async t => {
  const h = await createHost(plugin, { groups: 16, adaptive: false }, { Runtime: BindingRuntime })
  t.after(() => h.dispose())
  provideWorkingDirectoryFixture(h.ctx, '/fixture')
  const calls = []
  function register(name, marker) {
    return h.ctx.tools.register(defineTool({
      name, description: marker, parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() { calls.push(marker); return marker },
    }))
  }
  let id = 0
  async function dispatch(toolStep, name, args) {
    const batch = await h.ctx.tools.execute({
      agent: h.agent, toolStep, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: 'probe-' + ++id, name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0].result
  }
  async function program(toolStep, check) {
    h.ctx.ptcRuntime.check = check
    const result = await dispatch(toolStep, 'run_code', { code: 'fixture', description: 'Check inner bindings' })
    assert.equal(result.isError, false, result.error?.message)
    assert.deepEqual(result.content, [{ type: 'text', text: 'checked' }])
  }
  async function capture() {
    const toolStep = ToolStep.capture(h.ctx.tools, h.agent)
    const assembly = await h.assemble({ toolStep })
    assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
    const writes = h.commit(assembly).flatMap(update => update.message.source.sections)
    assert.ok(writes.some(section => section.name.startsWith('tools:sdk:inc:g')))
    const text = assembly.sections.filter(section => !section.retire).map(s => s.text).join('\n')
    return { toolStep, text }
  }

  const replace = register('image', 'first version')
  const remove = register('describe_image', 'withdrawn version')
  const first = await capture()
  assert.match(first.text, /first version/)
  assert.match(first.text, /withdrawn version/)
  await program(first.toolStep, async tools => {
    assert.equal(await tools.image({}), 'first version')
    assert.equal(await tools.describe_image({}), 'withdrawn version')
  })

  replace()
  remove()
  register('image', 'second version')
  register('late', 'new binding')
  await program(first.toolStep, async tools => {
    assert.deepEqual(Object.keys(tools).sort(), ['describe_image', 'image'])
    await assert.rejects(tools.image({}), /unknown tool "image"/)
    await assert.rejects(tools.describe_image({}), /unknown tool "describe_image"/)
  })
  assert.deepEqual(calls, ['first version', 'withdrawn version'])

  const second = await capture()
  assert.match(second.text, /second version/)
  assert.match(second.text, /new binding/)
  assert.doesNotMatch(second.text, /first version|withdrawn version/)
  await program(second.toolStep, async tools => {
    assert.deepEqual(Object.keys(tools).sort(), ['image', 'late'])
    assert.equal(await tools.image({}), 'second version')
    assert.equal(await tools.late({}), 'new binding')
  })
  const direct = await dispatch(second.toolStep, 'image', {})
  assert.equal(direct.error?.info.code, 'UNKNOWN_TOOL')
  assert.deepEqual(calls, ['first version', 'withdrawn version', 'second version', 'new binding'])
})
