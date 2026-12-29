import { mountPlugin } from '../scripts/mount.js'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'

const provider = 'local-vllm'
const model = 'dsv41'

/**
 * Mount the stock Harness Chat Completions adapter with a single loopback route.
 * The benchmark relay applies tool_choice=none and keeps the run_code schema.
 * The OpenAI route preserves later system updates as user-role system reminders.
 * Use the same LlmRuntime the production AgentLoop uses for this session.
 */
export async function mountProvider(ctx, baseURL) {
  const url = new URL(baseURL)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error('Expected the local benchmark relay at http://127.0.0.1:<port>/v1')
  }
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([
    { source: 'process', values: { DSH_TEST_KEY: 'local-benchmark' } },
  ]))
  const route = {
    api: 'openai-completions',
    baseURL: url.origin + '/v1',
    apiKeyEnv: 'DSH_TEST_KEY',
    transport: 'sse',
    reasoning: 'off',
    models: [{
      id: model, contextWindow: 262144, input: ['text'],
      // pi-ai serializes chat_template_kwargs only for reasoning-capable models.
      reasoningEfforts: { off: null, high: 'high' },
      compat: {
        supportsStore: false, supportsDeveloperRole: false,
        supportsUsageInStreaming: true, supportsReasoningEffort: false,
        maxTokensField: 'max_tokens', thinkingFormat: 'chat-template',
        chatTemplateKwargs: { enable_thinking: false, thinking: false },
      },
    }],
  }
  await mountPlugin(ctx, PiAi, { providers: { [provider]: route } })
  await ctx.llm.resolveModelInfo(provider, model)
  ctx.on('agent/request', async (_info, next) => ({ ...await next(), temperature: 0 }))
  return { provider, model, maxTokens: 12 }
}
