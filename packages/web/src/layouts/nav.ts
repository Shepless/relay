import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { BookOpen, Bot, Gauge, KeyRound, MessagesSquare, MonitorPlay, Plug, Rocket, Settings, SlidersHorizontal, SquareKanban, Workflow, Zap, type LucideIcon } from 'lucide-react';
import { useMemo, useSyncExternalStore } from 'react';

interface NavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
}

/** The chosen project's workspace, in the sidebar's order. */
export const PROJECT_NAV = [
  { id: 'lead', label: 'Lead', icon: MessagesSquare },
  { id: 'work', label: 'Work', icon: SquareKanban },
  { id: 'releases', label: 'Releases', icon: Rocket },
  { id: 'preview', label: 'Preview', icon: MonitorPlay },
  { id: 'knowledge', label: 'Knowledge', icon: BookOpen },
  { id: 'triggers', label: 'Triggers', icon: Zap },
  { id: 'efficiency', label: 'Efficiency', icon: Gauge },
  { id: 'project-settings', label: 'Project settings', icon: Settings },
] as const satisfies readonly NavItem[];

/** Host-wide pages, kept quiet at the sidebar's foot. */
export const SYSTEM_NAV = [
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'workflows', label: 'Workflows', icon: Workflow },
  { id: 'subscriptions', label: 'Subscriptions', icon: KeyRound },
  { id: 'integrations', label: 'Integrations', icon: Plug },
  { id: 'system-settings', label: 'System settings', icon: SlidersHorizontal },
] as const satisfies readonly NavItem[];

/** `home` is the Theme & Component preview until the screens arrive. */
export type RouteId = 'home' | (typeof PROJECT_NAV)[number]['id'] | (typeof SYSTEM_NAV)[number]['id'];

const ROUTES = new Map<string, RouteId>([...PROJECT_NAV, ...SYSTEM_NAV].map((item) => [item.id, item.id]));

export const hrefOf = (route: RouteId): string => (route === 'home' ? '#/' : `#/${route}`);

/** A location hash split at its `?`: the page it names and the parameters it carries. */
const partsOf = (hash: string): { readonly path: string; readonly query: string } => {
  const shown = hash.replace(/^#\/?/, '');
  const at = shown.indexOf('?');
  return at === -1 ? { path: shown, query: '' } : { path: shown.slice(0, at), query: shown.slice(at + 1) };
};

/** The route a location hash names (`#/work`, `#/work?tab=roadmap`); anything unknown is home. The legacy `#/work?tab=releases` names Releases. */
const routeOf = (hash: string): RouteId => {
  const { path, query } = partsOf(hash);
  return path === 'work' && new URLSearchParams(query).get('tab') === 'releases' ? 'releases' : (ROUTES.get(path) ?? 'home');
};

/** The roadmap items a link opens the Work screen on. */
export interface WorkTarget {
  readonly sliceIds: readonly SliceId[];
  readonly milestoneIds: readonly MilestoneId[];
}

/**
 * The Work screen's Roadmap opened on exactly `target`: its first milestone selected, its slices (`hl`) and milestones
 * (`hlm`) highlighted.
 */
export function workHref({ sliceIds, milestoneIds }: WorkTarget): string {
  const params = new URLSearchParams({ tab: 'roadmap' });
  if (milestoneIds[0] !== undefined) params.set('milestone', milestoneIds[0]);
  if (sliceIds.length > 0) params.set('hl', sliceIds.join(','));
  if (milestoneIds.length > 0) params.set('hlm', milestoneIds.join(','));
  return `${hrefOf('work')}?${params.toString()}`;
}

const onHashChange = (listener: () => void): (() => void) => {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
};

/** The page the location hash names, following back and forward. */
export function useRoute(): RouteId {
  return useSyncExternalStore(onHashChange, () => routeOf(window.location.hash), () => 'home');
}

/** The parameters the location hash carries after its `?`, following back and forward. */
export function useHashParams(): URLSearchParams {
  const query = useSyncExternalStore(onHashChange, () => partsOf(window.location.hash).query, () => '');
  return useMemo(() => new URLSearchParams(query), [query]);
}
