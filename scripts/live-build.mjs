// The live build (milestone G): what the live matrix does not cover, against a REAL runner. A build,
// tested and reviewed by real agents, cut off by closing the window part-way and carried on; its work
// added to the project; an agent interrupted with a message; a question asked of another agent.
// It spends about ten short replies of the owner's subscription, so it is never part of `npm test`
// and is run only with the owner's yes.
//
//   npm run compile-tests && node scripts/live-build.mjs claude
//   node scripts/live-build.mjs antigravity [build|interrupt|consult]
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
const which = process.argv[2];
const runner = RUNNERS[which];
if (!runner) {
  console.error(`Usage: node scripts/live-build.mjs <${Object.keys(RUNNERS).join("|")}> [build|interrupt|consult]`);
  process.exit(1);
}
const only = process.argv.slice(3);

const require = createRequire(import.meta.url);
const { Runtime } = require(join(root, "out", "runtime", "Runtime.js"));

// A tiny project with real tests
const dir = mkdtempSync(join(tmpdir(), "relay-live-build-"));
const repo = join(dir, "ws");
mkdirSync(join(repo, ".relay"), { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "live@localhost");
git("config", "user.name", "Live build");
writeFileSync(join(repo, "sum.js"), "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n");
writeFileSync(join(repo, "sum.test.js"), "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('./sum');\n\ntest('adds', () => {\n  assert.equal(add(2, 3), 5);\n});\n");
writeFileSync(join(repo, ".relay", "rules.md"), "check-command: node --test\n");
git("add", "-A");
git("commit", "-q", "-m", "start");

const AGENTS = ["Lead", "Coder", "Reviewer"];
const logged = [];
const log = { info: (event, facts = {}) => logged.push({ level: "info", event, facts }), warn: (event, facts = {}) => logged.push({ level: "warn", event, facts }) };
const mcpEnv = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {};
const open = () =>
  new Runtime({
    storePath: join(dir, "relay.db"),
    log,
    clientInfo: { name: "relay-live-build", version: "0" },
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

let runtime = open();
await runtime.start();

try {
  await cell("build", async () => {
    const lead = value(await runtime.sessions.open({ agentName: "Lead", runnerKind: runner.kind, cwd: repo }));
    const { loopId, runId } = value(
      runtime.reviewLoop.start(lead.id, {
        title: "Add multiply",
        spec: "In sum.js, add a function multiply(a, b) that returns a times b, and export it next to add. In sum.test.js, add one test for it. Change nothing else. When you are done, report with report_done.",
        builder: "Coder",
        reviewers: [{ agent: "Reviewer" }],
        lanes: ["sum.js", "sum.test.js"],
      }),
    );
    // The window closes while the builder is at work
    await waitFor("the builder to be at work", () => {
      const [dispatch] = runtime.orchestration.listRunDispatches(runId);
      return dispatch?.state === "ready" && runtime.journal.listItems(dispatch.sessionId).some((item) => item.kind === "assistant_message" || item.kind === "tool_call" || item.kind === "reasoning");
    });
    const cutAt = runtime.orchestration.listRunDispatches(runId).length;
    await runtime.shutdown();
    runtime = open();
    await runtime.start();
    await waitFor("the build to end", () => runtime.orchestration.getLoop(loopId)?.state !== "running");
    await runtime.reviewLoop.quiet();
    const loop = runtime.orchestration.getLoop(loopId);
    expect(loop.state === "approved", `the build ended ${loop.state} (${loop.endedReason})`);
    const receipt = readFileSync(loop.receiptPath, "utf8");
    expect(/^check-passed: true$/m.test(receipt), "the report does not show the tests passing");
    const told = runtime.orchestration.inbox(lead.id).map((message) => message.subject);
    expect(told.filter((subject) => /^Review loop approved/.test(subject)).length === 1, `the agent in charge was told: ${JSON.stringify(told)}`);
    expect(!told.some((subject) => /stopped|failed|cut off/i.test(subject)), `the agent in charge was told of a stop or failure: ${JSON.stringify(told)}`);
    const landed = value(await runtime.request("run.land", { runId }));
    expect(landed.state === "added", `adding it to the project: ${landed.state} ${landed.text}`);
    expect(/multiply/.test(readFileSync(join(repo, "sum.js"), "utf8")), "sum.js in the project has no multiply");
    const tests = spawnSync(process.execPath, ["--test"], { cwd: repo, env: { ...process.env, ...mcpEnv }, encoding: "utf8" });
    expect(tests.status === 0, `the project's tests fail after it was added:\n${tests.stdout.slice(-600)}`);
    const attempts = runtime.orchestration.listRunDispatches(runId);
    return `cut off after ${cutAt} go(es), carried on, approved on try ${loop.round}, added; ${attempts.length} goes at tasks in all`;
  });

  await cell("interrupt", async () => {
    const chat = value(await runtime.sessions.open({ agentName: "Coder", runnerKind: runner.kind, cwd: repo }));
    value(runtime.sessions.send(chat.id, { source: "user", text: "Without using any tools, write the numbers from 1 to 300, one per line. Nothing else." }));
    await waitFor("the reply to be under way", () => runtime.journal.listItems(chat.id).some((item) => item.kind === "assistant_message" && String(item.payload.text).length > 20), 180_000);
    value(await runtime.request("session.interrupt", { sessionId: chat.id, text: "Stop that. Reply with the single word KIWI and nothing else." }));
    await runtime.sessions.settled(chat.id);
    const turns = runtime.journal.listTurns(chat.id);
    expect(turns[0].state === "stopped" && turns[0].stopReason === "steered", `the first reply ended ${turns[0].state} (${turns[0].stopReason})`);
    const last = turns.at(-1);
    const said = runtime.journal.listItems(chat.id).filter((item) => item.turnId === last.id && item.kind === "assistant_message").map((item) => String(item.payload.text)).join("");
    expect(/KIWI/i.test(said), `after the interrupt it said: ${said.slice(0, 120)}`);
    await runtime.sessions.close(chat.id);
    return `stopped where it was, and answered the interrupt (${turns.length} replies)`;
  });

  await cell("consult", async () => {
    const lead = value(await runtime.sessions.open({ agentName: "Lead", runnerKind: runner.kind, cwd: repo }));
    value(runtime.sessions.send(lead.id, { source: "user", text: 'Use the consult tool from the relay server to ask the agent Reviewer this question: "Which file in this project defines add? Answer with the file name only." Then end your turn. When the answer arrives, reply with the file name only.' }));
    await waitFor("the answer to arrive", () => runtime.orchestration.inbox(lead.id).some((message) => /answered your question/.test(message.subject)));
    const mail = runtime.orchestration.inbox(lead.id).find((message) => /answered your question/.test(message.subject));
    expect(/sum\.js/.test(mail.body), `the answer was: ${mail.body.slice(0, 160)}`);
    const run = runtime.orchestration.listRuns().find((candidate) => candidate.objective.startsWith("A question for "));
    expect(run?.state === "completed", `the question's job is ${run?.state}`);
    const asked = runtime.journal.listSessions().find((session) => session.agentName === "Reviewer" && session.runner?.lookOnly);
    expect(!!asked, "the agent asked was not held to read only");
    await runtime.sessions.settled(lead.id);
    return "asked, answered, and the question's job closed; the one asked was read only";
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
