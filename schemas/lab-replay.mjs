import { digest, fields, requireLab, text, textList, uint } from './lab-json.mjs'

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
const positiveQuantity = value => quantity(value) && BigInt(value) > 0n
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

function validateSettings(settings) {
  const keys = new Map()
  for (const setting of settings) {
    const key = settingKey(setting)
    requireLab(!keys.has(key), 'duplicate market/asset setting')
    keys.set(key, setting)
  }
  return keys
}

function validateFixedLimiter(limiter, timestamp) {
  fields(limiter, ['mode', 'capacity_usd_8', 'used_usd_8', 'epoch_start', 'duration', 'config_version'], 'fixed limiter')
  const { capacity_usd_8: capacity, used_usd_8: used, epoch_start: epochStart, duration, config_version: version } = limiter
  requireLab(limiter.mode === 'fixed' && u128(capacity) && BigInt(capacity) > 0n
    && u128(used) && BigInt(used) <= BigInt(capacity), 'invalid fixed limiter capacity or usage')
  requireLab(uint(epochStart) && epochStart <= timestamp && positive(duration) && timestamp - epochStart < duration
    && positive(version), 'invalid fixed limiter epoch')
  return BigInt(capacity)
}

function validateCheckpointPrices(prices, assets, block) {
  const seen = new Set()
  requireLab(Array.isArray(prices) && prices.length === assets.size, 'missing checkpoint price coverage')
  for (const price of prices) {
    fields(price, ['asset', 'block', 'usd_8'], 'checkpoint price')
    requireLab(assets.has(price.asset) && !seen.has(price.asset) && price.block === block && positive(price.usd_8),
      'invalid or duplicate checkpoint price')
    seen.add(price.asset)
  }
}

function validateCheckpointMarkets(snapshot, keys) {
  const marketCapacities = new Map()
  const checkpointKeys = new Set()
  for (const market of snapshot.markets) {
    fields(market, ['market', 'seasoning_seconds', 'prices', 'settings', 'limiter', 'pending_changes'], 'checkpoint market')
    requireLab(text(market.market) && !marketCapacities.has(market.market) && positive(market.seasoning_seconds)
      && Array.isArray(market.settings) && market.settings.length > 0
      && Array.isArray(market.pending_changes) && market.pending_changes.length === 0,
      'invalid ready checkpoint market')
    marketCapacities.set(market.market, validateFixedLimiter(market.limiter, snapshot.timestamp))
    const assets = new Set()
    for (const setting of market.settings) {
      const key = settingKey(setting)
      const known = keys.get(key)
      requireLab(known && !checkpointKeys.has(key) && setting.market === market.market && setting.decimals === known.decimals
        && setting.ltv_bps === known.ltv_bps && setting.liquidation_threshold_bps === known.liquidation_threshold_bps,
        'scenario setting disagrees with checkpoint market')
      checkpointKeys.add(key)
      assets.add(setting.asset)
    }
    validateCheckpointPrices(market.prices, assets, snapshot.block)
  }
  requireLab(keys.size > 0 && keys.size === checkpointKeys.size, 'missing checkpoint or scenario market settings')
  return marketCapacities
}

function validateCheckpointLot(lot, { market }, timestamp, settings) {
  fields(lot, ['id', 'asset', 'amount', 'supplied_at', 'matures_at', 'claims'], 'checkpoint lot')
  requireLab(text(lot.id) && settings.has(marketAsset({ market, asset: lot.asset }))
    && u128(lot.amount) && BigInt(lot.amount) > 0n && uint(lot.supplied_at) && lot.supplied_at <= timestamp
    && uint(lot.matures_at) && lot.matures_at >= lot.supplied_at && Array.isArray(lot.claims), 'invalid checkpoint lot')
  let claimed = 0n
  const claims = new Set()
  for (const claim of lot.claims) {
    fields(claim, ['id', 'amount', 'evidence'], 'checkpoint claim')
    requireLab(text(claim.id) && !claims.has(claim.id) && u128(claim.amount)
      && textList(claim.evidence) && claim.evidence.length > 0, 'invalid checkpoint claim')
    claims.add(claim.id)
    claimed += BigInt(claim.amount)
  }
  requireLab(claimed <= BigInt(lot.amount), 'checkpoint claim amounts exceed lot amount')
}

function validateCheckpointDebt(debt, { market }, timestamp, settings) {
  fields(debt, ['asset', 'amount', 'interest_index', 'as_of', 'shares'], 'checkpoint debt')
  fields(debt.shares, ['numerator', 'denominator'], 'checkpoint debt shares')
  const key = marketAsset({ market, asset: debt.asset })
  requireLab(settings.has(key) && debt.as_of === timestamp && u128(debt.amount) && BigInt(debt.amount) > 0n
    && u128(debt.interest_index) && BigInt(debt.interest_index) > 0n
    && positiveQuantity(debt.shares.numerator) && positiveQuantity(debt.shares.denominator), 'invalid checkpoint debt')
  const denominator = BigInt(debt.shares.denominator)
  const indexedShares = BigInt(debt.shares.numerator) * BigInt(debt.interest_index)
  requireLab((indexedShares + denominator - 1n) / denominator === BigInt(debt.amount),
    'checkpoint debt amount disagrees with exact shares')
  return key
}

