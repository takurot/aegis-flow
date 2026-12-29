import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import {
  MAX_DESCRIPTOR_BYTES,
  MAX_EVALUATION_BYTES,
  isPublishableLabArtifact,
  parseLabDescriptor,
  verifyLabEvaluation,
} from '../schemas/lab-artifacts.mjs'
import { scenarioBytes } from '../schemas/lab-evaluation.mjs'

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

function bindReport(report, { changedScenario = false, changedCheckpoint = false, status = report.status } = {}) {
  const descriptor = read(readyBytes)
  descriptor.result.status = status
  if (changedCheckpoint) {
    const scenario = report.provenance.scenario
    scenario.manifest.initial_state_sha256 = sha256(scenarioBytes(scenario.initial_state))
  }
  if (changedScenario || changedCheckpoint) {
    const configurationHash = sha256(scenarioBytes(report.provenance.scenario))
    report.provenance.configuration_sha256 = configurationHash
    descriptor.result.provenance.configuration_sha256 = configurationHash
  }
  const bytes = encode(report)
  return { bytes, descriptor: replaceEvaluation(descriptor, bytes) }
}

function intentMetric(overrides = {}) {
  return {
    status: 'available', numerator: '1', denominator: '1', reason: null,
    censored: 0, success_within_horizon: 0, unsuccessful_within_horizon: 1,
    success_only_after_horizon: 0, baseline_unsuccessful_intents: 0,
    identity_evidence: 'synthetic request identifier', censored_reason: 'observation ends before horizon',
    deduplication: 'one count per intent', ...overrides,
  }
}

function addIntentPolicy(report, horizon = 10) {
  report.provenance.scenario.manifest.intent_policy = {
    horizon_seconds: horizon, retry_interval_seconds: 1, max_attempts: 3,
    identity_evidence: 'synthetic request identifier',
  }
}

function makeBorrowNormal(report, withIds) {
  for (const run of [report.replay.baseline, report.replay.protected]) {
    const borrow = run.outcomes[1]
    borrow.label = 'normal'
    if (withIds) {
      borrow.intent_id = 'loan-1'
      borrow.attempt_id = 'attempt-1'
    }
  }
  const { metrics } = report
  metrics.attack_borrowed_usd_8 = { baseline: '0', protected: '0' }
  metrics.attack_prevention = { status: 'N/A', numerator: '0', denominator: '0', reason: 'no baseline attack borrowing' }
  metrics.observed_transaction_rejection = { status: 'available', numerator: '1', denominator: '1', reason: null }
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
  assert.deepEqual(Object.keys(validated.comparison.replay.baseline.checkpoint), ['block', 'block_hash', 'timestamp'])
  assert.deepEqual(Object.keys(validated.comparison.provenance.scenario.initial_state), ['block', 'block_hash', 'timestamp'])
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
  assert.throws(() => parseLabDescriptor(Buffer.alloc(MAX_DESCRIPTOR_BYTES + 1)), /size/u)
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

test('a digest changed while verification is pending cannot authorize other input bytes', async () => {
  const descriptor = read(readyBytes)
  const changed = Buffer.from(rawEvaluation)
  changed[changed.length - 1] = 32
  const pending = verifyLabEvaluation(changed, descriptor)
  descriptor.result.artifact.sha256 = sha256(changed)
  await assert.rejects(pending, /hash/u)
})

test('attack borrowing metrics must match the validated rows', async () => {
  const report = read(rawEvaluation)
  report.metrics.attack_borrowed_usd_8.protected = '5000000000'
  report.metrics.attack_prevention.numerator = '0'
  const { bytes, descriptor } = bindReport(report)
  await assert.rejects(verifyLabEvaluation(bytes, descriptor), /replay.*borrow/u)
})

test('two accepted copies of the same borrow must have the same valuation', async () => {
  const report = read(rawEvaluation)
  Object.assign(report.replay.protected.outcomes[1], { accepted: true, reason: null, borrowed_usd_8: '4000000000' })
  report.metrics.attack_borrowed_usd_8.protected = '4000000000'
  report.metrics.attack_prevention.numerator = '1000000000'
  const { bytes, descriptor } = bindReport(report)
  await assert.rejects(verifyLabEvaluation(bytes, descriptor), /valuation/u)
})

test('same-block accepted borrowing cannot have two valuations', async () => {
  for (const crossMarket of [false, true]) {
    const report = read(rawEvaluation)
    const runs = [report.replay.baseline, report.replay.protected]
    const scenario = report.provenance.scenario
    if (crossMarket) {
      function addMarket(snapshot) {
        const existing = snapshot.markets[0]
        snapshot.markets.push({ ...existing, market: 'other-pool',
          settings: existing.settings.map(setting => ({ ...setting, market: 'other-pool' })) })
      }
      addMarket(scenario.initial_state)
      for (const run of runs) addMarket(run.checkpoint)
      scenario.settings.push({ ...scenario.settings[0], market: 'other-pool' })
      scenario.interest_indices.push(...scenario.interest_indices.map(row => ({ ...row, market: 'other-pool' })))
    }
    for (const run of runs) {
      const previous = run.outcomes[1]
      run.outcomes[2] = { ...previous, transaction_index: previous.transaction_index + 1,
        market: crossMarket ? 'other-pool' : previous.market, accepted: true, reason: null, borrowed_usd_8: '1' }
    }
    report.metrics.attack_borrowed_usd_8 = { baseline: '5000000001', protected: '1' }
    report.metrics.attack_prevention = { ...report.metrics.attack_prevention, numerator: '5000000000', denominator: '5000000001' }
    const { bytes, descriptor } = bindReport(report, { changedCheckpoint: crossMarket })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), /valuation/u)
  }
})

