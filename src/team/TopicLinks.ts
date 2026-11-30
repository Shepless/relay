import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { recordPath, recordsRoot } from '../runtime/records';
import type { TopicLink } from '../shared/contracts/knowledge';
import type { KnowledgeArea } from './Knowledge';
import { topicFileRows } from './TopicEdit';

/**
 * Where the links in one of a topic's files go (the owner, 2026-11-30: they did nothing), decided here, once:
 *
 * - a link to the web: opened in the browser (`web`);
 * - a link to another file of the same topic: that file, shown in its place (`topic`);
 * - a link to a file of the project, or of Relay's records for it: opened in Relay's viewer, to read (`file`);
 * - a link to a file that is not there: `missing`, shown as its words with a small mark, never a dead link;
 * - anything else (a place in the same page, a folder, a file outside the project): `none`, its words as they are.
 *
 * A relative link is read, in this order, and the first that is a file is where it goes:
 *
 * 1. from where the file really is;
 * 2. from where a topic's file is written in a project, `.relay/knowledge/<topic>/` (a project's records are kept
 *    outside it now, and "../../rules.md" still means Relay's rules for it);
 * 3. from the project's top folder ("docs/SPECIFICATION.md");
 * 4. from the project's top folder without the "../" it starts with: a file brought into a topic from somewhere else
 *    in the project keeps the links it was written with there (tiktok's role files say "../../AGENTS.md" and mean
 *    the project's own AGENTS.md).
 */
export function resolveTopicLinks(area: KnowledgeArea, rel: string, hrefs: readonly string[]): TopicLink[] {
  const rows = topicFileRows(area);
  const file = rows.find((row) => row.rel === rel);
  const project = area.scope === 'project' ? area.root : undefined;
  // (what a link may open: the project, its records, and the topic's own folder; never a file anywhere else on the computer)
  const allowed = [project, project ? recordsRoot(project) : undefined, area.dir].filter((root): root is string => !!root).map((root) => real(root));
  const inside = (target: string) => allowed.some((root) => target === root || target.startsWith(root + nodePath.sep));
  const isFile = (target: string) => {
    try {
      return fs.statSync(target).isFile();
    } catch {
      return false;
    }
  };
  return [...new Set(hrefs)].map((href): TopicLink => {
    const text = href.trim();
    if (/^(https?|mailto):/i.test(text)) {
      return { href, to: 'web' };
    }
    // (a place in the same page, or an address that is neither the web nor a file)
    if (!file || !text || text.startsWith('#') || (/^[a-z][\w+.-]*:/i.test(text) && !/^file:/i.test(text))) {
      return { href, to: 'none' };
    }
    const named = decode(text.replace(/^file:\/\//i, '').replace(/[?#].*$/, '').replace(/:\d+$/, ''));
    if (!named) {
      return { href, to: 'none' };
    }
    const posix = named.split(nodePath.sep).join('/');
    const fromProject = project ? nodePath.posix.join('.relay', 'knowledge', area.name, nodePath.posix.dirname(rel.split(nodePath.sep).join('/'))) : undefined;
    const candidates = nodePath.isAbsolute(named)
      ? [named]
      : [
          nodePath.resolve(nodePath.dirname(file.path), named),
          ...(project && fromProject !== undefined ? [inProject(project, nodePath.posix.normalize(nodePath.posix.join(fromProject, posix))), inProject(project, nodePath.posix.normalize(posix)), inProject(project, nodePath.posix.normalize(posix.replace(/^(\.\.?\/)+/, '')))] : []),
        ].filter((candidate): candidate is string => !!candidate);
    const found = candidates.map((candidate) => real(candidate)).find((candidate) => inside(candidate) && isFile(candidate));
    if (!found) {
      // (there, but a folder or outside the project: not something to open, and not missing either)
      return { href, to: candidates.some((candidate) => fs.existsSync(candidate)) ? 'none' : 'missing' };
    }
    const own = rows.find((row) => real(row.path) === found);
    return own ? { href, to: 'topic', rel: own.rel } : { href, to: 'file', path: found };
  });
}

/** Where a path named from the project's top folder really is; undefined when it climbs out of the project. */
function inProject(project: string, rel: string): string | undefined {
  return rel === '..' || rel.startsWith('../') || nodePath.posix.isAbsolute(rel) ? undefined : recordPath(project, rel);
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A path with its links followed, as far as it exists. */
function real(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return nodePath.resolve(target);
  }
}
