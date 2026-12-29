import { digest, fields, requireLab, text, textList, uint } from './lab-json.mjs'

const READY_OPERATIONS = ['supply', 'borrow', 'repay', 'withdraw']
const SHARED_OUTCOME_FIELDS = ['block', 'transaction_index', 'log_index', 'timestamp', 'user', 'market',
  'asset', 'kind', 'label', 'intent_id', 'attempt_id', 'requested_amount']
const UINT_STRING = /^[0-9]{1,4096}$/u
const RATIO_STRING = /^(?:0|-?[1-9][0-9]{0,4095})$/u

const quantity = value => typeof value === 'string' && UINT_STRING.test(value)
const nullableText = value => value === null || text(value)
const u32 = value => uint(value) && value <= 4294967295

function validateRate(rate, name, hasIntentFields = false) {
  const intentCounts = ['censored', 'success_within_horizon', 'unsuccessful_within_horizon',
    'success_only_after_horizon', 'baseline_unsuccessful_intents']
  const intentExplanations = ['censored_reason', 'identity_evidence', 'deduplication']
  const intentFields = [...intentCounts, ...intentExplanations]
  const basicFields = ['numerator', 'denominator', 'status', 'reason']
  fields(rate, basicFields, name, hasIntentFields ? intentFields : [])
  requireLab(typeof rate.numerator === 'string' && RATIO_STRING.test(rate.numerator)
    && quantity(rate.denominator) && (rate.denominator === '0' || !rate.denominator.startsWith('0')), `${name} ratio`)
  requireLab(rate.denominator === '0' ? rate.status === 'N/A' && text(rate.reason)
    : rate.status === 'available' && rate.reason === null, `${name} status contradicts denominator`)
  if (Object.keys(rate).length > basicFields.length) {
    requireLab(intentCounts.every(key => uint(rate[key])) && intentExplanations.every(key => text(rate[key])),
      'incomplete normal intent metrics')
  }
}

function validateMetrics(metrics) {
  const rates = ['attack_prevention', 'normal_friction', 'observed_transaction_rejection', 'liquidation_interference', 'coverage']
  fields(metrics, [...rates, 'attack_borrowed_usd_8', 'normal_baseline_rejected_attempts', 'unknown_borrow_attempts',
    'coverage_scope', 'units', 'unjudged', 'observation', 'interpretation'], 'metrics')
  for (const name of rates) validateRate(metrics[name], name, name === 'normal_friction')
  const { attack_borrowed_usd_8: amounts, observation, units, unjudged } = metrics
  fields(amounts, ['baseline', 'protected'], 'borrowed amounts')
  requireLab(quantity(amounts.baseline) && quantity(amounts.protected), 'invalid borrowed amount')
  const baseline = BigInt(amounts.baseline)
  const prevented = baseline - BigInt(amounts.protected)
  const prevention = metrics.attack_prevention
  requireLab(BigInt(prevention.denominator) === baseline && BigInt(prevention.numerator) === prevented,
    'contradictory borrowed totals')
  fields(observation, ['start_block', 'end_block', 'end_timestamp'], 'observation')
  requireLab(uint(observation.start_block) && uint(observation.end_block) && uint(observation.end_timestamp)
    && observation.start_block <= observation.end_block, 'invalid observation range')
  fields(units, ['attack_prevention', 'normal_friction', 'observed_transaction_rejection'], 'units')
  fields(unjudged, ['attack_prevention', 'normal_friction', 'liquidation_interference'], 'unjudged counts')
  requireLab(Object.values(units).every(text) && uint(unjudged.attack_prevention) && uint(unjudged.normal_friction)
    && text(unjudged.liquidation_interference) && uint(metrics.normal_baseline_rejected_attempts)
    && uint(metrics.unknown_borrow_attempts) && text(metrics.coverage_scope) && text(metrics.interpretation),
  'invalid metrics metadata')
}

