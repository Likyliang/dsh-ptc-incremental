import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

// Fake only the stdio meter. The production adapter and HTTP relay still run.
// All prompts, output files and synthetic usage data remain local to the test.
const meter = `
  import { createInterface } from 'node:readline'
  import { inflateSync } from 'node:zlib'
  import { createHash } from 'node:crypto'
  for await (const line of createInterface({ input: process.stdin })) {
    const { messages, cache_salt } = JSON.parse(inflateSync(Buffer.from(line, 'base64')))
    const id = createHash('sha256').update(cache_salt).digest('hex').slice(0, 16)
    const output = 'NO'
    const base = { id: 'test-' + messages.length, object: 'chat.completion.chunk', created: 1, model: 'dsv41' }
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: output }, null], [{}, 'stop']]) {
      const sse = JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })
      console.log(JSON.stringify({ sse }))
    }
    const input = JSON.stringify(messages).length
    console.log(JSON.stringify({ row: {
      input, cached: 0, uncached: input, output, output_tokens: 1, finish: 'stop',
      salt_id: id, ttft_ms: 0.001, total_ms: 0.002,
    } }))
  }
`

test('adaptive gateway preserves the original first prompt and audits the changed group', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const run = fileURLToPath(new URL('../e2e/run.js', import.meta.url))
  const analyze = fileURLToPath(new URL('../e2e/analyze.py', import.meta.url))
  const options = {
    env: { PATH: process.env.PATH, HOME: dir, DSH_HOME: join(dir, 'profile') },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000,
  }
  const sdk = renderToolsSdk(Array.from({ length: 33 }, (_, i) => ({
    name: 'fixture_' + String(i).padStart(2, '0'), description: 'Synthetic binding ' + i,
    parameters: { type: 'object', properties: {} }, output: { type: 'integer' },
  })), 'function-body')
  const command = ['--', process.execPath, '--input-type=module', '-e', meter]
  assert.throws(() => execFileSync(process.execPath, [
    run, join(dir, 'invalid.jsonl'), '1', 'shared', '--adaptive', ...command,
  ], options), /require gateway/)
  for (const [tools, stable, affected] of [[200, false, 11], [33, false, 2], [33, true, 2]]) {
    const file = join(dir, tools + '-' + stable + '.jsonl')
    const flags = ['--adaptive']
    if (tools === 33) flags.push('--sdk-stdin')
    if (stable) flags.push('--stable')
    execFileSync(process.execPath, [run, file, '1', 'gateway', ...flags, ...command],
      { ...options, input: tools === 33 ? sdk : '' })
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const reference = rows.filter(r => r.groups === 0 && r.adaptive === false)
    const candidate = rows.filter(r => r.groups === 16 && r.adaptive === true)
    assert.equal(reference.length, 6)
    assert.equal(candidate.length, 6)
    const hashes = arm => arm.slice(0, stable ? 6 : 2).map(r => r.prompt_sha256)
    assert.deepEqual(hashes(candidate), hashes(reference))
    assert.deepEqual(candidate.map(r => r.wireDeclarations), stable
      ? [tools, 0, 0, 0, 0, 0] : [tools, 0, affected + 1, 0, affected, 0])
    const group = 'tools:sdk:inc:g10'
    if (!stable) {
      assert.deepEqual(candidate[2].declarationSections, { [group]: affected + 1 })
      assert.deepEqual(candidate[4].declarationSections, { [group]: affected })
    }
    const audit = () => execFileSync('python3', ['-I', '-B', analyze, file], options)
    audit()
    const save = () => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    if (stable) {
      candidate[5].prompt_sha256 = 'corrupt'
      save()
      assert.throws(audit, /adaptive prompt mismatch/)
    } else {
      candidate[2].changed.push('tools:sdk:inc:marker')
      save()
      audit()
      candidate[2].declarationSections = { 'tools:sdk:inc:marker': affected + 1 }
      save()
      assert.throws(audit, /unexpected declaration source/)
    }
  }
})
