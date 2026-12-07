import { Activity, BookOpen, Bot, Gauge, KeyRound, MessagesSquare, MonitorPlay, Settings, SlidersHorizontal, SquareKanban, Workflow, type LucideIcon } from 'lucide-react';
import { useSyncExternalStore } from 'react';

interface NavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
}

/** The chosen project's workspace, in the sidebar's order. */
export const PROJECT_NAV = [
  { id: 'lead', label: 'Lead', icon: MessagesSquare },
  { id: 'work', label: 'Work', icon: SquareKanban },
  { id: 'preview', label: 'Preview', icon: MonitorPlay },
  { id: 'knowledge', label: 'Knowledge', icon: BookOpen },
  { id: 'efficiency', label: 'Efficiency', icon: Gauge },
  { id: 'project-settings', label: 'Project settings', icon: Settings },
] as const satisfies readonly NavItem[];

/** Host-wide pages, kept quiet at the sidebar's foot. */
export const SYSTEM_NAV = [
  { id: 'workflows', label: 'Workflows', icon: Workflow },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'subscriptions', label: 'Subscriptions', icon: KeyRound },
  { id: 'health', label: 'Health', icon: Activity },
  { id: 'system-settings', label: 'System settings', icon: SlidersHorizontal },
] as const satisfies readonly NavItem[];

/** `home` is the Theme & Component preview until the screens arrive. */
export type RouteId = 'home' | (typeof PROJECT_NAV)[number]['id'] | (typeof SYSTEM_NAV)[number]['id'];

const ROUTES = new Map<string, RouteId>([...PROJECT_NAV, ...SYSTEM_NAV].map((item) => [item.id, item.id]));

export const hrefOf = (route: RouteId): string => (route === 'home' ? '#/' : `#/${route}`);

/** The route a location hash names (`#/work`); anything unknown is home. */
const routeOf = (hash: string): RouteId => ROUTES.get(hash.replace(/^#\/?/, '')) ?? 'home';

const onHashChange = (listener: () => void): (() => void) => {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
};

/** The page the location hash names, following back and forward. */
export function useRoute(): RouteId {
  return useSyncExternalStore(onHashChange, () => routeOf(window.location.hash), () => 'home');
}
