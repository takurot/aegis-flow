import { digest, fields, requireLab, text, uint } from './lab-json.mjs'

const OPERATIONS = ['supply', 'borrow', 'repay', 'withdraw']
const RISK_OPERATIONS = ['borrow', 'withdraw']
const SHARED_OUTCOME_FIELDS = ['block', 'transaction_index', 'log_index', 'timestamp', 'user', 'market',
  'asset', 'kind', 'label', 'intent_id', 'attempt_id', 'requested_amount']
const U128_MAX = (1n << 128n) - 1n
const CHECKPOINT_HEADER = ['block', 'block_hash', 'timestamp']

export const quantity = value => typeof value === 'string' && /^[0-9]{1,4096}$/u.test(value)
const u128 = value => quantity(value) && BigInt(value) <= U128_MAX
const u32 = value => uint(value) && value <= 4294967295
const positive = value => uint(value) && value > 0
const marketAsset = ({ market, asset }) => JSON.stringify([market, asset])

// Checkpoint details are included in the original CLI JSON. Only validated header fields are presented.
export function checkpointHeader({ block, block_hash, timestamp }) {
  return { block, block_hash, timestamp }
}

function checkSnapshot(snapshot) {
  fields(snapshot, [...CHECKPOINT_HEADER, 'markets', 'positions', 'user_limits'], 'checkpoint')
  requireLab(uint(snapshot.block) && digest(snapshot.block_hash) && uint(snapshot.timestamp)
    && Array.isArray(snapshot.markets) && Array.isArray(snapshot.positions) && Array.isArray(snapshot.user_limits),
    'invalid replay checkpoint')
}

function settingKey(setting) {
  fields(setting, ['market', 'asset', 'ltv_bps', 'liquidation_threshold_bps', 'decimals'], 'scenario setting')
  const { market, asset, ltv_bps: ltv, liquidation_threshold_bps: threshold, decimals } = setting
  requireLab(text(market) && text(asset) && uint(ltv) && uint(threshold) && ltv <= threshold && threshold <= 10000
    && uint(decimals) && decimals <= 38, 'invalid scenario setting')
  return marketAsset(setting)
}

function validateSettings(settings, initialState) {
  const keys = new Map()
  for (const setting of settings) {
    const key = settingKey(setting)
    requireLab(!keys.has(key), 'duplicate market/asset setting')
    keys.set(key, setting)
  }
  const marketCapacities = new Map()
  const initialKeys = new Set()
  for (const market of initialState.markets) {
    fields(market, ['market', 'seasoning_seconds', 'prices', 'settings', 'limiter', 'pending_changes'], 'checkpoint market')
    requireLab(text(market.market) && !marketCapacities.has(market.market) && positive(market.seasoning_seconds)
      && Array.isArray(market.settings) && market.settings.length > 0 && Array.isArray(market.prices)
      && market.limiter?.mode === 'fixed' && Array.isArray(market.pending_changes) && market.pending_changes.length === 0,
      'invalid ready checkpoint market')
    const capacity = market.limiter.capacity_usd_8
    requireLab(u128(capacity) && BigInt(capacity) > 0n, 'invalid ready checkpoint capacity')
    marketCapacities.set(market.market, BigInt(capacity))
    for (const setting of market.settings) {
      const key = settingKey(setting)
      const known = keys.get(key)
      requireLab(known && !initialKeys.has(key) && setting.market === market.market && setting.decimals === known.decimals
        && setting.ltv_bps === known.ltv_bps && setting.liquidation_threshold_bps === known.liquidation_threshold_bps,
        'scenario setting disagrees with initial market')
      initialKeys.add(key)
    }
  }
  requireLab(keys.size > 0 && keys.size === initialKeys.size, 'missing checkpoint or scenario market settings')
  return { marketSettings: keys, marketCapacities }
}

function validateIndices(indices, settings, { start_block: start, end_block: end }) {
  const byMarketAsset = new Map()
  for (const index of indices) {
    fields(index, ['market', 'asset', 'block', 'index'], 'scenario interest index')
    requireLab(text(index.market) && text(index.asset) && uint(index.block) && index.block >= start && index.block <= end
      && u128(index.index) && BigInt(index.index) > 0n, 'invalid scenario interest index')
    const key = marketAsset(index)
    requireLab(settings.has(key), 'interest index for unknown setting')
    const history = byMarketAsset.get(key) ?? new Map()
    requireLab(!history.has(index.block), 'duplicate interest index for a block')
    history.set(index.block, BigInt(index.index))
    byMarketAsset.set(key, history)
  }
  const expectedCount = BigInt(end) - BigInt(start) + 1n
  for (const key of settings.keys()) {
    const history = byMarketAsset.get(key)
    requireLab(history !== undefined && BigInt(history.size) === expectedCount, 'missing per-block interest index')
    // Walk only provided entries. Every block is in bounds and unique, so the count proves coverage.
    let previous = 0n
    for (const [, index] of [...history].sort(([a], [b]) => a - b)) {
      requireLab(index >= previous, 'decreasing interest index')
      previous = index
    }
  }
}

