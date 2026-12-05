import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { ESLint } from 'eslint';

/** Lints `code` as if it were the file at `file` (relative to the project root); returns the layer rule's messages. */
async function layerErrors(file: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(code, { filePath: path.join(process.cwd(), file) });
  return result.messages.filter((message) => message.ruleId === 'relay/layer-boundaries').map((message) => message.message);
}

suite('Layer boundaries (lint)', function () {
  this.timeout(30000);

  test('the runtime may not import vscode', async () => {
    assert.deepEqual(await layerErrors('src/runtime/x.ts', "import * as vscode from 'vscode';\nexport const v = vscode;\n"), [
      "The runtime layer may not import 'vscode'.",
    ]);
  });

  test('the runtime may not reach into the host or the old modules, but may use shared and Node', async () => {
    const code = [
      "import { a } from '../host/a';",
      "import { b } from '../team/Handoffs';",
      "import { c } from '../shared/validate';",
      "import { d } from './roadmap/d';",
      "import * as fs from 'node:fs';",
      'export const all = [a, b, c, d, fs];',
      '',
    ].join('\n');
    assert.deepEqual(await layerErrors('src/runtime/x.ts', code), [
      "The runtime layer may not import '../host/a': it resolves outside src/runtime, src/shared.",
      "The runtime layer may not import '../team/Handoffs': it resolves outside src/runtime, src/shared.",
    ]);
  });

  test('shared may not import the runtime, vscode, or Node modules except as types', async () => {
    const code = [
      "import { a } from '../runtime/a';",
      "import * as vscode from 'vscode';",
      "import * as fs from 'node:fs';",
      "import type { Stats } from 'node:fs';",
      "import { z } from 'zod';",
      'export const all = [a, vscode, fs, z];',
      'export type S = Stats;',
      '',
    ].join('\n');
    assert.deepEqual(await layerErrors('src/shared/x.ts', code), [
      "The shared layer may not import '../runtime/a': it resolves outside src/shared.",
      "The shared layer may not import 'vscode'.",
      "The shared layer may not use Node's 'node:fs' (types only).",
    ]);
  });

  test('the app may import shared contracts only', async () => {
    const code = ["import { a } from '../../src/shared/validate';", "import { b } from '../../src/runtime/b';", 'export const all = [a, b];', ''].join('\n');
    assert.deepEqual(await layerErrors('webview/app/x.ts', code), [
      "The app layer may not import '../../src/runtime/b': it resolves outside webview/app, src/shared.",
    ]);
  });

  test('only the app\'s main process may use Electron: not its engine, the runtime, shared code or the screens', async () => {
    const code = "import { app } from 'electron';\nexport const a = app;\n";
    assert.deepEqual(await layerErrors('src/app/engine/x.ts', code), ["The engine layer may not import 'electron'."]);
    assert.deepEqual(await layerErrors('src/runtime/x.ts', code), ["The runtime layer may not import 'electron'."]);
    assert.deepEqual(await layerErrors('src/shared/x.ts', code), ["The shared layer may not import 'electron'."]);
    assert.deepEqual(await layerErrors('webview/app/x.ts', code), ["The app layer may not import 'electron'."]);
    assert.deepEqual(await layerErrors('src/app/main/x.ts', code), []);
  });

  test('the host may not import vscode', async () => {
    assert.deepEqual(await layerErrors('src/host/x.ts', "import * as vscode from 'vscode';\nexport const v = vscode;\n"), [
      "The host layer may not import 'vscode'.",
    ]);
  });
});
