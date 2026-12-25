import type { RpcOutput } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { parseBlueprintResponse, type RepoInventory } from './blueprint';
import { parseQualityReviewResponse } from './quality-review';
import { boundViewSize, extractJsonObject, parseReviewResponse, sanitizePlainEnglish } from './review';

const inventory: RepoInventory = { files: new Set(), dirs: new Set(), manifests: [], entrypoints: [], docs: [], patternFiles: [] };
const reply = { findings: [{ why: 'a } brace and a \\" quote' }], approaches: [] };
const json = JSON.stringify(reply);

test('a reply restarted mid-stream is recovered from after its cut-off attempt', () => {
  // The Codex restart: the first attempt stops inside a string and the whole object follows at once.
  const cut = '{"findings":[{"kind":"fragile","why":"ok"},{"why":"Breaks eas';
  expect(extractJsonObject(cut + json)).toEqual(reply);
  expect(extractJsonObject('{"findings":[{"why":"' + json)).toEqual(reply);
});

test('braces in prose are ignored and fenced blocks are read last to first', () => {
  expect(extractJsonObject(`Using {braces} and {"a":1} loosely:\n${json}\nDone {ok}.`)).toEqual(reply);
  expect(extractJsonObject(`\`\`\`ts\nconst a = {};\n\`\`\`\n\`\`\`json\n{"draft":true}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``)).toEqual(reply);
  expect(extractJsonObject(`\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n{"other":1}\n\`\`\``, (found) => 'findings' in found)).toEqual(reply);
  expect(extractJsonObject('{"findings":[')).toBeNull();
});

test('each parser picks its own reply over inner objects and unrelated blocks', () => {
  const unrelated = `\n\`\`\`json\n${JSON.stringify({ example: 'x'.repeat(200) })}\n\`\`\``;
  expect(parseQualityReviewResponse(`{"findings":[],"approaches":[]}${unrelated}`, inventory)).toEqual({ findings: [], approaches: [] });
  const map = { systemSummary: 'Shows pages.', roles: [] };
  expect(parseBlueprintResponse(JSON.stringify(map) + unrelated, new Set(), new Set(), inventory)).toMatchObject({ systemSummary: 'Shows pages.' });
  expect(parseReviewResponse(JSON.stringify(map) + unrelated, new Set(), new Set())).toMatchObject({ systemSummary: 'Shows pages.' });
  // An empty object in quoted code is not an empty reply.
  const quoted = `\`\`\`json\n${JSON.stringify(map)}\n\`\`\`\n\`\`\`ts\nconst a = {};\n\`\`\``;
  expect(parseBlueprintResponse(quoted, new Set(), new Set(), inventory)).toMatchObject({ systemSummary: 'Shows pages.' });
  expect(parseReviewResponse(quoted, new Set(), new Set())).toMatchObject({ systemSummary: 'Shows pages.' });
  // A cut-off reply holds only inner objects, none of which is the reply.
  expect(parseQualityReviewResponse('{"findings":[{"why":"a"}],"approaches":[', inventory)).toBeNull();
});

test.each([
  'Set RELAY_INSTALL_DIR in src/user_profile.ts',
  '__init__.py loads the C# bridge',
  'Edit src/coupling/AST.ts, not cohesion_score or monolithic.config.js',
])('sanitizing keeps identifiers, even ones that look like jargon: %s', (text) => {
  expect(sanitizePlainEnglish(text, 220, 2)).toBe(text);
});
