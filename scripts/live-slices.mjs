// The live slice workflow: the whole path of docs/design/slice-workflow.md against a REAL runner.
// A milestone of three slices, built in parallel by real agents, all changing the same lines of the same
// two files, so that merging them clashes for real: each is built, tested and reviewed, its clash is
// settled by its builder, it is merged into the milestone's branch, and the milestone into main. Then the
// product is "run" from its recipe. Nothing is asked of the user on the way.
// It spends roughly a dozen short replies of the owner's subscription, so it is never part of `npm test`
// and is run only with the owner's yes.
//
//   npm run compile-tests && node scripts/live-slices.mjs antigravity
//   node scripts/live-slices.mjs claude
//
// Everything it writes goes to a temporary folder: its own store, a scratch git repository, worktrees.

import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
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
const runner = RUNNERS[process.argv[2]];
if (!runner) {
  console.error(`Usage: node scripts/live-slices.mjs <${Object.keys(RUNNERS).join("|")}>`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { Runtime } = require(join(root, "out", "runtime", "Runtime.js"));

// A tiny project with real tests, and a run recipe
const dir = mkdtempSync(join(tmpdir(), "relay-live-slices-"));
const repo = join(dir, "ws");
mkdirSync(join(repo, ".relay"), { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "live@localhost");
git("config", "user.name", "Live slices");
writeFileSync(join(repo, "sum.js"), "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n");
writeFileSync(join(repo, "sum.test.js"), "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('./sum');\n\ntest('adds', () => {\n  assert.equal(add(2, 3), 5);\n});\n");
writeFileSync(join(repo, ".relay", "rules.md"), "check-command: node --test\n");
writeFileSync(join(repo, ".relay", "run.json"), JSON.stringify({ start: "node -e \"require('fs').writeFileSync('.running','up')\"", stop: "node -e \"require('fs').rmSync('.running',{force:true})\"", url: "http://localhost:0" }));
writeFileSync(join(repo, ".gitignore"), ".running\n");
git("add", "-A");
git("commit", "-q", "-m", "start");

const SLICES = [
  { spec: ".relay/milestones/maths/01-multiply.md", title: "01 Multiply", name: "multiply", does: "returns a times b", check: "multiply(2, 3) is 6" },
  { spec: ".relay/milestones/maths/02-subtract.md", title: "02 Subtract", name: "subtract", does: "returns a minus b", check: "subtract(5, 3) is 2" },
  { spec: ".relay/milestones/maths/03-divide.md", title: "03 Divide", name: "divide", does: "returns a divided by b", check: "divide(6, 3) is 2" },
];
const MILESTONE = { key: "maths", title: "Maths", slices: SLICES.map((slice) => slice.spec), titles: Object.fromEntries(SLICES.map((slice) => [slice.spec, slice.title])) };

const AGENTS = ["Lead", "Coder", "Reviewer"];
const logged = [];
const log = { info: (event, facts = {}) => logged.push({ level: "info", event, facts }), warn: (event, facts = {}) => logged.push({ level: "warn", event, facts }) };
const mcpEnv = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {};
const runtime = new Runtime({
  storePath: join(dir, "relay.db"),
  log,
  clientInfo: { name: "relay-live-slices", version: "0" },
  agents: () => AGENTS.map((name) => ({ name, runnerKind: runner.kind, handoffs: name === "Lead" ? ["Coder", "Reviewer"] : [] })),
  launchFor: () => ({ command: runner.command, args: runner.args, shell: "login" }),
  mcpServer: { script: join(root, "out", "mcp", "server.js"), command: process.execPath, env: mcpEnv },
  worktreesHome: join(dir, "worktrees"),
  runnerCommandFor: (kind) => (kind === runner.kind ? runner.command : undefined),
  permissions: "auto",
  continueAfterRestart: true,
  roadmapFor: () => [MILESTONE],
  settingsFor: (session) => ({ model: process.env.LIVE_MODEL, effort: process.env.LIVE_EFFORT ?? "low", access: session.agentName === "Reviewer" ? "read" : undefined }),
});

const started = Date.now();
const since = () => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s`;
const say = (text) => console.log(`${since()}  ${text}`);
const expect = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const value = (outcome) => {
  expect(outcome.ok, outcome.ok ? "" : (outcome.detail ?? outcome.error?.issues?.[0] ?? outcome.error?.code ?? "refused"));
  return outcome.value;
};
const waitFor = async (what, check, ms) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
};

await runtime.start();
// Every change of a slice's or the milestone's state, as it happens
const seen = new Map();
const watch = () => {
  for (const slice of SLICES) {
    const record = runtime.sliceRecords.get(repo, slice.spec);
    const line = record ? `${record.state}${record.reason ? `: ${record.reason}` : ""}${record.state === "merging" ? ` ${runtime.sliceRecords.view(record).detail}` : ""}` : "planned";
    if (seen.get(slice.spec) !== line) {
      seen.set(slice.spec, line);
      say(`${slice.title.padEnd(12)} ${line}`);
    }
  }
  const milestone = runtime.milestones.get(repo, MILESTONE.key);
  const line = milestone ? `${milestone.state}${milestone.reason ? `: ${milestone.reason}` : ""}` : "not started";
  if (seen.get("milestone") !== line) {
    seen.set("milestone", line);
    say(`${"Milestone".padEnd(12)} ${line}`);
  }
};
const watching = setInterval(watch, 500);

let failed = "";
try {
  const lead = value(await runtime.sessions.open({ agentName: "Lead", runnerKind: runner.kind, cwd: repo }));
  // All three at once
  const jobs = SLICES.map((slice) =>
    value(
      runtime.reviewLoop.start(lead.id, {
        title: slice.title,
        spec: `In sum.js, add a function ${slice.name}(a, b) that ${slice.does}, and add it to the module.exports object next to add. In sum.test.js, import it in the existing require line and add one test (${slice.check}). Change nothing else: other work is adding other functions to the same files at the same time. When you are done, report with report_done.`,
        builder: "Coder",
        reviewers: [{ agent: "Reviewer" }],
        lanes: ["sum.js", "sum.test.js"],
        specPath: slice.spec,
        // (the coordinator's chat is not woken to comment on each: its replies are not what is being tested)
        silent: true,
      }),
    ),
  );
  say(`started ${jobs.length} slices in parallel on ${runner.kind}`);
  await waitFor("every slice to be done or to have failed", () => SLICES.every((slice) => ["done", "failed"].includes(runtime.sliceRecords.get(repo, slice.spec)?.state ?? "")), 40 * 60_000);
  watch();
  const records = SLICES.map((slice) => runtime.sliceRecords.get(repo, slice.spec));
  expect(records.every((record) => record.state === "done"), `not every slice is done: ${records.map((record) => `${record.specPath.split("/").pop()} ${record.state}${record.reason ? ` (${record.reason})` : ""}`).join("; ")}`);
  expect(records.every((record) => record.mergedInto === "milestone/maths"), `not every slice was merged into milestone/maths: ${records.map((record) => record.mergedInto).join(", ")}`);
  await waitFor("the milestone to be merged or to have failed", () => ["done", "failed"].includes(runtime.milestones.get(repo, MILESTONE.key)?.state ?? ""), 15 * 60_000);
  watch();
  const milestone = runtime.milestones.get(repo, MILESTONE.key);
  expect(milestone.state === "done", `the milestone is ${milestone.state}: ${milestone.reason}`);

  // In main: all three functions, exported, tested, and the tests pass for real
  const source = readFileSync(join(repo, "sum.js"), "utf8");
  const tests = readFileSync(join(repo, "sum.test.js"), "utf8");
  for (const slice of SLICES) {
    expect(new RegExp(`function ${slice.name}\\b`).test(source), `sum.js in main has no ${slice.name}()`);
    expect(new RegExp(`\\b${slice.name}\\b`).test(tests), `sum.test.js in main does not test ${slice.name}`);
  }
  expect(!/^(<{7}|>{7}) /m.test(source + tests), "a conflict marker is left in main");
  const exported = require(join(repo, "sum.js"));
  expect(exported.multiply?.(2, 3) === 6 && exported.subtract?.(5, 3) === 2 && exported.divide?.(6, 3) === 2 && exported.add?.(2, 3) === 5, "sum.js in main does not export four working functions");
  const tested = spawnSync("node", ["--test"], { cwd: repo, encoding: "utf8" });
  expect(tested.status === 0, `the tests fail in main:\n${tested.stdout.slice(-600)}`);
  expect(/^Milestone: Maths$/m.test(git("log", "--format=%s", "-30")), "main has no merge of the milestone");

  // Nothing left behind, nothing asked of the user, one line and one receipt per slice
  expect(git("branch", "--list", "milestone/*", "slice/*").trim() === "", `branches are left: ${git("branch", "--list", "milestone/*", "slice/*").trim()}`);
  expect(runtime.worktrees.list().every((worktree) => worktree.state !== "ready"), "a worktree is left");
  expect(git("status", "--porcelain").trim() === "", `main has uncommitted changes:\n${git("status", "--porcelain")}`);
  const asked = runtime.journal.listItems(lead.id).filter((item) => item.kind === "question");
  expect(asked.length === 0, `the user was asked ${asked.length} question(s)`);
  const lines = runtime.journal.listItems(lead.id).filter((item) => item.payload.noticeKind === "slice_result");
  expect(lines.length === 3 && lines.every((item) => item.payload.state === "done"), `the chat has ${lines.length} slice lines`);
  for (const slice of SLICES) {
    const receipt = join(repo, ".relay", "reports", `slice-${slice.spec.split("/").pop().replace(/\.md$/, "")}.md`);
    expect(existsSync(receipt) && /^Result:\s+Done, merged into milestone\/maths as [0-9a-f]{7,}/m.test(readFileSync(receipt, "utf8")), `no proper receipt at ${receipt}`);
  }
  const settled = jobs.flatMap((job) => runtime.orchestration.listTasks(job.runId)).filter((task) => task.title.startsWith("Settle a clash"));
  const tries = jobs.map((job) => runtime.orchestration.listLoops(job.runId).at(-1)?.round);
  say(`all three slices done and merged; ${settled.length} clash${settled.length === 1 ? "" : "es"} settled by a builder; tries per slice: ${tries.join(", ")}; tests pass in main`);
  console.log(lines.map((item) => `        ${item.payload.title}: ${item.payload.text}`).join("\n"));
  console.log(readFileSync(join(repo, ".relay", "reports", "slice-01-multiply.md"), "utf8"));

  // The product, run from its recipe
  const run = value(await runtime.request("product.start", { project: repo, target: "main" }));
  expect(run.run?.state === "running" && existsSync(join(repo, ".running")), `the product did not start: ${run.run?.reason}`);
  const stopped = value(await runtime.request("product.stop", { project: repo }));
  expect(stopped.run?.state === "stopped" && !existsSync(join(repo, ".running")), "the product did not stop");
  say("the product started and stopped from its recipe");
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  clearInterval(watching);
  const warnings = logged.filter((line) => line.level === "warn");
  if (warnings.length) {
    console.log(`\nWarnings Relay logged (${warnings.length}): ${[...new Set(warnings.map((line) => line.event))].join(", ")}`);
  }
  await runtime.shutdown().catch(() => undefined);
  const left = logged.filter((line) => line.event === "process.recorded").length;
  console.log(`\n${failed ? `FAIL  ${failed}` : "PASS  the whole slice workflow, with real agents"}  (${since().trim()}, ${left} processes started)`);
  if (failed) {
    console.log(`\nKept for a look: ${dir}`);
  } else {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}