test('normal-friction availability and counts follow paired attempts and the observation horizon', async () => {
  const cases = [
    report => addIntentPolicy(report),
    report => {
      addIntentPolicy(report)
      makeBorrowNormal(report, false)
    },
    report => {
      addIntentPolicy(report, 11)
      makeBorrowNormal(report, true)
    },
  ]
  for (const edit of cases) {
    const report = read(rawEvaluation)
    edit(report)
    report.metrics.normal_friction = intentMetric()
    const { bytes, descriptor } = bindReport(report, { changedScenario: true })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), /friction/u)
  }

  const report = read(rawEvaluation)
  addIntentPolicy(report)
  makeBorrowNormal(report, true)
  report.metrics.normal_friction = intentMetric()
  const eligible = bindReport(report, { changedScenario: true })
  assert.equal((await verifyLabEvaluation(eligible.bytes, eligible.descriptor)).comparison.metrics.normal_friction.numerator, '1')
  report.metrics.normal_friction.numerator = '0'
  const changed = bindReport(report, { changedScenario: true })
  await assert.rejects(verifyLabEvaluation(changed.bytes, changed.descriptor), /friction/u)

  addIntentPolicy(report, 11)
  report.metrics.normal_friction = intentMetric({
    status: 'N/A', numerator: '0', denominator: '0', reason: 'no fully observed normal intents',
    censored: 1, unsuccessful_within_horizon: 0,
  })
  const censored = bindReport(report, { changedScenario: true })
  assert.equal((await verifyLabEvaluation(censored.bytes, censored.descriptor)).comparison.metrics.normal_friction.censored, 1)
})

