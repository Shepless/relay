import * as assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { pickRoute, type RouteQuestion } from '../team/RoutePick';

/** Usage limits as the engine keeps them, and where they send an agent (docs/how-relay-works.md: the usage rows). */
suite('Usage limits and where an agent starts', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());

  test('a store from before the rule is cleaned when the engine starts: the owner\'s three Claude rows leave Coder on Opus on Claude Code, and Lead on Fable moves on (2026-11-30)', async () => {
    runtime = await world.start();
    await runtime.shutdown();
    // (the owner's tiktok store as the update finds it, before version 65: the refusal from 12:59, then a full reading at 21:03)
    const db = new DatabaseSync(world.storePath);
    db.exec('ALTER TABLE usage_limits DROP COLUMN read_at; DELETE FROM schema_migrations WHERE version > 64; PRAGMA user_version = 64;');
    const reset = 1_796_403_600_000;
    const add = db.prepare('INSERT INTO usage_limits (runner_kind, label, used_percent, resets_at, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    add.run('claude', 'Weekly limit (incl. extra usage)', 100, reset, 'rejected', 1_796_043_574_501);
    add.run('claude', 'Weekly Fable limit', 100, reset, null, 1_796_072_632_083);
    add.run('claude', 'Weekly limit', 81, reset, null, 1_796_072_632_083);
    db.close();
    world.time = 1_796_073_000_000;
    runtime = await world.start();
    const kept = new DatabaseSync(world.storePath, { readOnly: true });
    assert.deepEqual((kept.prepare('SELECT label FROM usage_limits ORDER BY label').all() as { label: string }[]).map((row) => row.label), ['Weekly Fable limit', 'Weekly limit']);
    kept.close();
    const rows = runtime.usage.list();
    const question = (agent: RouteQuestion['agent']): RouteQuestion => ({
      agent,
      runners: ['Claude Code', 'Antigravity'],
      switchAtPercent: 95,
      limitsOf: (runner) => rows.filter((row) => row.runnerKind === (runner === 'Claude Code' ? 'claude' : 'antigravity')).map((row) => ({ label: row.label, usedPercent: row.usedPercent, resetsAt: row.resetsAt ?? undefined, status: row.status ?? undefined })),
      modelsOf: () => ['fable', 'opus', 'gemini-4-neon'],
      now: world.time,
    });
    assert.equal(pickRoute(question({ name: 'Coder', agent: 'Claude Code', model: 'opus', effort: 'high', fallbacks: ['Antigravity/gemini-4-neon'] })), undefined);
    const lead = pickRoute(question({ name: 'Lead', agent: 'Claude Code', model: 'fable', effort: 'high', fallbacks: ['Antigravity/gemini-4-neon', 'Claude Code/opus'] }));
    assert.deepEqual([lead?.runner, lead?.model], ['Antigravity', 'gemini-4-neon']);
    assert.match(lead?.why ?? '', /^Lead runs on Antigravity · gemini-4-neon: Fable on Claude Code is used up until \w{3} \d{1,2}(:\d\d)? [ap]m\.$/);
  });
});
