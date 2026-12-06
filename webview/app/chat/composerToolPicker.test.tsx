import * as assert from 'node:assert/strict';
import { toolChoices } from './Composer';

suite("A chat's AI tool picker", () => {
  test('offers the tool the chat is on, then every other tool set up, from the runners alone: no agent model or fallback is read or named', () => {
    const team = { runners: ['Claude Code', 'Antigravity', 'Codex'], agents: [{ name: 'Lead' }] };
    assert.deepEqual(toolChoices(team, 'Lead', 'Claude Code'), {
      current: 'Claude Code',
      choices: [
        { runner: 'Claude Code', label: 'Claude Code' },
        { runner: 'Antigravity', label: 'Antigravity' },
        { runner: 'Codex', label: 'Codex' },
      ],
    });
    // Moved to Antigravity: that is first, then the rest in their order, each named alone
    assert.deepEqual(toolChoices(team, 'Lead', 'Antigravity')?.choices.map((choice) => choice.label), ['Antigravity', 'Claude Code', 'Codex']);
    assert.equal(toolChoices(team, 'Lead', 'Antigravity')?.choices.some((choice) => choice.model !== undefined), false);
    // (nothing to offer until the chat says what it is on, for an agent not on the team, or before the team is read)
    assert.equal(toolChoices(team, 'Lead', undefined), undefined);
    assert.equal(toolChoices(team, 'Nobody', 'Claude Code'), undefined);
    assert.equal(toolChoices(undefined, 'Lead', 'Claude Code'), undefined);
  });
});
