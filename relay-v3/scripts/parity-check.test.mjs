// node --test relay-v3/scripts/: the parity gate takes an active entry as verified only where v3 really serves it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entryFaults, v3Inventory } from './parity-check.mjs';

const served = v3Inventory();
const active = (v3, rest = { verified: true }) => ({ id: 'tool:x', kind: 'tool', v2Source: 'src/x.ts', status: 'active', ...rest, v3 });
const screen = (source, anchor) => ({ ...active({ surface: 'screen', target: 'work.board', source, anchor }), id: 'screen:x', kind: 'screen' });

test('an entry is refused unless v3 has what it claims, an unverified one says why it is deferred, and a retired tool is gone', () => {
  assert.deepEqual(entryFaults(active({ surface: 'tool', target: 'slice_build' }), served), []);
  assert.deepEqual(entryFaults(screen('components/WorkBoard.tsx', 'function WorkBoard('), served), []);
  assert.deepEqual(entryFaults(active({ surface: 'tool', target: 'x' }, { verified: false, deferred: 'Not in v3 yet.' }), served), []);

  assert.deepEqual(entryFaults(active({ surface: 'tool', target: 'no_such_tool' }), served), ['verified, but v3 has no tool no_such_tool']);
  assert.deepEqual(entryFaults(active({ surface: 'rpc', target: 'pipeline.noSuchProcedure' }), served), ['verified, but v3 has no rpc pipeline.noSuchProcedure']);
  assert.deepEqual(entryFaults(screen('components/WorkBoard.tsx', 'function NoSuchBoard('), served),
    ['v3 source components/WorkBoard.tsx does not hold "function NoSuchBoard("']);
  assert.deepEqual(entryFaults(screen('screens/Gone.tsx', 'Gone'), served), ['v3 source relay-v3/packages/web/src/screens/Gone.tsx does not exist']);
  assert.deepEqual(entryFaults(active({ surface: 'tool', target: 'x' }, { verified: false }), served), ['unverified: verify it in v3 or say why it is deferred']);
  const retired = { id: 'tool:slice_build', kind: 'tool', v2Source: 'src/x.ts', status: 'retired', verified: false, retiredGroup: 'v3-redesign', reason: 'Merged.' };
  assert.deepEqual(entryFaults(retired, served), ['retired, but still a v3 tool']);
});

test('a procedure, route or tool the contract declares counts as served only where the runtime wires a real handler', () => {
  const runtime = v3Inventory({
    server: "  '/api/health': health,\n  'preview.status': (id) => status(id),\n  'preview.backup': () => Promise.reject(new Error('Backing up is not served yet')),",
    engine: "  'chat.list': async () => list(),\n    slice_build: (args) => build(args),",
  });
  const verified = (surface, target) => entryFaults(active({ surface, target }), runtime);

  assert.deepEqual(verified('rpc', 'chat.list'), []);
  assert.deepEqual(verified('rpc', 'preview.status'), []);
  assert.deepEqual(verified('http', '/api/health'), []);
  assert.deepEqual(verified('tool', 'slice_build'), []);
  assert.deepEqual(verified('rpc', 'git.view'), ['verified, but v3 has no rpc git.view']);
  assert.deepEqual(verified('rpc', 'preview.backup'), ['verified, but v3 has no rpc preview.backup']);
  assert.deepEqual(verified('http', '/terminal'), ['verified, but v3 has no http /terminal']);
  assert.deepEqual(verified('tool', 'slice_remove'), ['verified, but v3 has no tool slice_remove']);
});
