import { expect, test } from 'vitest';
import { convertLegacyRecipe } from './legacy-recipe';

const convert = (recipe: Record<string, unknown>, hasChecks = false) => convertLegacyRecipe(recipe, { hasChecks });

// The live projects' saved recipes (the install and link lists as `recipe:build` held them; tiktok's two guarded installs are shortened).
const LIVE = {
  relay: { install: ['npm ci'] },
  iptv: { install: ['npm --prefix backend ci', 'npm --prefix frontend ci'] },
  mold: { install: ['npm ci --no-audit --no-fund'], test: 'npm test' },
  'plush-squad': { install: ['npm ci --no-audit --no-fund'], test: 'npm test' },
  tiktok: { install: ['test -d .venv/bin || python3 -m venv .venv', 'npm --prefix frontend ci'], link: ['.venv', 'frontend/node_modules'], test: 'pytest' },
};

test('converts each live project recipe: one install stays verbatim, several are joined, links come first and node_modules is never linked', () => {
  const commands = Object.fromEntries(Object.entries(LIVE).map(([name, recipe]) => [name, convert(recipe, true)]));
  expect(commands['relay']).toEqual({ workspaceCommand: 'npm ci', localFiles: [], check: null });
  expect(commands['iptv']?.workspaceCommand).toBe('( npm --prefix backend ci ) && ( npm --prefix frontend ci )');
  expect(commands['mold']?.workspaceCommand).toBe('npm ci --no-audit --no-fund');
  expect(commands['plush-squad']?.workspaceCommand).toBe('npm ci --no-audit --no-fund');
  const guard = `[ -z "\${PROJECT_ROOT:-}" ] || [ ! -e "$PROJECT_ROOT"/'.venv' ] || [ -e '.venv' ] || [ -L '.venv' ] || { mkdir -p "$(dirname '.venv')" && ln -s "$PROJECT_ROOT"/'.venv' '.venv'; }`;
  expect(commands['tiktok']?.workspaceCommand).toBe(`( ${guard} ) && ( test -d .venv/bin || python3 -m venv .venv ) && ( npm --prefix frontend ci )`);
});

test('a path with a space and a single quote is quoted so the shell reads it back as the same word', () => {
  const { workspaceCommand } = convert({ link: ["my dir/it's"] });
  expect(workspaceCommand).toContain(`'my dir/it'\\''s'`);
  expect(workspaceCommand).not.toContain(`"my dir`);
});

test('copy becomes local files, the fallback test only when the project has no checks, and ports and data are dropped', () => {
  const recipe = { copy: ['.env', '.env', 'a/b.json'], test: ' npm test ', ports: [{ name: 'P', port: 1 }], data: ['x'] };
  expect(convert(recipe)).toEqual({ workspaceCommand: null, localFiles: ['.env', 'a/b.json'], check: 'npm test' });
  expect(convert(recipe, true).check).toBeNull();
});