test('borrow intent identity and retry bounds apply across all labels', async () => {
  for (const [secondUser, max, expected] of [
    ['different-user', 3, /intent identity/u],
    ['alice', 1, /retry policy/u],
    ['alice', 3, /retry policy/u],
  ]) {
    const report = read(rawEvaluation)
    addIntentPolicy(report)
    report.provenance.scenario.manifest.intent_policy.max_attempts = max
    for (const run of [report.replay.baseline, report.replay.protected]) {
      Object.assign(run.outcomes[1], { intent_id: 'attack-loan', attempt_id: 'attempt-1' })
      Object.assign(run.outcomes[2], { user: secondUser, kind: 'borrow', label: 'attack', requested_amount: '050000000',
        intent_id: 'attack-loan', attempt_id: 'attempt-2', borrowed_usd_8: '5000000000' })
    }
    const { bytes, descriptor } = bindReport(report, { changedScenario: true })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('no ready comparison for empty, impossible or inconsistent operations', async () => {
  const pairs = report => [report.replay.baseline.outcomes, report.replay.protected.outcomes]
  const cases = [
    [/coverage/u, report => {
      report.replay.baseline.outcomes = []
      report.replay.protected.outcomes = []
      report.metrics.coverage = { status: 'N/A', numerator: '0', denominator: '0', reason: 'no data' }
      report.provenance.evaluated_operations = 0
      report.provenance.target_operations = 0
    }],
    [/order|transaction/u, report => pairs(report).forEach(rows => { rows[1].transaction_index = 0 })],
    [/order|timestamp/u, report => pairs(report).forEach(rows => { rows[0].timestamp = 99 })],
    [/setting/u, report => pairs(report).forEach(rows => { rows[0].market = 'outside-scope' })],
    [/identity|attempt/u, report => pairs(report).forEach(rows => { rows[0].attempt_id = 'unbound-attempt' })],
    [/amount/u, report => pairs(report).forEach(rows => { rows[3].borrowed_usd_8 = '1' })],
    [/amount/u, report => pairs(report).forEach(rows => { rows[0].requested_amount = '0' })],
    [/amount/u, report => { report.replay.protected.outcomes[1].charge_usd_8 = '1' }],
    [/amount/u, report => { report.replay.protected.outcomes[0].charge_usd_8 = '1' }],
    [/amount/u, report => { report.replay.protected.outcomes[2].charge_usd_8 = '1' }],
    [/amount/u, report => { report.replay.baseline.outcomes[0].charge_usd_8 = '1' }],
    [/charge/u, report => { report.replay.protected.outcomes[3].charge_usd_8 = '3000000001' }],
    [/reason/u, report => { report.replay.baseline.outcomes[3].reason = 'bucket_exhausted' }],
    [/reason/u, report => {
      Object.assign(report.replay.protected.outcomes[0], { accepted: false, reason: 'insufficient_supply' })
    }],
    [/checkpoint.*hash/u, report => { report.replay.protected.checkpoint.block_hash = 'a'.repeat(64) }],
    [/checkpoint.*hash/u, report => {
      for (const run of [report.replay.baseline, report.replay.protected]) run.checkpoint.block_hash = 'a'.repeat(64)
    }],
  ]
  for (const [expected, edit] of cases) {
    const report = read(rawEvaluation)
    edit(report)
    const { bytes, descriptor } = bindReport(report)
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('an accepted borrow cannot be charged above its value even below bucket capacity', async () => {
  const report = read(rawEvaluation)
  const market = report.provenance.scenario.initial_state.markets[0]
  market.limiter.capacity_usd_8 = '9000000000'
  for (const run of [report.replay.baseline, report.replay.protected]) {
    run.checkpoint.markets[0].limiter.capacity_usd_8 = market.limiter.capacity_usd_8
  }
  report.provenance.scenario.manifest.initial_state_sha256 = sha256(scenarioBytes(report.provenance.scenario.initial_state))
  Object.assign(report.replay.protected.outcomes[1], { accepted: true, reason: null,
    borrowed_usd_8: '5000000000', charge_usd_8: '5000000001' })
  report.metrics.attack_borrowed_usd_8.protected = '5000000000'
  report.metrics.attack_prevention.numerator = '0'
  const { bytes, descriptor } = bindReport(report, { changedScenario: true })
  await assert.rejects(verifyLabEvaluation(bytes, descriptor), /charge/u)
})

test('ready inputs bind complete index history, market settings, and originating checkpoint', async () => {
  const cases = [
    [/interest index/u, scenario => { scenario.interest_indices = [] }],
    [/interest index/u, scenario => { scenario.interest_indices[1].block = 10 }],
    [/interest index/u, scenario => { scenario.interest_indices[1].block = 12 }],
    [/interest index/u, scenario => { scenario.interest_indices[1].market = 'other-market' }],
    [/interest index/u, scenario => { scenario.interest_indices[1].index = '0' }],
    [/interest index/u, scenario => { scenario.interest_indices[1].index = '1' }],
    [/setting/u, scenario => { scenario.settings = [] }],
    [/setting/u, scenario => { scenario.settings[0].decimals = null }],
    [/setting/u, scenario => { scenario.settings[0].ltv_bps = 8100 }],
    [/checkpoint.*hash/u, scenario => { scenario.initial_state.timestamp = 91 }],
    [/checkpoint/u, scenario => { scenario.initial_state.block = 8 }],
    [/observation/u, scenario => { scenario.manifest.retrieved_at = 109 }],
  ]
  for (const [expected, edit] of cases) {
    const report = read(rawEvaluation)
    edit(report.provenance.scenario)
    const { bytes, descriptor } = bindReport(report, { changedScenario: true })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('ready initial checkpoints need complete prices and valid fixed-limiter state', async () => {
  const cases = [
    [/checkpoint price/u, market => { market.prices = [] }],
    [/checkpoint price/u, market => { market.prices.push({ ...market.prices[0] }) }],
    [/checkpoint price/u, market => { market.prices[0].asset = 'unconfigured-asset' }],
    [/checkpoint price/u, market => { market.prices[0].block += 1 }],
    [/checkpoint price/u, market => { market.prices[0].usd_8 = 0 }],
    [/fixed limiter/u, market => { delete market.limiter.used_usd_8 }],
    [/fixed limiter/u, market => { market.limiter.used_usd_8 = 1 }],
    [/fixed limiter/u, market => { market.limiter.used_usd_8 = '3000000001' }],
    [/fixed limiter/u, market => { market.limiter.epoch_start = 100 }],
  ]
  for (const [expected, edit] of cases) {
    const report = read(rawEvaluation)
    edit(report.provenance.scenario.initial_state.markets[0])
    const { bytes, descriptor } = bindReport(report, { changedCheckpoint: true })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('ready snapshots enforce lot, claim, debt and fixed-market constraints', async () => {
  const lot = { id: 'opening-lot', asset: 'example-usdt', amount: '10', supplied_at: 80, matures_at: 100, claims: [] }
  const position = { user: 'unrelated-user', market: 'example-pool', lots: [], debts: [] }
  const claim = { id: 'retained-claim', amount: '1', evidence: ['synthetic opening state'] }
  const basis = '2000000000000000000000000000'
  const debt = { asset: 'example-usdt', amount: '2', as_of: 90, interest_index: basis,
    shares: { numerator: '1', denominator: '1000000000000000000000000000' } }
  const cases = [
    [/claim-bearing.*withdraw/u, snapshot => { snapshot.positions.push({ ...position, lots: [{ ...lot, claims: [claim] }] }) }],
    [/checkpoint lot/u, snapshot => { snapshot.positions.push({ ...position, lots: [{ ...lot, amount: 10 }] }) }],
    [/claim.*amount/u, snapshot => {
      snapshot.positions.push({ ...position, lots: [{ ...lot, claims: [{ ...claim, amount: '11' }] }] })
    }],
    [/checkpoint debt/u, snapshot => {
      const noShares = { ...debt }
      delete noShares.shares
      snapshot.positions.push({ ...position, debts: [noShares] })
    }],
    [/interest index.*checkpoint/u, snapshot => { snapshot.positions.push({ ...position, debts: [debt] }) }],
    [/checkpoint debt.*shares/u, snapshot => { snapshot.positions.push({ ...position, debts: [{ ...debt, amount: '3' }] }) }],
    [/user limit/u, snapshot => {
      snapshot.user_limits.push({ user: position.user, market: position.market, capacity_usd_8: '5', work: '0', last_update: 90 })
    }],
  ]
  for (const [expected, edit] of cases) {
    const report = read(rawEvaluation)
    edit(report.provenance.scenario.initial_state)
    const { bytes, descriptor } = bindReport(report, { changedCheckpoint: true })
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('approved reports cannot download inconsistent final checkpoints', async () => {
  for (const [expected, edit] of [
    [/checkpoint debt/u, position => { position.debts[0].amount = 40000000 }],
    [/checkpoint debt/u, position => { position.debts[0].shares.denominator = 'not-an-integer' }],
    [/checkpoint debt.*shares/u, position => { position.debts[0].amount = '40000001' }],
    [/duplicate checkpoint lot/u, position => { position.lots.push({ ...position.lots[0] }) }],
  ]) {
    const report = read(rawEvaluation)
    edit(report.replay.baseline.checkpoint.positions[0])
    const { bytes, descriptor } = bindReport(report)
    descriptor.publication.status = 'approved'
    descriptor.publication.approval = { reference: 'docs/review.json', approved_at_unix: 42 }
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('final checkpoints keep scenario settings and share their end-block market data', async () => {
  for (const [expected, edit] of [
    [/end-block interest index/u, replay => {
      replay.baseline.checkpoint.positions[0].debts[0].interest_index = '999999999999999999999999999'
    }],
    [/fixed-market configuration/u, replay => { replay.protected.checkpoint.markets[0].limiter.config_version += 1 }],
    [/fixed-market configuration/u, replay => { replay.protected.checkpoint.markets[0].limiter.duration += 1 }],
    [/fixed-market configuration/u, replay => { replay.protected.checkpoint.markets[0].limiter.capacity_usd_8 = '3000000001' }],
    [/fixed-market configuration/u, replay => { replay.protected.checkpoint.markets[0].seasoning_seconds += 1 }],
    [/end-block checkpoint price/u, replay => { replay.protected.checkpoint.markets[0].prices[0].usd_8 += 1 }],
  ]) {
    const report = read(rawEvaluation)
    edit(report.replay)
    const { bytes, descriptor } = bindReport(report)
    descriptor.publication.status = 'approved'
    descriptor.publication.approval = { reference: 'docs/review.json', approved_at_unix: 42 }
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), expected)
  }
})

test('unsupported metrics and impossible count rates cannot become available', async () => {
  const cases = [
    ['liquidation_interference', '1', '1'],
    ['normal_friction', '0', '2'],
    ['normal_friction', '-1', '2'],
    ['observed_transaction_rejection', '2', '1'],
  ]
  for (const [name, numerator, denominator] of cases) {
    const report = read(rawEvaluation)
    report.metrics[name] = { status: 'available', numerator, denominator, reason: null }
    const { bytes, descriptor } = bindReport(report)
    await assert.rejects(verifyLabEvaluation(bytes, descriptor), /friction|metric|rate|N\/A/u)
  }
})

test('safe integer tokens are exact and oversized and rounded numeric tokens are rejected', async () => {
  const report = read(rawEvaluation)
  report.provenance.scenario.manifest.retrieved_at = Number.MAX_SAFE_INTEGER
  const { bytes: safe, descriptor } = bindReport(report, { changedScenario: true })
  const result = await verifyLabEvaluation(safe, descriptor)
  assert.equal(result.comparison.provenance.scenario.manifest.retrieved_at, Number.MAX_SAFE_INTEGER)
  for (const number of ['9007199254740993', '9007199254740991.1', '1e309', '0.0000']) {
    const bytes = Buffer.from(safe.toString().replace('9007199254740991', number))
    await assert.rejects(verifyLabEvaluation(bytes, replaceEvaluation(descriptor, bytes)), /integer/u)
  }
})

test('an evaluation HOLD keeps its reason without accepting metrics or a ready replay', async () => {
  const hold = read(rawEvaluation)
  const reason = 'synthetic dataset has no complete observation'
  const readyReplay = hold.replay
  hold.status = 'hold'
  hold.reason = reason
  hold.metrics = null
  hold.provenance.evaluated_operations = 0
  hold.replay = { ...readyReplay, status: 'hold', reason, baseline: null, protected: null }
  const { bytes, descriptor } = bindReport(hold)
  assert.deepEqual(await verifyLabEvaluation(bytes, descriptor), { status: 'hold', reason, comparison: null, downloadBytes: null })
  for (const [bad, expected] of [
    [{ ...hold, metrics: {} }, /metrics/u],
    [{ ...hold, replay: readyReplay }, /replay/u],
    [{ ...hold, reason: 'different reason' }, /reason/u],
    [{ ...hold, provenance: { ...hold.provenance, evaluated_operations: 1 } }, /evaluated operations/u],
  ]) {
    const badBytes = encode(bad)
    await assert.rejects(verifyLabEvaluation(badBytes, replaceEvaluation(descriptor, badBytes)), expected)
  }
})

test('ready reports cannot omit model assumptions', async () => {
  const report = read(rawEvaluation)
  report.replay.assumptions = []
  const { bytes, descriptor } = bindReport(report)
  await assert.rejects(verifyLabEvaluation(bytes, descriptor), /assumptions/u)
})

test('a top-level FAILED suppresses an internally ready replay and cannot be published', async () => {
  const descriptor = read(readyBytes)
  const ready = read(rawEvaluation)
  assert.equal(ready.replay.status, 'ready')
  const bytes = encode({ ...ready, status: 'failed', reason: 'synthetic inconsistency', metrics: null })
  const failed = replaceEvaluation({ ...descriptor, result: { ...descriptor.result, status: 'failed' } }, bytes)
  const result = await verifyLabEvaluation(bytes, parseLabDescriptor(encode(failed)))
  assert.deepEqual(result, { status: 'failed', reason: 'synthetic inconsistency', comparison: null, downloadBytes: null })
  const missingRun = read(bytes)
  missingRun.replay.baseline = null
  const missingRunBytes = encode(missingRun)
  await assert.rejects(verifyLabEvaluation(missingRunBytes, replaceEvaluation(failed, missingRunBytes)), /replay run/u)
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
  const provenance = { ...ready.provenance, evaluated_operations: 0 }
  const bytes = encode({ ...ready, status: 'failed', reason, metrics: null, replay, provenance })
  const failed = replaceEvaluation({ ...descriptor, result: { ...descriptor.result, status: 'failed' } }, bytes)
  const result = await verifyLabEvaluation(bytes, parseLabDescriptor(encode(failed)))
  assert.deepEqual(result, { status: 'failed', reason, comparison: null, downloadBytes: null })
  const claimedReplay = read(bytes)
  claimedReplay.provenance.evaluated_operations = 1
  const claimedBytes = encode(claimedReplay)
  await assert.rejects(verifyLabEvaluation(claimedBytes, replaceEvaluation(failed, claimedBytes)), /evaluated operations/u)
})
