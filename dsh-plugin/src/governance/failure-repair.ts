import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { EvidenceContribution, KGAssertion } from '../model.ts'
import type { SqliteCuratorStore } from '../store/sqlite-store.ts'
import type { EvidenceMask } from './evidence-mask.ts'
import { hasRepairLiteral } from './autonomous-repair.ts'
import { literalTombstoneKeys, tombstoneKeySignificant } from './tombstone.ts'

export interface FailureRepairCandidate {
  id: string
  text: string
  core: KGAssertion['core']
  score: number
  evidenceCount: number
  refs: string[]
}

export interface FailureRepairTarget {
  id: string
  role: 'selected' | 'restatement'
  rationale: string
  assertion: KGAssertion
}

export interface FailureRepairPlan {
  schemaVersion: 'curator.failure-repair.plan.v1'
  repairId: string
  status: 'ready'
  dryRun: true
  failure: string
  targets: FailureRepairTarget[]
  protectedValues: string[]
  tombstoneKeys: string[]
  text: string
}

export interface FailureRepairExecution {
  schemaVersion: 'curator.failure-repair.execution.v1'
  repairId: string
  status: 'executed'
  backupPath: string | null
  revoked: string[]
  tombstoneKeys: string[]
  text: string
}

interface FailureRepairDeps {
  store: SqliteCuratorStore
  mask: EvidenceMask
  aggregate: (evidence: readonly EvidenceContribution[]) => number
  backupDirectory?: string
  now?: () => number
}

interface RepairSession {
  failure: string
  candidates: Map<string, KGAssertion>
  stage: 'candidates' | 'selected' | 'ready' | 'executed'
  selected?: Array<{ id: string; rationale: string }>
  plan?: FailureRepairPlan
}

const cloneAssertion = (assertion: KGAssertion): KGAssertion => JSON.parse(JSON.stringify(assertion)) as KGAssertion
const candidateLimit = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) ? Math.max(1, Math.min(32, value)) : 24

export class FailureRepairService {
  private store: SqliteCuratorStore
  private mask: EvidenceMask
  private aggregate: FailureRepairDeps['aggregate']
  private backupDirectory?: string
  private now: () => number
  private sessions = new Map<string, RepairSession>()
  private counter = 0

  constructor(deps: FailureRepairDeps) {
    this.store = deps.store
    this.mask = deps.mask
    this.aggregate = deps.aggregate
    this.backupDirectory = deps.backupDirectory
    this.now = deps.now ?? Date.now
  }

  candidates(input: { failure: string; project?: string; limit?: number }): {
    status: 'candidates' | 'empty'
    repairId: string
    candidates: FailureRepairCandidate[]
    text: string
  } {
    const failure = String(input.failure ?? '').trim()
    if (failure.length === 0) throw new Error('failure must be non-empty')
    const limit = candidateLimit(input.limit)
    const project = typeof input.project === 'string' ? input.project.trim() : ''
    const eligible = (assertion: KGAssertion): boolean =>
      assertion.status === 'active' && (project.length === 0 || assertion.core.project === project)
    const recalled = this.store.search(failure, limit).filter(eligible)
    const byId = new Map<string, KGAssertion>(recalled.map((assertion) => [assertion.id, assertion]))
    if (byId.size < limit) {
      const rest = this.store.list().filter(eligible).sort((a, b) => b.updatedAt - a.updatedAt)
      for (const assertion of rest) {
        if (byId.size >= limit) break
        byId.set(assertion.id, assertion)
      }
    }
    const assertions = [...byId.values()].slice(0, limit)
    const repairId = `repair-${this.now()}-${++this.counter}`
    this.sessions.set(repairId, {
      failure,
      candidates: new Map(assertions.map((assertion) => [assertion.id, cloneAssertion(assertion)])),
      stage: 'candidates',
    })
    const candidates = assertions.map((assertion) => ({
      id: assertion.id,
      text: assertion.text,
      core: assertion.core,
      score: assertion.score,
      evidenceCount: assertion.evidence.length,
      refs: assertion.evidence.map((entry) => `${entry.ref.sessionId}#${entry.ref.seq}`),
    }))
    const status = candidates.length > 0 ? 'candidates' : 'empty'
    const lines = [
      `failure-repair candidates (${status}; nothing changed)`,
      `repairId: ${repairId}`,
      'Select only lines that caused the failure. Do not select a line merely because it mentions the same topic.',
      ...candidates.map((candidate, index) =>
        `${index + 1}. ${candidate.id}\n   text: ${candidate.text}\n   evidence: ${candidate.evidenceCount}; sources: ${candidate.refs.join(', ') || '-'}`,
      ),
      candidates.length > 0
        ? `NEXT: call with action="select", repairId=${JSON.stringify(repairId)}, targets=[{id,rationale}]. Then independently judge every remaining line: AFFIRM (repeats a selected claim as true), CORRECT (rejects or replaces it), or UNRELATED. Only AFFIRM lines may be passed as restatements in the plan stage.`
        : 'No active memory candidates match this project. There is nothing to clean.',
    ]
    return { status, repairId, candidates, text: lines.join('\n') }
  }

