/** Drawer (overlay) state carried in the query string. Moved out of routes.ts. */

export const SLICE_DRAWER_TABS = ['overview', 'steps', 'evidence', 'changes', 'git', 'knowledge', 'usage'] as const;
export type SliceDrawerTab = (typeof SLICE_DRAWER_TABS)[number];

export type FileDrawerTab = 'file' | 'history';

export type DrawerRoute =
  | { kind: 'slice'; specPath: string; tab: SliceDrawerTab }
  | { kind: 'milestone'; id: string }
  | { kind: 'need'; key: string }
  | { kind: 'commit'; hash: string }
  | { kind: 'file'; path: string; line?: number; tab: FileDrawerTab }
  | { kind: 'earlier' }
  | { kind: 'remove'; projectId?: string }
  | { kind: 'add' };

export const DRAWER_QUERY_KEYS = ['slice', 'tab', 'milestone', 'need', 'q', 'commit', 'file', 'line', 'earlier', 'remove', 'add'] as const;

export function isSliceDrawerTab(value: string | undefined | null): value is SliceDrawerTab {
  return !!value && (SLICE_DRAWER_TABS as readonly string[]).includes(value);
}

export function toSearchParams(search: string | URLSearchParams | undefined): URLSearchParams {
  if (search instanceof URLSearchParams) {
    return new URLSearchParams(search);
  }
  if (!search) {
    return new URLSearchParams();
  }
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
}

export function isTruthyParam(value: string | null): value is string {
  return Boolean(value && value !== '0' && value !== 'false');
}

/** Extracts the active drawer/overlay state from query parameters (`slice`, `tab`, `milestone`, `need`/`q`, `commit`, `file`, `line`, `earlier`, `remove`, `add`). */
export function drawerFromSearch(search: string | URLSearchParams): DrawerRoute | undefined {
  const params = toSearchParams(search);
  const slice = params.get('slice');
  if (slice) {
    const rawTab = params.get('tab');
    const tab: SliceDrawerTab = isSliceDrawerTab(rawTab) ? rawTab : 'overview';
    return { kind: 'slice', specPath: slice, tab };
  }
  const milestone = params.get('milestone');
  if (milestone) {
    return { kind: 'milestone', id: milestone };
  }
  const need = params.get('need') ?? params.get('q');
  if (need) {
    return { kind: 'need', key: need };
  }
  const commit = params.get('commit');
  if (commit) {
    return { kind: 'commit', hash: commit };
  }
  const file = params.get('file');
  if (file) {
    const rawLine = params.get('line');
    const parsedLine = rawLine ? Number(rawLine) : NaN;
    const line = Number.isInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined;
    const rawTab = params.get('tab');
    const tab: FileDrawerTab = rawTab === 'history' ? 'history' : 'file';
    return {
      kind: 'file',
      path: file,
      ...(line !== undefined ? { line } : {}),
      tab,
    };
  }
  if (isTruthyParam(params.get('earlier'))) {
    return { kind: 'earlier' };
  }
  const remove = params.get('remove');
  if (isTruthyParam(remove)) {
    return remove === '1' || remove === 'true' ? { kind: 'remove' } : { kind: 'remove', projectId: remove };
  }
  if (isTruthyParam(params.get('add'))) {
    return { kind: 'add' };
  }
  return undefined;
}

/** Returns a cloned `URLSearchParams` with drawer params updated (or cleared when `drawer` is nullish). */
export function searchParamsForDrawer(
  drawer: DrawerRoute | undefined | null,
  existing?: string | URLSearchParams,
): URLSearchParams {
  const params = toSearchParams(existing);
  for (const key of DRAWER_QUERY_KEYS) {
    params.delete(key);
  }
  if (!drawer) {
    return params;
  }
  switch (drawer.kind) {
    case 'slice':
      params.set('slice', drawer.specPath);
      if (drawer.tab && drawer.tab !== 'overview') {
        params.set('tab', drawer.tab);
      }
      break;
    case 'milestone':
      params.set('milestone', drawer.id);
      break;
    case 'need':
      params.set('need', drawer.key);
      break;
    case 'commit':
      params.set('commit', drawer.hash);
      break;
    case 'file':
      params.set('file', drawer.path);
      if (drawer.line !== undefined && Number.isInteger(drawer.line) && drawer.line > 0) {
        params.set('line', String(drawer.line));
      }
      if (drawer.tab === 'history') {
        params.set('tab', 'history');
      }
      break;
    case 'earlier':
      params.set('earlier', '1');
      break;
    case 'remove':
      params.set('remove', drawer.projectId || '1');
      break;
    case 'add':
      params.set('add', '1');
      break;
  }
  return params;
}

/** Formats a query string (`?key=value` or `''`) with the given drawer params applied. */
export function withDrawerSearch(existing: string | URLSearchParams | undefined, drawer: DrawerRoute | undefined | null): string {
  const text = searchParamsForDrawer(drawer, existing).toString();
  return text ? `?${text}` : '';
}

/** Formats a query string (`?key=value` or `''`) with all drawer params stripped. */
export function withoutDrawerSearch(existing: string | URLSearchParams | undefined): string {
  return withDrawerSearch(existing, null);
}

export function sameDrawerTarget(a: DrawerRoute, b: DrawerRoute): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'slice':
      return b.kind === 'slice' && a.specPath === b.specPath;
    case 'milestone':
      return b.kind === 'milestone' && a.id === b.id;
    case 'need':
      return b.kind === 'need' && a.key === b.key;
    case 'commit':
      return b.kind === 'commit' && a.hash === b.hash;
    case 'file':
      return b.kind === 'file' && a.path === b.path && a.line === b.line;
    case 'earlier':
      return b.kind === 'earlier';
    case 'remove':
      return b.kind === 'remove' && a.projectId === b.projectId;
    case 'add':
      return b.kind === 'add';
  }
}
