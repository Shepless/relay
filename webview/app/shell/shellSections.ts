import { isGlobalSettingsTab, isSliceDrawerTab, type PreviewRoute, type RelayRoute } from './routes';

export type Section = 'slices' | 'needs' | 'product' | 'roadmap' | 'board' | 'knowledge' | 'git' | 'projectSettings' | 'agents' | 'usage' | 'efficiency' | 'terminal' | 'settings';
/**
 * Top rail sections (scoped to the active project): Lead first (the conversation with the agent in charge and where
 * the project is), then App Preview, Roadmap, Board, Knowledge, Git, and Project Settings.
 */
export const PROJECT_SECTIONS: [Section, string][] = [
  ['slices', 'Lead'],
  ['product', 'App Preview'],
  ['roadmap', 'Roadmap'],
  ['board', 'Board'],
  ['knowledge', 'Knowledge'],
  ['git', 'Git'],
  ['projectSettings', 'Project Settings'],
];
/** Bottom rail sections (global across projects): Agents, Subscriptions, and Settings. */
export const GLOBAL_SECTIONS: [Section, string][] = [
  ['agents', 'Agents'],
  ['usage', 'Subscriptions'],
  ['efficiency', 'Efficiency'],
  ['settings', 'Settings'],
];
/** Every section on the rail in display order. */
export const SECTIONS: [Section, string][] = [...PROJECT_SECTIONS, ...GLOBAL_SECTIONS];
/** What the first section is called with every project shown together: Home across them. */
export const HOME_ACROSS = 'Home';
/** The sections with a list beside what is selected; the rest take the width. */
export const LISTED: Section[] = ['agents', 'usage', 'knowledge'];
/**
 * The sections that show the AI tools' models: opening one asks the engine to read them if its reading is old
 * (`useWantModels`). Not the Lead page, which watches Subscriptions and the team all the time for its counts.
 */
export const SHOWS_MODELS: Section[] = ['agents', 'usage'];
/** The sections drawn on the whole middle, what is opened on them sliding over their right. */
export const CANVASED: Section[] = ['slices', 'roadmap', 'board'];
/** The sections shown with every project together: Home across them, and the global sections. */
export const EVERY_PROJECT: Section[] = ['slices', 'agents', 'usage', 'settings'];


/** Below this (< 900px), Relay renders the Spatial Focus mobile layout (52px header, single scroll area, 64px 4-tab dock, bottom sheets). */
export const NARROW_PX = 900;
/** Below this, the context of what is in the middle (a slice's chat's link, an agent, a topic, a commit) goes under it and not beside it. */
export const SIDE_PX = 1180;


