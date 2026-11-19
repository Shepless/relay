// The live parallel run (milestone G): several slices built at the same time by REAL agents, each in
// its own copy of the project, and their work added to the project one after another; then two builds
// that change the same file, to see the second stopped with nothing lost.
// It works on a clone of a project (by default the owner's calculator sandbox, which is only read),
// with a small test milestone added to the clone. It spends about fifteen short replies of the owner's
// subscription, so it is never part of `npm test` and is run only with the owner's yes.
//
//   npm run compile-tests && node scripts/live-parallel.mjs antigravity [parallel|clash]
//   LIVE_PROJECT=/path/to/a/git/project node scripts/live-parallel.mjs claude
//
// Everything it writes goes to a temporary folder: its own store, the clone, worktrees.

import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
try {
  await import("node:sqlite");
} catch {
  const code = process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  if (process.env.RELAY_LIVE_AGAIN || !existsSync(code)) {
    console.error("This needs Node 22.13 or newer (node:sqlite).");
    process.exit(1);
  }
  const again = spawnSync(code, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", RELAY_LIVE_AGAIN: "1" }, stdio: "inherit" });
  process.exit(again.status ?? 1);
}

const RUNNERS = {
  claude: { kind: "claude", command: "npx", args: ["@agentclientprotocol/claude-agent-acp@0.108.1"] },
  antigravity: { kind: "antigravity", command: "agy", args: ["acp"] },
  codex: { kind: "codex", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
};
const which = process.argv[2];
const runner = RUNNERS[which];
if (!runner) {
  console.error(`Usage: node scripts/live-parallel.mjs <${Object.keys(RUNNERS).join("|")}> [parallel|clash]`);
  process.exit(1);
}
const only = process.argv.slice(3);

const require = createRequire(import.meta.url);
const { Runtime } = require(join(root, "out", "runtime", "Runtime.js"));

const AGENTS = ["Lead", "Coder", "Reviewer"];
const logged = [];
const log = { info: (event, facts = {}) => logged.push({ level: "info", event, facts }), warn: (event, facts = {}) => logged.push({ level: "warn", event, facts }) };
const mcpEnv = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {};
const open = () =>
  new Runtime({
    storePath: join(dir, "relay.db"),
    log,
    clientInfo: { name: "relay-live-parallel", version: "0" },
    agents: () => AGENTS.map((name) => ({ name, runnerKind: runner.kind, handoffs: name === "Lead" ? ["Coder", "Reviewer"] : [] })),
    launchFor: () => ({ command: runner.command, args: runner.args, shell: "login" }),
    mcpServer: { script: join(root, "out", "mcp", "server.js"), command: process.execPath, env: mcpEnv },
    worktreesHome: join(dir, "worktrees"),
    runnerCommandFor: (kind) => (kind === runner.kind ? runner.command : undefined),
    permissions: "auto",
    continueAfterRestart: true,
    // (the reviewer only looks, as the built-in Reviewer does)
    settingsFor: (session) => ({ model: process.env.LIVE_MODEL, effort: process.env.LIVE_EFFORT ?? "low", access: session.agentName === "Reviewer" ? "read" : undefined }),
  });

const results = [];
const cell = async (name, work) => {
  if (only.length && !only.includes(name)) {
    return;
  }
  const started = Date.now();
  try {
    const detail = await Promise.race([work(), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out after 15 min")), 900_000))]);
    results.push({ cell: name, ok: true, seconds: ((Date.now() - started) / 1000).toFixed(1), detail: detail ?? "" });
  } catch (error) {
    results.push({ cell: name, ok: false, seconds: ((Date.now() - started) / 1000).toFixed(1), detail: error instanceof Error ? error.message : String(error) });
  }
  const last = results.at(-1);
  console.log(`${last.ok ? "PASS" : "FAIL"}  ${last.cell.padEnd(10)} ${String(last.seconds).padStart(7)} s  ${last.detail}`);
};
const expect = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const waitFor = async (what, check, ms = 600_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};
const value = (outcome) => {
  expect(outcome.ok, outcome.ok ? "" : (outcome.detail ?? outcome.error?.issues?.[0] ?? outcome.error?.code ?? "refused"));
  return outcome.value;
};


// A clone of the project (the original is only read), with a test milestone of three slices that each
// say which files they change, and do not meet
const source = process.env.LIVE_PROJECT ?? join(homedir(), "Development", "relay-sandbox");
const dir = mkdtempSync(join(tmpdir(), "relay-live-parallel-"));
const repo = join(dir, "ws");
execFileSync("git", ["clone", "-q", "--no-local", source, repo]);
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("config", "user.email", "live@localhost");
git("config", "user.name", "Live parallel");
if (!existsSync(join(repo, ".relay", "rules.md")) || !/check-command:/.test(readFileSync(join(repo, ".relay", "rules.md"), "utf8"))) {
  mkdirSync(join(repo, ".relay"), { recursive: true });
  writeFileSync(join(repo, ".relay", "rules.md"), 'check-command: node --test "calculator/*.test.js"\n');
}
const SLICES = [
  { file: "01-convert.md", title: "Temperature conversion", lanes: ["calculator/convert.js", "calculator/convert.test.js"], body: "Add `calculator/convert.js`, a CommonJS module (`module.exports`) with `celsiusToFahrenheit(c)` and `fahrenheitToCelsius(f)`. Add `calculator/convert.test.js` with tests using `node:test` and `node:assert/strict`.", checks: ["`celsiusToFahrenheit(100)` is 212.", "`fahrenheitToCelsius(32)` is 0.", "`node --test calculator/` passes."] },
  { file: "02-stats.md", title: "Mean and median", lanes: ["calculator/stats.js", "calculator/stats.test.js"], body: "Add `calculator/stats.js`, a CommonJS module (`module.exports`) with `mean(values)` and `median(values)` for an array of numbers. Add `calculator/stats.test.js` with tests using `node:test` and `node:assert/strict`.", checks: ["`mean([1, 2, 3, 4])` is 2.5.", "`median([5, 1, 3])` is 3.", "`node --test calculator/` passes."] },
  // (left uncommitted on purpose: a build's own copy is made from the last commit, so this proves the builder reads the spec in the project)
  { file: "03-percent.md", title: "Percentages", lanes: ["calculator/percent.js", "calculator/percent.test.js"], body: "Add `calculator/percent.js`, a CommonJS module (`module.exports`) with `percentOf(part, whole)` that returns what percentage `part` is of `whole`. Add `calculator/percent.test.js` with tests using `node:test` and `node:assert/strict`.", checks: ["`percentOf(25, 200)` is 12.5.", "`node --test calculator/` passes."] },
];
const milestone = join(repo, ".relay", "milestones", "PT");
mkdirSync(milestone, { recursive: true });
writeFileSync(join(milestone, "roadmap.md"), `---\ntitle: Parallel test\nmilestone: PT\n---\n# Parallel test\n\n${SLICES.map((slice) => `- [ ] \`${slice.file}\` ${slice.title} (lanes: ${slice.lanes.join(", ")})`).join("\n")}\n`);
for (const slice of SLICES) {
  writeFileSync(join(milestone, slice.file), `---\ntitle: ${slice.title}\n---\n# ${slice.title}\n\n${slice.body}\n\nChange only: ${slice.lanes.join(", ")}.\n\n## Acceptance\n\n${slice.checks.map((check) => `- [ ] ${check}`).join("\n")}\n`);
}
git("add", join(".relay", "milestones", "PT", "roadmap.md"), join(".relay", "milestones", "PT", "01-convert.md"), join(".relay", "milestones", "PT", "02-stats.md"), ".relay/rules.md");
git("commit", "-q", "-m", "test milestone for the live parallel run");
const testsPass = () => spawnSync(process.execPath, ["--test", "calculator/*.test.js"], { cwd: repo, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" });
{
  const first = testsPass();
  expect(first.status === 0, `the project's own tests do not pass before anything is built (status ${first.status}${first.error ? `, ${first.error.message}` : ""}):\n${(first.stdout ?? "").slice(-1200)}\n${(first.stderr ?? "").slice(0, 600)}`);
}

/** Each build's go at its first task: when it began and ended, to tell whether builds really ran at the same time. */
const spans = (runIds) => runIds.map((runId) => runtime.orchestration.listRunDispatches(runId)[0]).map((dispatch) => [dispatch.createdAt, dispatch.endedAt ?? Date.now()]);
const waitForLoops = async (loops) => {
  await waitFor("every build to end", () => loops.every((loop) => runtime.orchestration.getLoop(loop.loopId)?.state !== "running"), 1_200_000);
  await runtime.reviewLoop.quiet();
  for (const loop of loops) {
    const ended = runtime.orchestration.getLoop(loop.loopId);
    expect(ended.state === "approved", `"${loop.title}" ended ${ended.state} (${ended.endedReason})`);
  }
};

let runtime = open();
await runtime.start();

try {
  const lead = value(await runtime.sessions.open({ agentName: "Lead", runnerKind: runner.kind, cwd: repo }));

  await cell("parallel", async () => {
    const loops = SLICES.map((slice) => {
      const specPath = `.relay/milestones/PT/${slice.file}`;
      const started = value(
        runtime.reviewLoop.start(lead.id, {
          title: `PT · ${slice.title}`,
          spec: `Build the roadmap slice specified in ${specPath}. Read the spec first: it says what to build and what done means. Change only the files it names. When you are done, report with report_done.`,
          builder: "Coder",
          reviewers: [{ agent: "Reviewer" }],
          lanes: slice.lanes,
          specPath,
        }),
      );
      return { ...started, title: slice.title, lanes: slice.lanes };
    });
    await waitForLoops(loops);
    const times = spans(loops.map((loop) => loop.runId));
    const together = Math.max(...times.map((span) => span[0])) < Math.min(...times.map((span) => span[1]));
    expect(together, "the three builds did not run at the same time");
    // Added to the project one after another, each combined with what came before and tested again
    for (const loop of loops) {
      const landed = value(await runtime.request("run.land", { runId: loop.runId }));
      expect(landed.state === "added", `adding "${loop.title}": ${landed.state} ${landed.text}`);
    }
    for (const lane of SLICES.flatMap((slice) => slice.lanes)) {
      expect(existsSync(join(repo, lane)), `${lane} is not in the project`);
    }
    expect(/percentOf/.test(readFileSync(join(repo, "calculator", "percent.js"), "utf8")), "the third build did not follow its spec (which was not committed): no percentOf in percent.js");
    const tests = testsPass();
    expect(tests.status === 0, `the project's tests fail once all three are added:\n${tests.stdout.slice(-800)}`);
    const tested = loops.map((loop) => runtime.orchestration.listChecks(loop.runId).filter((check) => check.state === "passed").length);
    return `3 builds ran at the same time, all approved, all added one after another (test runs that passed per build: ${tested.join(", ")}); the project's tests pass`;
  });

  await cell("clash", async () => {
    const before = git("rev-parse", "HEAD").trim();
    const loops = ["first", "second"].map((which) => ({
      ...value(
        runtime.reviewLoop.start(lead.id, {
          title: `Notes (${which})`,
          spec: `Create the file calculator/NOTES.md containing exactly this one line: "Notes written by the ${which} build." Change nothing else. When you are done, report with report_done.`,
          builder: "Coder",
          reviewers: [{ agent: "Reviewer" }],
          lanes: ["calculator/NOTES.md"],
        }),
      ),
      which,
    }));
    await waitForLoops(loops.map((loop) => ({ ...loop, title: `Notes (${loop.which})` })));
    const first = value(await runtime.request("run.land", { runId: loops[0].runId }));
    expect(first.state === "added", `adding the first: ${first.state} ${first.text}`);
    const second = value(await runtime.request("run.land", { runId: loops[1].runId }));
    expect(second.state === "clash", `the second was ${second.state}, not stopped as a clash (${second.text})`);
    expect(second.files.includes("calculator/NOTES.md"), `the clash names ${JSON.stringify(second.files)}`);
    // The project holds the first's line and nothing half-merged; the second's work is whole in its own copy
    expect(/first build/.test(readFileSync(join(repo, "calculator", "NOTES.md"), "utf8")), "the project's NOTES.md is not the first build's");
    expect(git("status", "--porcelain", "--", "calculator").trim() === "", "the project's calculator folder is left changed");
    expect(!existsSync(join(repo, ".git", "MERGE_HEAD")), "a merge was left half done in the project");
    const copy = runtime.worktrees.get(runtime.orchestration.getRun(loops[1].runId).worktreeId);
    expect(copy?.state === "ready" && /second build/.test(readFileSync(join(copy.path, "calculator", "NOTES.md"), "utf8")), "the second build's work is not whole in its own copy");
    return `the first was added; the second stopped as a clash on calculator/NOTES.md with the project as it was (${before.slice(0, 7)} → ${git("rev-parse", "HEAD").trim().slice(0, 7)}) and its own work kept`;
  });
} catch (error) {
  console.log(`STOPPED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await runtime.shutdown().catch(() => undefined);
  const warnings = [...new Set(logged.filter((line) => line.level === "warn").map((line) => line.event))];
  console.log(`\nWarnings logged: ${warnings.join(", ") || "none"}`);
  console.log(`${results.filter((result) => result.ok).length} of ${results.length} cells passed for ${which}.`);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(results.every((result) => result.ok) ? 0 : 1);
