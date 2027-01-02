// Turns a changed-file list into the smallest safe check selection: which packages' gates to run, which cross-package
// guards to keep, `docs` (nothing to run), or `full`. Pure: no I/O, so the rule table below is the whole behaviour. Anything this table does not
// positively recognise widens to full; a fast result must never be a green run that checked nothing.

const PACKAGES = ['contract', 'storage', 'engine', 'server', 'web'];
/** Packages a change in one package can break, following the one-way import order (engine and server meet over IPC only). */
const DEPENDENTS = {
  contract: PACKAGES,
  storage: ['storage', 'engine', 'server'],
  engine: ['engine'],
  server: ['server'],
  web: ['web'],
};
const MAX_CHANGES = 500;
export const MAX_LEAF_FILES = 20;

const TOKEN_GUARD = 'packages/web/tests/tokens.test.ts';
const PARITY_GUARD = 'packages/engine/tests/lead-parity.test.ts';

// A leaf is a plain web .ts/.tsx source or test: nothing depends on the web package, and `vitest related` follows
// static imports only. Styles and anything else stay on the package gate (the token guard reads them off disk).
export const LEAF_FILE = /^packages\/web\/(?:src\/[\w./-]+|tests\/[\w./-]+\.test)\.tsx?$/;
// A related run takes any plain .ts/.tsx under a package's src/, or a test under its tests/: Vitest resolves the workspace packages to source, so its import closure crosses them.
export const RELATED_FILE = /^packages\/(?:contract|storage|engine|server|web)\/(?:src\/[\w./-]+|tests\/[\w./-]+\.test)\.tsx?$/;
// Repository prose that no gate reads: an allowlist, so code, config and package files can never pass as docs.
export const DOC_FILE = /^(?:(?:README|CHANGELOG|THIRD_PARTY_NOTICES)\.md|LICENSE|docs\/(?:[^/]+\/)*[^/]+\.md)$/;
const CODE = /\.(?:ts|tsx|css)$/;
const TEST = /\.(?:test|spec)\.[^/]+$/;
// The only place and name Vitest discovers a test (vitest.config.ts).
const DISCOVERED = /^tests\/.*\.test\.ts$/;
// Wire protocol and shared schemas: every package parses these, so no closure is trusted.
const PROTOCOL = /^src\/(?:rpc\/|ipc\.ts$|schema\.ts$|streams\.ts$|views\.ts$|envelopes)/;
const MIGRATION = /^src\/migrations\//;
// Package entrypoints: everything re-exported from them is reachable, so no import closure is trusted.
const ENTRYPOINT = /^src\/(?:index|main)\.ts$/;
// Engine and server only meet over IPC, so engine edits at that seam also run the server.
const ENGINE_IPC = /^src\/(?:main\.ts$|index\.ts$|ipc)/;
// Lead tools, their registry, and the RPC side parity reaches: the project/settings/chat handlers, the handler map
// the session assembles, and the pipeline procedures (consumers no static import of the tools reveals).
const ACTIONS_TOOLS = {
  contract: /^src\/(?:actions|(?:tools|tool-schemas|registry)\.ts$)/,
  engine: /^src\/(?:tools\/|actions|views\/(?:[\w-]+-handlers|session|chat-reads)\.ts$|pipeline\/coordinator\.ts$)/,
};
// Shared test fixtures (`fixture.ts`, `*.fixture.ts`) and the storage test kit.
const FIXTURE = /(?:^|\/)[\w.-]*fixture\.ts$|(?:^|\/)testing\//;

const full = (reason) => ({ full: true, reason });

/** A repo-relative POSIX path with no traversal, absolute root, NUL or newline, else null. */
function cleanPath(path) {
  if (typeof path !== 'string' || path === '' || /[\0\r\n\\]/.test(path)) return null;
  if (path.startsWith('/') || path.split('/').some((part) => part === '..' || part === '')) return null;
  return path;
}

/** One change as `{ path, oldPath?, status }`; a bare string means a modified file. */
function normalise(change) {
  const entry = typeof change === 'string' ? { path: change, status: 'M' } : change;
  if (!entry || typeof entry !== 'object') return null;
  const path = cleanPath(entry.path);
  const oldPath = entry.oldPath === undefined ? undefined : cleanPath(entry.oldPath);
  if (path === null || oldPath === null) return null;
  return { path, oldPath, status: entry.status ?? 'M' };
}

/** `{ pkg, rel }` for a path inside packages/<pkg>/, else null. */
function inPackage(path) {
  const [root, pkg, ...rest] = path.split('/');
  if (root !== 'packages' || !PACKAGES.includes(pkg) || rest.length === 0) return null;
  return { pkg, rel: rest.join('/') };
}

