import agentLoopPackage from '@deepseek-ai/dsh-agent-loop/package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHost } from '../test/host.js'
import * as plugin from '../index.js'
import { parseSdk } from '../sdk.js'

const { base, extra } = JSON.parse(execFileSync('python3', [
  '-I', fileURLToPath(new URL('./fixture.py', import.meta.url)),
], { encoding: 'utf8' }))
const prefix = 'tools:sdk:inc:'
const steps = 'AABBAA'

function fold(current, message) {
  if (message.source.reset) current.clear()
  for (const s of message.source.sections) {
    if (s.state === 'retired') current.delete(s.name)
    else current.set(s.name, message.content[s.contentIndex].text)
  }
}

// Compare every byte of every admitted binding with the stock SDK. Construct
// the effective SDK from persisted blocks, never from the candidate assembly.
function checkState(current, baseline) {
  const guide = current.get(prefix + 'base')
  assert.ok(guide.endsWith('\n\n' + baseline.header))
  const texts = [...current.entries()].filter(([k]) => k.startsWith(prefix + 'g'))
    .flatMap(([, block]) => block.split('\n\nAvailable `run_code` tool ').slice(1))
    .map(text => 'Available `run_code` tool ' + text)
  assert.deepEqual(texts.sort(), baseline.bindings.map(b => b.text).sort())
  assert.equal(current.has('tools:sdk'), false)
}

const reference = []
async function run(groups) {
  const h = await createHost(groups ? plugin : undefined, { groups, adaptive: false })
  const current = new Map()
  const rounds = []
  try {
    for (const tool of base) h.add(...tool)
    let remove
    for (const [i, preset] of [...steps].entries()) {
      if (i === 2) remove = h.add(...extra)
      if (i === 4) remove()
      const assembly = await h.assemble()
      assert.deepEqual(assembly.tools.map(t => t.name), ['run_code'])
      const updates = h.commit(assembly)
      assert.equal(updates.length, i % 2 === 0 ? 1 : 0)
      const writes = updates.flatMap(u => u.message.source.sections)
      for (const { message } of updates) fold(current, message)
      const chars = updates.flatMap(u => u.message.content).reduce((n, block) => n + block.text.length, 0)
      if (!groups) reference.push(parseSdk(current.get('tools:sdk')))
      else checkState(current, reference[i])
      assert.equal(reference[i].bindings.length, preset === 'A' ? 200 : 201)
      if (i === 2 || i === 4) assert.equal(writes.length, 1)
      rounds.push({
        turn: i + 1, preset, chars,
        changed: writes.map(w => w.name),
        declarationsSent: updates.flatMap(u => u.message.content).reduce(
          (n, b) => n + (b.text.match(/^Available `run_code` tool /gm)?.length ?? 0), 0),
      })
    }
    return {
      groups, switchChars: rounds[2].chars + rounds[4].chars,
      totalChars: rounds.reduce((n, r) => n + r.chars, 0), rounds,
    }
  } finally { await h.dispose() }
}

const rows = []
for (const count of [0, 8, 16, 32]) rows.push(await run(count))
assert.deepEqual(rows[2].rounds.map(r => r.declarationsSent), [200, 0, 12, 0, 11, 0])
console.log(JSON.stringify({
  harness: agentLoopPackage.version, scenario: steps, baseTools: base.length, toggle: extra[0],
  unit: 'UTF-16 code units written in system message text blocks, including notices. No tokens or model timings.',
  runs: rows,
}, null, 2))
