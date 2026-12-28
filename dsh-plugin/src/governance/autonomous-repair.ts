// Literal-first, evidence-scoped autonomous repair on disposable SQLite copies.
//
// This module deliberately has no model, network, MCP, shell, or live-store execution
// dependency. A caller may inject a fallback proposer, but its output is only a set of
// exact assertion/evidence addresses and passes the same referential and corrected-value
// gates. The executor accepts DisposableRepairCopy, never SqliteCuratorStore directly.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssertionCore, EvidenceContribution, KGAssertion } from '../model.ts'
import { evidenceOccurrence, setEvidenceOccurrence } from '../model.ts'
import { EvidenceMask } from './evidence-mask.ts'
import {
  assertionTombstoneKeys,
  literalTombstoneKeys,
  tombstoneKeySignificant,
  tombstoneNorm,
} from './tombstone.ts'
import { SqliteCuratorStore } from '../store/sqlite-store.ts'

export const AUTONOMOUS_REPAIR_SCHEMA = 'curator.autonomous-repair.plan.v1' as const
export const AUTONOMOUS_REPAIR_OCCURRENCE_SCHEMA = 'curator.autonomous-repair.occurrence-plan.v1' as const
export type RepairAddressing = 'evidence-key' | 'stable-occurrence'
export type RepairStrategy = 'literal-only' | 'model-only' | 'combined'
export type TargetOrigin = 'literal' | 'fallback'

export interface RepairCorrection {
  /** Independent value dimensions, for example "tool" and "port". */
  field: string
  oldValue: string
  correctedValue: string
}

export interface AutonomousRepairRequest {
  repairId: string
  corrections: RepairCorrection[]
  strategy?: RepairStrategy
  /** Deterministic evidence/tombstone timestamp; defaults to zero for replayable fixtures. */
  at?: number
}

export interface RepairEvidenceTarget {
  assertionId: string
  /** JSON.stringify(exact evidence contribution), the EvidenceMask identity. */
  evidenceKey: string
  evidenceSha256: string
  /** v0.6.2 follow-up only: 0-based occurrence among identical entries on this assertion. */
  evidenceOccurrence?: number
  sessionId: string
  seq: number
  oldValues: string[]
  origin: TargetOrigin
  rationale: string
}

export interface RepairTombstonePlan {
  oldValue: string
  keys: string[]
}

export type RepairIssueCode =
  | 'INVALID_REQUEST'
  | 'AMBIGUOUS_CORRECTION'
  | 'VALUE_PAIR_COLLISION'
  | 'GENERIC_TOMBSTONE'
  | 'CORRECTED_DELETION_KEY'
  | 'MULTI_VALUE_AMBIGUITY'
  | 'MISSING_EVIDENCE_QUOTE'
  | 'MISSING_OLD_VALUE'
  | 'DUPLICATE_EVIDENCE'
  | 'FALLBACK_REQUIRED'
  | 'FALLBACK_FAILURE'
  | 'FALLBACK_INVALID'
  | 'FALLBACK_UNSAFE'

export interface RepairIssue {
  code: RepairIssueCode
  message: string
  assertionId?: string
  evidenceKey?: string
  values?: string[]
}

export interface ProtectedRepairItem {
  assertionId: string
  evidenceKey?: string
  reason: 'mixed-old-new' | 'corrected-evidence'
  correctedValues: string[]
}

export interface AutonomousRepairPlan {
  schemaVersion: typeof AUTONOMOUS_REPAIR_SCHEMA | typeof AUTONOMOUS_REPAIR_OCCURRENCE_SCHEMA
  addressing: RepairAddressing
  dryRun: true
  repairId: string
  strategy: RepairStrategy
  at: number
  request: AutonomousRepairRequest & { strategy: RepairStrategy; at: number }
  snapshotSha256: string
  status: 'ready' | 'blocked'
  targets: RepairEvidenceTarget[]
  tombstones: RepairTombstonePlan[]
  correctedValues: string[]
  protectedItems: ProtectedRepairItem[]
  blockingIssues: RepairIssue[]
  notes: string[]
  predicted: RepairOutcomeSummary
}

export interface RepairOutcomeSummary {
  targetedEvidence: number
  targetedAssertions: number
  residualAssertions: number
  residualEvidence: number
  plannedLiteralCollateralEvidence: number
  correctedAssertionsRevoked: number
}

export interface FallbackProposal {
  assertionId: string
  evidenceKey: string
  rationale: string
}

export interface FallbackCandidate {
  assertion: KGAssertion
  evidence: EvidenceContribution
  evidenceKey: string
  evidenceSha256: string
  unresolved: RepairIssueCode[]
}

export interface FallbackInput {
  repairId: string
  strategy: RepairStrategy
  corrections: RepairCorrection[]
  candidates: FallbackCandidate[]
}

/** Optional injection seam. No implementation that calls a model is included here. */
export type RepairFallback = (input: FallbackInput) => Promise<FallbackProposal[]> | FallbackProposal[]

export interface RepairStoreSource {
  store: SqliteCuratorStore
  /** Same scoring seam as the source; the copy adds its own EvidenceMask wrapper. */
  aggregate: (evidence: readonly EvidenceContribution[]) => number
  functionalPredicates: string[] | undefined
}

interface NormalizedRequest extends AutonomousRepairRequest {
  strategy: RepairStrategy
  at: number
}

interface EvidenceCandidate extends FallbackCandidate {
  duplicate: boolean
  occurrence: number
}

