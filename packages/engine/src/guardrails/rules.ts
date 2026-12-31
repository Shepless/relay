import type { SubsystemOwner } from '@relay-v3/contract';
import { isReservedPath, isTestOrFixturePath, ownsPath } from './paths';

export type Rules = Map<string, SubsystemOwner[]>;

function addRule(rules: Rules, pattern: string, owner: SubsystemOwner) {
  const group = rules.get(pattern);
  if (!group) rules.set(pattern, [owner]);
  // One owner can forbid the same pattern in overlapping pure roots.
  else if (group.at(-1) !== owner) group.push(owner);
}

/** Allow lookup to skip unrelated blobs before constructing pattern maps. */
export function* outsideOwners(path: string, owners: readonly SubsystemOwner[]) {
  if (isReservedPath(path) || isTestOrFixturePath(path)) return;
  for (const owner of owners) {
    if (owner.protectedPatterns.length && !ownsPath(owner, path)) yield owner;
  }
}

export function rulesFor(path: string, owners: readonly SubsystemOwner[]) {
  const outside: Rules = new Map();
  const pure: Rules = new Map();
  for (const owner of outsideOwners(path, owners)) {
    for (const pattern of owner.protectedPatterns) addRule(outside, pattern, owner);
  }
  if (!isReservedPath(path)) {
    for (const owner of owners) {
      for (const root of owner.pureRoots) {
        if (!path.startsWith(root.path)) continue;
        for (const pattern of root.forbiddenPatterns) addRule(pure, pattern, owner);
      }
    }
  }
  return { outside, pure };
}
