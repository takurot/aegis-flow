import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import {
  MAX_EVALUATION_BYTES,
  isPublishableLabArtifact,
  parseLabDescriptor,
  verifyLabEvaluation,
} from '../schemas/lab-artifacts.mjs'

const fixtures = new URL('../schemas/fixtures/lab/', import.meta.url)
const readyBytes = await readFile(new URL('synthetic-demo-v1.json', fixtures))
const holdBytes = await readFile(new URL('synthetic-hold-v1.json', fixtures))
const rawEvaluation = await readFile(new URL('synthetic-demo-v1.evaluation.json', fixtures))
const read = bytes => JSON.parse(bytes.toString('utf8'))
const encode = value => Buffer.from(JSON.stringify(value))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function replaceEvaluation(descriptor, bytes) {
  return {
    ...descriptor,
    result: {
      ...descriptor.result,
      artifact: { ...descriptor.result.artifact, sha256: sha256(bytes), byte_length: bytes.length },
    },
  }
}

test('the candidate report binds original ready CLI bytes and exact comparison', async () => {
  const descriptor = parseLabDescriptor(readyBytes)
  const validated = await verifyLabEvaluation(rawEvaluation, descriptor)
  assert.equal(descriptor.id, 'synthetic-demo')
  assert.equal(descriptor.version, 1)
  assert.equal(descriptor.result.artifact.sha256, sha256(rawEvaluation))
  assert.equal(isPublishableLabArtifact(descriptor), false)
  assert.equal(validated.status, 'ready')
  assert.deepEqual(validated.comparison.metrics.attack_borrowed_usd_8, {
    baseline: '5000000000', protected: '0',
  })
  for (const name of ['normal_friction', 'liquidation_interference']) {
    assert.equal(validated.comparison.metrics[name].status, 'N/A')
    assert.equal(validated.comparison.metrics[name].denominator, '0')
  }
  assert.equal(validated.comparison.replay.baseline.outcomes.length, 4)
  assert.equal(validated.downloadBytes, null)
})

test('the synthetic candidate HOLD preserves reasons with no comparison payload', () => {
  const descriptor = parseLabDescriptor(holdBytes)
  assert.equal(descriptor.result.type, 'backtest_candidate')
  assert.equal(descriptor.result.status, 'hold')
  assert.equal(descriptor.data_kind, 'synthetic')
  assert.ok(descriptor.result.summary.reasons.length)
  for (const field of ['artifact', 'metrics', 'replay']) assert.ok(!(field in descriptor.result))
  assert.equal(isPublishableLabArtifact(descriptor), false)
})

test('unknown versions, duplicate keys, corrupt UTF-8, and oversized descriptors fail', () => {
  const descriptor = read(readyBytes)
  assert.throws(() => parseLabDescriptor(encode({ ...descriptor, schema_version: 2 })), /version/u)
  const duplicate = readyBytes.toString().replace('"schema_version": 1,', '"schema_version": 2, "schema_version": 1,')
  assert.throws(() => parseLabDescriptor(Buffer.from(duplicate)), /duplicate/u)
  assert.throws(() => parseLabDescriptor(Buffer.from([0x22, 0xc0, 0x22])), /UTF-8/u)
  assert.throws(() => parseLabDescriptor(Buffer.alloc(MAX_EVALUATION_BYTES + 1)), /size/u)
  assert.throws(() => parseLabDescriptor(Buffer.from('{')), /JSON/u)
  assert.throws(() => parseLabDescriptor(encode({ ...descriptor, extra: true })), /fields/u)
})

test('stable version, path, and publication rules fail closed', async () => {
  const descriptor = read(readyBytes)
  for (const path of ['../private.json', 'synthetic-demo-v2.evaluation.json', '//example.invalid/data.json']) {
    const result = { ...descriptor.result, artifact: { ...descriptor.result.artifact, path } }
    assert.throws(() => parseLabDescriptor(encode({ ...descriptor, result })), /path/u)
  }

  const approval = { reference: 'docs/review.json', approved_at_unix: 42 }
  const publication = { ...descriptor.publication, status: 'approved', approval }
  const approved = parseLabDescriptor(encode({ ...descriptor, publication }))
  assert.equal(isPublishableLabArtifact(approved), true)
  const { downloadBytes } = await verifyLabEvaluation(rawEvaluation, approved)
  assert.deepEqual(Buffer.from(downloadBytes), rawEvaluation)

  const replacement = { id: descriptor.id, version: 2 }
  const withdrawal = { reason: 'Withdrawn fixture', withdrawn_at_unix: 43 }
  const withdrawn = { ...publication, status: 'withdrawn', withdrawal, replacement }
  assert.throws(() => parseLabDescriptor(encode({ ...descriptor, publication: withdrawn })), /withdrawn/u)
  const tombstone = parseLabDescriptor(encode({ ...descriptor, publication: withdrawn, result: null }))
  assert.equal(isPublishableLabArtifact(tombstone), false)
  assert.throws(() => parseLabDescriptor(encode({ ...descriptor, publication: {
    ...publication, replacement: { id: descriptor.id, version: 1 },
  } })), /replacement/u)
})

