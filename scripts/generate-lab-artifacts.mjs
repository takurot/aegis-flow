import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { MAX_EVALUATION_BYTES, parseLabDescriptor, verifyLabEvaluation } from '../schemas/lab-artifacts.mjs'
import { sha256Hex } from '../schemas/lab-json.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DESTINATION = resolve(ROOT, 'schemas/fixtures/lab')
const REPLAY_MANIFEST = 'crates/aegis-sim/examples/replay-manifest.json'
const REPLAY_DATA = 'crates/aegis-sim/examples/replay-data.json'
const HOLD_PLAN = 'schemas/fixtures/synthetic-hold-plan.json'
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)

function cliFailureDetail({ stdout, stderr }) {
  let reason
  try {
    const report = JSON.parse(stdout)
    reason = report?.reason ?? (Array.isArray(report?.reasons) ? report.reasons[0] : null)
  } catch {
    // Cargo failures need not produce a JSON report.
  }
  const message = typeof reason === 'string' ? reason : stderr.toString('utf8')
  return message.replace(/\s+/gu, ' ').slice(0, 240).trim()
}

function runCli(args, expectedExit) {
  const child = spawnSync('cargo', ['run', '--quiet', '--locked', '-p', 'aegis-sim', '--', ...args], {
    cwd: ROOT, maxBuffer: MAX_EVALUATION_BYTES, timeout: 180_000,
  })
  if (child.error) throw child.error
  if (child.status !== expectedExit) {
    const detail = cliFailureDetail(child)
    throw new Error(`Synthetic fixture CLI ${args[0]} exited ${child.status} (expected ${expectedExit})${detail ? `: ${detail}` : ''}`)
  }
  return child.stdout
}

async function source(label, reference) {
  return { label, reference, sha256: await sha256Hex(await readFile(resolve(ROOT, reference))) }
}

function candidateDescriptor(id, sources, result) {
  return {
    schema_version: 1, id, version: 1, data_kind: 'synthetic', sources,
    publication: { status: 'candidate', approval: null, withdrawal: null, supersedes: null, replacement: null },
    result,
  }
}

async function readyArtifact() {
  const bytes = runCli(['--report', REPLAY_MANIFEST, REPLAY_DATA], 0)
  const { status, provenance } = JSON.parse(bytes)
  assert.equal(status, 'ready')
  const sources = await Promise.all([source('Synthetic replay manifest', REPLAY_MANIFEST), source('Synthetic data', REPLAY_DATA)])
  const [manifest, data] = sources
  assert.equal(provenance.manifest_sha256, manifest.sha256)
  assert.equal(provenance.data_sha256, data.sha256)
  const path = 'synthetic-demo-v1.evaluation.json'
  const descriptor = candidateDescriptor('synthetic-demo', sources, {
    type: 'evaluation_report', status,
    artifact: { path, sha256: await sha256Hex(bytes), byte_length: bytes.length },
    provenance: {
      manifest_sha256: manifest.sha256, data_sha256: data.sha256, code_sha256: provenance.code_sha256,
      configuration_sha256: provenance.configuration_sha256,
    },
  })
  const descriptorBytes = encode(descriptor)
  const result = await verifyLabEvaluation(bytes, parseLabDescriptor(descriptorBytes))
  const { metrics } = result.comparison
  assert.deepEqual(metrics.attack_borrowed_usd_8, { baseline: '5000000000', protected: '0' })
  for (const name of ['normal_friction', 'liquidation_interference']) {
    assert.equal(metrics[name].status, 'N/A')
    assert.equal(metrics[name].denominator, '0')
  }
  return [[path, bytes], ['synthetic-demo-v1.json', descriptorBytes]]
}

async function holdArtifact() {
  const bytes = runCli(['--backtest', HOLD_PLAN], 2)
  const { status, provenance, candidates } = JSON.parse(bytes)
  assert.equal(status, 'hold')
  assert.equal(candidates.length, 1)
  const [hold] = candidates
  assert.equal(hold.status, 'hold')
  assert.equal(hold.replay, null)
  assert.deepEqual(Object.keys(hold.metrics).sort(), ['attack_prevention', 'coverage', 'liquidation_interference', 'normal_friction'])
  for (const row of Object.values(hold.metrics)) {
    assert.equal(row.status, 'hold')
    assert.equal(row.numerator, null)
    assert.equal(row.denominator, null)
  }
  const { id, kind, chain_id, market, period, assumptions } = hold.candidate
  assert.equal(id, 'synthetic-hold')
  assert.equal(kind, 'synthetic')
  const plan = await source('Synthetic HOLD backtest plan', HOLD_PLAN)
  assert.equal(provenance.plan_sha256, plan.sha256)
  assert.equal(provenance.code_sha256, hold.provenance.code_sha256)
  const descriptor = candidateDescriptor(id, [plan], {
    type: 'backtest_candidate', status: 'hold',
    summary: { candidate_id: id, chain_id, market, ...period, reasons: hold.reasons, assumptions },
    provenance: { plan_sha256: plan.sha256, code_sha256: provenance.code_sha256 },
  })
  const descriptorBytes = encode(descriptor)
  parseLabDescriptor(descriptorBytes)
  return ['synthetic-hold-v1.json', descriptorBytes]
}

const args = process.argv.slice(2)
if (args.length > 1 || args.some(arg => arg !== '--check')) {
  console.error('Usage: node scripts/generate-lab-artifacts.mjs [--check]')
  process.exit(1)
}
const check = args.includes('--check')
const artifacts = [...await readyArtifact(), await holdArtifact()]
const hashes = await Promise.all(artifacts.map(async ([path, bytes]) => `${await sha256Hex(bytes)}  ${path}\n`))
artifacts.push(['SHA256SUMS', Buffer.from(hashes.join(''))])
if (!check) await mkdir(DESTINATION, { recursive: true })
for (const [name, bytes] of artifacts) {
  const path = resolve(DESTINATION, name)
  if (check) assert.ok((await readFile(path)).equals(bytes), `Lab candidate fixture differs: ${name}`)
  else await writeFile(path, bytes)
}
console.log(`Lab candidate fixtures ${check ? 'verified' : 'generated'}.`)
