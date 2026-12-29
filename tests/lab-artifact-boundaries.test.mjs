import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { verifyLabEvaluation } from '../schemas/lab-artifacts.mjs'
import { evaluationComparison, scenarioBytes } from '../schemas/lab-evaluation.mjs'
import { parseBoundedJson } from '../schemas/lab-json.mjs'

const fixtures = new URL('../schemas/fixtures/lab/', import.meta.url)
const descriptorBytes = await readFile(new URL('synthetic-demo-v1.json', fixtures))
const reportBytes = await readFile(new URL('synthetic-demo-v1.evaluation.json', fixtures))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('the bounded reader enforces container depth and Unicode scalar strings', () => {
  const read = input => parseBoundedJson(Buffer.from(input), 4096)
  for (const [open, close] of [['[', ']'], ['{"value":', '}']]) {
    assert.doesNotThrow(() => read(open.repeat(32) + '0' + close.repeat(32)))
    assert.throws(() => read(open.repeat(33) + '0' + close.repeat(33)), /nesting/u)
  }
  assert.doesNotThrow(() => read('['.repeat(32) + ']'.repeat(32)))
  assert.throws(() => read('['.repeat(33) + ']'.repeat(33)), /nesting/u)
  for (const input of ['"\\ud800"', '"\\udc00"', '{"\\ud800":1}']) {
    assert.throws(() => read(input), /Unicode/u)
  }
  assert.equal(read('"\\ud800\\udc00"'), '\u{10000}')
})

test('canonical scenario keys use the same Unicode order as serde_json', () => {
  const encoded = scenarioBytes({ '\u{10000}': 2, '\uE000': 1 })
  assert.equal(Buffer.from(encoded).toString('utf8'), '{"\uE000":1,"\u{10000}":2}')
})

test('unavailable evaluations have no comparison even when the replay is ready', () => {
  const ready = JSON.parse(reportBytes)
  assert.equal(evaluationComparison({ ...ready, status: 'failed', metrics: null }), null)
  assert.equal(evaluationComparison({ ...ready, status: 'hold', metrics: null, replay: null }), null)
})

test('the embedded manifest must name the same data when validation passed', async () => {
  for (const [status, replayStatus] of [['hold', 'hold'], ['failed', 'ready'], ['failed', 'failed']]) {
    const report = JSON.parse(reportBytes)
    const descriptor = JSON.parse(descriptorBytes)
    report.status = status
    report.reason = 'synthetic input cannot be compared'
    report.metrics = null
    if (replayStatus !== 'ready') {
      report.replay = { ...report.replay, status: replayStatus, reason: report.reason, baseline: null, protected: null }
      report.provenance.evaluated_operations = 0
    }
    report.provenance.scenario.manifest.data_sha256 = '0'.repeat(64)
    report.provenance.configuration_sha256 = sha256(scenarioBytes(report.provenance.scenario))
    const bytes = Buffer.from(JSON.stringify(report))
    descriptor.result.status = status
    descriptor.result.provenance.configuration_sha256 = report.provenance.configuration_sha256
    descriptor.result.artifact.sha256 = sha256(bytes)
    descriptor.result.artifact.byte_length = bytes.length
    const validation = verifyLabEvaluation(bytes, descriptor)
    if (replayStatus === 'failed') assert.equal((await validation).comparison, null)
    else await assert.rejects(validation, /manifest data digest/u)
  }
})