test('source digests must cover the inputs declared by the descriptor', () => {
  for (const bytes of [readyBytes, holdBytes]) {
    const descriptor = read(bytes)
    const sources = descriptor.sources.map(source => ({ ...source, sha256: null }))
    assert.throws(() => parseLabDescriptor(encode({ ...descriptor, sources })), /source/u)
  }
})

test('byte mismatch, malformed evaluation shape and inconsistent provenance are rejected', async () => {
  const descriptor = read(readyBytes)
  const changedBytes = Buffer.from(rawEvaluation)
  changedBytes[changedBytes.length - 1] = 32
  await assert.rejects(verifyLabEvaluation(changedBytes, descriptor), /hash/u)
  await assert.rejects(verifyLabEvaluation(rawEvaluation.subarray(1), descriptor), /size/u)
  await assert.rejects(verifyLabEvaluation(Buffer.alloc(MAX_EVALUATION_BYTES + 1), descriptor), /size/u)
  for (const [expected, edit] of [
    [/fields/u, r => ({ ...r, metrics: {} })],
    [/provenance/u, r => ({ ...r, provenance: { ...r.provenance, code_sha256: 'a'.repeat(64) } })],
    [/status/u, r => ({ ...r, status: 'hold', reason: 'x', metrics: null })],
  ]) {
    const bytes = encode(edit(read(rawEvaluation)))
    await assert.rejects(verifyLabEvaluation(bytes, replaceEvaluation(descriptor, bytes)), expected)
  }
})

test('a candidate cannot pair different operations or change the bound scenario', async () => {
  const descriptor = read(readyBytes)
  const wrongReplay = read(rawEvaluation)
  wrongReplay.replay.protected.outcomes[0].market = 'other-market'
  const replayBytes = encode(wrongReplay)
  await assert.rejects(verifyLabEvaluation(replayBytes, replaceEvaluation(descriptor, replayBytes)), /unpaired/u)

  const wrongScenario = read(rawEvaluation)
  wrongScenario.provenance.scenario.initial_state = 'not a checkpoint'
  const scenarioBytes = encode(wrongScenario)
  await assert.rejects(verifyLabEvaluation(scenarioBytes, replaceEvaluation(descriptor, scenarioBytes)), /checkpoint/u)

  const wrongDigest = read(rawEvaluation)
  wrongDigest.provenance.scenario.price_policy = 'changed valuation policy'
  const digestBytes = encode(wrongDigest)
  await assert.rejects(verifyLabEvaluation(digestBytes, replaceEvaluation(descriptor, digestBytes)), /configuration hash/u)
})

test('safe integer tokens are exact and oversized and rounded numeric tokens are rejected', async () => {
  const descriptor = read(readyBytes)
  const expected = rawEvaluation.toString().replace(/"(end_timestamp|timestamp)": 110/gu, '"$1": 9007199254740991')
  assert.notEqual(expected, rawEvaluation.toString())
  const safe = Buffer.from(expected)
  const result = await verifyLabEvaluation(safe, replaceEvaluation(descriptor, safe))
  assert.equal(result.comparison.metrics.observation.end_timestamp, Number.MAX_SAFE_INTEGER)
  for (const number of ['9007199254740993', '9007199254740991.1', '1e309', '0.0000']) {
    const bytes = Buffer.from(expected.replace('9007199254740991', number))
    await assert.rejects(verifyLabEvaluation(bytes, replaceEvaluation(descriptor, bytes)), /integer/u)
  }
})

test('a top-level FAILED suppresses an internally ready replay and cannot be published', async () => {
  const descriptor = read(readyBytes)
  const ready = read(rawEvaluation)
  assert.equal(ready.replay.status, 'ready')
  const bytes = encode({ ...ready, status: 'failed', reason: 'synthetic inconsistency', metrics: null })
  const failed = replaceEvaluation({ ...descriptor, result: { ...descriptor.result, status: 'failed' } }, bytes)
  const result = await verifyLabEvaluation(bytes, parseLabDescriptor(encode(failed)))
  assert.deepEqual(result, { status: 'failed', reason: 'synthetic inconsistency', comparison: null, downloadBytes: null })
  assert.equal(isPublishableLabArtifact(failed), false)
  const approved = { ...failed.publication, status: 'approved', approval: {
    reference: 'docs/review.json', approved_at_unix: 42,
  } }
  assert.throws(() => parseLabDescriptor(encode({ ...failed, publication: approved })), /failed/u)
})

test('a FAILED evaluation with an unavailable replay may have no replay digest', async () => {
  const descriptor = read(readyBytes)
  const ready = read(rawEvaluation)
  const reason = 'validation failed before starting a replay'
  const replay = { ...ready.replay, status: 'failed', reason, data_sha256: '', baseline: null, protected: null }
  const bytes = encode({ ...ready, status: 'failed', reason, metrics: null, replay })
  const failed = replaceEvaluation({ ...descriptor, result: { ...descriptor.result, status: 'failed' } }, bytes)
  const result = await verifyLabEvaluation(bytes, parseLabDescriptor(encode(failed)))
  assert.deepEqual(result, { status: 'failed', reason, comparison: null, downloadBytes: null })
})
