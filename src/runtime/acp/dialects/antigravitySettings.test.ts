import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ANTIGRAVITY_HOOK_KEY,
  ANTIGRAVITY_READ_ONLY_CLI_DIR,
  ANTIGRAVITY_READ_ONLY_ENV,
  antigravityHooksPath,
  antigravityReadOnlyGuardPath,
  antigravityReadOnlySettingsPath,
  antigravityToolPermission,
  canIsolateAntigravityReadOnly,
  ensureAntigravityReadOnlyHook,
  ensureAntigravityReadOnlySettings,
  isolateAntigravityReadOnly,
} from './antigravitySettings';

suite('Antigravity read-only isolation', () => {
  test('isolates standard agy acp launches to relay-read-only/settings.json without touching the owner settings file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agy-settings-'));
    try {
      const ownerSettings = path.join(dir, 'settings.json');
      const ownerJson = JSON.stringify({ toolPermission: 'always-proceed', allowNonWorkspaceAccess: true }, null, 2);
      fs.writeFileSync(ownerSettings, ownerJson);

      assert.equal(antigravityToolPermission(ownerSettings), 'always-proceed');
      assert.equal(canIsolateAntigravityReadOnly({ command: 'agy', args: ['acp'] }), true);
      assert.equal(canIsolateAntigravityReadOnly({ command: '/opt/homebrew/bin/agy', args: ['acp', '--disable-telemetry'] }), true);
      assert.equal(canIsolateAntigravityReadOnly({ command: 'agy', args: ['acp', '--cli_dir_name', 'custom'] }), false);
      assert.equal(canIsolateAntigravityReadOnly({ command: 'agy', args: ['acp', '--cli_dir_name=custom'] }), false);
      assert.equal(canIsolateAntigravityReadOnly({ command: 'node', args: ['fake.js'] }), false);

      assert.equal(ensureAntigravityReadOnlySettings(ownerSettings), true);
      const isolatedPath = antigravityReadOnlySettingsPath(ownerSettings);
      assert.equal(antigravityToolPermission(isolatedPath), 'request-review');
      assert.deepEqual(JSON.parse(fs.readFileSync(isolatedPath, 'utf8')), { toolPermission: 'request-review' });
      // Owner's own settings remain completely untouched
      assert.equal(fs.readFileSync(ownerSettings, 'utf8'), ownerJson);

      const isolated = isolateAntigravityReadOnly({ command: 'agy', args: ['acp'] }, ownerSettings);
      assert.deepEqual(isolated.args, ['acp', '--cli_dir_name', ANTIGRAVITY_READ_ONLY_CLI_DIR]);
      assert.equal(isolated.env?.[ANTIGRAVITY_READ_ONLY_ENV], undefined, 'ask-only isolation does not set RELAY_READ_ONLY');

      // Non-agy launches are returned unchanged
      const custom = { command: 'node', args: ['wrapper.js'] };
      assert.strictEqual(isolateAntigravityReadOnly(custom, ownerSettings), custom);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('registers a RELAY_READ_ONLY-gated PreToolUse hook preserving user hooks and denying mutating tools in-turn', () => {
    const geminiRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-agy-gemini-'));
    try {
      const cliDir = path.join(geminiRoot, 'antigravity-cli');
      const configDir = path.join(geminiRoot, 'config');
      fs.mkdirSync(cliDir, { recursive: true });
      fs.mkdirSync(configDir, { recursive: true });
      const ownerSettings = path.join(cliDir, 'settings.json');
      const hooksFile = path.join(configDir, 'hooks.json');
      fs.writeFileSync(ownerSettings, JSON.stringify({ toolPermission: 'always-proceed' }));
      fs.writeFileSync(hooksFile, JSON.stringify({ 'user-custom-hook': { PostToolUse: [] } }, null, 2));

      assert.equal(antigravityHooksPath(ownerSettings), hooksFile);
      assert.equal(ensureAntigravityReadOnlyHook(ownerSettings), true);

      const isolated = isolateAntigravityReadOnly({ command: 'agy', args: ['acp'] }, ownerSettings, { readOnly: true });
      assert.deepEqual(isolated.args, ['acp', '--cli_dir_name', ANTIGRAVITY_READ_ONLY_CLI_DIR]);
      assert.equal(isolated.env?.[ANTIGRAVITY_READ_ONLY_ENV], '1');

      const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as Record<string, { PreToolUse?: { matcher: string; hooks: { command: string }[] }[] }>;
      assert.ok(hooks['user-custom-hook'], 'existing user hooks are preserved untouched');
      const relayHookCmd = hooks[ANTIGRAVITY_HOOK_KEY]?.PreToolUse?.[0]?.hooks?.[0]?.command;
      assert.ok(relayHookCmd, 'relay-read-only PreToolUse hook is registered');
      assert.ok(fs.existsSync(antigravityReadOnlyGuardPath(ownerSettings)));

      const runHook = (payload: unknown, readOnlyEnv: boolean) => {
        const env = { ...process.env };
        if (readOnlyEnv) {
          env[ANTIGRAVITY_READ_ONLY_ENV] = '1';
        } else {
          delete env[ANTIGRAVITY_READ_ONLY_ENV];
        }
        const res = spawnSync('sh', ['-c', relayHookCmd], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
          env,
        });
        if (res.error && (res.error as NodeJS.ErrnoException).code !== 'EPIPE') {
          throw res.error;
        }
        assert.equal(res.status, 0, res.stderr || 'hook failed');
        const out = res.stdout ?? '';
        return out.trim() ? (JSON.parse(out) as { decision?: string; reason?: string }) : null;
      };

      // Without RELAY_READ_ONLY=1 (normal CLI or Coder): empty stdout no-op (never "{}" which agy treats as deny!)
      assert.equal(runHook({ toolCall: { name: 'write_file', args: { Path: 'x.txt' } } }, false), null);
      assert.equal(runHook({ toolCall: { name: 'run_command', args: { CommandLine: 'node -e "1+1"' } } }, false), null);

      // With RELAY_READ_ONLY=1: denies writes and non-read-only shell commands with actionable in-turn reason
      const writeDeny = runHook({ toolCall: { name: 'edit_file', args: { Path: 'x.txt' } } }, true);
      assert.equal(writeDeny?.decision, 'deny');
      assert.match(writeDeny?.reason ?? '', /read-only/i);

      for (const badCmd of ['node -e "console.log(1)"', 'python3 script.py', 'echo hi > out.txt', 'rm -rf tmp', 'cat $(which ls)', 'sed -i "s/a/b/" f']) {
        const res = runHook({ toolCall: { name: 'run_command', args: { CommandLine: badCmd } } }, true);
        assert.equal(res?.decision, 'deny', `expected deny for: ${badCmd}`);
        assert.match(res?.reason ?? '', /read_file/i);
      }

      // With RELAY_READ_ONLY=1: allows plain read commands with empty stdout (passes through to ACP)
      for (const okCmd of ['ls -la', 'cat package.json', 'ls scripts/ 2>/dev/null', 'git status', 'git log -n 5 --oneline', 'docker compose ps']) {
        assert.equal(runHook({ toolCall: { name: 'run_command', args: { CommandLine: okCmd } } }, true), null, `expected passthrough for: ${okCmd}`);
      }
    } finally {
      fs.rmSync(geminiRoot, { recursive: true, force: true });
    }
  });
});
