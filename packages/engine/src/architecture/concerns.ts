import type { AuditConcern } from '@relay-v3/contract';

type Role = 'owner' | 'implementation' | 'caller' | 'candidate';
type Decision = {
  operationId: string; condition: string; outcome: string; witnessIds: readonly string[];
  delegateId: string | null; alternative: boolean;
};
type Participant = {
  moduleId: string; role: Role; checked: boolean; decisions: readonly Decision[];
  edgeIds: readonly string[]; contraryIds: readonly string[];
};
type Posting = {
  // Resolved upstream through a proven binding, never a display label.
  ownerRuleId: string | null; operationId: string; anchorId: string;
  ownerModuleIds?: readonly string[]; participants: readonly Participant[];
};
export type Implementation = Decision & { moduleId: string };

export function independent(d: Decision) {
  return d.delegateId === null && !d.alternative && d.witnessIds.length > 0;
}

function conditionKey(d: Decision) {
  return JSON.stringify([d.operationId, d.condition]);
}

// In a bounded claim, two modules and two outcomes for one condition
// guarantee a cross-module disagreement, even when one module has both.
export function conflictingDecisions(decisions: readonly Implementation[]) {
  const conditions = new Map<string, { first: Implementation; peer: boolean; different: boolean }>();
  for (const d of decisions) {
    if (!independent(d)) continue;
    const key = conditionKey(d);
    const seen = conditions.get(key);
    if (!seen) conditions.set(key, { first: d, peer: false, different: false });
    else {
      seen.peer ||= seen.first.moduleId !== d.moduleId;
      seen.different ||= seen.first.outcome !== d.outcome;
      if (seen.peer && seen.different) return true;
    }
  }
  return false;
}

const rank = { candidate: 0, caller: 1, implementation: 2, owner: 3 };
type Member = { moduleId: string; role: Role; checked: boolean; implemented: boolean };

// Emit page-local postings for storage. Keep even empty concerns. Store member links by
// module and decisions by operation and condition within each key.
export function groupConcerns(page: readonly Posting[]) {
  return page.map(row => {
    const key = JSON.stringify(row.ownerRuleId === null
      ? ['operation', row.operationId, row.anchorId] : ['owner', row.ownerRuleId]);
    const members: Member[] = (row.ownerModuleIds ?? []).map(moduleId =>
      ({ moduleId, role: 'owner', checked: true, implemented: false }));
    const decisions: Implementation[] = [];
    const edgeIds = new Set<string>(), contraryIds = new Set<string>();
    for (const p of row.participants) {
      const implementsDecision = p.role === 'owner' || p.role === 'implementation';
      let checked = p.checked && p.role !== 'candidate';
      let implemented = false;
      for (const d of p.decisions) {
        if (!implementsDecision && !d.delegateId) {
          checked = false;
          continue;
        }
        implemented ||= independent(d);
        decisions.push({ ...d, moduleId: p.moduleId });
      }
      members.push({ moduleId: p.moduleId, role: p.role, checked, implemented });
      for (const id of p.edgeIds) edgeIds.add(id);
      for (const id of p.contraryIds) contraryIds.add(id);
    }
    return { key, members, decisions, edgeIds, contraryIds };
  });
}

type Comparison = {
  key: string; lastMember: Member | null; owners: number; ownerImplemented: boolean; checkedModules: number; unchecked: boolean;
  condition: string | null; outcome: string | null; inconsistent: boolean; split: boolean;
};
type Page = {
  key: string;
  members: readonly Member[];
  decisions: readonly Implementation[];
  verified?: {
    pairs: readonly (readonly [string, string])[];
    // Only the indexed endpoints for this page of pairs within this concern.
    byWitness: ReadonlyMap<string, Implementation>;
  };
};

// Read one concern's module-ordered members and ordered (operation, condition) index.
// Pairs are the same index joined by both witness IDs to verified issues.
// Each stream can resume independently. No participant list crosses pages.
export function compareConcern(page: Page, previous?: Comparison) {
  if (previous && previous.key !== page.key) throw new Error('Concern changed during comparison');
  const state: Comparison = previous ? { ...previous } : {
    key: page.key, lastMember: null, owners: 0, ownerImplemented: false, checkedModules: 0, unchecked: false,
    condition: null, outcome: null, inconsistent: false, split: false,
  };
  for (const member of page.members) countMember(state, member);
  compareOutcomes(state, page.decisions);
  if (page.verified) checkPairs(state, page.verified);
  return state;
}

function mergeMember(prior: Member | null, member: Member): Member {
  if (!prior) return member;
  return {
    moduleId: member.moduleId,
    role: rank[prior.role] > rank[member.role] ? prior.role : member.role,
    checked: member.checked && prior.checked,
    implemented: member.implemented || prior.implemented,
  };
}

function countMember(state: Comparison, member: Member) {
  const last = state.lastMember;
  const prior = last?.moduleId === member.moduleId ? last : null;
  const merged = mergeMember(prior, member);
  state.checkedModules += Number(merged.checked) - Number(!!prior?.checked);
  state.unchecked ||= !merged.checked;
  if (merged.role === 'owner') {
    if (prior?.role !== 'owner') state.owners++;
    state.ownerImplemented ||= merged.implemented;
  }
  state.lastMember = merged;
}

function compareOutcomes(state: Comparison, decisions: readonly Implementation[]) {
  for (const d of decisions) {
    if (!independent(d)) continue;
    const condition = conditionKey(d);
    if (condition !== state.condition) {
      state.condition = condition;
      state.outcome = d.outcome;
    } else if (state.outcome !== d.outcome) state.inconsistent = true;
  }
}

function checkPairs(state: Comparison, { pairs, byWitness }: NonNullable<Page['verified']>) {
  for (const [left,right] of pairs) {
    const a = byWitness.get(left), b = byWitness.get(right);
    if (!a?.witnessIds.includes(left) || !b?.witnessIds.includes(right)) throw new Error('Missing decision evidence');
    if (independent(a) && independent(b) && a.moduleId !== b.moduleId &&
      conditionKey(a) === conditionKey(b) && a.outcome !== b.outcome) state.split = true;
  }
}

export function concernState(summary: Comparison, ownersReviewed: boolean, complete: boolean): AuditConcern['state'] {
  if (summary.split) return 'split';
  if (ownersReviewed && complete && !summary.owners) return 'unowned';
  if (ownersReviewed && complete && !summary.unchecked && !summary.inconsistent &&
    summary.owners === 1 && summary.ownerImplemented) return 'single';
  return 'unknown';
}
