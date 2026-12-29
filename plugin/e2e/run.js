import agentLoopPackage from '@deepseek-ai/dsh-agent-loop/package.json' with { type: 'json' }
/**
 * One live DSH agent session per cell. The command after -- launches worker.py
 * beside vLLM. It may be a local process or the operator's private stdio bridge.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { deflateSync } from 'node:zlib'
import { runScenario } from './host.js'
import { bucketOf, parseSdk } from '../sdk.js'

const [file, repeats, scope, ...rest] = process.argv.slice(2)
const flags = rest.slice(0, rest.indexOf('--'))
assert.ok(flags.every(f => scope === 'gateway' && ['--sdk-stdin', '--stable', '--adaptive'].includes(f)),
  'Optional flags --sdk-stdin, --stable and --adaptive require gateway')
const [flag, ...command] = rest.slice(flags.length)
const stable = flags.includes('--stable')
const adaptive = flags.includes('--adaptive')
const projection = flags.includes('--sdk-stdin') ? parseSdk(readFileSync(0, 'utf8').trimEnd()) : undefined
if (flags.includes('--sdk-stdin')) assert.ok(projection?.bindings.length, 'Supply one rendered SDK')
const n = Number(repeats)
assert.ok(file && flag === '--' && command.length && ['shared', 'split', 'pilot', 'gateway'].includes(scope) &&
  Number.isInteger(n) && n >= 1 && n <= 20, 'run.js output.jsonl rounds shared|split|pilot|gateway -- python3 -u e2e/worker.py')
assert.ok(!existsSync(file) && !existsSync(file + '.meta.json'), 'Use a fresh output path')
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const ms = start => Math.round((performance.now() - start) * 1000) / 1000
const gateway = scope === 'gateway'
const order = gateway ? [0, 16] : [0, 8, 16, 32]
const bridge = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]()
let busy = false

async function transfer(body, res) {
  assert.ok(!busy, 'Only one HTTP request may be outstanding')
  busy = true
  const timer = setTimeout(() => bridge.kill(), 285000)
  try {
    const data = deflateSync(JSON.stringify(body), { level: 1 })
    bridge.stdin.write(data.toString('base64') + '\n')
    for (;;) {
      const { done, value } = await lines.next()
      assert.ok(!done, 'Meter stopped')
      const item = JSON.parse(value)
      if (item.error) throw Error(item.error)
      if (item.status) return item.status
      if (item.row) return item.row
      // Hold the terminator until the counters for this request have advanced.
      if (item.sse !== '[DONE]') res.write('data: ' + item.sse + '\n\n')
    }
  } finally {
    clearTimeout(timer)
    busy = false
  }
}

const meta = { harness: agentLoopPackage.version, model: 'dsv41', scope, repeats: n, tools: 200, maxTokens: 12, seed: 16652 }
if (gateway) {
  meta.scenario = stable ? 'AAAAAA' : 'AABBAA'
  if (adaptive) meta.adaptive = true
  if (projection) {
    meta.tools = projection.bindings.length
    meta.fixture = 'Replay of supplied rendered PTC declarations with inert tools'
    meta.affected = projection.bindings.filter(b => bucketOf(b.name, 16) === bucketOf('describe_image', 16)).length
  }
}
let cell, turn, start, clientTime, fatal
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.ok(cell && !fatal && cell.rows.length + 1 === turn)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const { messages, tools } = body
    assert.equal(body.model, 'dsv41')
    assert.equal(body.temperature, 0)
    assert.equal(body.stream, true)
    assert.equal(body.max_tokens, 12)
    assert.equal(body.stream_options.include_usage, true)
    assert.equal(body.chat_template_kwargs.enable_thinking, false)
    assert.deepEqual(tools.map(t => t.function.name), ['run_code'])
    assert.equal(messages[0].role, 'system')
    const assistants = messages.filter(m => m.role === 'assistant')
    assert.equal(assistants.length, turn - 1)
    assert.equal(hash(messages.slice(0, cell.history.length)), hash(cell.history), 'Prior request prefix changed')
    if (turn > 1) assert.equal(assistants.at(-1).content.trim(), cell.rows.at(-1).output.trim())
    const switchTurn = !stable && [3, 5].includes(turn)
    const updates = switchTurn ? messages.slice(cell.history.length, -1).filter(m => m.role === 'user') : []
    cell.history = messages
    if (switchTurn) {
      assert.ok(updates.length && updates.every(m => m.content.startsWith('<system-reminder>')))
      assert.equal(updates.some(m => m.content.includes('tools.describe_image:')), turn === 3)
    }
    const declarationText = turn === 1 ? messages[0].content : updates.map(m => m.content).join('\n')
    const wireDeclarations = (declarationText.match(/^Available `run_code` tool /gm) ?? []).length
    const info = {
      prompt_sha256: hash(messages), tools_sha256: hash(tools), roles: messages.map(m => m.role),
      question_sha256: hash(messages.at(-1)), wireDeclarations, boundary_ms: ms(start),
    }
    body.cache_salt = cell.salts[scope === 'split' && [3, 4].includes(turn) ? 1 : 0]
    body.seed = meta.seed
    body.tool_choice = 'none'
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const result = await transfer(body, res)
    cell.rows.push({ ...info, ...result })
    res.end('data: [DONE]\n\n')
  } catch (error) {
    fatal = error
    console.error('Relay failed:', error.message)
    if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end('{"error":{"message":"Benchmark stream rejected","type":"invalid_request_error"}}')
  }
})

async function execute(baseURL, groups, run, position) {
  const salts = [0, 1].map(() => randomBytes(24).toString('hex'))
  cell = { rows: [], history: [], salts }
  const times = []
  const result = await runScenario({
    baseURL, groups, projection, stable, adaptive: adaptive && groups !== 0,
    onStartTurn(info) { turn = info.turn; clientTime = null; start = performance.now() },
    onChunk(chunk) {
      if (clientTime === null && chunk.type === 'text-delta' && chunk.text) {
        clientTime = ms(start)
        times.push(clientTime)
      }
    },
  })
  assert.equal(times.length, 6)
  assert.equal(result.rounds.length, 6)
  assert.equal(cell.rows.length, 6)
  const records = result.rounds.map((summary, i) => {
    const row = cell.rows[i]
    console.log(`r${run} g${groups} t${i+1} prompt=${row.input} cached=${row.cached} ${scope}=${row.ttft_ms} client=${times[i]} out=${row.output.trim().slice(0, 40)}`)
    assert.equal(row.output.trim(), summary.answer)
    assert.equal(summary.declarationsSent, row.wireDeclarations)
    return {
      scope, run, position, groups, ...summary, ...row, client_ttft_ms: times[i],
      ...(adaptive ? { adaptive: groups !== 0 } : {}),
      correct: summary.answer === summary.expected && row.finish === 'stop',
    }
  })
  appendFileSync(file, records.map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 })
  return records
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  if (!gateway) {
    meta.before = await transfer({ op: 'status' })
    assert.equal(meta.before.geometry.enable_prefix_caching?.toLowerCase(), 'true')
  } else {
    meta.meter = 'Chat completions SSE usage via local gateway, no host metrics'
  }
  writeFileSync(file + '.meta.json', JSON.stringify(meta, null, 2) + '\n')
  console.log('Start', scope, meta.before?.geometry ?? meta.meter)
  for (let run = 0; run < n; run++) {
    const sequence = scope === 'pilot' ? [16] : order.map((_, i) => order[(run + i) % order.length])
    const pair = []
    for (const [position, groups] of sequence.entries()) pair.push(await execute(baseURL, groups, run, position))
    if (adaptive) {
      // Stable transcripts should be byte-identical through every follow-up.
      for (let i = 0; i < (stable ? 6 : 2); i++) {
        assert.equal(pair[0][i].prompt_sha256, pair[1][i].prompt_sha256, `Prompt differs at turn ${i + 1}`)
        assert.equal(pair[0][i].input, pair[1][i].input, `Input token count differs at turn ${i + 1}`)
      }
    }
  }
  if (!gateway) meta.after = await transfer({ op: 'status' })
  writeFileSync(file + '.meta.json', JSON.stringify(meta, null, 2) + '\n')
  console.log('Done', scope, meta.after?.metrics ?? '')
} catch (error) {
  console.error(fatal ?? error)
  process.exitCode = 1
} finally {
  server.close()
  server.closeAllConnections()
  bridge.stdin.end()
}
