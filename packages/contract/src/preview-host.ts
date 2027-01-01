// The readable host labels of previews: `preview-<slug>.<domain>`, one DNS label under the domain.

import { isId } from './ids';

/** A preview's host is `preview-<slug or project ID>` under the domain. */
export const PREVIEW_HOST_PREFIX = 'preview-';
/** The whole label must be a DNS label (at most 63 characters), or the preview is served only at its path. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const isDnsLabel = (label: string): boolean => DNS_LABEL.test(label);

/** A host label is at most 63 characters, the prefix included. */
const LABEL_MAX = 63;
const SESSION_LENGTH = 8;
const WORKSPACE_SUFFIX = 1 + SESSION_LENGTH;
const SUFFIX_LENGTH = '-xxxx'.length;

/** The DNS-safe form of a project's name (lowercase `[a-z0-9-]`, collapsed and trimmed), short enough to take a `-<id4>` suffix under the prefix; empty when the name has none. */
function slugOf(name: string, reserved: number): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, LABEL_MAX - PREVIEW_HOST_PREFIX.length - SUFFIX_LENGTH - reserved)
    .replace(/^-+|-+$/g, '');
}

interface Labelled {
  readonly id: string;
  readonly name: string;
}

/**
 * Each project's slug label, by project ID. A slug that two projects share, or that is another project's ID, is
 * suffixed with the first four letters/digits of the ID, so a label never names two projects; a project whose name has no
 * slug, or whose suffixed slug still collides, has no label here and is reached by its ID.
 */
export function previewLabelsOf(projects: readonly Labelled[]): Map<string, string> {
  return labelsOf(projects, 0);
}

function labelsOf(projects: readonly Labelled[], reserved: number): Map<string, string> {
  const bases = new Map(projects.map((project) => [project.id, slugOf(project.name, reserved)]));
  const uses = new Map<string, number>();
  for (const base of bases.values()) uses.set(base, (uses.get(base) ?? 0) + 1);
  const ids = new Set(projects.map((project) => project.id.toLowerCase()));
  const candidates = new Map<string, string>();
  for (const [id, base] of bases) {
    if (base === '') continue;
    const clash = (uses.get(base) ?? 0) > 1 || (ids.has(base) && base !== id.toLowerCase());
    const tag = id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4);
    if (!clash) candidates.set(id, base);
    else if (tag !== '') candidates.set(id, `${base}-${tag}`);
  }
  const taken = new Map<string, number>();
  for (const label of candidates.values()) taken.set(label, (taken.get(label) ?? 0) + 1);
  return new Map([...candidates].filter(([id, label]) => taken.get(label) === 1 && !(ids.has(label) && label !== id.toLowerCase())));
}

/** The `https` address of a project's preview under `domain`, given every project's name; null when its label is no DNS label. */
export function previewHostUrl(projects: readonly Labelled[], projectId: string, domain: string): string | null {
  return hostUrl(previewLabelsOf(projects).get(projectId) ?? projectId, domain);
}

function hostUrl(slug: string, domain: string): string | null {
  const label = PREVIEW_HOST_PREFIX + slug;
  return isDnsLabel(label) ? `https://${label}.${domain.toLowerCase()}/` : null;
}

/** Keep existing project keys and use the full session ID for workspace state. */
export function previewSlotKey(projectId: string, sessionId?: string): string {
  return sessionId === undefined ? projectId : `${projectId}:${sessionId}`;
}

function projectForSlug(slug: string, projects: readonly Labelled[], labels: Map<string, string>): string | undefined {
  return projects.find(({ id }) => id === slug || labels.get(id) === slug)?.id;
}

/** Reserve the session suffix before resolving project name collisions. Existing main hosts take precedence. */
export function workspacePreviewHostUrl(projects: readonly Labelled[], projectId: string, sessionId: string, domain: string): string | null {
  if (!isId('session', sessionId)) return null;
  const slug = labelsOf(projects, WORKSPACE_SUFFIX).get(projectId) ?? projectId;
  const workspace = `${slug}-${sessionId.slice(0, SESSION_LENGTH)}`;
  if (projectForSlug(workspace, projects, previewLabelsOf(projects)) !== undefined) return null;
  return hostUrl(workspace, domain);
}

/** Resolve one label. A short session must be matched to a unique running workspace in that project. */
export function parsePreviewHostLabel(label: string, projects: readonly Labelled[]): { projectId: string; shortSession?: string } | null {
  if (!label.startsWith(PREVIEW_HOST_PREFIX) || !isDnsLabel(label)) return null;
  const slug = label.slice(PREVIEW_HOST_PREFIX.length);
  const main = projectForSlug(slug, projects, previewLabelsOf(projects));
  if (main !== undefined) return { projectId: main };
  const split = slug.lastIndexOf('-');
  const shortSession = slug.slice(split + 1);
  if (split <= 0 || shortSession.length !== SESSION_LENGTH || !/^[0-9a-f]+$/.test(shortSession)) return null;
  const projectId = projectForSlug(slug.slice(0, split), projects, labelsOf(projects, WORKSPACE_SUFFIX));
  return projectId === undefined ? null : { projectId, shortSession };
}
