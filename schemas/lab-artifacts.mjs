import { evaluationComparison, readEvaluationReport, scenarioBytes } from './lab-evaluation.mjs'
import { checkBytes, digest, fields, parseBoundedJson, requireLab, sha256Hex, text, textList, uint } from './lab-json.mjs'

export const MAX_DESCRIPTOR_BYTES = 64 * 1024
export const MAX_EVALUATION_BYTES = 2 * 1024 * 1024

const id = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value.length <= 64
const version = value => uint(value) && value > 0
const nullable = (value, check) => value === null || check(value)
const pathSegment = value => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(value)

function reference(value) {
  if (!text(value) || value.length > 1024) return false
  if (value.startsWith('https://')) {
    if (/[\s\\?#]/u.test(value)) return false
    try {
      const url = new URL(value)
      return !!url.hostname && !url.username && !url.password
    } catch {
      return false
    }
  }
  return value.split('/').every(pathSegment)
}

function relation(value, descriptor, field, direction) {
  if (value === null) return
  fields(value, ['id', 'version'], field)
  requireLab(value.id === descriptor.id && version(value.version)
    && Math.sign(value.version - descriptor.version) === direction, `invalid ${field} version`)
}

function validatePublication(publication, descriptor) {
  fields(publication, ['status', 'approval', 'withdrawal', 'supersedes', 'replacement'], 'publication')
  const { status, approval, withdrawal, supersedes, replacement } = publication
  requireLab(['candidate', 'approved', 'withdrawn'].includes(status), 'unknown publication status')
  if (approval !== null) {
    fields(approval, ['reference', 'approved_at_unix'], 'approval')
    requireLab(reference(approval.reference) && uint(approval.approved_at_unix), 'invalid approval record')
  }
  if (withdrawal !== null) {
    fields(withdrawal, ['reason', 'withdrawn_at_unix'], 'withdrawal')
    requireLab(text(withdrawal.reason) && uint(withdrawal.withdrawn_at_unix)
      && (approval === null || withdrawal.withdrawn_at_unix >= approval.approved_at_unix), 'invalid withdrawal record')
  }
  requireLab((status !== 'candidate' || approval === null) && (status !== 'approved' || approval !== null),
    'approval does not match publication status')
  requireLab((status === 'withdrawn') === (withdrawal !== null), 'withdrawal does not match publication status')
  relation(supersedes, descriptor, 'supersedes', -1)
  relation(replacement, descriptor, 'replacement', 1)
}

function validateEvaluationEntry(result, descriptor) {
  fields(result, ['type', 'status', 'artifact', 'provenance'], 'evaluation result')
  requireLab(['ready', 'hold', 'failed'].includes(result.status), 'unknown evaluation status')
  const { artifact, provenance } = result
  fields(artifact, ['path', 'sha256', 'byte_length'], 'evaluation artifact')
  requireLab(artifact.path === `${descriptor.id}-v${descriptor.version}.evaluation.json`, 'invalid evaluation path')
  requireLab(digest(artifact.sha256) && version(artifact.byte_length)
    && artifact.byte_length <= MAX_EVALUATION_BYTES, 'invalid evaluation integrity metadata')
  fields(provenance, ['manifest_sha256', 'data_sha256', 'code_sha256', 'configuration_sha256'], 'evaluation provenance')
  requireLab(digest(provenance.manifest_sha256) && digest(provenance.data_sha256) && digest(provenance.code_sha256)
    && (result.status === 'ready' ? digest(provenance.configuration_sha256)
      : nullable(provenance.configuration_sha256, digest)), 'invalid evaluation provenance digests')
  const inputDigests = [provenance.manifest_sha256, provenance.data_sha256]
  requireLab(inputDigests.every(hash => descriptor.sources.some(source => source.sha256 === hash)),
    'evaluation inputs are missing from the source digests')
}

function validateHoldEntry(result, descriptor) {
  fields(result, ['type', 'status', 'summary', 'provenance'], 'backtest candidate result')
  requireLab(result.status === 'hold', 'only HOLD backtest candidate summaries are supported')
  const { summary, provenance } = result
  fields(summary, ['candidate_id', 'chain_id', 'market', 'start_unix', 'end_unix', 'reasons', 'assumptions'], 'HOLD summary')
  requireLab(summary.candidate_id === descriptor.id && version(summary.chain_id) && nullable(summary.market, text)
    && nullable(summary.start_unix, uint) && nullable(summary.end_unix, uint)
    && (summary.start_unix === null || summary.end_unix === null || summary.start_unix <= summary.end_unix)
    && textList(summary.reasons) && summary.reasons.length > 0
    && textList(summary.assumptions) && summary.assumptions.length > 0, 'invalid HOLD summary')
  fields(provenance, ['plan_sha256', 'code_sha256'], 'HOLD provenance')
  requireLab(digest(provenance.plan_sha256) && digest(provenance.code_sha256), 'invalid HOLD provenance digests')
  requireLab(descriptor.sources.some(source => source.sha256 === provenance.plan_sha256),
    'backtest plan is missing from the source digests')
}

function validateDescriptor(descriptor) {
  fields(descriptor, ['schema_version', 'id', 'version', 'data_kind', 'sources', 'publication', 'result'], 'descriptor')
  requireLab(descriptor.schema_version === 1, 'unsupported schema version')
  requireLab(id(descriptor.id) && version(descriptor.version), 'invalid case ID or version')
  requireLab(['synthetic', 'observed'].includes(descriptor.data_kind), 'unsupported data kind')
  requireLab(Array.isArray(descriptor.sources) && descriptor.sources.length > 0, 'missing sources')
  for (const source of descriptor.sources) {
    fields(source, ['label', 'reference', 'sha256'], 'source')
    requireLab(text(source.label) && reference(source.reference) && nullable(source.sha256, digest), 'invalid source reference')
  }
  validatePublication(descriptor.publication, descriptor)
  const { result, publication } = descriptor
  if (publication.status === 'withdrawn') {
    requireLab(result === null, 'withdrawn descriptors must not reference result contents')
  } else if (result?.type === 'evaluation_report') {
    validateEvaluationEntry(result, descriptor)
    requireLab(publication.status !== 'approved' || result.status === 'ready', 'failed or HOLD evaluation cannot be published')
  } else if (result?.type === 'backtest_candidate') {
    validateHoldEntry(result, descriptor)
  } else {
    requireLab(false, 'unknown result type')
  }
  return descriptor
}

export function parseLabDescriptor(bytes) {
  return validateDescriptor(parseBoundedJson(bytes, MAX_DESCRIPTOR_BYTES))
}

// The caller must supply descriptors from the reviewed static catalog to use this as a release gate.
export function isPublishableLabArtifact(descriptor) {
  return validateDescriptor(descriptor).publication.status === 'approved'
}

export async function verifyLabEvaluation(bytes, descriptor) {
  checkBytes(bytes, MAX_EVALUATION_BYTES)
  const { result, publication } = validateDescriptor(descriptor)
  requireLab(result?.type === 'evaluation_report', 'descriptor has no evaluation artifact')
  const { status, artifact: { sha256: expectedHash, byte_length: expectedLength } } = result
  const provenance = { ...result.provenance }
  const approved = publication.status === 'approved'
  requireLab(bytes.length === expectedLength, 'evaluation size differs from descriptor')
  // Hash, parse and return the same snapshot even if the caller reuses its buffer.
  const original = Uint8Array.from(bytes)
  requireLab(await sha256Hex(original) === expectedHash, 'evaluation hash differs from descriptor')
  const report = readEvaluationReport(parseBoundedJson(original, MAX_EVALUATION_BYTES), status, provenance)
  if (report.provenance.scenario !== undefined) {
    requireLab(await sha256Hex(scenarioBytes(report.provenance.scenario)) === provenance.configuration_sha256,
      'evaluation configuration hash differs from provenance')
  }
  if (status === 'ready') {
    const { initial_state: initialState, manifest } = report.provenance.scenario
    requireLab(await sha256Hex(scenarioBytes(initialState)) === manifest.initial_state_sha256,
      'initial checkpoint hash differs from manifest')
  }
  return {
    status,
    reason: report.reason,
    comparison: status === 'ready' ? evaluationComparison(report) : null,
    downloadBytes: approved ? original : null,
  }
}