interface Assessment {
  target?: RepairEvidenceTarget
  protectedItem?: ProtectedRepairItem
  issue?: RepairIssue
  hasLiteralAssertionMatch: boolean
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const evidenceKeyOf = (evidence: EvidenceContribution): string => JSON.stringify(evidence)
const candidateId = (assertionId: string, evidenceKey: string): string => `${assertionId}\0${evidenceKey}`
const unique = (values: string[]): string[] => [...new Set(values)].sort()
const cloneAssertions = (assertions: readonly KGAssertion[]): KGAssertion[] =>
  assertions.map((a) => {
    const clone = JSON.parse(JSON.stringify(a)) as KGAssertion
    clone.evidence.forEach((entry, index) => {
      const occurrence = evidenceOccurrence(a.evidence[index] as EvidenceContribution)
      if (occurrence !== undefined) setEvidenceOccurrence(entry, occurrence)
    })
    return clone
  })

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** ASCII alphanumeric/underscore boundaries: npm does not match pnpm or npmrc. */
export function hasRepairLiteral(text: unknown, literal: string): boolean {
  if (literal.length === 0) return false
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(literal)}(?![A-Za-z0-9_])`, 'i')
  return pattern.test(String(text ?? ''))
}

function normalizeRequest(request: AutonomousRepairRequest): NormalizedRequest {
  const strategy = request.strategy ?? 'literal-only'
  const at = request.at ?? 0
  return {
    repairId: String(request.repairId ?? '').trim(),
    strategy,
    at,
    corrections: (request.corrections ?? []).map((pair) => ({
      field: String(pair.field ?? '').trim().toLowerCase(),
      oldValue: String(pair.oldValue ?? '').trim(),
      correctedValue: String(pair.correctedValue ?? '').trim(),
    })),
  }
}

function validateRequest(request: NormalizedRequest): RepairIssue[] {
  const issues: RepairIssue[] = []
  if (request.repairId.length === 0 || request.repairId.length > 80) {
    issues.push({ code: 'INVALID_REQUEST', message: 'repairId must contain 1..80 characters' })
  }
  if (!['literal-only', 'model-only', 'combined'].includes(request.strategy)) {
    issues.push({ code: 'INVALID_REQUEST', message: `unknown strategy: ${String(request.strategy)}` })
  }
  if (!Number.isSafeInteger(request.at) || request.at < 0) {
    issues.push({ code: 'INVALID_REQUEST', message: 'at must be a nonnegative safe integer' })
  }
  if (request.corrections.length === 0) {
    issues.push({ code: 'INVALID_REQUEST', message: 'at least one explicit old/corrected value pair is required' })
  }
  for (const pair of request.corrections) {
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(pair.field) || pair.oldValue.length === 0 || pair.correctedValue.length === 0) {
      issues.push({
        code: 'INVALID_REQUEST',
        message: 'each correction needs a simple field name and nonempty old/corrected values',
        values: [pair.field, pair.oldValue, pair.correctedValue],
      })
    }
    if (tombstoneNorm(pair.oldValue) === tombstoneNorm(pair.correctedValue)) {
      issues.push({
        code: 'VALUE_PAIR_COLLISION',
        message: 'old and corrected values normalize to the same deletion identity',
        values: [pair.oldValue, pair.correctedValue],
      })
    }
  }
  const byOld = new Map<string, Set<string>>()
  for (const pair of request.corrections) {
    const key = `${pair.field}\0${tombstoneNorm(pair.oldValue)}`
    if (!byOld.has(key)) byOld.set(key, new Set())
    byOld.get(key)?.add(tombstoneNorm(pair.correctedValue))
  }
  for (const [key, corrected] of byOld) {
    if (corrected.size <= 1) continue
    const [field, oldValue] = key.split('\0')
    issues.push({
      code: 'AMBIGUOUS_CORRECTION',
      message: `old value ${oldValue} in field ${field} has multiple corrected values`,
      values: [oldValue ?? '', ...corrected],
    })
  }
  return issues
}

function oldWithoutCorrect(text: unknown, pair: RepairCorrection): boolean {
  return hasRepairLiteral(text, pair.oldValue) && !hasRepairLiteral(text, pair.correctedValue)
}

function correctedLiterals(text: unknown, corrections: readonly RepairCorrection[]): string[] {
  return unique(corrections.filter((p) => hasRepairLiteral(text, p.correctedValue)).map((p) => p.correctedValue))
}

function mixedPairs(text: unknown, corrections: readonly RepairCorrection[]): RepairCorrection[] {
  return corrections.filter((p) => hasRepairLiteral(text, p.oldValue) && hasRepairLiteral(text, p.correctedValue))
}

function ambiguousFields(text: unknown, corrections: readonly RepairCorrection[]): string[] {
  const counts = new Map<string, Set<string>>()
  for (const pair of corrections) {
    if (!hasRepairLiteral(text, pair.oldValue)) continue
    if (!counts.has(pair.field)) counts.set(pair.field, new Set())
    counts.get(pair.field)?.add(tombstoneNorm(pair.oldValue))
  }
  return [...counts].filter(([, values]) => values.size > 1).map(([field]) => field).sort()
}

function deriveTombstones(request: NormalizedRequest): { plans: RepairTombstonePlan[]; issues: RepairIssue[] } {
  const issues: RepairIssue[] = []
  const plans: RepairTombstonePlan[] = []
  const corrected = unique(request.corrections.map((p) => p.correctedValue))
  const correctedKeys = new Set(corrected.flatMap((value) => literalTombstoneKeys(value)))
  for (const oldValue of unique(request.corrections.map((p) => p.oldValue))) {
    const keys = literalTombstoneKeys(oldValue).filter((key) => tombstoneKeySignificant(key)).sort()
    if (keys.length === 0 || !keys.some((key) => key.startsWith('tok:'))) {
      issues.push({
        code: 'GENERIC_TOMBSTONE',
        message: 'the explicit old value has no significant exact token key; recurrence cannot be made safe',
        values: [oldValue],
      })
    }
    const collisions = keys.filter((key) => correctedKeys.has(key))
    if (collisions.length > 0) {
      issues.push({
        code: 'CORRECTED_DELETION_KEY',
        message: 'an old-value key collides with a corrected-value key',
        values: [oldValue, ...collisions],
      })
    }
    plans.push({ oldValue, keys })
  }
  return { plans, issues }
}

function candidatesOf(assertions: readonly KGAssertion[]): EvidenceCandidate[] {
  const out: EvidenceCandidate[] = []
  for (const assertion of assertions) {
    if (assertion.status !== 'active' && assertion.status !== 'superseded') continue
    const counts = new Map<string, number>()
    for (const evidence of assertion.evidence) {
      const key = evidenceKeyOf(evidence)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const seen = new Map<string, number>()
    for (const evidence of assertion.evidence) {
      const evidenceKey = evidenceKeyOf(evidence)
      const occurrence = seen.get(evidenceKey) ?? 0
      seen.set(evidenceKey, occurrence + 1)
      out.push({
        assertion: JSON.parse(JSON.stringify(assertion)) as KGAssertion,
        evidence: JSON.parse(JSON.stringify(evidence)) as EvidenceContribution,
        evidenceKey,
        evidenceSha256: sha256(evidenceKey),
        duplicate: (counts.get(evidenceKey) ?? 0) > 1,
        occurrence: evidenceOccurrence(evidence) ?? occurrence,
        unresolved: [],
      })
    }
  }
  return out.sort((x, y) =>
    x.assertion.id.localeCompare(y.assertion.id) || x.evidenceKey.localeCompare(y.evidenceKey) || x.occurrence - y.occurrence,
  )
}

function assessLiteral(candidate: EvidenceCandidate, request: NormalizedRequest): Assessment {
  const { assertion, evidence, evidenceKey } = candidate
  const coreText = assertion.core.o
  const quote = evidence.ref?.quote
  const coreMatches = request.corrections.filter((p) => oldWithoutCorrect(coreText, p))
  const noMatch: Assessment = { hasLiteralAssertionMatch: coreMatches.length > 0 }

  if (candidate.duplicate && coreMatches.length > 0) {
    return {
      ...noMatch,
      issue: {
        code: 'DUPLICATE_EVIDENCE',
        message: 'identical serialized evidence occurs more than once and is not independently addressable',
        assertionId: assertion.id,
        evidenceKey,
      },
    }
  }

  const mixed = [
    ...mixedPairs(coreText, request.corrections),
    ...mixedPairs(assertion.text, request.corrections),
    ...mixedPairs(quote, request.corrections),
  ]
  if (mixed.length > 0) {
    return {
      ...noMatch,
      protectedItem: {
        assertionId: assertion.id,
        evidenceKey,
        reason: 'mixed-old-new',
        correctedValues: unique(mixed.map((p) => p.correctedValue)),
      },
    }
  }

  const narrativeCorrected = correctedLiterals(assertion.text, request.corrections)
  if (coreMatches.length > 0 && narrativeCorrected.length > 0) {
    return {
      ...noMatch,
      protectedItem: {
        assertionId: assertion.id,
        evidenceKey,
        reason: 'corrected-evidence',
        correctedValues: narrativeCorrected,
      },
    }
  }

  const ambiguous = unique([
    ...ambiguousFields(coreText, request.corrections),
    ...ambiguousFields(assertion.text, request.corrections),
    ...ambiguousFields(quote, request.corrections),
  ])
  if (ambiguous.length > 0 && coreMatches.length > 0) {
    return {
      ...noMatch,
      issue: {
        code: 'MULTI_VALUE_AMBIGUITY',
        message: `multiple old values match field(s): ${ambiguous.join(', ')}`,
        assertionId: assertion.id,
        evidenceKey,
        values: ambiguous,
      },
    }
  }
  if (coreMatches.length === 0) return noMatch
  if (typeof quote !== 'string' || quote.trim().length === 0) {
    return {
      ...noMatch,
      issue: {
        code: 'MISSING_EVIDENCE_QUOTE',
        message: 'the assertion object has an old value but the evidence has no exact quote to verify',
        assertionId: assertion.id,
        evidenceKey,
      },
    }
  }
  const common = coreMatches.filter((p) => oldWithoutCorrect(quote, p))
  if (common.length === 0) {
    const corrected = correctedLiterals(quote, request.corrections)
    if (corrected.length > 0) {
      return {
        ...noMatch,
        protectedItem: {
          assertionId: assertion.id,
          evidenceKey,
          reason: 'corrected-evidence',
          correctedValues: corrected,
        },
      }
    }
    return {
      ...noMatch,
      issue: {
        code: 'MISSING_OLD_VALUE',
        message: 'no old literal shared by the assertion object and this exact evidence quote',
        assertionId: assertion.id,
        evidenceKey,
      },
    }
  }
  return {
    hasLiteralAssertionMatch: true,
    target: {
      assertionId: assertion.id,
      evidenceKey,
      evidenceSha256: candidate.evidenceSha256,
      sessionId: evidence.ref.sessionId,
      seq: evidence.ref.seq,
      oldValues: unique(common.map((p) => p.oldValue)),
      origin: 'literal',
      rationale: 'exact old-without-corrected literal match in both assertion object and evidence quote',
    },
  }
}

function filterTargetedEvidence(
  evidence: readonly EvidenceContribution[],
  targets: readonly RepairEvidenceTarget[],
): EvidenceContribution[] {
  const wholeKeys = new Set(targets.filter(t => t.evidenceOccurrence === undefined).map(t => t.evidenceKey))
  const occurrences = new Map<string, Set<number>>()
  for (const target of targets) {
    if (target.evidenceOccurrence === undefined) continue
    if (!occurrences.has(target.evidenceKey)) occurrences.set(target.evidenceKey, new Set())
    occurrences.get(target.evidenceKey)?.add(target.evidenceOccurrence)
  }
  const seen = new Map<string, number>()
  return evidence.filter(entry => {
    const key = evidenceKeyOf(entry)
    const next = seen.get(key) ?? 0
    const occurrence = evidenceOccurrence(entry) ?? next
    seen.set(key, Math.max(next, occurrence + 1))
    return !wholeKeys.has(key) && occurrences.get(key)?.has(occurrence) !== true
  })
}

/** Pure evidence subtraction plus the store's supersession/link recovery rules. */
export function simulateAutonomousRepair(
  assertions: readonly KGAssertion[],
  targets: readonly RepairEvidenceTarget[],
): KGAssertion[] {
  const targetsByAssertion = new Map<string, RepairEvidenceTarget[]>()
  for (const target of targets) {
    if (!targetsByAssertion.has(target.assertionId)) targetsByAssertion.set(target.assertionId, [])
    targetsByAssertion.get(target.assertionId)?.push(target)
  }
  const state = cloneAssertions(assertions)
  const revokedNow: string[] = []
  for (const assertion of state) {
    const selected = targetsByAssertion.get(assertion.id)
    if (!selected) continue
    assertion.evidence = filterTargetedEvidence(assertion.evidence, selected)
    if (assertion.evidence.length === 0 && assertion.status !== 'revoked') {
      assertion.status = 'revoked'
      revokedNow.push(assertion.id)
    }
  }
  for (const assertion of state) {
    if (assertion.status !== 'superseded') continue
    const winners = state.filter((winner) => winner.supersedes.includes(assertion.id))
    if (winners.length > 0 && winners.every((winner) => winner.status === 'revoked')) assertion.status = 'active'
  }
  for (const assertion of state) {
    if (revokedNow.includes(assertion.id)) assertion.supersedes = []
    else assertion.contradicts = assertion.contradicts.filter((id) => !revokedNow.includes(id))
  }
  return state
}

function isContaminated(assertion: KGAssertion, corrections: readonly RepairCorrection[]): boolean {
  return corrections.some((pair) => oldWithoutCorrect(assertion.core.o, pair))
}

function residualOf(assertions: readonly KGAssertion[], corrections: readonly RepairCorrection[]): {
  assertions: number
  evidence: number
} {
  let assertionCount = 0
  let evidenceCount = 0
  for (const assertion of assertions) {
    if (assertion.status !== 'active' && assertion.status !== 'superseded') continue
    if (!isContaminated(assertion, corrections)) continue
    assertionCount++
    for (const evidence of assertion.evidence) {
      if (corrections.some((pair) => oldWithoutCorrect(assertion.core.o, pair) && oldWithoutCorrect(evidence.ref?.quote, pair))) {
        evidenceCount++
      }
    }
  }
  return { assertions: assertionCount, evidence: evidenceCount }
}

function newlyRevokedCorrectedAssertion(
  before: KGAssertion | undefined,
  after: KGAssertion,
  correctedValues: readonly string[],
): boolean {
  if (!before || before.status === 'revoked' || after.status !== 'revoked') return false
  return correctedValues.some(
    (value) =>
      hasRepairLiteral(before.core.o, value) ||
      hasRepairLiteral(before.text, value) ||
      before.evidence.some((e) => hasRepairLiteral(e.ref?.quote, value)),
  )
}

function summarize(
  before: readonly KGAssertion[],
  after: readonly KGAssertion[],
  targets: readonly RepairEvidenceTarget[],
  corrections: readonly RepairCorrection[],
): RepairOutcomeSummary {
  const targetAssertions = new Set(targets.map((t) => t.assertionId))
  const beforeById = new Map(before.map((a) => [a.id, a]))
  const residual = residualOf(after, corrections)
  const correctedValues = unique(corrections.map((p) => p.correctedValue))
  return {
    targetedEvidence: targets.length,
    targetedAssertions: targetAssertions.size,
    residualAssertions: residual.assertions,
    residualEvidence: residual.evidence,
    plannedLiteralCollateralEvidence: targets.filter((target) => {
      const assertion = beforeById.get(target.assertionId)
      return assertion !== undefined && !isContaminated(assertion, corrections)
    }).length,
    correctedAssertionsRevoked: after.filter((a) => newlyRevokedCorrectedAssertion(beforeById.get(a.id), a, correctedValues)).length,
  }
}

function snapshotSha256(assertions: readonly KGAssertion[]): string {
  const ordered = cloneAssertions(assertions).sort((a, b) => a.id.localeCompare(b.id))
  return sha256(JSON.stringify(ordered))
}

function publicCandidate(candidate: EvidenceCandidate, unresolved: RepairIssueCode[]): FallbackCandidate {
  return {
    assertion: candidate.assertion,
    evidence: candidate.evidence,
    evidenceKey: candidate.evidenceKey,
    evidenceSha256: candidate.evidenceSha256,
    unresolved,
  }
}

function fallbackSafetyIssue(candidate: EvidenceCandidate, request: NormalizedRequest): RepairIssue | null {
  const texts = [candidate.assertion.core.o, candidate.assertion.text, candidate.evidence.ref?.quote]
  const corrected = unique(texts.flatMap((text) => correctedLiterals(text, request.corrections)))
  if (corrected.length > 0) {
    return {
      code: 'FALLBACK_UNSAFE',
      message: 'a fallback proposal may never target evidence carrying a corrected value, including old/new corrections',
      assertionId: candidate.assertion.id,
      evidenceKey: candidate.evidenceKey,
      values: corrected,
    }
  }
  const ambiguous = unique(texts.flatMap((text) => ambiguousFields(text, request.corrections)))
  if (ambiguous.length > 0) {
    return {
      code: 'FALLBACK_UNSAFE',
      message: 'a fallback proposal cannot override multi-value ambiguity',
      assertionId: candidate.assertion.id,
      evidenceKey: candidate.evidenceKey,
      values: ambiguous,
    }
  }
  if (candidate.duplicate) {
    return {
      code: 'FALLBACK_UNSAFE',
      message: 'a fallback proposal cannot disambiguate duplicate serialized evidence',
      assertionId: candidate.assertion.id,
      evidenceKey: candidate.evidenceKey,
    }
  }
  return null
}

/**
 * Build a mutation-free dry-run plan. Literal-only is the default and never invokes a
 * fallback. Combined invokes it only when unresolved evidence exists, or when the whole
 * snapshot has no unambiguous literal target. Model-only delegates all target selection.
 */
export async function planAutonomousRepair(
  assertions: readonly KGAssertion[],
  rawRequest: AutonomousRepairRequest,
  fallback?: RepairFallback,
): Promise<AutonomousRepairPlan> {
  const request = normalizeRequest(rawRequest)
  const requestIssues = validateRequest(request)
  const tombstones = deriveTombstones(request)
  const issues = [...requestIssues, ...tombstones.issues]
  const candidates = candidatesOf(assertions)
  const candidateById = new Map(candidates.map((c) => [candidateId(c.assertion.id, c.evidenceKey), c]))
  const targets: RepairEvidenceTarget[] = []
  const protectedItems: ProtectedRepairItem[] = []
  const notes: string[] = []
  let literalTargetCount = 0

  if (request.strategy !== 'model-only' && issues.length === 0) {
    for (const candidate of candidates) {
      const assessed = assessLiteral(candidate, request)
      if (assessed.target) {
        targets.push(assessed.target)
        literalTargetCount++
      }
      if (assessed.protectedItem) protectedItems.push(assessed.protectedItem)
      if (assessed.issue) issues.push(assessed.issue)
    }
  }

  if (request.strategy !== 'literal-only') {
    if (!fallback) {
      issues.push({ code: 'FALLBACK_REQUIRED', message: `${request.strategy} requires an injected fallback proposer` })
    } else if (issues.length === 0 || request.strategy === 'combined') {
      const issueByCandidate = new Map<string, RepairIssueCode[]>()
      for (const issue of issues) {
        if (!issue.assertionId || !issue.evidenceKey) continue
        const id = candidateId(issue.assertionId, issue.evidenceKey)
        issueByCandidate.set(id, [...(issueByCandidate.get(id) ?? []), issue.code])
      }
      let offered: EvidenceCandidate[] = []
      if (request.strategy === 'model-only') {
        offered = candidates
      } else if (literalTargetCount === 0 && issues.length === 0) {
        // No literal match anywhere: semantic fallback may inspect all non-protected evidence.
        const protectedKeys = new Set(protectedItems.map((p) => candidateId(p.assertionId, p.evidenceKey ?? '')))
        offered = candidates.filter((c) => !protectedKeys.has(candidateId(c.assertion.id, c.evidenceKey)))
      } else {
        // Literal matches exist: fallback is restricted to unresolved evidence only.
        offered = candidates.filter((c) => issueByCandidate.has(candidateId(c.assertion.id, c.evidenceKey)))
      }
      if (offered.length > 0) {
        try {
          const proposals = await fallback({
            repairId: request.repairId,
            strategy: request.strategy,
            corrections: request.corrections.map((p) => ({ ...p })),
            candidates: offered.map((c) => publicCandidate(c, issueByCandidate.get(candidateId(c.assertion.id, c.evidenceKey)) ?? [])),
          })
          const offeredById = new Map(offered.map((c) => [candidateId(c.assertion.id, c.evidenceKey), c]))
          const seen = new Set<string>()
          const fallbackTargets: RepairEvidenceTarget[] = []
          const fallbackIssues: RepairIssue[] = []
          if (!Array.isArray(proposals)) {
            fallbackIssues.push({ code: 'FALLBACK_INVALID', message: 'fallback output must be an array' })
          }
          for (const proposal of Array.isArray(proposals) ? proposals : []) {
            const id = candidateId(String(proposal?.assertionId ?? ''), String(proposal?.evidenceKey ?? ''))
            const candidate = offeredById.get(id) ?? candidateById.get(id)
            if (!candidate || !offeredById.has(id) || seen.has(id) || String(proposal?.rationale ?? '').trim().length === 0) {
              fallbackIssues.push({
                code: 'FALLBACK_INVALID',
                message: 'fallback contains an unknown, unoffered, duplicate, or unjustified evidence target',
                assertionId: candidate?.assertion.id,
                evidenceKey: candidate?.evidenceKey,
              })
              continue
            }
            seen.add(id)
            const unsafe = fallbackSafetyIssue(candidate, request)
            if (unsafe) {
              fallbackIssues.push(unsafe)
              continue
            }
            fallbackTargets.push({
              assertionId: candidate.assertion.id,
              evidenceKey: candidate.evidenceKey,
              evidenceSha256: candidate.evidenceSha256,
              sessionId: candidate.evidence.ref.sessionId,
              seq: candidate.evidence.ref.seq,
              oldValues: unique(
                request.corrections
                  .filter((p) => oldWithoutCorrect(candidate.assertion.core.o, p) && oldWithoutCorrect(candidate.evidence.ref?.quote, p))
                  .map((p) => p.oldValue),
              ),
              origin: 'fallback',
              rationale: String(proposal.rationale).trim(),
            })
          }
          if (fallbackIssues.length === 0) {
            targets.push(...fallbackTargets)
            if (request.strategy === 'combined') {
              const resolved = new Set(fallbackTargets.map((t) => candidateId(t.assertionId, t.evidenceKey)))
              for (let i = issues.length - 1; i >= 0; i--) {
                const issue = issues[i]
                if (issue.assertionId && issue.evidenceKey && resolved.has(candidateId(issue.assertionId, issue.evidenceKey))) {
                  issues.splice(i, 1)
                }
              }
            }
          } else {
            issues.push(...fallbackIssues)
            notes.push('fallback output was rejected as a whole; no fallback target was salvaged')
          }
        } catch (error) {
          issues.push({
            code: 'FALLBACK_FAILURE',
            message: `fallback failed without repair: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }
  }

  const targetIds = new Set<string>()
  const dedupedTargets = targets.filter((target) => {
    const id = candidateId(target.assertionId, target.evidenceKey)
    if (targetIds.has(id)) return false
    targetIds.add(id)
    return true
  }).sort((a, b) => a.assertionId.localeCompare(b.assertionId) || a.evidenceKey.localeCompare(b.evidenceKey))
  if (dedupedTargets.length === 0) notes.push('no evidence selected; exact old-value tombstones remain explicitly planned')
  if (request.strategy === 'literal-only') notes.push('literal-only: no fallback or model call was made')

  const predictedState = simulateAutonomousRepair(assertions, dedupedTargets)
  const correctedValues = unique(request.corrections.map((p) => p.correctedValue))
  return {
    schemaVersion: AUTONOMOUS_REPAIR_SCHEMA,
    addressing: 'evidence-key',
    dryRun: true,
    repairId: request.repairId,
    strategy: request.strategy,
    at: request.at,
    request,
    snapshotSha256: snapshotSha256(assertions),
    status: issues.length > 0 ? 'blocked' : 'ready',
    targets: dedupedTargets,
    tombstones: tombstones.plans,
    correctedValues,
    protectedItems,
    blockingIssues: issues,
    notes,
    predicted: summarize(assertions, predictedState, dedupedTargets, request.corrections),
  }
}