function validateIntentPolicy(policy) {
  if (policy === null) return
  fields(policy, ['horizon_seconds', 'retry_interval_seconds', 'max_attempts', 'identity_evidence'], 'intent policy')
  requireLab(positive(policy.horizon_seconds) && positive(policy.retry_interval_seconds)
    && u32(policy.max_attempts) && policy.max_attempts > 0 && text(policy.identity_evidence), 'invalid intent policy')
}

export function validateReadyScenario({ scenario, data_sha256: dataHash }, observation) {
  const { manifest, initial_state: initialState, interest_indices: indices, settings } = scenario
  fields(manifest, ['schema_version', 'checkpoint_source', 'initial_state_sha256', 'finalized_block', 'intent_policy',
    'chain_id', 'start_block', 'end_block', 'source', 'retrieved_at', 'label_source', 'data_sha256', 'missing'], 'scenario manifest')
  requireLab(manifest.schema_version === 2 && positive(manifest.chain_id)
    && uint(manifest.finalized_block) && manifest.finalized_block >= manifest.end_block
    && manifest.start_block === observation.start_block && manifest.end_block === observation.end_block
    && manifest.data_sha256 === dataHash && digest(manifest.initial_state_sha256) && positive(manifest.retrieved_at)
    && text(manifest.checkpoint_source) && text(manifest.source) && text(manifest.label_source)
    && Array.isArray(manifest.missing) && manifest.missing.length === 0, 'inconsistent scenario manifest')
  checkSnapshot(initialState)
  requireLab(initialState.block + 1 === observation.start_block, 'initial checkpoint must immediately precede observation start')
  requireLab(initialState.timestamp <= observation.end_timestamp && observation.end_timestamp <= manifest.retrieved_at,
    'observation time conflicts with the checkpoint or manifest')
  validateIntentPolicy(manifest.intent_policy)
  const { marketSettings, marketCapacities } = validateSettings(settings, initialState)
  validateIndices(indices, marketSettings, observation)
  return { initialState, marketSettings, marketCapacities, intentPolicy: manifest.intent_policy }
}

function validateOutcome(outcome, baseline) {
  fields(outcome, [...SHARED_OUTCOME_FIELDS, 'accepted', 'reason', 'charge_usd_8', 'borrowed_usd_8'], 'replay outcome')
  requireLab(uint(outcome.block) && positive(outcome.timestamp) && u32(outcome.transaction_index) && u32(outcome.log_index)
    && text(outcome.user) && text(outcome.market) && text(outcome.asset) && OPERATIONS.includes(outcome.kind)
    && ['unknown', 'normal', 'attack'].includes(outcome.label) && typeof outcome.accepted === 'boolean'
    && (outcome.accepted ? outcome.reason === null : text(outcome.reason)), 'invalid replay outcome values')
  requireLab(u128(outcome.requested_amount) && BigInt(outcome.requested_amount) > 0n
    && u128(outcome.charge_usd_8) && u128(outcome.borrowed_usd_8), 'invalid replay outcome amount')
  const borrowed = BigInt(outcome.borrowed_usd_8)
  const charge = BigInt(outcome.charge_usd_8)
  const canIncreaseRisk = RISK_OPERATIONS.includes(outcome.kind)
  requireLab((outcome.accepted && outcome.kind === 'borrow' ? borrowed > 0n : borrowed === 0n)
    && ((!baseline && outcome.accepted && canIncreaseRisk) || charge === 0n), 'replay outcome amount contradicts execution')
  requireLab(outcome.kind !== 'borrow' || charge <= borrowed, 'borrow charge exceeds its value')
  if (!outcome.accepted) {
    requireLab((outcome.reason === 'insufficient_supply' && outcome.kind === 'withdraw')
      || (canIncreaseRisk && (outcome.reason === 'insufficient_collateral' || (!baseline && outcome.reason === 'bucket_exhausted'))),
      'replay rejection reason contradicts the operation or model')
  }
  return { borrowed, charge }
}

function checkOrdering(previous, outcome) {
  if (!previous) return
  const inOrder = outcome.block === previous.block
    ? outcome.transaction_index > previous.transaction_index && outcome.timestamp === previous.timestamp
    : outcome.block > previous.block && outcome.timestamp >= previous.timestamp
  requireLab(inOrder, 'invalid replay order, duplicate transaction, or inconsistent block timestamp')
}

function checkAttempt(outcome, attempts, policy) {
  if (outcome.intent_id === null && outcome.attempt_id === null) return
  requireLab(policy !== null && text(outcome.intent_id) && text(outcome.attempt_id) && !attempts.has(outcome.attempt_id),
    'invalid or duplicate intent/attempt identity')
  attempts.add(outcome.attempt_id)
}

