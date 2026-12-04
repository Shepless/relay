import * as assert from 'node:assert/strict';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import { applySaveToTeam, saveShown } from './AgentEditor';

const agent = (name: string, more: Partial<TeamAgent> = {}): TeamAgent => ({ name, description: null, icon: null, effort: null, mode: null, tier: 'standard', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: null, isDefault: false, nativeSubagents: true, source: 'yours', canReset: false, checks: [], ...more });
const team = (...agents: TeamAgent[]): Team => ({ agents, runners: ['Claude Code'], problems: [], catalog: {}, topics: [] });

suite('Agent editor: when the real team shows a save', () => {
  test('a new agent saved with no tier picked counts as shown whatever tier the server gives it', () => {
    const values = { description: 'Checks risks' };
    const expected = applySaveToTeam(team(agent('Lead', { isDefault: true })), { name: 'Security', values }).agents.find((one) => one.name === 'Security');
    // (the placeholder shown until the real team arrives is not a guess the server must match)
    assert.equal(expected?.tier, 'standard');
    const real = team(agent('Lead', { isDefault: true }), agent('Security', { description: 'Checks risks', tier: 'deep' }));
    assert.equal(saveShown('Security', expected, null)(real), true);
  });

  test('a tier the form picked must be the one the real team shows', () => {
    const values = { description: 'Checks risks', tier: 'fast' };
    const expected = applySaveToTeam(team(), { name: 'Security', values }).agents.find((one) => one.name === 'Security');
    assert.equal(saveShown('Security', expected, 'fast')(team(agent('Security', { description: 'Checks risks', tier: 'deep' }))), false, 'not shown yet');
    assert.equal(saveShown('Security', expected, 'fast')(team(agent('Security', { description: 'Checks risks', tier: 'fast' }))), true);
  });
});
