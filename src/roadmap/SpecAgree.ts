import { withoutHeader } from '../shared/planData';
import { planFiles } from './PlanFiles';
import { outsideRelayReason, specBodyHash } from './Roadmap';
import { recordPath } from '../runtime/records';

/**
 * Recording that a slice's spec is agreed: its front matter gets `agreed-hash`, the fingerprint of
 * its body as it stands. A spec edited afterwards no longer matches, and so reads as changed since
 * it was agreed. Ticking acceptance items off does not change the fingerprint.
 */
const FRONT = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** A spec's text with its `agreed-hash` set to its body's fingerprint. Everything else is kept as it is. */
export function stampAgreed(text: string): string {
  const match = FRONT.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  const lines = (match?.[1] ?? '').split(/\r?\n/).filter((line) => line.trim() && !/^agreed-hash\s*:/i.test(line));
  return `---\n${[...lines, `agreed-hash: ${specBodyHash(body)}`].join('\n')}\n---\n${body}`;
}

/**
 * Marks the spec at `specPath` (inside the project's `.relay/`) as agreed. With `asRead`, only when
 * the file still says what was read: a spec changed since reviewers saw it is not stamped. Returns
 * what went wrong, or undefined.
 */
export function agreeSpec(root: string, specPath: string, asRead?: string): string | undefined {
  const file = recordPath(root, specPath);
  const outside = outsideRelayReason(root, file);
  if (outside) {
    return `${specPath} ${outside}`;
  }
  // (the project's plan pages: its files, or Relay's store when its plan was moved there)
  const files = planFiles(root);
  let text: string;
  try {
    text = files.read(file);
  } catch {
    return `${specPath} is not there.`;
  }
  // (what a reviewer read of a page Relay wrote starts with Relay's own first line, which is no part of the plan)
  if (asRead !== undefined && text !== asRead && text !== withoutHeader(asRead)) {
    return `${specPath} was changed after it was reviewed, so it was not marked as agreed.`;
  }
  const stamped = stampAgreed(text);
  if (stamped !== text) {
    files.write(file, stamped);
  }
  return undefined;
}
