import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { recordsRoot } from '../records';

/**
 * Which command checks a project (brief, section 10.2): one named explicitly, else the
 * `check-command:` line of the project's `.relay/rules.md`, else what its manifests imply.
 * (Carried over from src/workflows/ProjectCheck.ts, without its VS Code parts.)
 */
export type ProjectCheckSource = 'explicit' | 'rules' | 'detected' | 'none';

export interface ResolvedProjectCheck {
  command: string | undefined;
  source: ProjectCheckSource;
  label: string;
}

function stripWrapping(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('`') && t.endsWith('`')) || (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function readText(filePath: string): string {
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

function parseRulesCheckCommand(cwd: string): string | undefined {
  const rulesText = readText(nodePath.join(recordsRoot(cwd), 'rules.md'));
  if (!rulesText) { return undefined; }
  for (const line of rulesText.split(/\r?\n/)) {
    // (only an explicit `check-command:` key at the start of a line: never a prose bullet)
    const m = /^check-command\s*:\s*(.+)$/i.exec(line.trimEnd());
    if (m) {
      const cmd = stripWrapping(m[1].replace(/\s+#.*$/, ''));
      if (cmd) { return cmd; }
    }
  }
  return undefined;
}

/**
 * A project's `.relay/rules.md` with its `check-command:` line set to `command` (or taken out, for
 * an empty command). Everything else in the file is kept as it is.
 */
export function withCheckCommand(rules: string, command: string): string {
  const kept = rules.split(/\r?\n/).filter((line) => !/^check-command\s*:/i.test(line.trimEnd()));
  while (kept.length && !kept[kept.length - 1].trim()) {
    kept.pop();
  }
  const wanted = command.trim().replace(/\s+/g, ' ');
  return [...kept, ...(wanted ? [...(kept.length ? [''] : []), `check-command: ${wanted}`] : [])].join('\n') + '\n';
}

function detectNodeTestCommand(cwd: string): string | undefined {
  const pkgText = readText(nodePath.join(cwd, 'package.json'));
  if (!pkgText) { return undefined; }
  let pkg: { scripts?: Record<string, unknown> } | undefined;
  try { pkg = JSON.parse(pkgText) as { scripts?: Record<string, unknown> }; } catch { return undefined; }
  const testScript = typeof pkg?.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
  if (!testScript || /no test specified/i.test(testScript)) { return undefined; }
  if (fs.existsSync(nodePath.join(cwd, 'pnpm-lock.yaml'))) { return 'pnpm test'; }
  if (fs.existsSync(nodePath.join(cwd, 'yarn.lock'))) { return 'yarn test'; }
  if (fs.existsSync(nodePath.join(cwd, 'bun.lockb')) || fs.existsSync(nodePath.join(cwd, 'bun.lock'))) { return 'bun test'; }
  return 'npm test';
}

/**
 * The command that runs a project's whole test suite (D.6): the `full-check-command:` line of its `.relay/rules.md`,
 * found as the check command is, else its check command.
 */
export function resolveFullCheck(cwd: string): ResolvedProjectCheck {
  const rulesText = readText(nodePath.join(recordsRoot(cwd), 'rules.md'));
  for (const line of rulesText.split(/\r?\n/)) {
    const m = /^full-check-command\s*:\s*(.+)$/i.exec(line.trimEnd());
    const cmd = m ? stripWrapping(m[1].replace(/\s+#.*$/, '')) : '';
    if (cmd) {
      return cmd.toLowerCase() === 'none' ? { command: undefined, source: 'rules', label: 'none' } : { command: cmd, source: 'rules', label: cmd };
    }
  }
  return resolveProjectCheck(cwd);
}

/**
 * Resolve the check command for `cwd`.
 * - `'none'` disables checking explicitly.
 * - Any other non-`'auto'` explicit command is used verbatim.
 * - Otherwise checks `.relay/rules.md` (`check-command: ...`) and then standard manifests.
 */
export function resolveProjectCheck(cwd: string | undefined, explicitCommand?: string): ResolvedProjectCheck {
  const explicit = explicitCommand?.trim();
  if (explicit) {
    if (explicit.toLowerCase() === 'none') {
      return { command: undefined, source: 'explicit', label: 'none' };
    }
    if (explicit.toLowerCase() !== 'auto') {
      return { command: explicit, source: 'explicit', label: explicit };
    }
  }

  if (!cwd || !fs.existsSync(cwd)) {
    return { command: undefined, source: 'none', label: 'no project check detected' };
  }

  const fromRules = parseRulesCheckCommand(cwd);
  if (fromRules) {
    if (fromRules.toLowerCase() === 'none') {
      return { command: undefined, source: 'rules', label: 'none' };
    }
    return { command: fromRules, source: 'rules', label: fromRules };
  }

  if (fs.existsSync(nodePath.join(cwd, 'Cargo.toml'))) {
    return { command: 'cargo test', source: 'detected', label: 'cargo test' };
  }

  let entries: string[] = [];
  try { entries = fs.readdirSync(cwd); } catch { entries = []; }
  if (entries.some(e => /\.(sln|csproj)$/i.test(e))) {
    return { command: 'dotnet test', source: 'detected', label: 'dotnet test' };
  }

  const hasPytestIni = fs.existsSync(nodePath.join(cwd, 'pytest.ini'));
  const pyprojectPath = nodePath.join(cwd, 'pyproject.toml');
  if (hasPytestIni) {
    return { command: 'pytest', source: 'detected', label: 'pytest' };
  }
  if (fs.existsSync(pyprojectPath)) {
    const pyText = readText(pyprojectPath);
    const hasTestsDir = fs.existsSync(nodePath.join(cwd, 'tests')) || fs.existsSync(nodePath.join(cwd, 'test'));
    if (/\bpytest\b/i.test(pyText) || hasTestsDir) {
      return { command: 'pytest', source: 'detected', label: 'pytest' };
    }
  }

  if (fs.existsSync(nodePath.join(cwd, 'go.mod'))) {
    return { command: 'go test ./...', source: 'detected', label: 'go test ./...' };
  }

  if (fs.existsSync(nodePath.join(cwd, 'CMakeLists.txt')) && fs.existsSync(nodePath.join(cwd, 'build', 'CTestTestfile.cmake'))) {
    const cmd = 'ctest --test-dir build --output-on-failure';
    return { command: cmd, source: 'detected', label: cmd };
  }

  const nodeCmd = detectNodeTestCommand(cwd);
  if (nodeCmd) {
    return { command: nodeCmd, source: 'detected', label: nodeCmd };
  }

  return { command: undefined, source: 'none', label: 'no project check detected' };
}

/**
 * Pass and fail counts read from a test runner's output, when it prints them in a form Relay
 * knows (mocha, jest, vitest, pytest, cargo, node:test). Undefined counts mean "not stated".
 */
export function parseTestCounts(output: string): { passCount?: number; failCount?: number } {
  const last = (pattern: RegExp): number | undefined => {
    const found = [...output.matchAll(pattern)].at(-1);
    return found ? Number(found[1]) : undefined;
  };
  // "12 passing" / "3 failing" (mocha); "Tests: 1 failed, 5 passed" (jest, vitest); "5 passed, 1 failed" (pytest, cargo); "# pass 5" (node:test, TAP)
  const passCount = last(/(\d+)\s+passing\b/g) ?? last(/(\d+)\s+passed\b/g) ?? last(/^#\s*pass\s+(\d+)/gm);
  const failCount = last(/(\d+)\s+failing\b/g) ?? last(/(\d+)\s+failed\b/g) ?? last(/^#\s*fail\s+(\d+)/gm);
  return { ...(passCount === undefined ? {} : { passCount }), ...(failCount === undefined ? {} : { failCount: failCount }), ...(passCount !== undefined && failCount === undefined ? { failCount: 0 } : {}) };
}
