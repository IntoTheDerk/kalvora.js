import { pqcSignatureSize } from '../shared/crypto/pqc-algorithms.js';

export interface MultisigClassPolicy {
  /** One class per member, in permanent slot order unless passed alongside unsorted creation keys. */
  classIds: number[];
  /** Any one complete pattern authorizes a transaction. All thresholds within a pattern must pass. */
  patterns: { classId: number; required: number }[][];
}

export function validateClassPolicy(policy: MultisigClassPolicy): void {
  if (!Array.isArray(policy?.classIds) || policy.classIds.length < 1 || policy.classIds.length > 64
      || !Array.isArray(policy.patterns) || policy.patterns.length < 1 || policy.patterns.length > 64) {
    throw new Error('A policy requires 1 to 64 members and 1 to 64 patterns');
  }
  const counts = new Map<number, number>();
  for (const id of policy.classIds) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new Error('Expected an unsigned 32-bit class ID');
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const pattern of policy.patterns) {
    if (!Array.isArray(pattern) || pattern.length === 0 || pattern.length > 64) throw new Error('Invalid policy threshold count');
    const seen = new Set<number>();
    let positive = false;
    for (const { classId, required } of pattern) {
      if (seen.has(classId) || !Number.isInteger(required) || required < 0 || required > (counts.get(classId) ?? -1)) {
        throw new Error('Unsatisfiable or repeated class threshold');
      }
      seen.add(classId);
      positive ||= required > 0;
    }
    if (!positive) throw new Error('Invalid policy threshold count');
  }
}

/** Including any member of one of these classes would satisfy a one-member pattern. */
export function singletonPolicyClasses(policy: MultisigClassPolicy): Set<number> {
  return new Set(policy.patterns.flatMap(pattern =>
    pattern.reduce((sum, t) => sum + t.required, 0) === 1 ? pattern.filter(t => t.required === 1).map(t => t.classId) : []
  ));
}

/** Slots are already sorted in the caller's preferred order within each class. */
function eligibleSets(policy: MultisigClassPolicy, slots: readonly number[], requireMultisig: boolean): number[][] {
  const byClass = new Map<number, number[]>();
  const singletonClasses = requireMultisig ? singletonPolicyClasses(policy) : new Set<number>();
  for (const slot of slots) {
    const id = policy.classIds[slot];
    if (id === undefined) throw new Error('No class at the requested member slot');
    if (singletonClasses.has(id)) continue;
    const group = byClass.get(id) ?? [];
    group.push(slot);
    byClass.set(id, group);
  }
  const choices: number[][] = [];
  for (const pattern of policy.patterns) {
    if (!pattern.every(t => (byClass.get(t.classId)?.length ?? 0) >= t.required)) continue;
    const selected = pattern.flatMap(t => (byClass.get(t.classId) ?? []).slice(0, t.required));
    choices.push(selected.sort((a, b) => a - b));
  }
  return choices;
}

/** Prefer fewer witnesses, breaking ties by original pattern order and then ascending slot. */
export function selectMultisigWitnessSlots(policy: MultisigClassPolicy, available: readonly number[], requireMultisig = false): number[] | null {
  validateClassPolicy(policy);
  const present = new Set(available);
  const slots = [...policy.classIds.keys()].filter(slot => present.has(slot));
  const choices = eligibleSets(policy, slots, requireMultisig);
  return choices.sort((a, b) => a.length - b.length)[0] ?? null;
}

/** A conservative fee proof covering the largest eligible witness bytes and verification count. */
export function multisigFeeProofSlots(policy: MultisigClassPolicy, algorithms: readonly (1 | 2)[], requireMultisig = false): number[] {
  validateClassPolicy(policy);
  if (!Array.isArray(algorithms) || algorithms.length !== policy.classIds.length || !Array.from(algorithms).every(v => v === 2)) {
    throw new Error('Supply FN-DSA-1024 (algorithm 2) per member');
  }
  // Witness + enclosing repeated field: both length prefixes are two bytes; slot zero is omitted on wire.
  const size = (slot: number) => {
    const algorithm = algorithms[slot];
    if (algorithm === undefined) throw new Error('Missing algorithm');
    return pqcSignatureSize(algorithm) + 6 + (slot === 0 ? 0 : 2);
  };
  const largestFirst = Array.from(algorithms.keys()).sort((a, b) => size(b) - size(a) || a - b);
  const choices = eligibleSets(policy, largestFirst, requireMultisig);
  const bytes = (slots: number[]) => slots.reduce((total, slot) => total + size(slot), 0);
  const count = Math.max(...choices.map(s => s.length));
  const selected = choices.sort((a, b) => bytes(b) - bytes(a) || b.length - a.length)[0];
  if (!selected) throw new Error('No eligible fee proof');
  // A smaller-byte pattern can need more signatures. Cover its verification charge as well.
  for (const slot of largestFirst.reverse()) {
    if (selected.length === count) break;
    if (!selected.includes(slot)) selected.push(slot);
  }
  return selected.sort((a, b) => a - b);
}
