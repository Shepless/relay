/** Project-section route types and path decoding. Moved out of routes.ts. */

export const PROJECT_SETTINGS_TABS = ['general', 'approvals', 'tests', 'logs'] as const;
export type ProjectSettingsTab = (typeof PROJECT_SETTINGS_TABS)[number];

export type PreviewRoute =
  | { page: 'overview' }
  | { page: 'how' }
  | { page: 'backups' }
  | { page: 'log' }
  | { page: 'service'; name: string };

export type KnowledgeRoute =
  | { view: 'index' }
  | { view: 'suggestions' }
  | { view: 'topic'; name: string }
  | { view: 'topicEdit'; name: string };

export type RoadmapItem = { kind: 'investigation' | 'decision'; n: number };

export type ProjectRoute =
  | { kind: 'project'; projectId: string; section: 'lead' }
  | { kind: 'project'; projectId: string; section: 'needs' }
  | { kind: 'project'; projectId: string; section: 'preview'; preview: PreviewRoute }
  | { kind: 'project'; projectId: string; section: 'roadmap'; milestone?: string; item?: RoadmapItem }
  | { kind: 'project'; projectId: string; section: 'board' }
  | { kind: 'project'; projectId: string; section: 'knowledge'; knowledge: KnowledgeRoute }
  | { kind: 'project'; projectId: string; section: 'git'; sha?: string }
  | { kind: 'project'; projectId: string; section: 'chat'; sessionId: string }
  | { kind: 'project'; projectId: string; section: 'job'; runId: string }
  | { kind: 'project'; projectId: string; section: 'settings'; tab: ProjectSettingsTab }
  | { kind: 'project'; projectId: string; section: 'terminal' };

export function isProjectSettingsTab(value: string | undefined | null): value is ProjectSettingsTab {
  return !!value && (PROJECT_SETTINGS_TABS as readonly string[]).includes(value);
}

export function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function isValidSegment(segment: string | null | undefined): segment is string {
  return !!segment && segment !== '.' && segment !== '..';
}

export function decodePreview(rest: string[]): PreviewRoute {
  if (rest.length === 0) {
    return { page: 'overview' };
  }
  if (rest.length === 1) {
    const one = safeDecode(rest[0]);
    if (one === 'how' || one === 'backups' || one === 'log') {
      return { page: one };
    }
    return { page: 'overview' };
  }
  if (rest.length === 2 && safeDecode(rest[0]) === 'services') {
    const name = safeDecode(rest[1]);
    if (isValidSegment(name)) {
      return { page: 'service', name };
    }
  }
  return { page: 'overview' };
}

export function decodeKnowledge(rest: string[]): KnowledgeRoute {
  if (rest.length === 0) {
    return { view: 'index' };
  }
  if (rest.length === 1) {
    const first = safeDecode(rest[0]);
    if (first === 'suggestions') {
      return { view: 'suggestions' };
    }
    if (isValidSegment(first)) {
      return { view: 'topic', name: first };
    }
    return { view: 'index' };
  }
  if (rest.length === 2 && safeDecode(rest[1]) === 'edit') {
    const topic = safeDecode(rest[0]);
    if (isValidSegment(topic)) {
      return { view: 'topicEdit', name: topic };
    }
  }
  return { view: 'index' };
}

function decodeRoadmap(projectId: string, sub: string[]): ProjectRoute {
  const base = { kind: 'project', projectId, section: 'roadmap' } as const;
  const milestone = sub.length > 0 ? safeDecode(sub[0]) : null;
  if (!isValidSegment(milestone)) {
    return base;
  }
  const m = /^([id])(\d+)$/.exec(sub[1] === undefined ? '' : (safeDecode(sub[1]) ?? ''));
  if (!m) {
    return { ...base, milestone };
  }
  return { ...base, milestone, item: { kind: m[1] === 'i' ? 'investigation' : 'decision', n: Number(m[2]) } };
}

export function decodeProject(projectId: string, rest: string[]): ProjectRoute {
  if (rest.length === 0) {
    return { kind: 'project', projectId, section: 'lead' };
  }
  const section = safeDecode(rest[0]);
  const sub = rest.slice(1);
  switch (section) {
    case 'needs':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'needs' }
        : { kind: 'project', projectId, section: 'lead' };
    case 'preview':
      return { kind: 'project', projectId, section: 'preview', preview: decodePreview(sub) };
    case 'roadmap':
      return decodeRoadmap(projectId, sub);
    case 'board':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'board' }
        : { kind: 'project', projectId, section: 'lead' };
    case 'knowledge':
      return { kind: 'project', projectId, section: 'knowledge', knowledge: decodeKnowledge(sub) };
    case 'git': {
      if (sub.length === 0) {
        return { kind: 'project', projectId, section: 'git' };
      }
      if (sub.length === 1) {
        const sha = safeDecode(sub[0]);
        if (isValidSegment(sha)) {
          return { kind: 'project', projectId, section: 'git', sha };
        }
      }
      return { kind: 'project', projectId, section: 'git' };
    }
    case 'chats': {
      if (sub.length === 1) {
        const sessionId = safeDecode(sub[0]);
        if (isValidSegment(sessionId)) {
          return { kind: 'project', projectId, section: 'chat', sessionId };
        }
      }
      return { kind: 'project', projectId, section: 'lead' };
    }
    case 'jobs': {
      if (sub.length === 1) {
        const runId = safeDecode(sub[0]);
        if (isValidSegment(runId)) {
          return { kind: 'project', projectId, section: 'job', runId };
        }
      }
      return { kind: 'project', projectId, section: 'lead' };
    }
    case 'settings': {
      const rawTab = sub.length === 1 ? safeDecode(sub[0]) : undefined;
      const tab: ProjectSettingsTab = isProjectSettingsTab(rawTab) ? rawTab : 'general';
      return { kind: 'project', projectId, section: 'settings', tab };
    }
    case 'terminal':
      return sub.length === 0
        ? { kind: 'project', projectId, section: 'terminal' }
        : { kind: 'project', projectId, section: 'lead' };
    default:
      return { kind: 'project', projectId, section: 'lead' };
  }
}

