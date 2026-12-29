import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { parseSdk } from '../sdk.js'
import { runScenario } from '../e2e/host.js'

// No external provider is contacted. The answers deliberately contradict
// the fixture on turn one so a scripted transcript cannot pass this test.
test('the official adapter preserves prior requests and actual replies across SDK changes', async t => {
  let captured = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    captured.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) })
    const turn = captured.length
    const text = [1, 3, 4].includes(turn) ? 'YES' : 'NO'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const base = { id: 'chatcmpl-' + turn, object: 'chat.completion.chunk', created: 1, model: 'dsv41' }
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  for (const [groups, changed] of [[0, 201], [8, 24], [16, 12], [32, 10]]) {
    captured = []
    const { rounds } = await runScenario({ baseURL, groups })
    assert.equal(captured.length, 6)
    assert.deepEqual(rounds.map(r => r.declarationsSent), [200, 0, changed, 0, changed - 1, 0])
    let previous = []
    for (const [index, { path, body }] of captured.entries()) {
      assert.equal(path, '/v1/chat/completions')
      assert.equal(body.temperature, 0)
      assert.equal(body.max_tokens, 12)
      assert.equal(body.chat_template_kwargs.enable_thinking, false)
      assert.equal(body.stream_options.include_usage, true)
      assert.deepEqual(body.tools.map(t => t.function.name), ['run_code'])
      assert.deepEqual(body.messages.slice(0, previous.length), previous)
      if (index) assert.equal(body.messages[previous.length].content, rounds[index - 1].answer)
      if (index === 2 || index === 4) {
        const update = body.messages.at(-2)
        assert.equal(update.role, 'user')
        assert.match(update.content, /^<system-reminder>/)
        assert.equal(update.content.includes('tools.describe_image:'), index === 2)
      }
      previous = body.messages
    }
    assert.equal(rounds[0].answer, 'YES')
    assert.equal(rounds[0].expected, 'NO')
  }
  const projection = parseSdk(renderToolsSdk(['image', 'foo'].map(name => ({
    name, description: 'Keep the captured declaration of ' + name,
    parameters: { type: 'object', properties: {} }, output: { type: 'integer' },
  })), 'function-body'))
  for (const groups of [0, 16]) {
    for (const stable of [true, false]) {
      captured = []
      const { rounds } = await runScenario({ baseURL, groups, stable, projection })
      const delta = groups ? 2 : 3
      assert.deepEqual(rounds.map(r => r.declarationsSent),
        stable ? [2, 0, 0, 0, 0, 0] : [2, 0, delta, 0, delta - 1, 0])
      for (const { text } of projection.bindings) {
        assert.ok(captured[0].body.messages[0].content.includes(text))
      }
      if (stable) assert.ok(rounds.every(r => r.expected === 'NO'))
    }
  }
})
