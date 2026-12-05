/** Document titles for routes. Moved out of routes.ts. */

import type { BaseRoute, GlobalSettingsTab, RelayRoute } from './routes';
import type { ProjectSettingsTab } from './routeProject';
import type { DrawerRoute } from './routeDrawers';

export function baseLabelForTitle(route: BaseRoute, projectName?: string): string[] {
  switch (route.kind) {
    case 'root':
      return [];
    case 'all':
      return ['All Projects'];
    case 'agents': {
      const sub = route.agents;
      switch (sub.view) {
        case 'index':
          return ['Agents'];
        case 'new':
          return ['New Agent', 'Agents'];
        case 'map':
          return sub.name ? [sub.name, 'Team Map', 'Agents'] : ['Team Map', 'Agents'];
        case 'agent':
          return [sub.name, 'Agents'];
        case 'edit':
          return [`Edit ${sub.name}`, 'Agents'];
      }
    }
    case 'subscriptions':
      return route.subscriptions.view === 'sub'
        ? [route.subscriptions.name, 'Subscriptions']
        : ['Subscriptions'];
    case 'efficiency':
      return route.tab === 'reports' ? ['Reports · Efficiency'] : ['Efficiency'];
    case 'globalSettings': {
      const labels: Record<GlobalSettingsTab, string> = {
        general: 'Settings',
        notifications: 'Notifications · Settings',
        server: 'Server · Settings',
        logs: 'Logs · Settings',
        health: 'Health · Settings',
      };
      return [labels[route.tab]];
    }
    case 'project': {
      const pLabel = projectName || route.projectId;
      switch (route.section) {
        case 'lead':
          return ['Lead', pLabel];
        case 'needs':
          return ['Needs You', pLabel];
        case 'preview': {
          const p = route.preview;
          switch (p.page) {
            case 'overview':
              return ['App Preview', pLabel];
            case 'how':
              return ['How It Runs', 'App Preview', pLabel];
            case 'backups':
              return ['Backups', 'App Preview', pLabel];
            case 'log':
              return ['Run Log', 'App Preview', pLabel];
            case 'service':
              return [p.name, 'App Preview', pLabel];
          }
        }
        case 'roadmap':
          return route.milestone ? [route.milestone, 'Roadmap', pLabel] : ['Roadmap', pLabel];
        case 'board':
          return ['Board', pLabel];
        case 'knowledge': {
          const k = route.knowledge;
          switch (k.view) {
            case 'index':
              return ['Knowledge', pLabel];
            case 'suggestions':
              return ['Suggestions', 'Knowledge', pLabel];
            case 'topic':
              return [k.name, 'Knowledge', pLabel];
            case 'topicEdit':
              return [`Edit ${k.name}`, 'Knowledge', pLabel];
          }
        }
        case 'git':
          return route.sha ? [route.sha.slice(0, 7), 'Git', pLabel] : ['Git', pLabel];
        case 'chat':
          return [route.sessionId === 'new' ? 'New Chat' : 'Chat', pLabel];
        case 'job':
          return ['Job', pLabel];
        case 'settings': {
          const labels: Record<ProjectSettingsTab, string> = {
            general: 'Project Settings',
            approvals: 'Approvals · Project Settings',
            tests: 'Tests · Project Settings',
            logs: 'Logs · Project Settings',
          };
          return [labels[route.tab], pLabel];
        }
        case 'terminal':
          return ['Terminal', pLabel];
      }
    }
  }
}

export function drawerLabelForTitle(drawer: DrawerRoute): string {
  switch (drawer.kind) {
    case 'slice':
      return drawer.specPath.split('/').pop() || 'Slice';
    case 'milestone':
      return `Milestone ${drawer.id}`;
    case 'need':
      return 'Needs You';
    case 'commit':
      return `Commit ${drawer.hash.slice(0, 7)}`;
    case 'file':
      return drawer.path.split(/[\\/]/).pop() || 'File';
    case 'earlier':
      return 'Earlier Chats';
    case 'remove':
      return 'Remove Project';
    case 'add':
      return 'Add Project';
  }
}

/** Computes a human-readable `document.title` for the given `RelayRoute`. */
export function titleForRoute(route: RelayRoute, opts?: { projectName?: string }): string {
  const parts = baseLabelForTitle(route, opts?.projectName);
  if (route.drawer) {
    parts.unshift(drawerLabelForTitle(route.drawer));
  }
  return parts.length > 0 ? `${parts.join(' · ')} · Relay` : 'Relay';
}
