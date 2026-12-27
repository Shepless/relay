#!/usr/bin/env node
// `npm run prices:refresh [-- <url or file>]`: rewrites the bundled price list from LiteLLM's price map.
// Only the price table and checked date change; aliases and comments in the target stay as written.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const TARGET = fileURLToPath(new URL('../packages/contract/src/model-prices.ts', import.meta.url));
const FETCH_TIMEOUT_MS = 30_000;

/** Every model Relay prices, in listed order: Relay's id to the LiteLLM entry that carries its rates. */
const TRACKED = {
  'claude-fable-5-2': 'claude-fable-5-2',
  'claude-fable-5-1': 'claude-fable-5-1',
  'claude-fable-5': 'claude-fable-5',
  'claude-opus-5-6': 'claude-opus-5-6',
  'claude-opus-5-5': 'claude-opus-5-5',
  'claude-opus-5': 'claude-opus-5',
  'claude-sonnet-5-6': 'claude-sonnet-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
  // LiteLLM has no bare family entry for these two; the newest listed member shares the family's rates.
  'claude-sonnet-4': 'claude-sonnet-4-6',
  'claude-haiku-5-5': 'claude-haiku-5-5',
  'claude-haiku-4': 'claude-haiku-4-5',
  'gemini-4-carbon': 'gemini/gemini-4-carbon',
  'gemini-4-argon': 'gemini/gemini-4-argon',
  'gemini-4-neon': 'gemini/gemini-4-neon',
  'gemini-4-hydrogen': 'gemini/gemini-4-hydrogen',
  'gemini-helium': 'gemini/gemini-helium',
  // No LiteLLM entry has this id; it has always been listed at Helium's rates.
  'gemini-3-flash': 'gemini/gemini-helium',
  'gemini-flash-lite': 'gemini/gemini-flash-lite-latest',
  'gemini-pro': 'gemini/gemini-pro-latest',
  'gpt-6.3-astra': 'gpt-6.3-astra',
  'gpt-6.2-astra': 'gpt-6.2-astra',
  'gpt-6.2-sol': 'gpt-6.2-sol',
  'gpt-6.1-terra': 'gpt-6.1-terra',
  'gpt-6-luna': 'gpt-6-luna',
  'gpt-5-nano': 'gpt-5-nano',
  'gpt-5-mini': 'gpt-5-mini',
  'gpt-5-pro': 'gpt-5-pro',
  'gpt-5.2-codex': 'gpt-5.2-codex',
  'gpt-5-codex': 'gpt-5-codex',
  'o4-mini': 'o4-mini',
  'o3-pro': 'o3-pro',
  o3: 'o3',
};

const DATE_LINE = /(export const PRICES_CHECKED_AT = ')\d{4}-\d{2}-\d{2}(';)/;
const TABLE = /(export const MODEL_PRICES\b[^\n]*= \{\n)([\s\S]*?\n)(\};)/;
const ROW = /^ {2}'([^']+)': r\(([^)]*)\),$/gm;

/** USD per token to USD per million, without float noise such as 0.19999999999999998. */
const perMillion = (value) => (Number.isFinite(value) && value >= 0 ? Number((value * 1_000_000).toPrecision(12)) : undefined);

/** `[input, output, cacheRead, cacheWrite]`, or null when the entry lacks a rate Relay cannot do without. */
function ratesOf(id, entry) {
  const input = perMillion(entry?.input_cost_per_token);
  const output = perMillion(entry?.output_cost_per_token);
  // Relay's Claude sessions write one-hour caches, so the cheaper five-minute rate is never a stand-in.
  const write = id.startsWith('claude-')
    ? perMillion(entry?.cache_creation_input_token_cost_above_1hr)
    : perMillion(entry?.cache_creation_input_token_cost) ?? input;
  if (!input || !output || write === undefined) return null;
  // No published cache rate means no discount or surcharge: those tokens cost the input rate.
  return [input, output, perMillion(entry.cache_read_input_token_cost) ?? input, write];
}

function priceRows(prices) {
  const rows = Object.entries(TRACKED).map(([id, key]) => ({ id, key, rates: ratesOf(id, prices[key]) }));
  const missing = rows.filter((row) => !row.rates).map((row) => `${row.id} (${row.key})`);
  if (missing.length > 0) throw new Error(`No usable price for: ${missing.join(', ')}. Nothing was written.`);
  return rows;
}

async function readSource(source) {
  if (!/^https?:\/\//.test(source)) return JSON.parse(await readFile(source, 'utf8'));
  const response = await fetch(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Price download failed: HTTP ${response.status}`);
  return response.json();
}

/** Rewrites `target` and returns one line per rate that moved. Throws, leaving the file alone, on any gap. */
export async function refreshPrices({ source = SOURCE_URL, target = TARGET, date = new Date().toISOString().slice(0, 10) } = {}) {
  const rows = priceRows(await readSource(source));
  const current = await readFile(target, 'utf8');
  const table = TABLE.exec(current);
  if (!table || !DATE_LINE.test(current)) throw new Error(`${target} no longer has the expected price table and date.`);
  const before = new Map([...table[2].matchAll(ROW)].map(([, id, rates]) => [id, rates]));
  // A hand-added row would otherwise vanish on rewrite.
  const untracked = [...before.keys()].filter((id) => !Object.hasOwn(TRACKED, id));
  if (untracked.length > 0) throw new Error(`Add these models to scripts/refresh-prices.mjs first: ${untracked.join(', ')}`);

  const body = rows.map(({ id, rates }) => `  '${id}': r(${rates.join(', ')}),\n`).join('');
  const next = current
    .replace(DATE_LINE, `$1${date}$2`)
    .replace(TABLE, (_all, open, _old, close) => `${open}${body}${close}`);
  await writeFile(`${target}.tmp`, next);
  await rename(`${target}.tmp`, target);

  return rows
    .filter(({ id, rates }) => before.get(id) !== rates.join(', '))
    .map(({ id, rates }) => `${id}: ${before.get(id) ?? 'new'} -> ${rates.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const changed = await refreshPrices({ source: process.argv[2] });
    console.log(changed.length > 0 ? `Rates changed (input, output, cache read, cache write):\n${changed.join('\n')}` : 'No rates changed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
