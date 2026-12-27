// The fixture holds the tracked entries copied byte for byte from LiteLLM's price map (captured 2026-12-27).
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { refreshPrices } from './refresh-prices.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const FIXTURE = at('./fixtures/litellm-prices.json');
const PRICES = at('../packages/contract/src/model-prices.ts');

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-prices-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'model-prices.ts');
  await copyFile(PRICES, target);
  return { dir, target };
}

const aliasesOf = (text) => text.slice(text.indexOf('MODEL_ALIASES'));

test('saved price bytes rewrite the table and date the same way every time, keeping the aliases', async (t) => {
  const { target } = await scratch(t);
  const run = () => refreshPrices({ source: FIXTURE, target, date: '2030-01-02' });
  await run();
  const first = await readFile(target, 'utf8');
  assert.deepEqual(await run(), []);
  assert.equal(await readFile(target, 'utf8'), first);
  assert.equal(aliasesOf(first), aliasesOf(await readFile(PRICES, 'utf8')));
  assert.ok(first.includes("PRICES_CHECKED_AT = '2030-01-02';"));
  // Claude takes the one-hour write rate (16, not the five-minute 10).
  assert.ok(first.includes("  'claude-fable-5-2': r(8, 40, 0.2, 16),\n"));
  // No published cache-write rate: writes cost the input rate.
  assert.ok(first.includes("  'gemini-4-argon': r(4, 20, 0.2, 4),\n"));
});

test('a missing model or one-hour write rate fails by name and leaves the file alone', async (t) => {
  const { dir, target } = await scratch(t);
  const prices = JSON.parse(await readFile(FIXTURE, 'utf8'));
  delete prices['gpt-6.3-astra'];
  delete prices['claude-opus-5-5'].cache_creation_input_token_cost_above_1hr;
  const source = join(dir, 'prices.json');
  await writeFile(source, JSON.stringify(prices));
  await assert.rejects(refreshPrices({ source, target }), /claude-opus-5-5.*gpt-6\.3-astra/);
  assert.equal(await readFile(target, 'utf8'), await readFile(PRICES, 'utf8'));
});
