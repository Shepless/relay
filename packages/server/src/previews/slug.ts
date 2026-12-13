// The readable host labels of previews: `preview-<slug>.<domain>`, one DNS label under the domain.

/** A host label is at most 63 characters, `preview-` included. */
const LABEL_MAX = 63;
const SUFFIX_LENGTH = '-xxxx'.length;

/** The DNS-safe form of a project's name (lowercase `[a-z0-9-]`, collapsed and trimmed), short enough to take a `-<id4>` suffix under `prefix`; empty when the name has none. */
export function slugOf(name: string, prefix: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, LABEL_MAX - prefix.length - SUFFIX_LENGTH)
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
export function labelsOf(projects: readonly Labelled[], prefix: string): Map<string, string> {
  const bases = new Map(projects.map((project) => [project.id, slugOf(project.name, prefix)]));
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