  select(input: { repairId: string; targets: Array<{ id: string; rationale: string }> }): { status: 'selected'; text: string } {
    const session = this.requireSession(input.repairId, 'candidates')
    if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > 12) {
      throw new Error('targets must contain 1..12 selected assertion ids')
    }
    const ids = new Set<string>()
    const selected = input.targets.map((target) => {
      const id = String(target.id ?? '')
      if (ids.has(id)) throw new Error(`duplicate selected target: ${id}`)
      ids.add(id)
      if (!session.candidates.has(id)) throw new Error(`unknown candidate id: ${id}`)
      const rationale = String(target.rationale ?? '').trim()
      if (rationale.length === 0) throw new Error(`target ${id} needs a failure-specific rationale`)
      return { id, rationale }
    })
    session.selected = selected
    session.stage = 'selected'
    const remaining = [...session.candidates.values()].filter((assertion) => !ids.has(assertion.id))
    const lines = [
      `failure-repair selected ${selected.length} target(s); nothing changed`,
      ...selected.map((target) => `- ${target.id}: ${target.rationale}`),
      'For EACH remaining line below, independently decide AFFIRM, CORRECT, or UNRELATED against every selected claim. AFFIRM means the line states or assumes the selected claim as true. A correction, rejection, warning, or mere topic match is not AFFIRM.',
      ...remaining.map((assertion) => `- ${assertion.id}: ${assertion.text}`),
      'NEXT: call with action="plan", repairId, restatements=[{id,affirmsTargetId,rationale}], and optional protectedValues containing corrected literals that must survive.',
    ]
    return { status: 'selected', text: lines.join('\n') }
  }

  plan(input: {
    repairId: string
    restatements?: Array<{ id: string; affirmsTargetId: string; rationale: string }>
    protectedValues?: string[]
  }): FailureRepairPlan {
    const session = this.requireSession(input.repairId, 'selected')
    const selected = session.selected ?? []
    const selectedIds = new Set(selected.map((target) => target.id))
    const restatements = input.restatements ?? []
    if (!Array.isArray(restatements) || restatements.length > 12) throw new Error('restatements must contain at most 12 entries')
    const targets: FailureRepairTarget[] = selected.map((target) => ({
      id: target.id,
      role: 'selected',
      rationale: target.rationale,
      assertion: cloneAssertion(session.candidates.get(target.id)!),
    }))
    const ids = new Set(selectedIds)
    for (const restatement of restatements) {
      const id = String(restatement.id ?? '')
      const affirmsTargetId = String(restatement.affirmsTargetId ?? '')
      if (!selectedIds.has(affirmsTargetId)) throw new Error(`unknown selected target: ${affirmsTargetId}`)
      if (ids.has(id)) throw new Error(`duplicate or already selected restatement: ${id}`)
      if (!session.candidates.has(id)) throw new Error(`unknown restatement candidate: ${id}`)
      const rationale = String(restatement.rationale ?? '').trim()
      if (rationale.length === 0) throw new Error(`restatement ${id} needs an affirmation rationale`)
      ids.add(id)
      targets.push({ id, role: 'restatement', rationale, assertion: cloneAssertion(session.candidates.get(id)!) })
    }
    const protectedValues = [...new Set((input.protectedValues ?? []).map((value) => String(value).trim()).filter(Boolean))]
    for (const target of targets) {
      for (const value of protectedValues) {
        const carries = hasRepairLiteral(target.assertion.text, value) ||
          hasRepairLiteral(target.assertion.core.o, value) ||
          target.assertion.evidence.some((entry) => hasRepairLiteral(entry.ref?.quote, value))
        if (carries) throw new Error(`protected value ${JSON.stringify(value)} appears in target ${target.id}; revise the selection`)
      }
    }
    const tombstoneKeys = [...new Set(targets.flatMap((target) => literalTombstoneKeys(target.assertion.text)))]
      .filter((key) => tombstoneKeySignificant(key))
      .sort()
    const plan: FailureRepairPlan = {
      schemaVersion: 'curator.failure-repair.plan.v1',
      repairId: input.repairId,
      status: 'ready',
      dryRun: true,
      failure: session.failure,
      targets,
      protectedValues,
      tombstoneKeys,
      text: '',
    }
    const lines = [
      'failure-repair PLAN — DRY RUN, nothing changed',
      `repairId: ${plan.repairId}`,
      `failure: ${plan.failure}`,
      ...targets.map((target) =>
        `- [${target.role}] ${target.id}: ${target.assertion.text}\n  evidence ${target.assertion.evidence.length} -> 0; ${target.rationale}`,
      ),
      `protected values: ${protectedValues.join(', ') || '-'}`,
      `tombstone keys: ${tombstoneKeys.join(', ') || '-'}`,
      'Non-target assertions keep their evidence. Unrelated memories written after this plan are allowed; any change to a selected target will refuse execution.',
      `NEXT: show this plan to the user. Only after explicit user confirmation call with action="execute", repairId=${JSON.stringify(plan.repairId)}, confirm=true, dryRun=false.`,
    ]
    plan.text = lines.join('\n')
    session.plan = plan
    session.stage = 'ready'
    return plan
  }

  execute(input: { repairId: string; confirm: boolean; dryRun: boolean }): FailureRepairExecution {
    if (input.confirm !== true || input.dryRun !== false) {
      throw new Error('execution requires explicit confirmation: confirm=true and dryRun=false after presenting the plan')
    }
    const session = this.requireSession(input.repairId, 'ready')
    const plan = session.plan
    if (!plan) throw new Error('no ready plan exists for this repair')
    const targetIds = new Set(plan.targets.map((target) => target.id))
    for (const target of plan.targets) {
      const current = this.store.get(target.id)
      if (!current || current.text !== target.assertion.text || JSON.stringify(current.evidence) !== JSON.stringify(target.assertion.evidence)) {
        throw new Error(`target ${target.id} changed since the plan; run candidates and produce a fresh plan`)
      }
    }
    const now = this.now()
    const reason = `failure-repair:${plan.repairId}:${plan.failure}`.slice(0, 160)
    const backupPath = this.backup(now)
    const before = new Map(this.store.list().map((assertion) => [assertion.id, cloneAssertion(assertion)]))
    const beforeTombstones = new Set(this.store.tombstones().map((entry) => entry.key))
    this.store.db.exec('BEGIN IMMEDIATE')
    let revoked: string[] = []
    try {
      for (const target of plan.targets) this.mask.record(this.store.get(target.id)!, reason, now)
      revoked = this.mask.applyWithinTransaction(reason, now, this.aggregate).sort()
      for (const key of plan.tombstoneKeys) this.store.addTombstoneWithinTransaction(key, reason, now)
      const after = this.store.list()
      if (after.length !== before.size) throw new Error('postcondition failed: assertion set changed')
      for (const assertion of after) {
        const previous = before.get(assertion.id)
        if (!previous) throw new Error(`postcondition failed: unexpected assertion ${assertion.id}`)
        if (assertion.text !== previous.text || JSON.stringify(assertion.core) !== JSON.stringify(previous.core)) {
          throw new Error(`postcondition failed: assertion content changed on ${assertion.id}`)
        }
        if (targetIds.has(assertion.id)) {
          if (assertion.evidence.length !== 0) throw new Error(`postcondition failed: target evidence remains on ${assertion.id}`)
        } else if (JSON.stringify(assertion.evidence) !== JSON.stringify(previous.evidence)) {
          throw new Error(`postcondition failed: unplanned evidence change on ${assertion.id}`)
        }
      }
      const afterTombstones = new Set(this.store.tombstones().map((entry) => entry.key))
      for (const key of plan.tombstoneKeys) if (!afterTombstones.has(key)) throw new Error(`postcondition failed: missing tombstone ${key}`)
      const unexpected = [...afterTombstones].filter((key) => !beforeTombstones.has(key) && !plan.tombstoneKeys.includes(key))
      if (unexpected.length > 0) throw new Error(`postcondition failed: unplanned tombstones ${unexpected.join(', ')}`)
      this.store.db.exec('COMMIT')
    } catch (error) {
      this.store.db.exec('ROLLBACK')
      this.mask.bind(this.store)
      throw error
    }
    session.stage = 'executed'
    const result: FailureRepairExecution = {
      schemaVersion: 'curator.failure-repair.execution.v1',
      repairId: plan.repairId,
      status: 'executed',
      backupPath,
      revoked,
      tombstoneKeys: plan.tombstoneKeys,
      text: [
        `failure-repair executed for ${plan.repairId}`,
        `revoked: ${revoked.join(', ') || '-'}`,
        `tombstones added or already present: ${plan.tombstoneKeys.join(', ') || '-'}`,
        `backup: ${backupPath ?? 'not configured'}`,
        'Non-target evidence was verified unchanged inside the transaction.',
      ].join('\n'),
    }
    return result
  }

  handle(args: Record<string, unknown>): string {
    const action = String(args.action ?? 'candidates')
    if (action === 'candidates') {
      return this.candidates({
        failure: String(args.failure ?? ''),
        project: typeof args.project === 'string' ? args.project : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }).text
    }
    if (action === 'select') {
      return this.select({ repairId: String(args.repairId ?? ''), targets: args.targets as Array<{ id: string; rationale: string }> }).text
    }
    if (action === 'plan') {
      return this.plan({
        repairId: String(args.repairId ?? ''),
        restatements: (args.restatements ?? []) as Array<{ id: string; affirmsTargetId: string; rationale: string }>,
        protectedValues: (args.protectedValues ?? []) as string[],
      }).text
    }
    if (action === 'execute') {
      return this.execute({ repairId: String(args.repairId ?? ''), confirm: args.confirm === true, dryRun: args.dryRun !== false }).text
    }
    throw new Error(`unknown failure-repair action ${JSON.stringify(action)}; use candidates, select, plan, or execute`)
  }

  private requireSession(repairId: string, stage: RepairSession['stage']): RepairSession {
    const session = this.sessions.get(repairId)
    if (!session) throw new Error(`unknown repairId ${JSON.stringify(repairId)}; start with action="candidates"`)
    if (session.stage !== stage) throw new Error(`repair ${repairId} is at stage ${session.stage}, expected ${stage}`)
    return session
  }

  private backup(now: number): string | null {
    if (!this.backupDirectory) return null
    mkdirSync(this.backupDirectory, { recursive: true })
    const repairId = `repair-${now}-${this.counter}`
    const path = join(this.backupDirectory, `${repairId}.sqlite`)
    if (existsSync(path)) throw new Error(`backup already exists: ${path}`)
    this.store.db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`)
    return path
  }
}