/** Resolves a legacy `open` boot string (e.g. `"product/how"`, `"slice/changes/a.md"`, `"chat/s1"`) into a `RelayRoute`. */
export function routeFromOpen(open: string | undefined, projectId: string | undefined, every?: boolean): RelayRoute {
  const clean = open?.trim();
  if (!clean) {
    if (every || !projectId) {
      return { kind: 'all' };
    }
    return { kind: 'project', projectId, section: 'lead' };
  }
  const parts = clean.split('/');
  const [head, page, ...rest] = parts;
  if (head === 'all') {
    return { kind: 'all' };
  }
  if (head === 'agents') {
    return { kind: 'agents', agents: { view: 'index' } };
  }
  if (head === 'usage' || head === 'subscriptions') {
    return { kind: 'subscriptions', subscriptions: { view: 'index' } };
  }
  if (head === 'efficiency') {
    return { kind: 'efficiency', tab: 'trends', scope: 'all' };
  }
  if (head === 'settings' && (page === 'notifications' || page === 'server' || page === 'health')) {
    return { kind: 'globalSettings', tab: page };
  }
  if (!projectId) {
    return head === 'settings' ? { kind: 'globalSettings', tab: isGlobalSettingsTab(page) ? page : 'general' } : { kind: 'all' };
  }
  if (head === 'product' || head === 'preview') {
    const preview: PreviewRoute =
      page === 'how' || page === 'backups' || page === 'log'
        ? { page }
        : (page === 'service' || page === 'services') && rest[0]
          ? { page: 'service', name: rest.join('/') }
          : { page: 'overview' };
    return { kind: 'project', projectId, section: 'preview', preview };
  }
  if ((head === 'roadmap' || head === 'board') && page) {
    return {
      kind: 'project',
      projectId,
      section: head,
      drawer: { kind: 'slice', specPath: parts.slice(1).join('/'), tab: 'overview' },
    };
  }
  if (head === 'chat' && page) {
    return { kind: 'project', projectId, section: 'chat', sessionId: page };
  }
  if (head === 'milestone' && page) {
    return { kind: 'project', projectId, section: 'roadmap', drawer: { kind: 'milestone', id: page } };
  }
  if (head === 'slice' && page && rest.length > 0) {
    const tab = isSliceDrawerTab(page) ? page : 'overview';
    return {
      kind: 'project',
      projectId,
      section: 'lead',
      drawer: { kind: 'slice', specPath: rest.join('/'), tab },
    };
  }
  if (head === 'needs') {
    return { kind: 'project', projectId, section: 'needs' };
  }
  if (head === 'roadmap') {
    return { kind: 'project', projectId, section: 'roadmap' };
  }
  if (head === 'board') {
    return { kind: 'project', projectId, section: 'board' };
  }
  if (head === 'knowledge') {
    return { kind: 'project', projectId, section: 'knowledge', knowledge: { view: 'index' } };
  }
  if (head === 'git') {
    return { kind: 'project', projectId, section: 'git' };
  }
  if (head === 'settings') {
    return { kind: 'project', projectId, section: 'settings', tab: 'general' };
  }
  if (head === 'terminal') {
    return { kind: 'project', projectId, section: 'terminal' };
  }
  return every ? { kind: 'all' } : { kind: 'project', projectId, section: 'lead' };
}

export function sectionOfRoute(route: RelayRoute): Section {
  switch (route.kind) {
    case 'root':
    case 'all':
      return 'slices';
    case 'agents':
      return 'agents';
    case 'subscriptions':
      return 'usage';
    case 'efficiency':
      return 'efficiency';
    case 'globalSettings':
      return 'settings';
    case 'project':
      switch (route.section) {
        case 'lead':
        case 'chat':
        case 'job':
          return 'slices';
        case 'needs':
          return 'needs';
        case 'preview':
          return 'product';
        case 'roadmap':
          return 'roadmap';
        case 'board':
          return 'board';
        case 'knowledge':
          return 'knowledge';
        case 'git':
          return 'git';
        case 'settings':
          return 'projectSettings';
        case 'terminal':
          return 'terminal';
      }
  }
}

export function routeForSection(section: Section, projectId: string | undefined, inAllMode: boolean): RelayRoute {
  switch (section) {
    case 'agents':
      return { kind: 'agents', agents: { view: 'index' } };
    case 'usage':
      return { kind: 'subscriptions', subscriptions: { view: 'index' } };
    case 'efficiency':
      return { kind: 'efficiency', tab: 'trends', scope: 'all' };
    case 'settings':
      return { kind: 'globalSettings', tab: 'general' };
    case 'slices':
      return inAllMode || !projectId ? { kind: 'all' } : { kind: 'project', projectId, section: 'lead' };
    case 'needs':
      return projectId ? { kind: 'project', projectId, section: 'needs' } : { kind: 'all' };
    case 'product':
      return projectId ? { kind: 'project', projectId, section: 'preview', preview: { page: 'overview' } } : { kind: 'all' };
    case 'roadmap':
      return projectId ? { kind: 'project', projectId, section: 'roadmap' } : { kind: 'all' };
    case 'board':
      return projectId ? { kind: 'project', projectId, section: 'board' } : { kind: 'all' };
    case 'knowledge':
      return projectId ? { kind: 'project', projectId, section: 'knowledge', knowledge: { view: 'index' } } : { kind: 'all' };
    case 'git':
      return projectId ? { kind: 'project', projectId, section: 'git' } : { kind: 'all' };
    case 'projectSettings':
      return projectId ? { kind: 'project', projectId, section: 'settings', tab: 'general' } : { kind: 'globalSettings', tab: 'general' };
    case 'terminal':
      return projectId ? { kind: 'project', projectId, section: 'terminal' } : { kind: 'all' };
  }
}
