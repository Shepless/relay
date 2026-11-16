import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { adoptionPrompt, findAgentConfig, isAgentConfig } from '../team/ProjectAdoption';

suite('Project adoption', () => {
  test('other tools\' agent setup counts; code, worktrees and Relay\'s own files never do', () => {
    for (const p of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'backend/AGENTS.md', 'backend/CLAUDE.md', '.claude/agents/lead.md', '.claude/settings.json',
      '.codex/config.toml', '.gemini/settings.json', '.agents/skills/ship-pr/SKILL.md', '.github/copilot-instructions.md', '.cursorrules']) {
      assert.ok(isAgentConfig(p), p);
    }
    for (const p of ['README.md', 'src/main.ts', '.claude/worktrees/x/AGENTS.md', 'node_modules/pkg/AGENTS.md', '.relay/rules.md', '../AGENTS.md', '.github/workflows/ci.yml']) {
      assert.ok(!isAgentConfig(p), p);
    }
  });

  test('the scan finds them anywhere a few levels down, skipping worktrees and node_modules', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-adopt-'));
    const put = (rel: string) => { fs.mkdirSync(nodePath.dirname(nodePath.join(root, rel)), { recursive: true }); fs.writeFileSync(nodePath.join(root, rel), 'x'); };
    ['AGENTS.md', 'CLAUDE.md', 'backend/AGENTS.md', 'frontend/src/components/AGENTS.md', '.agents/skills/ship/SKILL.md', '.claude/agents/lead.md',
      '.claude/worktrees/w1/AGENTS.md', 'node_modules/a/AGENTS.md', 'README.md', 'src/index.ts'].forEach(put);
    const found = findAgentConfig(root).map(f => f.rel);
    assert.deepStrictEqual(found.sort(), ['.agents/skills/ship/SKILL.md', '.claude/agents/lead.md', 'AGENTS.md', 'CLAUDE.md', 'backend/AGENTS.md', 'frontend/src/components/AGENTS.md'].sort());
    const prompt = adoptionPrompt('demo', findAgentConfig(root), ['Lead', 'Coder']);
    assert.match(prompt, /- backend\/AGENTS\.md \(1 B\)/);
    assert.match(prompt, /shared team already has Lead, Coder/);
  });
});