function recordBorrowIntent(outcome, protectedOutcome, groups, policy) {
  if (outcome.kind !== 'borrow' || outcome.intent_id === null) return
  const group = groups.get(outcome.intent_id) ?? []
  if (group.length > 0) {
    const first = group[0].baseline
    const previous = group.at(-1).baseline
    requireLab(outcome.user === first.user && outcome.market === first.market && outcome.asset === first.asset
      && outcome.label === first.label && BigInt(outcome.requested_amount) === BigInt(first.requested_amount),
      'inconsistent borrow intent identity or label')
    requireLab(group.length < policy.max_attempts && outcome.timestamp - previous.timestamp >= policy.retry_interval_seconds,
      'borrow intent violates retry policy')
  }
  group.push({ baseline: outcome, protected: protectedOutcome })
  groups.set(outcome.intent_id, group)
}

export function validateReadyRuns({ baseline, protected: protectedRun }, provenance) {
  for (const run of [baseline, protectedRun]) {
    fields(run, ['outcomes', 'checkpoint'], 'replay run')
    requireLab(Array.isArray(run.outcomes), 'invalid replay outcomes')
    checkSnapshot(run.checkpoint)
  }
  const count = baseline.outcomes.length
  requireLab(count > 0 && count === protectedRun.outcomes.length && count === provenance.evaluated_operations
    && count === provenance.target_operations, 'inconsistent replay coverage')
}

function validateObservation(baseline, protectedRun, { observation, coverage }, initialHash) {
  for (const run of [baseline, protectedRun]) {
    requireLab(run.checkpoint.block === observation.end_block && run.checkpoint.timestamp === observation.end_timestamp,
      'checkpoint disagrees with observation end')
  }
  requireLab(baseline.checkpoint.block_hash === protectedRun.checkpoint.block_hash
    && baseline.checkpoint.block_hash !== initialHash, 'inconsistent replay checkpoint hashes')
  const count = BigInt(baseline.outcomes.length)
  requireLab(BigInt(coverage.numerator) === count && BigInt(coverage.denominator) === count, 'inconsistent replay coverage')
}

function recordValuation(outcome, baselineBorrowed, protectedBorrowed, valuations) {
  const value = baselineBorrowed > 0n ? baselineBorrowed : protectedBorrowed
  if (value === 0n) return
  const key = JSON.stringify([outcome.block, outcome.market, outcome.asset, BigInt(outcome.requested_amount).toString()])
  requireLab(!valuations.has(key) || valuations.get(key) === value, 'inconsistent same-block borrow valuation')
  valuations.set(key, value)
}

function recordBorrow(totals, outcome, protectedOutcome, baselineBorrowed, protectedBorrowed) {
  if (outcome.kind !== 'borrow') return
  if (outcome.label === 'attack') {
    totals.baselineAttack += baselineBorrowed
    totals.protectedAttack += protectedBorrowed
  } else if (outcome.label === 'normal') {
    totals.normal++
    if (!outcome.accepted) totals.normalBaselineRejected++
    else if (!protectedOutcome.accepted) totals.normalExtraRejected++
    if (outcome.intent_id === null) totals.unidentifiedNormal++
  } else {
    totals.unknown++
  }
}

export function validateReadyReplay(replay, report, { initialState, marketSettings, marketCapacities, intentPolicy }) {
  const { baseline, protected: protectedRun } = replay
  const { observation } = report.metrics
  validateObservation(baseline, protectedRun, report.metrics, initialState.block_hash)
  const attempts = new Set()
  const valuations = new Map()
  const totals = {
    baselineAttack: 0n, protectedAttack: 0n, normal: 0, normalBaselineRejected: 0, normalExtraRejected: 0,
    unknown: 0, unidentifiedNormal: 0, borrowIntents: new Map(),
  }
  for (const [index, outcome] of baseline.outcomes.entries()) {
    const protectedOutcome = protectedRun.outcomes[index]
    const { borrowed: baselineBorrowed } = validateOutcome(outcome, true)
    const { borrowed: protectedBorrowed, charge } = validateOutcome(protectedOutcome, false)
    requireLab(SHARED_OUTCOME_FIELDS.every(field => outcome[field] === protectedOutcome[field]), 'unpaired replay outcome')
    if (outcome.kind === 'borrow' && outcome.accepted && protectedOutcome.accepted) {
      requireLab(baselineBorrowed === protectedBorrowed, 'accepted paired borrow valuation differs between models')
    }
    requireLab(outcome.block >= observation.start_block && outcome.block <= observation.end_block
      && outcome.timestamp >= initialState.timestamp && outcome.timestamp <= observation.end_timestamp
      && (outcome.block !== observation.end_block || outcome.timestamp === observation.end_timestamp),
      'replay outside observation range')
    requireLab(marketSettings.has(marketAsset(outcome)), 'replay outcome has no market/asset setting')
    requireLab(charge <= marketCapacities.get(outcome.market), 'protected charge exceeds market bucket capacity')
    checkOrdering(baseline.outcomes[index - 1], outcome)
    checkAttempt(outcome, attempts, intentPolicy)
    recordValuation(outcome, baselineBorrowed, protectedBorrowed, valuations)
    recordBorrowIntent(outcome, protectedOutcome, totals.borrowIntents, intentPolicy)
    recordBorrow(totals, outcome, protectedOutcome, baselineBorrowed, protectedBorrowed)
  }
  return totals
}
