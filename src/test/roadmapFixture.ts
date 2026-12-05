import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import type { RunReceipt } from '../roadmap/Receipts';

export const tmp = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-roadmap-'));
export const write = (root: string, rel: string, text: string) => {
  const p = nodePath.join(root, rel);
  fs.mkdirSync(nodePath.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

export const specText = (extra = '', body = 'Body text.') => `---
title: Journal
milestone: v2-live
slice: 01
issue: 12
lanes: [src/trace/**, src/chat/**]
${extra}---

# Journal

${body}

## Acceptance

- [ ] Events are written.
- [x] Nothing has text.

## Notes

- [ ] not an acceptance item
`;

export function receipt(over: Partial<RunReceipt>): RunReceipt {
  return { title: 'r', date: '2026-11-18', spec: '.relay/milestones/v2-live/01-journal.md', run: 'run1', verdict: 'unreviewed', rounds: 1, files: [], stalePacks: [], ...over };
}
