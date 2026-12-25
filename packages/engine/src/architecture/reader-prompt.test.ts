import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildRepoInventory } from './blueprint';
import { acceptReaderReply, buildReaderPrompt } from './reader-prompt';
import type { ArchitectureReviewData, ArchitectureSemanticFinding } from './review';

const CONTENTS: Readonly<Record<string, string>> = {
  'src/load.ts': 'export function load(path) {\n  const data = readFileSync(path);\n  return JSON.parse(data);\n}\n',
  'src/save.ts': 'export function save(path, value) {\n  if (!isWritable(path)) return false;\n  writeFileSync(path, value);\n  return true;\n}\n',
};
const OUTSIDE = 'other/out.ts';

let dir: string;
let outside: string;
const manifestOf = (path: string, content: string | Buffer = CONTENTS[path]!) => ({
  path, bytes: Buffer.byteLength(content), digest: createHash('sha256').update(content).digest('hex'),
});
const write = (root: string, path: string, content: string | Buffer): void => {
  mkdirSync(join(root, dirname(path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-reader-'));
  outside = mkdtempSync(join(tmpdir(), 'relay-reader-out-'));
  for (const [path, content] of Object.entries({ ...CONTENTS, [OUTSIDE]: 'export const out = 1;\n' })) write(dir, path, content);
  write(outside, 'secret.ts', 'const secret = 1;\n');
  symlinkSync(join(outside, 'secret.ts'), join(dir, 'src/link.ts'));
  write(dir, 'src/binary.ts', Buffer.from([0xff, 0xfe, 0x00]));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const inventory = () => buildRepoInventory(dir, [...Object.keys(CONTENTS), OUTSIDE].map((path) => ({ path, lines: 1 })) as never, []);
const request = async (priorReview?: ArchitectureReviewData) => {
  const built = await buildReaderPrompt({
    checkoutDir: dir, label: 'src', files: Object.keys(CONTENTS).map((path) => manifestOf(path)), candidates: [], priorReview: priorReview ?? null,
  });
  if (!built.ok) throw new Error(built.reason);
  return built;
};
const bug = (path: string, quote: string, severity = 'watch') => ({
  kind: 'fragile', severity, path, quote, quoteLine: 1, why: 'Fails.', costToOwner: 'Costs.', simplerAlternative: 'Simpler.',
});
const replyOf = (receipts: readonly string[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ receipts, bugs: [], structure: [], approaches: [], ...extra });
const accept = async (raw: string, built: Awaited<ReturnType<typeof request>>) =>
  acceptReaderReply(raw, built, { checkoutDir: dir, inventory: inventory() });

test('every file is sent whole inside the data frame, each followed by its own receipt', async () => {
  const built = await request();
  expect(built.receipts).toHaveLength(2);
  expect(new Set(built.receipts).size).toBe(2);
  const framed = built.prompt.slice(built.prompt.lastIndexOf('<<<DATA '));
  for (const [index, content] of Object.values(CONTENTS).entries()) {
    expect(framed).toContain(`${content}\n=== end of file\nreceipt: ${built.receipts[index]}`);
  }
});

test('a file that is unsafe, outside, unreadable as text or not as scanned stops the whole group', async () => {
  const bad = [
    manifestOf('../secret.ts', 'x'), manifestOf('src/a\nb.ts', 'x'), manifestOf('src/\uFFFD.ts', 'x'),
    manifestOf('src/link.ts', 'const secret = 1;\n'), manifestOf('src/binary.ts', Buffer.from([0xff, 0xfe, 0x00])),
    manifestOf('src/gone.ts', 'x'), manifestOf('src', 'x'), manifestOf('src/load.ts', 'changed'),
    { ...manifestOf('src/load.ts'), digest: '0'.repeat(64) },
  ];
  for (const file of bad) {
    const built = await buildReaderPrompt({ checkoutDir: dir, label: 'src', files: [manifestOf('src/save.ts'), file], candidates: [] });
    expect(built.ok, file.path).toBe(false);
  }
});

test('a reply without exactly every receipt, outside its group, oversized or malformed is refused', async () => {
  const built = await request();
  const [first, second] = built.receipts as [string, string];
  const refusedReplies = [
    replyOf([first]), replyOf([first, first]), replyOf([first, second, 'R9-unknown']), replyOf([first, 'R2-wrong']),
    replyOf(built.receipts, { bugs: [bug(OUTSIDE, 'export const out = 1;')] }),
    replyOf(built.receipts, { approaches: [{ title: 'Facade', status: 'good', files: [OUTSIDE] }] }),
    replyOf(built.receipts, { structure: undefined }),
    replyOf(built.receipts).slice(0, -1),
    `${replyOf(built.receipts)}${' '.repeat(64 * 1024)}`,
  ];
  for (const raw of refusedReplies) expect((await accept(raw, built)).ok, raw.slice(0, 200)).toBe(false);
});

test('only quoted claims survive, at most three bugs and two approaches, the serious one first', async () => {
  const built = await request();
  const approaches = ['one', 'two', 'three'].map((id) => ({ id, title: id, status: 'good', files: ['src/load.ts'] }));
  const accepted = await accept(replyOf(built.receipts, { approaches, bugs: [
    bug('src/load.ts', 'const invented = nothing();'),
    bug('src/load.ts', 'export function load(path) {'),
    bug('src/load.ts', 'const data = readFileSync(path);'),
    bug('src/load.ts', 'return JSON.parse(data);'),
    bug('src/save.ts', 'writeFileSync(path, value);', 'trouble'),
  ] }), built);
  if (!accepted.ok) throw new Error(accepted.reason);
  expect(accepted.reply.findings).toHaveLength(3);
  expect(accepted.reply.findings.map((f) => f.quote)).toContain('writeFileSync(path, value);');
  expect(accepted.reply.findings.map((f) => f.quote)).not.toContain('const invented = nothing();');
  expect(accepted.reply.approaches.map((a) => a.id)).toEqual(['one', 'two']);
});

const earlier = (key: string, path: string, quote: string): ArchitectureSemanticFinding => ({
  key, kind: 'fragile', label: 'Fragile', severity: 'watch', subject: path, path, why: 'Fails.', linkedFiles: [], quote, quoteLine: 2,
});

test('an earlier finding retires only when resolved and the checkout backs it', async () => {
  const review = { semanticFindings: [
    earlier('gone', 'src/load.ts', 'const data = readFileSyncUnsafe(path);'),
    earlier('fixed', 'src/save.ts', 'writeFileSync(path, value);'),
    earlier('claimed', 'src/load.ts', 'return JSON.parse(data);'),
    earlier('unsure', 'src/load.ts', 'const removed = alsoGone(path);'),
    earlier('elsewhere', OUTSIDE, 'export const out = 1;'),
  ] } as unknown as ArchitectureReviewData;
  const built = await request(review);
  expect(built.asked.map(({ key }) => key)).toEqual(['gone', 'fixed', 'claimed', 'unsure']);
  const priorVerdicts = [
    { id: 'gone', status: 'resolved' },
    { id: 'fixed', status: 'resolved', path: 'src/save.ts', quote: 'if (!isWritable(path)) return false;' },
    { id: 'claimed', status: 'resolved', path: 'src/load.ts', quote: 'return JSON.parse(data);' },
    { id: 'unsure', status: 'uncertain' },
  ];
  const accepted = await accept(replyOf(built.receipts, { priorVerdicts }), built);
  expect(accepted.ok && accepted.retired).toEqual(['gone', 'fixed']);
  for (const wrong of [undefined, priorVerdicts.slice(1), [...priorVerdicts, priorVerdicts[0]]]) {
    expect((await accept(replyOf(built.receipts, { priorVerdicts: wrong }), built)).ok).toBe(false);
  }
});
