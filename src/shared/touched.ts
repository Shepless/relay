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
  | { kind: 'settings' };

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
  | { to: 'settings' };

/** How many links one row shows before "+N". */
export const LINKS_SHOWN = 3;

const keyOf = (link: ReplyLink): string => `${link.to}:${'specPath' in link ? link.specPath : 'id' in link ? link.id : 'milestone' in link ? link.milestone : 'name' in link ? link.name : ''}`;

/**
 * The links under one reply, in order, from what its Relay calls touched: one slice acted on is that slice and the
 * Board; several are the Board; a milestone planned or changed is that milestone; items opened are those items; a
 * release, a topic, the product's Run page, its data, Settings; the Roadmap only when the whole roadmap was read and nothing single was.
 * Each once. `exists` leaves out what is no longer there. Nothing touched: no links.
 */
export function linksOf(touched: readonly Touch[], exists: (link: ReplyLink) => boolean = () => true): ReplyLink[] {
  const out: ReplyLink[] = [];
  const add = (link: ReplyLink) => (exists(link) && !out.some((one) => keyOf(one) === keyOf(link)) ? out.push(link) : undefined);
  const acted = [...new Set(touched.flatMap((touch) => (touch.kind === 'slice' ? [touch.specPath] : [])))];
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
      add({ to: 'slice', specPath: touch.specPath });
    } else if (touch.kind === 'item' && touch.milestone) {
      add({ to: 'milestone', id: touch.milestone });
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
    }
  }
  if (!out.length && touched.some((touch) => touch.kind === 'roadmap')) {
    add({ to: 'roadmap' });
  }
  return out;
}

/** The notice an agent's turn keeps what its Relay calls touched in (one for each turn, added to as calls go through). */
export const TOUCHED_NOTICE = 'touched';