function validateOutcome(outcome) {
  fields(outcome, [...SHARED_OUTCOME_FIELDS, 'accepted', 'reason', 'charge_usd_8', 'borrowed_usd_8'], 'replay outcome')
  requireLab(uint(outcome.block) && uint(outcome.timestamp) && u32(outcome.transaction_index) && u32(outcome.log_index)
    && text(outcome.user) && text(outcome.market) && text(outcome.asset) && READY_OPERATIONS.includes(outcome.kind)
    && ['unknown', 'normal', 'attack'].includes(outcome.label) && nullableText(outcome.intent_id)
    && nullableText(outcome.attempt_id) && quantity(outcome.requested_amount) && quantity(outcome.charge_usd_8)
    && quantity(outcome.borrowed_usd_8) && typeof outcome.accepted === 'boolean'
    && (outcome.accepted ? outcome.reason === null : text(outcome.reason)), 'invalid replay outcome values')
}

function checkSnapshot(snapshot) {
  fields(snapshot, ['block', 'block_hash', 'timestamp', 'markets', 'positions', 'user_limits'], 'checkpoint')
  requireLab(uint(snapshot.block) && digest(snapshot.block_hash) && uint(snapshot.timestamp)
    && Array.isArray(snapshot.markets) && Array.isArray(snapshot.positions) && Array.isArray(snapshot.user_limits),
  'invalid replay checkpoint')
}

function checkOrdering(previous, outcome) {
  if (!previous) return
  const movesForward = outcome.block > previous.block
    || (outcome.block === previous.block && (outcome.transaction_index > previous.transaction_index
      || (outcome.transaction_index === previous.transaction_index && outcome.log_index > previous.log_index)))
  requireLab(movesForward && outcome.timestamp >= previous.timestamp, 'invalid replay outcome order')
}

function validateReadyReplay(replay, report) {
  const { baseline, protected: protectedRun } = replay
  const { observation, coverage } = report.metrics
  for (const run of [baseline, protectedRun]) {
    fields(run, ['outcomes', 'checkpoint'], 'replay run')
    requireLab(Array.isArray(run.outcomes), 'invalid replay outcomes')
    checkSnapshot(run.checkpoint)
    requireLab(run.checkpoint.block === observation.end_block && run.checkpoint.timestamp === observation.end_timestamp,
      'checkpoint disagrees with observation end')
  }
  requireLab(baseline.outcomes.length === protectedRun.outcomes.length
    && baseline.outcomes.length === report.provenance.evaluated_operations
    && baseline.outcomes.length === report.provenance.target_operations
    && BigInt(coverage.numerator) === BigInt(baseline.outcomes.length)
    && BigInt(coverage.denominator) === BigInt(report.provenance.target_operations), 'inconsistent replay coverage')
  for (const [index, outcome] of baseline.outcomes.entries()) {
    const protectedOutcome = protectedRun.outcomes[index]
    validateOutcome(outcome)
    validateOutcome(protectedOutcome)
    requireLab(SHARED_OUTCOME_FIELDS.every(field => outcome[field] === protectedOutcome[field]), 'unpaired replay outcome')
    requireLab(outcome.block >= observation.start_block && outcome.block <= observation.end_block
      && outcome.timestamp <= observation.end_timestamp, 'replay outside observation range')
    checkOrdering(baseline.outcomes[index - 1], outcome)
  }
}