/** Selection for one path that still exists, or a full-reason string. `deleted` paths need a trustworthy graph. */
function classify(path, deleted) {
  const where = inPackage(path);
  if (!where) return `${path} is outside the packages' source`;
  const { pkg, rel } = where;
  if (DISCOVERED.test(rel)) return { packages: [pkg], guards: [] }; // nothing imports a test file, deleted or not
  // A misplaced test widens to full so the fitness gate sees it. Helpers and fixtures under tests/ widen too.
  if (TEST.test(rel) || !CODE.test(rel) || !rel.startsWith('src/')) return `${path} is not package source or a test`;
  if (deleted) return `${path} was removed or renamed; dependents cannot be trusted`;
  if (PROTOCOL.test(rel)) return `${path} changes the wire protocol`;
  if (pkg === 'storage' && MIGRATION.test(rel)) return `${path} is a migration`;
  if (FIXTURE.test(rel)) return `${path} is a shared fixture`;
  const packages = [...DEPENDENTS[pkg]];
  if (pkg === 'engine' && ENGINE_IPC.test(rel)) packages.push('server');
  const guards = [];
  // The token guard scans every shipped web source (.ts, .tsx, .css) under src/, so any of them can break it.
  if (pkg === 'web') guards.push(TOKEN_GUARD);
  if (ACTIONS_TOOLS[pkg]?.test(rel)) guards.push(PARITY_GUARD);
  return { packages, guards };
}

/** Every path a change touches: both sides of a rename, flagged when the old side no longer exists. */
function touched({ path, oldPath, status }) {
  const gone = status === 'D' ? [path] : oldPath === undefined ? [] : [oldPath];
  const kept = status === 'D' ? [] : [path];
  return [...kept.map((p) => [p, false]), ...gone.map((p) => [p, true])];
}

/**
 * The changed files a related-tests run relates to, or null: a narrow, plain (not removed, renamed, protocol, migration,
 * fixture, entrypoint, IPC, stylesheet) .ts/.tsx edit that touches at least one backend package. Web-only edits are a leaf.
 */
function relatedOf(entries, packages) {
  if (entries.length > MAX_LEAF_FILES || !PACKAGES.some((p) => p !== 'web' && packages.has(p))) return null;
  const plain = entries.every(({ path, oldPath, status }) => {
    const where = inPackage(path);
    if (!where || oldPath !== undefined || status === 'D' || !RELATED_FILE.test(path)) return false;
    const { pkg, rel } = where;
    return DISCOVERED.test(rel) || !(PROTOCOL.test(rel) || MIGRATION.test(rel) || FIXTURE.test(rel) || ENTRYPOINT.test(rel) || ENGINE_IPC.test(rel));
  });
  return plain ? entries.map(({ path }) => path) : null;
}

/** The changed files a leaf run lints and relates tests to, or null when the change is not a narrow web-only edit. */
function leafOf(entries, packages) {
  if (packages.size !== 1 || !packages.has('web') || entries.length > MAX_LEAF_FILES) return null;
  const plain = entries.every(({ path, oldPath, status }) => oldPath === undefined && status !== 'D' && LEAF_FILE.test(path));
  return plain ? entries.map(({ path }) => path) : null;
}

/**
 * @param {ReadonlyArray<string | {path: string, oldPath?: string, status?: string}>} changes
 * @returns {{full: true, reason: string} | {full: false, packages: string[], guards: string[], leaf: string[] | null, related: string[] | null, docs?: string[]}}
 */
export function checkScope(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return full('no changed-file context');
  if (changes.length > MAX_CHANGES) return full('too many changed files to trust a selection');
  const packages = new Set();
  const guards = new Set();
  const entries = [];
  const docs = [];
  for (const change of changes) {
    const entry = normalise(change);
    if (!entry) return full('unreadable changed-file entry');
    // A removed or renamed doc is not skipped here: it is classified like any other path, which widens to full.
    if (entry.status !== 'D' && entry.oldPath === undefined && DOC_FILE.test(entry.path)) {
      docs.push(entry.path);
      continue;
    }
    entries.push(entry);
    for (const [path, deleted] of touched(entry)) {
      const picked = classify(path, deleted);
      if (typeof picked === 'string') return full(picked);
      picked.packages.forEach((p) => packages.add(p));
      picked.guards.forEach((g) => guards.add(g));
    }
  }
  if (entries.length === 0) return { full: false, packages: [], guards: [], leaf: null, related: null, docs };
  if (packages.size === 0 && guards.size === 0) return full('selection matched nothing');
  return { full: false, packages: PACKAGES.filter((p) => packages.has(p)), guards: [...guards].sort(), leaf: leafOf(entries, packages), related: relatedOf(entries, packages) };
}
