import { mountPlugin } from '../scripts/mount.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountProvider } from './provider.js'
import * as plugin from '../index.js'
import { parseSdk } from '../sdk.js'

const defaultQuestion = 'Is describe_image currently available in the run_code SDK? Do not call any tool. Reply with exactly YES or NO.'

// Only the fixture definitions come from Python. The AgentLoop creates every
// message, captures the current tools and admits each update into the Session.
function fixture() {
  const file = fileURLToPath(new URL('../scripts/fixture.py', import.meta.url))
  return JSON.parse(execFileSync('python3', ['-I', '-B', file], { encoding: 'utf8' }))
}

class PromptRuntime extends PtcRuntime {
  language = 'typescript'
  isolation = 'fixture'
  async run() { throw new Error('PTC execution is disabled for this benchmark') }
}

function register(ctx, [name, description, parameters, schema]) {
  return ctx.tools.register(defineTool({
    name, description, parameters,
    output: { schema, render: () => [] },
    async execute() { throw new Error('Benchmark tools cannot run') },
  }))
}

// Optional declaration replay. The source is an SDK alone, never a chat log.
// The tool names are registered on the real root with inert implementations.
// Reuse the supplied rendered types and descriptions before the split, while
// the live registry owns the extra tool and its admission and withdrawal.
function replaySdk(ctx, projection) {
  const bindings = new Map(projection.bindings.map(b => [b.name, b.text]))
  assert.ok(bindings.size && !bindings.has('describe_image'))
  for (const name of bindings.keys()) register(ctx, [name, '', {}, { type: 'string' }])
  ctx.on('system-prompt/assemble', async (input, context, next) => {
    const view = await next()
    const sdk = view.sections.find(s => s.name === 'tools:sdk')
    const current = parseSdk(sdk.text)
    const blocks = current.bindings.map(({ name, text }) => {
      if (name === 'describe_image') return text
      assert.ok(bindings.has(name))
      return bindings.get(name)
    })
    assert.equal(current.bindings.filter(b => b.name !== 'describe_image').length, bindings.size)
    sdk.text = [projection.header, ...blocks].join('\n\n')
    return view
  })
}

function summarize(events, turn, preset, adaptive) {
  const end = events.find(e => e.type === 'turn/end')?.data
  if (end?.reason.kind !== 'completed') {
    throw new Error(`Turn ${turn} did not complete: ${JSON.stringify(end?.reason)}`)
  }
  assert.equal(end.turn, turn)
  const responses = events.filter(e => e.type === 'assistant/message')
  assert.equal(responses.length, 1)
  const answer = responses[0].data.message.content.filter(b => b.type === 'text').map(b => b.text).join('').trim()
  const updates = events.filter(e => e.type === 'system/message').map(e => e.data.message)
  const changed = updates.flatMap(m => m.source.sections.map(s => s.name))
  const blocks = updates.flatMap(m => m.content)
  const count = text => text.match(/^Available `run_code` tool /gm)?.length ?? 0
  // Keep track of which section carried the declarations. Separate notices
  // and withdrawals can legitimately accompany a single dirty group.
  const declarationSections = {}
  if (adaptive) {
    for (const message of updates) {
      for (const s of message.source.sections) {
        // A retired overlay can restore the original tool bindings in its notice.
        const indices = [...(s.noticeIndex ?? [])]
        if (s.state !== 'retired') indices.push(s.contentIndex)
        const n = indices.reduce((sum, i) => sum + count(message.content[i].text), 0)
        if (n) declarationSections[s.name] = (declarationSections[s.name] ?? 0) + n
      }
    }
  }
  return {
    turn, preset, expected: preset === 'B' ? 'YES' : 'NO', answer, changed,
    chars: blocks.reduce((sum, b) => sum + b.text.length, 0),
    declarationsSent: blocks.reduce((sum, b) => sum + count(b.text), 0),
    ...(adaptive ? { declarationSections } : {}),
  }
}

/**
 * Run six real follow-ups in a single in-memory production AgentLoop.
 * Observe the real llm/stream event without substituting a provider.
 * groups=0 mounts the stock PTC root alone. Each invocation owns its Context.
 */
export async function runScenario({
  baseURL, groups = 0, adaptive = false, onChunk,
  toolCount = 200, question = defaultQuestion, onStartTurn, projection, stable = false,
}) {
  const presets = stable ? 'AAAAAA' : 'AABBAA'
  assert.ok([0, 8, 16, 32].includes(groups))
  const { base, extra } = fixture()
  assert.ok(Number.isInteger(toolCount) && toolCount >= 1 && toolCount <= base.length)
  assert.equal(extra[0], 'describe_image')
  const ctx = new Context()
  try {
    await mountPlugin(ctx, PromptRuntime)
    await mountAgentLoopTestDependencies(ctx, {
      tools: { mode: 'ptc' }, systemPrompt: { includeHarnessIdentity: false },
    })
    if (groups) await mountPlugin(ctx, plugin, { groups, adaptive })
    const options = await mountProvider(ctx, baseURL)
    let calls = 0
    ctx.on('llm/stream', async function* (request, next) {
      calls++
      assert.deepEqual(request.tools.map(t => t.name), ['run_code'])
      assert.equal(request.messages.filter(m => m.role === 'user').length, calls)
      assert.equal(request.messages.filter(m => m.role === 'assistant').length, calls - 1)
      for await (const chunk of next()) {
        if (chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call'
            || chunk.block?.type === 'tool-call' || chunk.reason?.kind === 'tool-calls') {
          throw new Error('Unexpected tool call during a YES/NO probe')
        }
        onChunk?.(chunk)
        yield chunk
      }
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    if (projection) replaySdk(ctx, projection)
    else for (const definition of base.slice(0, toolCount)) register(ctx, definition)
    const agent = await loop.create('ptc-aabbaa-' + groups, options)
    const rounds = []
    let remove
    let cursor = agent.session.snapshotEvents().length
    for (const [i, preset] of [...presets].entries()) {
      const turn = i + 1
      if (!stable && turn === 3) remove = register(ctx, extra)
      if (!stable && turn === 5) remove()
      const text = typeof question === 'function' ? question(turn) : `Turn ${turn}. ${question}`
      const input = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      onStartTurn?.({ turn })
      agent.followup(input)
      await agent.whenIdle()
      const log = agent.session.snapshotEvents()
      rounds.push(summarize(log.slice(cursor), turn, preset, adaptive && groups !== 0))
      cursor = log.length
      assert.equal(calls, turn)
    }
    return { groups, rounds }
  } finally {
    await ctx.fiber.dispose()
  }
}