function validateReadyScenario({ scenario, data_sha256: dataHash }, observation) {
  const { manifest, initial_state: initialState, interest_indices: indices, settings } = scenario
  fields(manifest, ['schema_version', 'checkpoint_source', 'initial_state_sha256', 'finalized_block', 'intent_policy',
    'chain_id', 'start_block', 'end_block', 'source', 'retrieved_at', 'label_source', 'data_sha256', 'missing'], 'scenario manifest')
  requireLab(manifest.schema_version === 2 && uint(manifest.chain_id) && manifest.chain_id > 0
    && uint(manifest.finalized_block) && manifest.finalized_block >= manifest.end_block
    && manifest.start_block === observation.start_block && manifest.end_block === observation.end_block
    && manifest.data_sha256 === dataHash && digest(manifest.initial_state_sha256) && uint(manifest.retrieved_at)
    && text(manifest.checkpoint_source) && text(manifest.source) && text(manifest.label_source)
    && Array.isArray(manifest.missing) && manifest.missing.length === 0, 'inconsistent scenario manifest')
  checkSnapshot(initialState)
  requireLab(initialState.block < observation.start_block, 'initial checkpoint follows observation start')
  for (const setting of settings) {
    fields(setting, ['market', 'asset', 'ltv_bps', 'liquidation_threshold_bps', 'decimals'], 'scenario setting')
    requireLab(text(setting.market) && text(setting.asset) && uint(setting.ltv_bps)
      && (setting.liquidation_threshold_bps === null || uint(setting.liquidation_threshold_bps))
      && (setting.decimals === null || uint(setting.decimals)), 'invalid scenario setting')
  }
  for (const index of indices) {
    fields(index, ['market', 'asset', 'block', 'index'], 'scenario interest index')
    requireLab(text(index.market) && text(index.asset) && uint(index.block) && quantity(index.index),
      'invalid scenario interest index')
  }
}

function validateProvenance(provenance, expected, status) {
  const base = ['manifest_sha256', 'data_sha256', 'package_version', 'code_sha256', 'code_scope', 'seed', 'randomness']
  const scenarioFields = ['configuration_sha256', 'scenario', 'target_operations', 'evaluated_operations']
  fields(provenance, base, 'evaluation provenance', scenarioFields)
  requireLab(Object.entries(expected).every(([key, value]) => (provenance[key] ?? null) === value)
    && text(provenance.package_version) && text(provenance.code_scope) && text(provenance.randomness)
    && provenance.seed === null, 'evaluation provenance differs from descriptor')
  if (status === 'ready' || scenarioFields.some(key => Object.hasOwn(provenance, key))) {
    requireLab(digest(provenance.configuration_sha256) && uint(provenance.target_operations)
      && uint(provenance.evaluated_operations) && provenance.evaluated_operations <= provenance.target_operations,
    'invalid configuration provenance')
    fields(provenance.scenario, ['manifest', 'settings', 'initial_state', 'interest_indices', 'price_policy', 'retry_policy'],
      'evaluation scenario')
    requireLab(Array.isArray(provenance.scenario.settings) && Array.isArray(provenance.scenario.interest_indices)
      && text(provenance.scenario.price_policy) && text(provenance.scenario.retry_policy), 'invalid evaluation scenario')
  }
}

export function readEvaluationReport(report, expectedStatus, provenance) {
  fields(report, ['status', 'reason', 'provenance', 'metrics', 'replay'], 'evaluation report')
  requireLab(report.status === expectedStatus, 'evaluation status differs from descriptor')
  validateProvenance(report.provenance, provenance, report.status)
  const { replay } = report
  fields(replay, ['status', 'reason', 'data_sha256', 'assumptions', 'baseline', 'protected'], 'evaluation replay')
  const internalReady = replay.status === 'ready'
  requireLab((replay.status === report.status || (report.status === 'failed' && internalReady))
    && (replay.data_sha256 === provenance.data_sha256 || (!internalReady && replay.data_sha256 === ''))
    && textList(replay.assumptions), 'inconsistent replay metadata')
  if (!internalReady) {
    requireLab(text(replay.reason) && replay.baseline === null && replay.protected === null, 'unexpected unavailable replay')
  }
  if (report.status === 'ready') {
    requireLab(report.reason === null && replay.status === 'ready' && replay.reason === null, 'inconsistent ready status')
    validateMetrics(report.metrics)
    validateReadyScenario(report.provenance, report.metrics.observation)
    validateReadyReplay(replay, report)
  } else {
    requireLab(text(report.reason) && report.metrics === null, 'non-ready evaluation must not include metrics')
  }
  return report
}

// The Rust CLI hashes serde_json's key-sorted, compact scenario value.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function scenarioBytes(scenario) {
  return new TextEncoder().encode(canonicalJson(scenario))
}