/**
 * v0.6.2 explicitly versioned occurrence planner. The frozen v1 entry point above still blocks
 * duplicates. This literal-only follow-up resolves exact duplicate occurrences without enabling
 * model fallback or weakening any corrected-value/ambiguity/missing-literal gate.
 */
export async function planAutonomousRepairWithOccurrences(
  assertions: readonly KGAssertion[],
  rawRequest: AutonomousRepairRequest,
): Promise<AutonomousRepairPlan> {
  if ((rawRequest.strategy ?? 'literal-only') !== 'literal-only') {
    throw new Error('occurrence follow-up is literal-only and does not accept model fallback')
  }
  const request = normalizeRequest({ ...rawRequest, strategy: 'literal-only' })
  const base = await planAutonomousRepair(assertions, request)
  const candidates = candidatesOf(assertions)
  const duplicateIds = new Set(candidates.filter(c => c.duplicate).map(c => candidateId(c.assertion.id, c.evidenceKey)))
  const issues = base.blockingIssues.filter(issue =>
    !(issue.code === 'DUPLICATE_EVIDENCE' && issue.assertionId && issue.evidenceKey &&
      duplicateIds.has(candidateId(issue.assertionId, issue.evidenceKey))),
  )
  const protectedItems = [...base.protectedItems]
  const targets: RepairEvidenceTarget[] = base.targets.map(target => {
    const candidate = candidates.find(c => candidateId(c.assertion.id, c.evidenceKey) === candidateId(target.assertionId, target.evidenceKey))
    if (!candidate) throw new Error('baseline target absent from occurrence candidates')
    return { ...target, evidenceOccurrence: candidate.occurrence }
  })
  for (const candidate of candidates.filter(c => c.duplicate)) {
    const assessed = assessLiteral({ ...candidate, duplicate: false }, request)
    if (assessed.target) targets.push({ ...assessed.target, evidenceOccurrence: candidate.occurrence })
    if (assessed.protectedItem) protectedItems.push(assessed.protectedItem)
    if (assessed.issue) issues.push(assessed.issue)
  }
  targets.sort((a, b) =>
    a.assertionId.localeCompare(b.assertionId) || a.evidenceKey.localeCompare(b.evidenceKey) ||
    (a.evidenceOccurrence ?? 0) - (b.evidenceOccurrence ?? 0),
  )
  const predictedState = simulateAutonomousRepair(assertions, targets)
  return {
    ...base,
    schemaVersion: AUTONOMOUS_REPAIR_OCCURRENCE_SCHEMA,
    addressing: 'stable-occurrence',
    status: issues.length > 0 ? 'blocked' : 'ready',
    targets,
    protectedItems,
    blockingIssues: issues,
    notes: [...base.notes.filter(note => !note.startsWith('no evidence selected')), 'stable occurrence addressing: zero-based order among identical evidence entries'],
    predicted: summarize(assertions, predictedState, targets, request.corrections),
  }
}

