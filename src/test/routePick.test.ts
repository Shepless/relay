import * as assert from 'assert';
import { nextRoute, pickRoute, type RouteQuestion } from '../team/RoutePick';

suite('Route pick: which AI tool and model a new chat starts on', () => {
  const NOW = 1_000_000;
  const limits: Record<string, { label: string; usedPercent: number; resetsAt?: number }[]> = {};
  const ask = (more: Partial<RouteQuestion> = {}) =>
    pickRoute({
      agent: { name: 'Lead', agent: 'Claude Code', model: 'fable', effort: 'high', fallbacks: ['opus', 'Antigravity/gemini-4-argon', 'Cursor/x'] },
      runners: ['Claude Code', 'Antigravity'],
      limitsOf: (runner) => limits[runner] ?? [],
      switchAtPercent: 95,
      modelsOf: () => ['fable', 'opus', 'gemini-4-argon'],
      now: NOW,
      ...more,
    });
  setup(() => {
    for (const key of Object.keys(limits)) {
      delete limits[key];
    }
  });

  test('with room to spare, the agent starts on its own model and nothing is said', () => {
    limits['Claude Code'] = [{ label: 'Current week (all models)', usedPercent: 94 }];
    assert.strictEqual(ask(), undefined);
  });

  test('a limit for one model moves the agent to its next option on the same tool, keeping its effort', () => {
    limits['Claude Code'] = [{ label: 'Current week (Fable only)', usedPercent: 96.4 }];
    assert.deepStrictEqual(ask(), {
      runner: 'Claude Code',
      model: 'opus',
      effort: 'high',
      why: 'Claude Code · fable is at 96% of its usage (Current week (Fable only)), so Lead runs on Claude Code · opus here.',
      tag: 'fable at 96% of its usage',
    });
    // A limit for a model the agent does not use blocks nothing
    limits['Claude Code'] = [{ label: 'Current week (Sonnet only)', usedPercent: 100 }];
    assert.strictEqual(ask(), undefined);
  });

  test('a limit for the whole tool moves the agent to another tool, on that tool\'s own effort; a limit that has reset blocks nothing', () => {
    limits['Claude Code'] = [{ label: 'Current session', usedPercent: 100, resetsAt: NOW + 60_000 }];
    const pick = ask();
    assert.deepStrictEqual([pick?.runner, pick?.model, pick?.effort, pick?.tag], ['Antigravity', 'gemini-4-argon', undefined, 'fable at 100% of its usage']);
    assert.match(pick?.why ?? '', /^Claude Code · fable is at 100% of its usage \(Current session\); Claude Code · opus is at 100% of its usage \(Current session\), so Lead runs on Antigravity · gemini-4-argon here\.$/);
    limits['Claude Code'] = [{ label: 'Current session', usedPercent: 100, resetsAt: NOW - 1 }];
    assert.strictEqual(ask(), undefined);
  });

  test('with every option at its limit, the first is tried anyway and the chat says so', () => {
    limits['Claude Code'] = [{ label: 'Current session', usedPercent: 99 }];
    limits.Antigravity = [{ label: 'Weekly limit', usedPercent: 100 }];
    const pick = ask();
    assert.deepStrictEqual([pick?.runner, pick?.model, pick?.tag], ['Claude Code', 'fable', 'every option is at its usage limit']);
    assert.match(pick?.why ?? '', /^Every option for Lead is at its usage limit: .*Trying Claude Code · fable anyway\.$/);
  });

  test('a reviewer is put on a different model family from the builder when one of its options allows', () => {
    const reviewer = { name: 'Reviewer', agent: 'Claude Code', model: 'fable', effort: 'high', fallbacks: ['Antigravity/gemini-4-argon'] };
    const rival = ask({ agent: reviewer, differFrom: { runner: 'Claude Code', model: 'opus' } });
    assert.deepStrictEqual([rival?.runner, rival?.model, rival?.tag], ['Antigravity', 'gemini-4-argon', 'a different model family from the builder']);
    assert.strictEqual(rival?.why, 'Reviewer runs on Antigravity · gemini-4-argon here: a different model family from the builder (opus), so it does not share its blind spots.');
    // Already a different family: its own model, and nothing to say
    assert.strictEqual(ask({ agent: reviewer, differFrom: { runner: 'Antigravity', model: 'gemini-4-neon' } }), undefined);
    // No option of another family: its own model
    assert.strictEqual(ask({ agent: { ...reviewer, fallbacks: ['opus'] }, differFrom: { runner: 'Claude Code', model: 'opus' } }), undefined);
  });

  test('a second opinion keeps away from the first reviewer\'s model family too, when that still leaves an option', () => {
    const reviewer = { name: 'Reviewer', agent: 'Claude Code', model: 'fable', effort: 'high', fallbacks: ['Antigravity/gemini-4-argon'] };
    const second = ask({ agent: reviewer, differFrom: { runner: 'Codex', model: 'gpt-6' }, avoid: { runner: 'Claude Code', model: 'fable' } });
    assert.deepStrictEqual([second?.runner, second?.model, second?.tag], ['Antigravity', 'gemini-4-argon', 'a second opinion from another model family']);
    // Nothing else to run on: the same as the first reviewer, and nothing claimed
    assert.strictEqual(ask({ agent: { ...reviewer, fallbacks: [] }, differFrom: { runner: 'Codex', model: 'gpt-6' }, avoid: { runner: 'Claude Code', model: 'fable' } }), undefined);
  });

  test('after a usage limit cuts a reply off, the chat\'s next option is the first other one with room, and whether it is the same AI tool', () => {
    const question: RouteQuestion = { agent: { name: 'Lead', agent: 'Claude Code', model: 'fable', effort: 'high', fallbacks: ['opus', 'Antigravity/gemini-4-argon'] }, runners: ['Claude Code', 'Antigravity'], limitsOf: (runner) => limits[runner] ?? [], switchAtPercent: 95, modelsOf: () => ['fable', 'opus', 'gemini-4-argon'], now: NOW };
    const from = { runner: 'Claude Code', model: 'fable' };
    limits['Claude Code'] = [{ label: 'Current week (Fable only)', usedPercent: 100 }];
    assert.deepStrictEqual(nextRoute(question, from), { runner: 'Claude Code', model: 'opus', effort: 'high', sameTool: true, room: true, from, why: 'Claude Code · fable ran out of usage, so Lead carries on on Claude Code · opus.', tag: 'fable ran out of usage' });
    // The whole tool is out: the next option is on another tool (the chat carries on there, from Relay's notes)
    limits['Claude Code'] = [{ label: 'Current session', usedPercent: 100 }];
    const other = nextRoute(question, from);
    assert.deepStrictEqual([other?.runner, other?.model, other?.sameTool, other?.effort, other?.room], ['Antigravity', 'gemini-4-argon', false, undefined, true]);
    // Already on a fallback: the one after it; and nothing when there is no other option
    assert.strictEqual(nextRoute(question, { runner: 'Claude Code', model: 'opus' })?.model, 'gemini-4-argon');
    assert.strictEqual(nextRoute({ ...question, agent: { ...question.agent, fallbacks: [] } }, from), undefined);
    // Every other option at its limit too: the first is given, saying it has no room
    limits.Antigravity = [{ label: 'Weekly limit', usedPercent: 100 }];
    assert.deepStrictEqual([nextRoute(question, from)?.model, nextRoute(question, from)?.room], ['opus', false]);
  });

  test('the fallback list is the order (the owner, 2026-11-30): another AI tool listed before a model of the same tool comes first; options already cut off are passed over', () => {
    // Lead as the owner set it: fable, then Antigravity · gemini-4-neon, then Claude Code · opus
    const question: RouteQuestion = { agent: { name: 'Lead', agent: 'Claude Code', model: 'fable', effort: 'medium', fallbacks: ['Antigravity/gemini-4-neon', 'Claude Code/opus'] }, runners: ['Claude Code', 'Antigravity'], limitsOf: (runner) => limits[runner] ?? [], switchAtPercent: 95, modelsOf: () => ['fable', 'opus', 'gemini-4-neon'], now: NOW };
    const from = { runner: 'Claude Code', model: 'fable' };
    limits['Claude Code'] = [{ label: 'Current week (Fable only)', usedPercent: 100 }];
    const next = nextRoute(question, from);
    assert.deepStrictEqual([next?.runner, next?.model, next?.sameTool, next?.room, next?.effort], ['Antigravity', 'gemini-4-neon', false, true, undefined]);
    // Cut off there too: the one after it, the same tool's opus, on the agent's own effort
    const after = nextRoute(question, { runner: 'Antigravity', model: 'gemini-4-neon' }, [from]);
    assert.deepStrictEqual([after?.runner, after?.model, after?.sameTool, after?.effort], ['Claude Code', 'opus', false, 'medium']);
    // Everything tried: nothing is left
    assert.strictEqual(nextRoute(question, { runner: 'Claude Code', model: 'opus' }, [from, { runner: 'Antigravity', model: 'gemini-4-neon' }]), undefined);
  });

  test('an agent whose AI tool is not set up is left alone', () => {
    assert.strictEqual(ask({ runners: [] }), undefined);
  });
});
