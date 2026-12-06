import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { StatementCache } from './statement-cache';

test('at capacity the least recently used statement is evicted while a recently hit one is retained', () => {
  const cache = new StatementCache(new DatabaseSync(':memory:'), 2);
  const hot = cache.get('SELECT 1');
  const cold = cache.get('SELECT 2');
  expect(cache.get('SELECT 1')).toBe(hot); // hit promotes SELECT 1; SELECT 2 is now the oldest
  cache.get('SELECT 3'); // evicts SELECT 2
  expect(cache.get('SELECT 1')).toBe(hot);
  expect(cache.get('SELECT 2')).not.toBe(cold);
});
