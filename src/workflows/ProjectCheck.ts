import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { spawn } from 'node:child_process';
import type * as vscode from 'vscode';

/**
 * Language-agnostic project check detection and process-group execution.
 *
 * Resolves a project's test/check command from an explicit override, `.relay/rules.md`,
 * or common build/test manifests (`Cargo.toml`, `*.sln`/`*.csproj`, `pyproject.toml`/`pytest.ini`,
 * `go.mod`, `CMakeLists.txt` + CTest, `package.json`), and runs it in an isolated process group.
 */

export type ProjectCheckSource = 'explicit' | 'rules' | 'detected' | 'none';

export interface ResolvedProjectCheck {
  command?: string;
  source: ProjectCheckSource;
  label: string;
}

export interface ProjectCheckResult {
  ok: boolean;
  output: string;
  durationMs: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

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
  const rulesText = readText(nodePath.join(cwd, '.relay', 'rules.md'));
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
 * Run a check command in its own process group so timeouts and cancellations terminate
 * child worker processes as well, keeping the last 64KB of output clipped cleanly.
 */
export function runProjectCheck(
  command: string,
  cwd: string | undefined,
  token: vscode.CancellationToken,
  timeoutMs = 15 * 60_000,
): Promise<ProjectCheckResult> {
  const startedAt = Date.now();
  if (token.isCancellationRequested) {
    return Promise.resolve({ ok: false, output: 'Cancelled.', durationMs: 0 });
  }
  return new Promise(resolve => {
    const child = spawn(command, { cwd, env: process.env, shell: true, detached: process.platform !== 'win32' });
    let out = '';
    let timedOut = false;
    let settled = false;
    const keep = (d: Buffer) => { out = (out + d.toString()).slice(-64 * 1024); };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== 'win32') {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch { /* already gone */ }
    };
    // A check that ignores SIGTERM (or a grandchild holding stdio open) never freezes the turn:
    // SIGKILL after 3 s, and the result is given within 3.5 s whatever the streams do
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (killTimer) { return; }
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 3000);
      giveUpTimer = setTimeout(() => { out += '\n[check stopped]'; done(false); }, 3500);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const sub = token.onCancellationRequested(stop);
    const done = (ok: boolean) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      if (giveUpTimer) { clearTimeout(giveUpTimer); }
      // (the SIGKILL stays scheduled only if the group may still be alive)
      if (killTimer && child.exitCode !== null) { clearTimeout(killTimer); }
      sub.dispose();
      const tail = out.trim().split('\n').slice(-60).join('\n');
      const withTimeout = timedOut ? `${tail}${tail ? '\n' : ''}[check timed out after ${Math.round(timeoutMs / 1000)}s]` : tail;
      resolve({
        ok: ok && !timedOut && !token.isCancellationRequested,
        output: clip(withTimeout, 6000),
        durationMs: Date.now() - startedAt,
      });
    };
    child.on('error', e => { out += `\n${e.message}`; done(false); });
    child.on('close', code => done(code === 0));
  });
}