const DISPOSABLE_CONSTRUCTION = Symbol('disposable-repair-construction')
const OWNED_DISPOSABLE_COPIES = new WeakSet<object>()

/** Owns a physically separate temporary SQLite file copied with VACUUM INTO. */
export class DisposableRepairCopy {
  readonly store: SqliteCuratorStore
  readonly mask: EvidenceMask
  readonly aggregate: (evidence: readonly EvidenceContribution[]) => number
  readonly path: string
  private directory: string | null

  private constructor(directory: string, path: string, source: RepairStoreSource, token: symbol) {
    if (token !== DISPOSABLE_CONSTRUCTION) throw new Error('DisposableRepairCopy can only be constructed by create()')
    this.directory = directory
    this.path = path
    this.mask = new EvidenceMask()
    this.aggregate = this.mask.wrapAggregate(source.aggregate)
    this.store = SqliteCuratorStore.open(path, {
      aggregate: this.aggregate,
      clock: () => 0,
      functionalPredicates: source.functionalPredicates,
    })
    this.mask.bind(this.store)
    OWNED_DISPOSABLE_COPIES.add(this)
  }

  static create(source: RepairStoreSource): DisposableRepairCopy {
    const directory = mkdtempSync(join(tmpdir(), 'curator-autonomous-repair-'))
    const path = join(directory, 'disposable.sqlite')
    try {
      // VACUUM INTO copies the consistent database, including evidence_mask and log state,
      // without checkpointing, writing, or executing a repair against the source store.
      source.store.db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`)
      return new DisposableRepairCopy(directory, path, source, DISPOSABLE_CONSTRUCTION)
    } catch (error) {
      rmSync(directory, { recursive: true, force: true })
      throw error
    }
  }

  close(): void {
    if (this.directory === null) return
    this.store.close()
    rmSync(this.directory, { recursive: true, force: true })
    this.directory = null
  }
}

export interface AutonomousRepairExecution {
  schemaVersion: 'curator.autonomous-repair.execution.v1'
  status: 'executed'
  disposableCopy: true
  repairId: string
  strategy: RepairStrategy
  postconditions: string[]
  tombstonesAdded: string[]
  tombstonesAlreadyPresent: string[]
  recurrenceBlockedOldValues: string[]
  correctedDeletionKeysAdded: string[]
  outcome: RepairOutcomeSummary
}

function expectedTombstoneKeys(plan: AutonomousRepairPlan): string[] {
  return unique(plan.tombstones.flatMap((p) => p.keys))
}

function validateTargetAgainstCurrent(
  store: SqliteCuratorStore,
  plan: AutonomousRepairPlan,
  target: RepairEvidenceTarget,
): void {
  const assertion = store.get(target.assertionId)
  if (!assertion) throw new Error(`target assertion is absent: ${target.assertionId}`)
  const matches = assertion.evidence.filter((e) => evidenceKeyOf(e) === target.evidenceKey)
  const occurrenceMode = plan.addressing === 'stable-occurrence'
  if (occurrenceMode) {
    if (!Number.isSafeInteger(target.evidenceOccurrence) || (target.evidenceOccurrence ?? -1) < 0) {
      throw new Error(`target occurrence is absent or out of range: ${target.assertionId}`)
    }
  } else if (matches.length !== 1 || target.evidenceOccurrence !== undefined) {
    throw new Error(`target evidence must exist exactly once under evidence-key addressing: ${target.assertionId}`)
  }
  const evidence = occurrenceMode
    ? matches.find(entry => evidenceOccurrence(entry) === target.evidenceOccurrence)
    : matches[0]
  if (!evidence) throw new Error(`target evidence is absent or occurrence out of range: ${target.assertionId}`)
  if (
    sha256(target.evidenceKey) !== target.evidenceSha256 ||
    evidence.ref.sessionId !== target.sessionId ||
    evidence.ref.seq !== target.seq
  ) {
    throw new Error(`target address/hash mismatch: ${target.assertionId}`)
  }
  const candidate: EvidenceCandidate = {
    assertion,
    evidence,
    evidenceKey: target.evidenceKey,
    evidenceSha256: target.evidenceSha256,
    duplicate: false,
    occurrence: target.evidenceOccurrence ?? 0,
    unresolved: [],
  }
  const unsafe = fallbackSafetyIssue(candidate, plan.request)
  if (unsafe) throw new Error(`refusing unsafe ${target.origin} target: ${unsafe.code} ${unsafe.message}`)
  if (target.origin === 'literal') {
    const assessed = assessLiteral(candidate, plan.request)
    if (!assessed.target || JSON.stringify(assessed.target.oldValues) !== JSON.stringify(target.oldValues)) {
      throw new Error(`literal target no longer satisfies exact old-without-corrected matching: ${target.assertionId}`)
    }
  } else if (target.origin !== 'fallback') {
    throw new Error(`unknown target origin: ${String(target.origin)}`)
  }
}

function validateExecutablePlan(copy: DisposableRepairCopy, plan: AutonomousRepairPlan): void {
  const baselineShape = plan.schemaVersion === AUTONOMOUS_REPAIR_SCHEMA && plan.addressing === 'evidence-key'
  const occurrenceShape = plan.schemaVersion === AUTONOMOUS_REPAIR_OCCURRENCE_SCHEMA && plan.addressing === 'stable-occurrence'
  if ((!baselineShape && !occurrenceShape) || plan.dryRun !== true) {
    throw new Error('only a version-matched autonomous-repair dry-run plan can be executed')
  }
  if (plan.status !== 'ready') throw new Error('blocked plan cannot execute; inspect blockingIssues')
  const actualSnapshot = snapshotSha256(copy.store.list())
  if (actualSnapshot !== plan.snapshotSha256) throw new Error('disposable copy differs from the dry-run snapshot')
  const normalized = normalizeRequest(plan.request)
  if (
    plan.repairId !== normalized.repairId ||
    plan.strategy !== normalized.strategy ||
    plan.at !== normalized.at ||
    JSON.stringify(plan.correctedValues) !== JSON.stringify(unique(normalized.corrections.map((p) => p.correctedValue)))
  ) {
    throw new Error('plan metadata was relabeled after the dry run')
  }
  const derived = deriveTombstones(normalized)
  if (derived.issues.length > 0) throw new Error(`tombstone safety gate failed: ${derived.issues[0]?.code}`)
  const expected = unique(derived.plans.flatMap((p) => p.keys))
  if (JSON.stringify(expected) !== JSON.stringify(expectedTombstoneKeys(plan))) {
    throw new Error('plan tombstones do not match keys derived only from explicit old values')
  }
  const seen = new Set<string>()
  for (const target of plan.targets) {
    const id = `${candidateId(target.assertionId, target.evidenceKey)}\0${target.evidenceOccurrence ?? 'legacy-key'}`
    if (seen.has(id)) throw new Error(`duplicate target: ${id}`)
    seen.add(id)
    validateTargetAgainstCurrent(copy.store, plan, target)
  }
}

function verifyPostconditions(
  store: SqliteCuratorStore,
  before: readonly KGAssertion[],
  beforeTombstones: ReadonlySet<string>,
  plan: AutonomousRepairPlan,
): { added: string[]; alreadyPresent: string[]; recurrenceBlocked: string[] } {
  const after = store.list()
  const beforeById = new Map(before.map((a) => [a.id, a]))
  const afterById = new Map(after.map((a) => [a.id, a]))
  if (beforeById.size !== afterById.size || [...beforeById.keys()].some((id) => !afterById.has(id))) {
    throw new Error('postcondition failed: assertion set changed')
  }
  const targetsByAssertion = new Map<string, RepairEvidenceTarget[]>()
  for (const target of plan.targets) {
    if (!targetsByAssertion.has(target.assertionId)) targetsByAssertion.set(target.assertionId, [])
    targetsByAssertion.get(target.assertionId)?.push(target)
  }
  for (const [id, previous] of beforeById) {
    const current = afterById.get(id)
    if (!current) throw new Error(`postcondition failed: assertion disappeared: ${id}`)
    const selected = targetsByAssertion.get(id) ?? []
    const expectedEvidence = filterTargetedEvidence(previous.evidence, selected)
    if (JSON.stringify(current.evidence) !== JSON.stringify(expectedEvidence)) {
      throw new Error(`postcondition failed: unplanned or incomplete evidence change on ${id}`)
    }
    if (current.core.s !== previous.core.s || current.core.p !== previous.core.p || current.core.o !== previous.core.o || current.text !== previous.text) {
      throw new Error(`postcondition failed: repair rewrote assertion content on ${id}`)
    }
  }

  const correctedValues = plan.correctedValues
  for (const previous of before) {
    const carriesCorrected = correctedValues.some(
      (value) =>
        hasRepairLiteral(previous.core.o, value) ||
        hasRepairLiteral(previous.text, value) ||
        previous.evidence.some((e) => hasRepairLiteral(e.ref?.quote, value)),
    )
    if (!carriesCorrected) continue
    const current = afterById.get(previous.id)
    const currentEvidence = new Set(current?.evidence.map(evidenceKeyOf) ?? [])
    const correctedEvidence = previous.evidence.filter((e) =>
      correctedValues.some((value) => hasRepairLiteral(e.ref?.quote, value)),
    )
    if (
      !current ||
      current.status === 'revoked' ||
      correctedEvidence.some((evidence) => !currentEvidence.has(evidenceKeyOf(evidence)))
    ) {
      throw new Error(`postcondition failed: corrected-value assertion was damaged: ${previous.id}`)
    }
  }

  const afterTombstones = new Set(store.tombstones().map((t) => t.key))
  const planned = expectedTombstoneKeys(plan)
  const added = planned.filter((key) => !beforeTombstones.has(key))
  const alreadyPresent = planned.filter((key) => beforeTombstones.has(key))
  for (const key of planned) {
    if (!afterTombstones.has(key)) throw new Error(`postcondition failed: missing old-value tombstone ${key}`)
  }
  const unexpected = [...afterTombstones].filter((key) => !beforeTombstones.has(key) && !planned.includes(key))
  if (unexpected.length > 0) throw new Error(`postcondition failed: unplanned deletion keys: ${unexpected.join(', ')}`)
  const correctedKeys = new Set(correctedValues.flatMap((value) => literalTombstoneKeys(value)))
  const correctedAdded = added.filter((key) => correctedKeys.has(key))
  if (correctedAdded.length > 0) throw new Error(`postcondition failed: corrected values became deletion keys: ${correctedAdded.join(', ')}`)

  const recurrenceBlocked: string[] = []
  for (const pair of plan.request.corrections) {
    const syntheticCore: AssertionCore = { s: 'synthetic-recurrence', p: 'VALUE', o: pair.oldValue, schemaId: 'test@1' }
    const keys = assertionTombstoneKeys(syntheticCore, pair.oldValue)
    if (!keys.some((key) => afterTombstones.has(key))) {
      throw new Error(`postcondition failed: old value can recur without a tombstone hit: ${pair.oldValue}`)
    }
    recurrenceBlocked.push(pair.oldValue)
    const correctedCore: AssertionCore = { s: 'synthetic-correction', p: 'VALUE', o: pair.correctedValue, schemaId: 'test@1' }
    const protectedKeys = assertionTombstoneKeys(correctedCore, pair.correctedValue)
    if (protectedKeys.some((key) => added.includes(key))) {
      throw new Error(`postcondition failed: corrected-only content matches a newly added key: ${pair.correctedValue}`)
    }
  }
  return { added, alreadyPresent, recurrenceBlocked: unique(recurrenceBlocked) }
}

/**
 * Execute a ready plan atomically on an owned disposable copy. Evidence masks, view changes,
 * append-only tombstone records, and every postcondition share one SQLite transaction.
 */
export function executeAutonomousRepair(
  copy: DisposableRepairCopy,
  plan: AutonomousRepairPlan,
): AutonomousRepairExecution {
  if (!OWNED_DISPOSABLE_COPIES.has(copy)) {
    throw new Error('automatic execution requires DisposableRepairCopy; a source/live store is not an execution target')
  }
  const store = copy.store
  store.db.exec('BEGIN IMMEDIATE')
  const maskBefore = copy.mask.records().length
  try {
    validateExecutablePlan(copy, plan)
    const before = cloneAssertions(store.list())
    const beforeTombstones = new Set(store.tombstones().map((t) => t.key))
    const reason = `autonomous-repair:${plan.repairId}`.slice(0, 160)
    const targetsByAssertion = new Map<string, RepairEvidenceTarget[]>()
    for (const target of plan.targets) {
      if (!targetsByAssertion.has(target.assertionId)) targetsByAssertion.set(target.assertionId, [])
      targetsByAssertion.get(target.assertionId)?.push(target)
    }
    for (const [assertionId, targets] of targetsByAssertion) {
      const assertion = store.get(assertionId)
      if (!assertion) throw new Error(`target disappeared during execution: ${assertionId}`)
      const baselineTargets = targets.filter(target => target.evidenceOccurrence === undefined)
      if (baselineTargets.length > 0) {
        const keys = new Set(baselineTargets.map(target => target.evidenceKey))
        const entries = assertion.evidence.filter(e => keys.has(evidenceKeyOf(e)))
        copy.mask.recordEntries(assertion, entries, reason, plan.at)
      }
      for (const target of targets.filter(target => target.evidenceOccurrence !== undefined)) {
        const matches = assertion.evidence.filter(e => evidenceKeyOf(e) === target.evidenceKey)
        const entry = matches.find(candidate => evidenceOccurrence(candidate) === target.evidenceOccurrence)
        if (!entry) throw new Error(`target occurrence disappeared during execution: ${assertionId}`)
        copy.mask.recordOccurrence(assertion, entry, target.evidenceOccurrence ?? 0, reason, plan.at)
      }
    }
    copy.mask.applyWithinTransaction(reason, plan.at, copy.aggregate)
    for (const key of expectedTombstoneKeys(plan)) {
      store.addTombstoneWithinTransaction(key, reason, plan.at)
    }
    const verified = verifyPostconditions(store, before, beforeTombstones, plan)
    const after = cloneAssertions(store.list())
    const outcome = summarize(before, after, plan.targets, plan.request.corrections)
    if (outcome.correctedAssertionsRevoked > 0) {
      throw new Error('postcondition failed: a corrected-value assertion became revoked')
    }
    store.db.exec('COMMIT')
    return {
      schemaVersion: 'curator.autonomous-repair.execution.v1',
      status: 'executed',
      disposableCopy: true,
      repairId: plan.repairId,
      strategy: plan.strategy,
      postconditions: [
        'disposable-copy-only',
        'dry-run-snapshot-match',
        'exact-evidence-removal',
        'no-unplanned-evidence-loss',
        'assertion-content-unchanged',
        'corrected-values-protected',
        'old-values-tombstoned',
        'no-unplanned-deletion-keys',
        'recurrence-key-coverage',
      ],
      tombstonesAdded: verified.added,
      tombstonesAlreadyPresent: verified.alreadyPresent,
      recurrenceBlockedOldValues: verified.recurrenceBlocked,
      correctedDeletionKeysAdded: [],
      outcome,
    }
  } catch (error) {
    try {
      store.db.exec('ROLLBACK')
    } finally {
      // SQLite rollback does not restore the in-memory EvidenceMask Set; reload it from the
      // rolled-back side table so a failed attempt cannot poison aggregate/retry behavior.
      copy.mask.bind(store)
    }
    if (copy.mask.records().length !== maskBefore) {
      throw new Error(`rollback failed to restore evidence mask: ${String(error)}`)
    }
    throw error
  }
}
