import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { houseRules, rulesFiles, rulesTemplate } from '../team/HouseRules';

suite('House rules', () => {
  const setup = (shared?: string, project?: string) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-rules-'));
    const home = nodePath.join(root, 'home');
    const ws = nodePath.join(root, 'my-app');
    for (const [dir, text] of [[home, shared], [ws, project]] as const) {
      if (text === undefined) { continue; }
      fs.mkdirSync(nodePath.join(dir, '.relay'), { recursive: true });
      fs.writeFileSync(nodePath.join(dir, '.relay', 'rules.md'), text);
    }
    return rulesFiles([ws], home);
  };

  test('shared rules first, then the project\'s, which win where they differ', () => {
    const text = houseRules(setup('# House rules\n\n- Never launch paid jobs.', '- Small commits.'));
    assert.match(text, /the project's win/);
    assert.ok(text.indexOf('Never launch paid jobs.') < text.indexOf('Small commits.'));
    assert.match(text, /## Rules for every project/);
    assert.match(text, /## Rules for this project \(my-app\)/);
  });

  test('no files, or only the template, give nothing', () => {
    assert.strictEqual(houseRules(setup()), '');
    assert.strictEqual(houseRules(setup(rulesTemplate('shared'), rulesTemplate('project', 'my-app'))), '');
  });

  test("the template's guide is a comment: never given to agents", () => {
    const text = houseRules(setup(undefined, `${rulesTemplate('project', 'my-app')}- Tests before every commit.\n`));
    assert.match(text, /Tests before every commit\./);
    assert.ok(!/Rules every agent follows/.test(text), 'the guide comment is left out');
  });
});
