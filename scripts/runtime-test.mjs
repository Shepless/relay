// Runs the runtime and shared-contract tests in plain Node (no VS Code window, no extension host).
// They need a Node that has node:sqlite. The Node on PATH is used when it has it; otherwise
// RELAY_TEST_NODE, otherwise VS Code's own binary run as Node (ELECTRON_RUN_AS_NODE), which is the
// Node the extension really runs on.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mocha = require.resolve("mocha/bin/mocha.js");
// (the app's component tests render to markup in Node; they are compiled by webview/tsconfig.test.json)
// (out/test: the tests under src/test; host and previewPage need VS Code itself, which the app no longer runs on)
const args = [mocha, "--ui", "tdd", "out/{runtime,shared,app,plan,test}/**/*.test.js", "out/webview-test/webview/**/*.test.js", "--ignore", "out/test/{host,previewPage}.test.js", ...process.argv.slice(2)];

function hasSqlite(command, env) {
  const probe = spawnSync(command, ["-e", "require('node:sqlite')"], { env, stdio: "ignore" });
  return probe.status === 0;
}

const candidates = [{ command: process.execPath, env: process.env }];
if (process.env.RELAY_TEST_NODE) {
  candidates.push({ command: process.env.RELAY_TEST_NODE, env: process.env });
}
const code = process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
if (existsSync(code)) {
  candidates.push({ command: code, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
}

const chosen = candidates.find(({ command, env }) => hasSqlite(command, env));
if (!chosen) {
  console.error("No Node with node:sqlite found. Use Node 22.13 or newer, or set RELAY_TEST_NODE to one.");
  process.exit(1);
}
const version = spawnSync(chosen.command, ["-p", "process.version"], { env: chosen.env }).stdout.toString().trim();
console.log(`Runtime tests on Node ${version} (${chosen.command})`);
const run = spawnSync(chosen.command, args, { env: chosen.env, stdio: "inherit" });
process.exit(run.status ?? 1);
