// Runs the runtime and shared-contract tests in plain Node (no VS Code window, no extension host).
// They need a Node that has node:sqlite. The Node on PATH is used when it has it; otherwise
// RELAY_TEST_NODE, otherwise VS Code's own binary run as Node (ELECTRON_RUN_AS_NODE), which is the
// Node the extension really runs on.
//
// The test files run side by side in RELAY_TEST_JOBS processes (half the cores, unless set; 1 runs them one
// after another in one process), the longest first and the longest of all in parts (PARTS). Every run has a home
// of its own, so no test reaches the owner's ~/.relay or git settings, and each process its own temporary folder
// (scripts/test-env.cjs). RELAY_TEST_KEEP=1 keeps them, to look at.
//
//   npm test                                   everything
//   npm test -- --grep "The kit"               only the tests whose names match
//   npm test -- src/runtime/core/merge.test.ts one file (or its out/….test.js), in one process
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "out");
const require = createRequire(import.meta.url);
const mocha = require.resolve("mocha/bin/mocha.js");

// The long files: how many seconds each took run on its own, one file after another (2026-11-30). They start
// first, and one of more than PART_SECONDS runs in parts side by side, so that no one file holds the run up at its
// end. (their tests start agents, git and checks for real; a part is every n-th test of the file, see test-env.cjs)
// The rest start after them, biggest first.
const LONG = {
  "runtime/review/reviewLoop.test.js": 125,
  "runtime/core/pipeline.test.js": 72,
  "runtime/review/pipeline.test.js": 22,
  "runtime/worktrees/worktrees.test.js": 19,
  "runtime/core/baseline.test.js": 18,
  "runtime/release/release.test.js": 16,
  "runtime/sessions/sessions.test.js": 15,
  "runtime/slices/fileChanges.test.js": 15,
  "plan/coreJoined.test.js": 14,
  "plan/auditFixes.test.js": 13,
  "runtime/core/core.test.js": 12,
  "runtime/core/merge.test.js": 11,
  "runtime/core/joined.test.js": 9,
  "runtime/store/blobs.test.js": 7,
  "plan/leadTools.test.js": 6,
  "runtime/orchestration/orchestration.test.js": 6,
  "runtime/checks/fullRuns.test.js": 6,
  "runtime/core/copies.test.js": 5,
  "runtime/changes/changes.test.js": 5,
  "app/engine/apart.test.js": 5,
  "plan/planStatus.test.js": 5,
  "app/morning.test.js": 5,
  "runtime/soak/soak.test.js": 5,
  "runtime/workflows/workflows.test.js": 5,
  "runtime/slices/delivered.test.js": 5,
  "runtime/restart.test.js": 4,
  "runtime/sessions/fresh.test.js": 4,
};
const PART_SECONDS = 6;

// (a file named on the command line, as its source or as its compiled test, is run instead of all of them)
const named = [];
const rest = [];
for (const arg of process.argv.slice(2)) {
  const source = /^(?:\.\/)?(src|webview)\/(.+)\.test\.tsx?$/.exec(arg);
  if (source) {
    named.push(source[1] === "src" ? `out/${source[2]}.test.js` : `out/webview-test/webview/${source[2]}.test.js`);
  } else if (/\.test\.js$/.test(arg) && !arg.startsWith("-")) {
    named.push(arg);
  } else {
    rest.push(arg);
  }
}

const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
// (half the cores: the tests' own git and agent processes need the rest, and more side by side was measured slower
// on a Mac that is doing other work too)
const jobs = Math.max(1, Number(process.env.RELAY_TEST_JOBS) || Math.round(cores / 2));
const parallel = jobs > 1 && named.length !== 1;
const testRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "relay-tests-")));

/** Every compiled test file under `dir`. */
function testsIn(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? testsIn(file) : entry.name.endsWith(".test.js") ? [file] : [];
  });
}