function validateCheckpointPositions(snapshot, settings, markets, endIndices) {
  const owners = new Set()
  const debtBases = new Map()
  let hasClaims = false
  for (const position of snapshot.positions) {
    fields(position, ['user', 'market', 'lots', 'debts'], 'checkpoint position')
    const owner = JSON.stringify([position.user, position.market])
    requireLab(text(position.user) && markets.has(position.market) && !owners.has(owner)
      && Array.isArray(position.lots) && Array.isArray(position.debts), 'invalid or duplicate checkpoint position')
    owners.add(owner)
    const lots = new Set()
    for (const lot of position.lots) {
      validateCheckpointLot(lot, position, snapshot.timestamp, settings)
      requireLab(!lots.has(lot.id), 'duplicate checkpoint lot')
      lots.add(lot.id)
      hasClaims ||= lot.claims.length > 0
    }
    const debts = new Set()
    for (const debt of position.debts) {
      const key = validateCheckpointDebt(debt, position, snapshot.timestamp, settings)
      requireLab(!debts.has(key), 'duplicate checkpoint debt')
      debts.add(key)
      const basis = BigInt(debt.interest_index)
      requireLab(endIndices === undefined || basis === endIndices.get(key), 'final debt disagrees with end-block interest index')
      if (basis > (debtBases.get(key) ?? 0n)) debtBases.set(key, basis)
    }
  }
  return { hasClaims, debtBases }
}

function validateCheckpoint(snapshot, settings, endIndices) {
  requireLab(snapshot.user_limits.length === 0, 'fixed-market checkpoint cannot include user limits')
  const marketCapacities = validateCheckpointMarkets(snapshot, settings)
  return { marketCapacities, ...validateCheckpointPositions(snapshot, settings, marketCapacities, endIndices) }
}

function validateIndices(indices, settings, { start_block: start, end_block: end }, debtBases) {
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
  const endIndices = new Map()
  for (const key of settings.keys()) {
    const history = byMarketAsset.get(key)
    requireLab(history !== undefined && BigInt(history.size) === expectedCount, 'missing per-block interest index')
    requireLab(history.get(start) >= (debtBases.get(key) ?? 0n), 'first interest index precedes checkpoint debt basis')
    endIndices.set(key, history.get(end))
    // Walk only provided entries. Every block is in bounds and unique, so the count proves coverage.
    let previous = 0n
    for (const [, index] of [...history].sort(([a], [b]) => a - b)) {
      requireLab(index >= previous, 'decreasing interest index')
      previous = index
    }
  }
  return endIndices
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
  const marketSettings = validateSettings(settings)
  const { marketCapacities, hasClaims, debtBases } = validateCheckpoint(initialState, marketSettings)
  const endIndices = validateIndices(indices, marketSettings, observation, debtBases)
  return { initialState, marketSettings, marketCapacities, endIndices, hasClaims, intentPolicy: manifest.intent_policy }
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

function recordValuation(outcome, decimals, baselineBorrowed, protectedBorrowed, valuations) {
  const value = baselineBorrowed > 0n ? baselineBorrowed : protectedBorrowed
  if (value === 0n) return
  const key = JSON.stringify([outcome.block, outcome.asset, decimals, BigInt(outcome.requested_amount).toString()])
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

function validateFinalMarketData(initialState, finalCheckpoints) {
  const initialMarkets = new Map(initialState.markets.map(market => [market.market, market]))
  const endPrices = new Map()
  for (const checkpoint of finalCheckpoints) {
    for (const market of checkpoint.markets) {
      const initial = initialMarkets.get(market.market)
      requireLab(initial && initial.seasoning_seconds === market.seasoning_seconds
        && ['config_version', 'capacity_usd_8', 'duration'].every(key => market.limiter[key] === initial.limiter[key]),
        'final checkpoint changes fixed-market configuration')
      for (const price of market.prices) {
        requireLab(!endPrices.has(price.asset) || endPrices.get(price.asset) === price.usd_8,
          'inconsistent end-block checkpoint price')
        endPrices.set(price.asset, price.usd_8)
      }
    }
  }
}

export function validateReadyReplay(replay, report, { initialState, marketSettings, marketCapacities, endIndices, hasClaims, intentPolicy }) {
  const { baseline, protected: protectedRun } = replay
  const { observation } = report.metrics
  validateObservation(baseline, protectedRun, report.metrics, initialState.block_hash)
  validateCheckpoint(baseline.checkpoint, marketSettings, endIndices)
  validateCheckpoint(protectedRun.checkpoint, marketSettings, endIndices)
  validateFinalMarketData(initialState, [baseline.checkpoint, protectedRun.checkpoint])
  requireLab(!hasClaims || !baseline.outcomes.some(outcome => outcome?.kind === 'withdraw'),
    'claim-bearing initial collateral and withdrawal are unsupported in a ready replay')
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
    const setting = marketSettings.get(marketAsset(outcome))
    requireLab(setting !== undefined, 'replay outcome has no market/asset setting')
    requireLab(charge <= marketCapacities.get(outcome.market), 'protected charge exceeds market bucket capacity')
    checkOrdering(baseline.outcomes[index - 1], outcome)
    checkAttempt(outcome, attempts, intentPolicy)
    recordValuation(outcome, setting.decimals, baselineBorrowed, protectedBorrowed, valuations)
    recordBorrowIntent(outcome, protectedOutcome, totals.borrowIntents, intentPolicy)
    recordBorrow(totals, outcome, protectedOutcome, baselineBorrowed, protectedBorrowed)
  }
  return totals
}
