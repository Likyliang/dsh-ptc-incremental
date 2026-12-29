import { mountPlugin } from '../scripts/mount.js'
import { Context } from '@deepseek-ai/cordis'
import {
  MemorySessionDataService,
  createUnpublishedSession,
  scopedAgent,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Native from '@deepseek-ai/dsh-tool-registry-native'
import * as Ptc from '@deepseek-ai/dsh-tool-registry-ptc'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'

// Prompt generation only. No model, worker, or code execution.
class PromptRuntime extends PtcRuntime {
  language = 'typescript'
  isolation = 'fixture'
  async run() { throw new Error('This fixture does not execute PTC programs') }
}

/**
 * Mount the published Harness services around an in-memory session.
 * Omit plugin to run the stock baseline. Pass session.snapshotEvents() as
 * options.seed to replay the log without retaining any live registrations.
 */
export async function createHost(plugin, config = {}, { mode = 'ptc', seed = [], Runtime = PromptRuntime } = {}) {
  const ctx = new Context()
  const dispose = () => ctx.fiber.dispose()
  try {
    await mountPlugin(ctx, MemorySessionDataService)
    await mountPlugin(ctx, SessionProjections)
    await mountPlugin(ctx, SystemPrompt, { includeHarnessIdentity: false })
    await mountPlugin(ctx, Tools)
    await mountPlugin(ctx, Runtime)
    let root
    async function switchRoot(nextMode) {
      if (nextMode !== 'ptc' && nextMode !== 'native') throw new Error('Unknown root mode')
      await root?.dispose()
      root = await mountPlugin(ctx, nextMode === 'ptc' ? Ptc : Native)
    }
    await switchRoot(mode)
    const fiber = plugin ? await mountPlugin(ctx, plugin, config) : undefined
    const session = await createUnpublishedSession(ctx, { id: 'ptc-delta', seed })
    const position = { turn: 1, step: 1 }
    if (seed.length === 0) {
      session.append('turn/start', { turn: 1 })
      session.append('step/start', position)
    }
    const agent = await scopedAgent(ctx, session)
    function add(name, description = name, parameters = { value: { type: 'string', required: true } }, schema = { type: 'string' }) {
      return ctx.tools.register(defineTool({
        name, description, parameters,
        output: {
          schema,
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute() { throw new Error('This fixture does not execute tools') },
      }))
    }
    function assemble(overrides = {}) {
      return ctx.systemPrompt.assemble({
        session, scope: agent, toolStep: ToolStep.capture(ctx.tools, agent), ...overrides,
      })
    }
    function commit(assembly, retry = false) {
      const updates = assembly.systemUpdates(retry)
      for (const { message, intent } of updates) {
        session.append('system/message', { ...position, message }, intent)
      }
      return updates
    }
    function markCompaction() {
      const start = session.surface.nodes[0] ?? 0
      session.append('compaction/summary', {
        compactionId: 'compact', summary: [], shadowedRange: { start, end: start },
        shadowedSeqs: [], shadowedTokenCount: 0, provider: 'fixture', model: 'fixture',
      })
    }
    return { ctx, agent, session, fiber, add, assemble, commit, switchRoot, markCompaction, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
