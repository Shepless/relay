#!/usr/bin/env node
/**
 * Golden parity check (roadmap M0/01).
 *
 * Run from the repository root:   node relay-v3/scripts/parity-check.mjs
 *
 * It re-reads live v2's source for everything v2 can do (owner actions, agent tools, HTTP routes, screens) and
 * checks `relay-v3/parity-matrix.json` against it. It exits 1, listing the ids, when an item is missing from the
 * matrix, is in the matrix twice, is in the matrix but no longer in v2, has a bad or missing field, is active with
 * no v3 target, or is retired outside the agreed groups, or when a window request or preload message is not
 * classified in v2's owner-actions file. It exits 0 otherwise. Plain Node, no dependencies;
 * it only reads.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MATRIX = join(ROOT, 'relay-v3', 'parity-matrix.json');

const KINDS = ['screen', 'ownerAction', 'tool', 'httpRoute'];
const SURFACES = ['rpc', 'http', 'tool', 'screen', 'window'];
const RETIRED_GROUPS = ['vscode-stub', 'electron', 'global-engine', 'v3-redesign'];
const RPC_NAMESPACES = ['global', 'roadmap', 'pipeline', 'chat', 'git', 'preview', 'release', 'knowledge', 'efficiency', 'health'];

const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const sourceFiles = (dir, pattern) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => pattern.test(name) && !name.endsWith('.test.ts'))
    .sort()
    .map((name) => `${dir}/${name}`);

/** The keys of a top-level table: `  'name': {` at two spaces' indent. */
const tableKeys = (text) => [...text.matchAll(/^ {2}'([^']+)': \{/gm)].map((match) => match[1]);

/** Owner actions: the keys of the three tables in the v2 owner-actions file. */
function ownerActions() {
  const file = 'src/runtime/orchestration/ownerActions.ts';
  return tableKeys(read(file)).map((key) => ({ id: `ownerAction:${key}`, v2Source: file }));
}

/**
 * Every request the window can send (`hostRequests` and `runtimeRequests` in src/shared/contracts) and every message
 * of the app's own preload, as owner-action ids: each must be a key of the owner-actions file, so none is left out.
 */
