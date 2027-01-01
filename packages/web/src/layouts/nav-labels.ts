import { formatSemver, parseSemver } from '@relay-v3/contract';
import type { IconName } from '../components/relay/Icon';
import type { ProjectScreen, SettingsSection } from './nav';

/** The one icon of each project screen and Settings section. */
export const NAV_ICON: Readonly<Record<ProjectScreen | SettingsSection, IconName>> = {
  lead: 'message-square', prototypes: 'git-branch', work: 'square-kanban', releases: 'rocket', preview: 'app-window', triggers: 'zap', documents: 'file-text', architecture: 'code', efficiency: 'gauge', settings: 'sliders-horizontal',
  general: 'settings', subscriptions: 'key-round', workers: 'bot', workflows: 'workflow', server: 'wrench',
};

/** `3.20.0` as `v3.20.0`; a version that is not semver is shown as it is. */
export const shownVersion = (version: string): string => {
  const semver = parseSemver(version);
  return semver === null ? version : formatSemver(semver);
};
