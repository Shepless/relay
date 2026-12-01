import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ANTIGRAVITY_READ_ONLY_CLI_DIR, antigravityReadOnlySettingsPath, antigravityToolPermission, canIsolateAntigravityReadOnly, ensureAntigravityReadOnlySettings, isolateAntigravityReadOnly } from './antigravitySettings';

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

      // Non-agy launches are returned unchanged
      const custom = { command: 'node', args: ['wrapper.js'] };
      assert.strictEqual(isolateAntigravityReadOnly(custom, ownerSettings), custom);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
