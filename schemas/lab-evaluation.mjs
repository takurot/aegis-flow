import { digest, fields, requireLab, text, textList, uint } from './lab-json.mjs'
import { checkpointHeader, quantity, validateReadyReplay, validateReadyRuns, validateReadyScenario } from './lab-replay.mjs'

const RATIO_STRING = /^(?:0|-?[1-9][0-9]{0,4095})$/u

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
  if (name !== 'attack_prevention') {
    const numerator = BigInt(rate.numerator)
    requireLab(numerator >= 0n && numerator <= BigInt(rate.denominator), `${name} count rate outside range`)
  }
  if (Object.keys(rate).length > basicFields.length) {
    requireLab(intentCounts.every(key => uint(rate[key])) && intentExplanations.every(key => text(rate[key])),
      'incomplete normal intent metrics')
  }
}

function unavailable(rate) {
  return rate.status === 'N/A' && rate.numerator === '0' && rate.denominator === '0'
}

function countIntentFriction(groups, policy, observationEnd) {
  let numerator = 0
  let denominator = 0
  const observedThrough = BigInt(observationEnd)
  const counts = {
    censored: 0, success_within_horizon: 0, unsuccessful_within_horizon: 0,
    success_only_after_horizon: 0, baseline_unsuccessful_intents: 0,
  }
  for (const attempts of groups.values()) {
    const first = attempts[0].baseline
    if (first.label !== 'normal') continue
    const deadline = BigInt(first.timestamp) + BigInt(policy.horizon_seconds)
    if (deadline > observedThrough) {
      counts.censored++
      continue
    }
    const window = attempts.filter(({ baseline }) => BigInt(baseline.timestamp) <= deadline)
    denominator++
    if (window.some(pair => pair.baseline.accepted && !pair.protected.accepted)) numerator++
    if (window.some(pair => pair.protected.accepted)) counts.success_within_horizon++
    else {
      counts.unsuccessful_within_horizon++
      if (attempts.some(pair => BigInt(pair.baseline.timestamp) > deadline && pair.protected.accepted)) {
        counts.success_only_after_horizon++
      }
    }
    if (!window.some(pair => pair.baseline.accepted)) counts.baseline_unsuccessful_intents++
  }
  return { ...counts, numerator: String(numerator), denominator: String(denominator) }
}

function validateNormalFriction(friction, totals, policy, observationEnd) {
  if (policy === null || totals.unidentifiedNormal > 0) {
    requireLab(unavailable(friction) && !Object.hasOwn(friction, 'censored'), 'normal-friction lacks verified intent grouping')
    return
  }
  const expected = countIntentFriction(totals.borrowIntents, policy, observationEnd)
  requireLab(Object.entries(expected).every(([key, value]) => friction[key] === value)
    && friction.identity_evidence === policy.identity_evidence, 'normal-friction counts differ from observed intent windows')
}

function validateReplayMetrics(metrics, totals, intentPolicy) {
  const { attack_borrowed_usd_8: attack, normal_friction: friction, observed_transaction_rejection: observed } = metrics
  requireLab(BigInt(attack.baseline) === totals.baselineAttack && BigInt(attack.protected) === totals.protectedAttack,
    'replay and reported attack borrowing totals differ')
  requireLab(unavailable(metrics.liquidation_interference), 'unsupported measurement must remain an N/A metric')
  validateNormalFriction(friction, totals, intentPolicy, metrics.observation.end_timestamp)
  requireLab(BigInt(observed.numerator) === BigInt(totals.normalExtraRejected)
    && BigInt(observed.denominator) === BigInt(totals.normal)
    && metrics.normal_baseline_rejected_attempts === totals.normalBaselineRejected
    && metrics.unknown_borrow_attempts === totals.unknown
    && metrics.unjudged.attack_prevention === totals.unknown && metrics.unjudged.normal_friction === totals.unknown,
    'replay and reported count metrics differ')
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
    && (replay.data_sha256 === provenance.data_sha256 || (!internalReady && replay.data_sha256 === '')), 'inconsistent replay metadata')
  requireLab(textList(replay.assumptions) && replay.assumptions.length > 0, 'invalid replay assumptions')
  if (internalReady || report.status === 'hold') {
    requireLab(report.provenance.scenario?.manifest?.data_sha256 === provenance.data_sha256,
      'embedded manifest data digest differs from evaluation')
  }
  if (internalReady) {
    requireLab(replay.reason === null, 'ready replay must have no failure reason')
    validateReadyRuns(replay, report.provenance)
  } else {
    requireLab(text(replay.reason) && replay.reason === report.reason && replay.baseline === null && replay.protected === null,
      'unavailable replay reason or outcome conflicts with evaluation')
    requireLab((report.provenance.evaluated_operations ?? 0) === 0, 'unavailable replay must have zero evaluated operations')
  }
  if (report.status === 'ready') {
    requireLab(report.reason === null && replay.status === 'ready' && replay.reason === null, 'inconsistent ready status')
    validateMetrics(report.metrics)
    const context = validateReadyScenario(report.provenance, report.metrics.observation)
    const totals = validateReadyReplay(replay, report, context)
    validateReplayMetrics(report.metrics, totals, context.intentPolicy)
  } else {
    requireLab(text(report.reason) && report.metrics === null, 'non-ready evaluation must not include metrics')
  }
  return report
}

export function evaluationComparison({ status, metrics, replay, provenance }) {
  if (status !== 'ready') return null
  const { baseline, protected: protectedRun } = replay
  const { scenario } = provenance
  return {
    metrics,
    replay: {
      ...replay,
      baseline: { outcomes: baseline.outcomes, checkpoint: checkpointHeader(baseline.checkpoint) },
      protected: { outcomes: protectedRun.outcomes, checkpoint: checkpointHeader(protectedRun.checkpoint) },
    },
    provenance: { ...provenance, scenario: { ...scenario, initial_state: checkpointHeader(scenario.initial_state) } },
  }
}

// Unicode scalar order is also the UTF-8 byte order used by serde_json.
function compareJsonKeys(left, right) {
  const rightPoints = right[Symbol.iterator]()
  for (const point of left) {
    const other = rightPoints.next()
    if (other.done) return 1
    const difference = point.codePointAt(0) - other.value.codePointAt(0)
    if (difference !== 0) return difference
  }
  return rightPoints.next().done ? 0 : -1
}

// The Rust CLI hashes serde_json's key-sorted, compact scenario value.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort(compareJsonKeys).map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function scenarioBytes(scenario) {
  return new TextEncoder().encode(canonicalJson(scenario))
}
