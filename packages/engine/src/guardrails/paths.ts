import type { SubsystemOwner } from '@relay-v3/contract';

const reserved = /(?:^|\/)(?:\.relay(?:\/|$)|relay[.-])/i;
const testFolder = /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|__fixtures__|__snapshots__|testdata)\//i;
const testFile = /(?:\.(?:test|spec|fixture|mock)|_test)\.[^/]+$|(?:^|\/)test_[^/]+\.[^/]+$|\.snap$/i;

/** Relay never reads its own reserved names in user repos. */
export function isReservedPath(path: string) {
  return reserved.test(path);
}

export function isTestOrFixturePath(path: string) {
  return testFolder.test(path) || testFile.test(path);
}

export function ownsPath(owner: SubsystemOwner, path: string) {
  return owner.paths.some(root => root.endsWith('/') ? path.startsWith(root) : path === root);
}