function contractRequests() {
  const items = [];
  for (const dir of ['src/shared/contracts/hostRequests', 'src/shared/contracts/requests']) {
    for (const file of sourceFiles(dir, /\.ts$/)) {
      for (const key of tableKeys(read(file))) items.push({ id: `ownerAction:${key}`, file });
    }
  }
  const preload = 'src/app/main/remotePreload.ts';
  for (const match of read(preload).matchAll(/ipcRenderer\.(?:send|invoke)\('([^']+)'/g)) items.push({ id: `ownerAction:${match[1]}`, file: preload });
  return items;
}

/** Agent tools: every `name: '...'` in the v2 tool definition files. */
function tools() {
  const items = [];
  for (const file of sourceFiles('src/runtime/orchestration', /Tools\.ts$/)) {
    for (const match of read(file).matchAll(/^\s+name: '([a-z_]+)',$/gm)) items.push({ id: `tool:${match[1]}`, v2Source: file });
  }
  return items;
}

/**
 * A path regex in the source as a route: `/^\/api\/uploads\/([^/]+)\/chunk$/` as `/api/uploads/:id/chunk`, and an
 * optional rest of the path (`(\/.*)?`) as `/*`.
 */
const routeOfRegex = (source) =>
  source
    .replace(/\\\//g, '/')
    .replace(/\(\/\.\*\)\?$/, '/*')
    .replace(/\([^)]*\)/g, ':id');

/**
 * HTTP routes, from the v2 server folder: exact paths (`url.pathname === '/x'`, not a test kept in a variable), prefix routes at the head of an `if`
 * (`if (url.pathname.startsWith('/x/'))` or `if (url.pathname === '/x' || url.pathname.startsWith('/x/'))`, as `/x/*`),
 * path regexes run on the path or the raw URL (the preview proxy's) not under a prefix route, the WebSocket path the
 * upgrade accepts, and the SPA shell (`isSpaRoute`) as one route.
 */
function httpRoutes() {
  const found = new Map();
  const add = (path, file) => {
    if (!found.has(path)) found.set(path, file);
  };
  const regexes = [];
  for (const file of sourceFiles('src/server', /\.ts$/)) {
    const text = read(file);
    for (const match of text.matchAll(/(?<!= )url\.pathname === '(\/[^']*)'/g)) add(match[1], file);
    for (const match of text.matchAll(/if \((?:url\.pathname === '\/[^']*' \|\| )?url\.pathname\.startsWith\('(\/[^']*\/)'\)\)/g)) add(`${match[1]}*`, file);
    for (const match of text.matchAll(/url\.pathname !== '(\/[^']*)'/g)) add(match[1], file);
    for (const match of text.matchAll(/= \/\^((?:\\\/[^$]*))\$\/\.exec\((?:url\.pathname|rawUrl)\)/g)) regexes.push({ path: routeOfRegex(match[1]), file });
    if (/export function isSpaRoute\(/.test(text)) add('<spa-shell>', file);
  }
  const prefixes = [...found.keys()].filter((path) => path.endsWith('/*')).map((path) => path.slice(0, -1));
  for (const { path, file } of regexes) {
    if (!prefixes.some((prefix) => path.startsWith(prefix))) add(path, file);
  }
  return [...found].map(([path, file]) => ({ id: `httpRoute:${path}`, v2Source: file }));
}

/**
 * Screens, from the web app's routes: every top-level route kind but `root` (it lands on another screen) and
 * `project`, which is one screen per project section.
 */
function screens() {
  const routesFile = 'webview/app/shell/routes.ts';
  const projectFile = 'webview/app/shell/routeProject.ts';
  const items = [];
  const kinds = new Set([...read(routesFile).matchAll(/kind: '(\w+)'/g)].map((match) => match[1]));
  for (const kind of kinds) {
    if (kind !== 'root' && kind !== 'project') items.push({ id: `screen:${kind}`, v2Source: routesFile });
  }
  const sections = new Set([...read(projectFile).matchAll(/section: '(\w+)'/g)].map((match) => match[1]));
  for (const section of sections) items.push({ id: `screen:project.${section}`, v2Source: projectFile });
  return items;
}

function inventory() {
  return [...screens(), ...ownerActions(), ...tools(), ...httpRoutes()];
}

/** `namespace.procedure[.more]`: a known namespace and at least one non-empty segment after it, none empty. */
function isRpcTarget(target) {
  const [namespace, ...rest] = target.split('.');
  return RPC_NAMESPACES.includes(namespace) && rest.length > 0 && rest.every((segment) => segment.trim() !== '');
}

/** What is wrong with one matrix entry, as short phrases (none when it is sound). */
function entryFaults(entry) {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return ['entry is not an object'];
  const faults = [];
  if (typeof entry.id !== 'string' || !entry.id) faults.push('no id');
  if (!KINDS.includes(entry.kind)) faults.push(`kind must be one of ${KINDS.join(', ')}`);
  else if (typeof entry.id === 'string' && !entry.id.startsWith(`${entry.kind}:`)) faults.push(`id must start with "${entry.kind}:"`);
  if (typeof entry.v2Source !== 'string' || !entry.v2Source) faults.push('no v2Source');
  if (entry.verified !== false && entry.verified !== true) faults.push('verified must be a boolean');
  if (entry.status === 'active') {
    const v3 = entry.v3;
    if (!v3 || !SURFACES.includes(v3.surface) || typeof v3.target !== 'string' || !v3.target.trim()) faults.push('unmapped: active needs v3 { surface, target }');
    else if (v3.surface === 'rpc' && !isRpcTarget(v3.target)) faults.push(`rpc target must be <${RPC_NAMESPACES.join('|')}>.<procedure>`);
    if ('retiredGroup' in entry || 'reason' in entry) faults.push('active entry carries retiredGroup or reason');
  } else if (entry.status === 'retired') {
    if (!RETIRED_GROUPS.includes(entry.retiredGroup)) faults.push(`retired outside ${RETIRED_GROUPS.join(', ')}`);
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) faults.push('retired with no reason');
    if ('v3' in entry) faults.push('retired entry carries v3');
  } else {
    faults.push('status must be active or retired');
  }
  return faults;
}

function check() {
  let matrix;
  try {
    matrix = JSON.parse(readFileSync(MATRIX, 'utf8'));
  } catch (error) {
    return { problems: [`${relative(ROOT, MATRIX)} does not parse: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const entries = Array.isArray(matrix?.entries) ? matrix.entries : null;
  if (!entries) return { problems: ['parity-matrix.json has no "entries" array'] };

  const problems = [];
  const byId = new Map();
  for (const entry of entries) {
    const id = typeof entry?.id === 'string' && entry.id ? entry.id : null;
    for (const fault of entryFaults(entry)) problems.push(`${id ?? '(no id)'}: ${fault}`);
    if (id === null) continue;
    if (byId.has(id)) problems.push(`${id}: duplicated`);
    byId.set(id, entry);
  }
  const source = inventory();
  const sourceIds = new Set();
  for (const item of source) {
    if (sourceIds.has(item.id)) problems.push(`${item.id}: found twice in the v2 source`);
    sourceIds.add(item.id);
    const entry = byId.get(item.id);
    if (!entry) problems.push(`${item.id}: missing from the matrix (${item.v2Source})`);
    else if (entry.v2Source !== item.v2Source) problems.push(`${item.id}: v2Source is ${entry.v2Source}, the source has it in ${item.v2Source}`);
  }
  for (const request of contractRequests()) {
    if (!sourceIds.has(request.id)) problems.push(`${request.id}: a request in ${request.file} that ownerActions.ts does not classify`);
  }
  for (const id of byId.keys()) {
    if (!sourceIds.has(id)) problems.push(`${id}: in the matrix but not found in the v2 source`);
  }
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, source.filter((item) => item.id.startsWith(`${kind}:`)).length]));
  return { problems, counts, retired: entries.filter((entry) => entry?.status === 'retired').length };
}

const { problems, counts, retired } = check();
if (problems.length > 0) {
  console.error(`parity-check: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`parity-check: ok. screens ${counts.screen}, owner actions ${counts.ownerAction}, tools ${counts.tool}, HTTP routes ${counts.httpRoute}; ${retired} retired`);