/** The files to give mocha: each test file, or its parts, biggest first so the long ones start at once. */
function units() {
  // (the app's component tests render to markup in Node; they are compiled by webview/tsconfig.test.json)
  // (out/test: the tests under src/test, but for host and previewPage, which need VS Code itself)
  const VSCODE_ONLY = ["test/host.test.js", "test/previewPage.test.js"].map((file) => path.join(OUT, file));
  const files = [...["runtime", "shared", "app", "plan", "test"].flatMap((dir) => testsIn(path.join(OUT, dir))).filter((file) => !VSCODE_ONLY.includes(file)), ...testsIn(path.join(OUT, "webview-test", "webview"))];
  if (!files.length) {
    console.error("No compiled tests in out/: run npm run compile-tests first.");
    process.exit(1);
  }
  const dir = path.join(testRoot, "parts");
  mkdirSync(dir, { recursive: true });
  return files
    .flatMap((file) => {
      const seconds = LONG[path.relative(OUT, file).split(path.sep).join("/")];
      const parts = parallel && seconds ? Math.ceil(seconds / PART_SECONDS) : 1;
      // (a long file by its seconds, any other after them all, by its size)
      const weight = seconds ? 1e9 + seconds / parts : statSync(file).size;
      if (parts === 1) {
        return [{ file, weight }];
      }
      // (each part loads the file afresh: a worker may run two parts of it, and a file loaded once adds its tests once)
      return Array.from({ length: parts }, (_, index) => {
        const part = path.join(dir, `${path.basename(file, ".test.js")}.part${index + 1}of${parts}.test.js`);
        const target = JSON.stringify(file);
        writeFileSync(part, `global.relayTestPart = { index: ${index}, of: ${parts}, seen: 0 };\ndelete require.cache[${target}];\ntry {\n  require(${target});\n} finally {\n  global.relayTestPart = undefined;\n}\n`);
        return { file: part, weight };
      });
    })
    .sort((a, b) => b.weight - a.weight)
    .map((unit) => unit.file);
}

const specs = named.length ? named : units();
// (a test with no time limit of its own gets 20 s, not mocha's 2: many start git and agents for real, and with the
// files side by side the machine is shared; one that hangs still fails)
const args = [mocha, "--ui", "tdd", "--timeout", "20000", "--require", path.join(ROOT, "scripts", "test-env.cjs"), ...(parallel ? ["--parallel", "--jobs", String(jobs)] : []), ...specs, ...rest];

function hasSqlite(command, env) {
  const probe = spawnSync(command, ["-e", "require('node:sqlite')"], { env, stdio: "ignore" });
  return probe.status === 0;
}

// A home of the run's own: HOME (so ~/.relay, ~/.claude and the like are throwaway folders), RELAY_HOME, and a git
// identity to commit as. Nothing of the shell's own Relay or git settings is passed on.
const home = path.join(testRoot, "home");
mkdirSync(home, { recursive: true });
writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Relay Tests\n\temail = tests@relay.invalid\n");
const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(RELAY_|ELECTRON_RUN_AS_NODE$|GIT_)/.test(key) || /^RELAY_(TEST_|SOAK_)/.test(key)));
const env = { ...base, HOME: home, RELAY_HOME: path.join(home, ".relay"), RELAY_TEST_ROOT: testRoot };
// On a Mac, /usr/bin/git only looks up the real git and starts it, which takes longer than most of what the tests
// ask git (a run asks it some 30,000 times): the real one's folder goes first on the path. The same git runs.
const onPath = (env.PATH ?? "").split(path.delimiter).map((dir) => path.join(dir, "git")).find((file) => existsSync(file));
if (process.platform === "darwin" && onPath === "/usr/bin/git") {
  const found = spawnSync("xcrun", ["--find", "git"], { encoding: "utf8" });
  const real = found.status === 0 ? found.stdout.trim() : "";
  if (real && existsSync(real)) {
    env.PATH = `${path.dirname(real)}${path.delimiter}${env.PATH ?? ""}`;
  }
}

const candidates = [{ command: process.execPath, env }];
if (process.env.RELAY_TEST_NODE) {
  candidates.push({ command: process.env.RELAY_TEST_NODE, env });
}
const code = process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
if (existsSync(code)) {
  candidates.push({ command: code, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } });
}

const chosen = candidates.find(({ command, env }) => hasSqlite(command, env));
if (!chosen) {
  console.error("No Node with node:sqlite found. Use Node 22.13 or newer, or set RELAY_TEST_NODE to one.");
  process.exit(1);
}
const version = spawnSync(chosen.command, ["-p", "process.version"], { env: chosen.env }).stdout.toString().trim();
console.log(`Runtime tests on Node ${version} (${chosen.command}), ${parallel ? `${jobs} files at a time` : "one file at a time"}`);
const started = Date.now();
const run = spawnSync(chosen.command, args, { cwd: ROOT, env: chosen.env, stdio: "inherit" });
console.log(`Tests took ${Math.round((Date.now() - started) / 1000)} s.`);
if (process.env.RELAY_TEST_KEEP) {
  console.log(`The run's home and temporary folders are kept in ${testRoot}`);
} else {
  rmSync(testRoot, { recursive: true, force: true, maxRetries: 3 });
}
process.exit(run.status ?? 1);
