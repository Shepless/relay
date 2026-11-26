import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULTS } from '../host/settings';
import { DEFAULT_AGENTS } from '../shared/settings';

suite('Settings', () => {
  test('every setting Relay reads has one default, the same one VS Code shows in its settings', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } | { properties: Record<string, { default?: unknown }> }[] } };
    const sections = Array.isArray(manifest.contributes.configuration) ? manifest.contributes.configuration : [manifest.contributes.configuration];
    const declared = Object.assign({}, ...sections.map((section) => section.properties)) as Record<string, { default?: unknown }>;
    for (const [key, value] of Object.entries(DEFAULTS)) {
      assert.ok(`relay.${key}` in declared, `relay.${key} is read but not in package.json, so it cannot be seen or changed in VS Code's settings`);
      assert.deepStrictEqual(declared[`relay.${key}`].default, value, `relay.${key}: the code and VS Code's settings give different defaults`);
    }
  });

  test('the AI tools Relay comes with are the same in the app as VS Code shows', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } };
    assert.deepStrictEqual(DEFAULT_AGENTS, manifest.contributes.configuration.properties['relay.agents'].default);
  });
});
