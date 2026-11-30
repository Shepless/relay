/**
 * What one of Relay's own tools touched, as an agent's call to it that went through said it (docs/how-relay-works.md,
 * "One rule for each fact"). Which tool touches what is one table, `TOUCHES` beside the tool definitions in
 * src/runtime/orchestration/tools.ts; what Relay links under a reply is made from these by `linksOf` below, and from
 * nothing an agent wrote.
 */
export type Touch =
  /** A slice started, stopped, queued or tried again. */
  | { kind: 'slice'; specPath: string }
  /** A slice or a milestone opened to be read (`roadmap_item`). */
  | { kind: 'item'; specPath?: string; milestone?: string }
  /** The whole roadmap read. */
  | { kind: 'roadmap' }
  /** A milestone planned or changed. */
  | { kind: 'milestone'; id: string }
  /** A milestone's release prepared. */
  | { kind: 'release'; milestone: string }
  /** A knowledge topic changed. */
  | { kind: 'topic'; name: string }
  /** The product started or stopped, or how it runs or is built changed. */
  | { kind: 'run' }
  /** The owner's data (the Run page's "Your data"): a restore put to them. */
  | { kind: 'data' }
  /** A setting of the project changed. */
  | { kind: 'settings' }
  /** One of the project's pages as a whole: an agent changed (Agents), a topic removed (Knowledge), git tidied (Git), an AI tool changed (Usage). */
  | { kind: 'page'; page: PageLink };

/** The pages a change can be linked to as a whole. */
export type PageLink = 'agents' | 'knowledge' | 'git' | 'usage';

/** One link under a reply: what it opens. The screen draws its name and how it stands now from the plan. */
export type ReplyLink =
  | { to: 'slice'; specPath: string }
  | { to: 'milestone'; id: string }
  | { to: 'board' }
  | { to: 'roadmap' }
  | { to: 'release'; milestone: string }
  | { to: 'topic'; name: string }
  | { to: 'run' }
  | { to: 'data' }
  | { to: 'settings' }
  | { to: PageLink };

/** How many links one row shows before "+N". */
export const LINKS_SHOWN = 3;

const keyOf = (link: ReplyLink): string => `${link.to}:${'specPath' in link ? link.specPath : 'id' in link ? link.id : 'milestone' in link ? link.milestone : 'name' in link ? link.name : ''}`;

/** A slice's plan path as one form, so a card's path and a touch's path compare (`./a.md`, `a\\b.md`). */
const samePath = (specPath: string): string => specPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * The links under one reply, in order, from what its Relay calls touched (the owner, 2026-11-30: never what the
 * reply already shows, docs/how-relay-works.md). One slice acted on is that slice, unless the reply shows its card
 * (`carded`), then the Board; several are the Board; a milestone planned, changed or tried again is that
 * milestone, and a milestone only opened to be read is none (a slice of it started or read is not the milestone
 * done anything to); slices opened to be read are those, but not one the reply shows a card for; a release, a topic,
 * the product's Run page, its data, Settings; the Roadmap only when the whole roadmap was read and nothing single was.
 * Each once. `exists` leaves out what is no longer there. Nothing touched: no links. The row shows `LINKS_SHOWN`,
 * then "+N".
 */
export function linksOf(touched: readonly Touch[], exists: (link: ReplyLink) => boolean = () => true, carded: readonly string[] = []): ReplyLink[] {
  const out: ReplyLink[] = [];
  const cards = new Set(carded.map(samePath));
  const add = (link: ReplyLink) => (exists(link) && !(link.to === 'slice' && cards.has(samePath(link.specPath))) && !out.some((one) => keyOf(one) === keyOf(link)) ? out.push(link) : undefined);
  const acted = [...new Set(touched.flatMap((touch) => (touch.kind === 'slice' ? [samePath(touch.specPath)] : [])))];
  if (acted.length === 1) {
    add({ to: 'slice', specPath: acted[0] });
  }
  if (acted.length) {
    add({ to: 'board' });
  }
  for (const touch of touched) {
    if (touch.kind === 'milestone') {
      add({ to: 'milestone', id: touch.id });
    }
  }
  for (const touch of touched) {
    if (touch.kind === 'item' && touch.specPath) {
      add({ to: 'slice', specPath: samePath(touch.specPath) });
    }
  }
  for (const touch of touched) {
    if (touch.kind === 'release') {
      add({ to: 'release', milestone: touch.milestone });
    } else if (touch.kind === 'topic') {
      add({ to: 'topic', name: touch.name });
    } else if (touch.kind === 'run') {
      add({ to: 'run' });
    } else if (touch.kind === 'data') {
      add({ to: 'data' });
    } else if (touch.kind === 'settings') {
      add({ to: 'settings' });
    } else if (touch.kind === 'page') {
      add({ to: touch.page });
    }
  }
  // (only read: the whole roadmap, or a milestone opened, is the Roadmap, when nothing single is linked)
  if (!out.length && !acted.length && touched.some((touch) => touch.kind === 'roadmap' || (touch.kind === 'item' && !touch.specPath && !!touch.milestone))) {
    add({ to: 'roadmap' });
  }
  return out;
}

/** The notice an agent's turn keeps what its Relay calls touched in (one for each turn, added to as calls go through). */
export const TOUCHED_NOTICE = 'touched';
