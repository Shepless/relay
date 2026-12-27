// The readable host labels of previews: `preview-<slug>.<domain>`, one DNS label under the domain.

/** A preview's host is `preview-<slug or project ID>` under the domain. */
export const PREVIEW_HOST_PREFIX = 'preview-';
/** The whole label must be a DNS label (at most 63 characters), or the preview is served only at its path. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const isDnsLabel = (label: string): boolean => DNS_LABEL.test(label);

/** A host label is at most 63 characters, the prefix included. */
const LABEL_MAX = 63;
const SUFFIX_LENGTH = '-xxxx'.length;

/** The DNS-safe form of a project's name (lowercase `[a-z0-9-]`, collapsed and trimmed), short enough to take a `-<id4>` suffix under the prefix; empty when the name has none. */
function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, LABEL_MAX - PREVIEW_HOST_PREFIX.length - SUFFIX_LENGTH)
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
  const bases = new Map(projects.map((project) => [project.id, slugOf(project.name)]));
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
  const label = PREVIEW_HOST_PREFIX + (previewLabelsOf(projects).get(projectId) ?? projectId);
  return isDnsLabel(label) ? `https://${label}.${domain.toLowerCase()}/` : null;
}
