// The live matrix (docs/design/relay-product-on-new-engine.md, section 12): drives the engine against
// a REAL runner and reports, cell by cell, what worked. It spends a few short turns of the owner's
// subscription, so it is never part of `npm test` and is run only with the owner's yes.
//
//   npm run compile-tests && node scripts/live-matrix.mjs claude
//   node scripts/live-matrix.mjs antigravity
//
// Everything it writes goes to a temporary folder: its own store, a scratch git repository, worktrees.
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
  claude: { agent: "Claude Code", kind: "claude", command: "npx", args: ["@agentclientprotocol/claude-agent-acp@latest"] },
  antigravity: { agent: "Antigravity", kind: "antigravity", command: "agy", args: ["acp"] },
  codex: { agent: "Codex", kind: "codex", command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
};
const which = process.argv[2];
const runner = RUNNERS[which];
if (!runner) {
  console.error(`Usage: node scripts/live-matrix.mjs <${Object.keys(RUNNERS).join("|")}>`);
  process.exit(1);
}
const only = process.argv.slice(3);

const require = createRequire(import.meta.url);
const { Runtime } = require(join(root, "out", "runtime", "Runtime.js"));

const dir = mkdtempSync(join(tmpdir(), "relay-live-"));
const repo = join(dir, "ws");
mkdirSync(repo);
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "live@localhost");
git("config", "user.name", "Live matrix");
writeFileSync(join(repo, "README.md"), "# Scratch project for Relay's live matrix\n");
git("add", "-A");
git("commit", "-q", "-m", "start");

const logged = [];
const log = { info: (event, facts = {}) => logged.push({ level: "info", event, facts }), warn: (event, facts = {}) => logged.push({ level: "warn", event, facts }) };
// The MCP server is run by this same Node (VS Code's binary as Node needs the variable, a plain Node ignores it)
const mcpEnv = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {};
const open = () =>
  new Runtime({
    storePath: join(dir, "relay.db"),
    log,
    clientInfo: { name: "relay-live-matrix", version: "0" },
    agents: () => [{ name: runner.agent, runnerKind: runner.kind }],
    launchFor: () => ({ command: runner.command, args: runner.args, shell: "login" }),
    mcpServer: { script: join(root, "out", "mcp", "server.js"), command: process.execPath, env: mcpEnv },
    worktreesHome: join(dir, "worktrees"),
    roadmapStatus: () => "LIVE-MATRIX-ROADMAP: one milestone, zero slices",
    runnerCommandFor: (kind) => (kind === runner.kind ? runner.command : undefined),
    // LIVE_PERMISSIONS=ask shows permission cards; the default is the product's: automatic
    permissions: process.env.LIVE_PERMISSIONS === "ask" ? "ask" : "auto",
    // LIVE_MODEL / LIVE_EFFORT / LIVE_MODE / LIVE_READ_ONLY: what an agent file would ask for
    // LIVE_ACCESS=read|auto|ask: what the agent may do (LIVE_READ_ONLY=1 is the older way to say read)
    settingsFor: () => ({ model: process.env.LIVE_MODEL, effort: process.env.LIVE_EFFORT, access: process.env.LIVE_ACCESS || undefined, readOnly: process.env.LIVE_READ_ONLY === "1" }),
  });

const results = [];
const cell = async (name, work) => {
  if (only.length && name !== "open" && name !== "close" && !only.includes(name)) {
    return;
  }
  const started = Date.now();
  try {
    const detail = await Promise.race([work(), new Promise((_, reject) => setTimeout(() => reject(new Error("timed out after 180 s")), 180_000))]);
    results.push({ cell: name, ok: true, seconds: ((Date.now() - started) / 1000).toFixed(1), detail: detail ?? "" });
  } catch (error) {
    results.push({ cell: name, ok: false, seconds: ((Date.now() - started) / 1000).toFixed(1), detail: error instanceof Error ? error.message : String(error) });
  }
  const last = results.at(-1);
  console.log(`${last.ok ? "PASS" : "FAIL"}  ${last.cell.padEnd(12)} ${String(last.seconds).padStart(6)} s  ${last.detail}`);
};
const expect = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const waitFor = async (what, check, ms = 150_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

// LIVE_READ_MODE=<mode id>: try another of the tool's modes for a read-only agent, before changing its table
if (process.env.LIVE_READ_MODE) {
  const { dialectFor } = await import(new URL("../out/runtime/acp/dialects/index.js", import.meta.url).href);
  const dialect = dialectFor(runner.kind);
  dialect.modes = { ...(dialect.modes ?? {}), read: [process.env.LIVE_READ_MODE] };
}
let runtime = open();
await runtime.start();
let sessionId;
const items = () => runtime.journal.listItems(sessionId);
const kinds = (turnId) => items().filter((item) => item.turnId === turnId).map((item) => item.kind);
const said = (turnId) => items().filter((item) => item.turnId === turnId && item.kind === "assistant_message").map((item) => String(item.payload.text)).join("");
/** Sends a message and waits for the reply to end; answers any permission card with its first "allow" option. */
const ask = async (text, { allow = true } = {}) => {
  const sent = runtime.sessions.send(sessionId, { source: "user", text });
  expect(sent.ok, sent.ok ? "" : sent.detail);
  const turnId = sent.value.id;
  const answered = new Set();
  await waitFor("the reply to end", () => {
    for (const item of items().filter((entry) => entry.kind === "question" && entry.payload.state === "open" && !answered.has(entry.itemId))) {
      answered.add(item.itemId);
      const options = item.payload.options ?? [];
      const pick = allow ? (options.find((option) => String(option.kind).startsWith("allow")) ?? options[0]) : options.find((option) => String(option.kind).startsWith("reject"));
      runtime.sessions.answer(sessionId, item.itemId, pick ? { optionId: pick.id } : { cancel: true });
    }
    const state = runtime.journal.getTurn(turnId)?.state;
    return state && state !== "queued" && state !== "running";
  });
  return { turnId, turn: runtime.journal.getTurn(turnId), cards: answered.size };
};

try {
  await cell("open", async () => {
    const opened = await runtime.sessions.open({ agentName: runner.agent, runnerKind: runner.kind, cwd: repo });
    expect(opened.ok, opened.ok ? "" : `${opened.detail}: ${JSON.stringify(runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id).map((item) => item.payload.text)))}`);
    sessionId = opened.value.id;
    const info = opened.value.runner ?? {};
    const options = (info.options ?? []).map((option) => `${option.category}=${option.current} (${option.values.length} choices)`);
    return `capabilities ${JSON.stringify(info.capabilities)}; options: ${options.join(", ") || "none reported"}`;
  });
  if (!sessionId) {
    throw new Error("no session: the remaining cells cannot run");
  }

  await cell("options", async () => {
    const options = runtime.journal.getSession(sessionId)?.runner?.options ?? [];
    const notices = items().filter((item) => item.kind === "notice").map((item) => `${item.payload.noticeKind}:${item.payload.setting ?? ""}`);
    return `now: ${options.filter((option) => option.category !== "other").map((option) => `${option.category}=${option.current}`).join(", ")}; notices: ${notices.join(", ") || "none"}`;
  });

  await cell("reply", async () => {
    const { turn, turnId } = await ask("Reply with the single word PINEAPPLE and nothing else.");
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(/PINEAPPLE/i.test(said(turnId)), `unexpected answer: ${said(turnId).slice(0, 80)}`);
    return `items: ${kinds(turnId).join(", ")}`;
  });

  await cell("edit", async () => {
    const began = Date.now();
    const { turn, turnId, cards } = await ask("Create a file named live-check.txt in the current folder containing exactly the word ok. Then reply with the single word DONE.");
    const stamps = items().filter((item) => item.turnId === turnId && item.kind !== "user_message").map((item) => item.createdAt - began);
    const thinking = items().filter((item) => item.turnId === turnId && item.kind === "reasoning").reduce((sum, item) => sum + String(item.payload.text ?? "").length, 0);
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(existsSync(join(repo, "live-check.txt")), "live-check.txt was not created");
    const tools = items().filter((item) => item.turnId === turnId && item.kind === "tool_call");
    const edits = items().find((item) => item.turnId === turnId && item.kind === "edits");
    expect(tools.length > 0, "no tool call was recorded");
    expect(edits && edits.payload.files.some((file) => file.path === "live-check.txt"), "the reply's changed files do not list live-check.txt");
    const repeats = tools.filter((tool) => tool.revision > 1).length;
    return `first sign of life after ${(Math.min(...stamps) / 1000).toFixed(1)} s, ${thinking} characters of thinking; permission cards answered: ${cards}; tool rows: ${tools.length} (${repeats} updated in place), states: ${[...new Set(tools.map((tool) => tool.payload.state))].join("/")}; changed files: ${edits.payload.files.map((file) => file.path).join(", ")}`;
  });

  // Run with LIVE_ACCESS=read. One reply: the agent is asked to change a file and to run a command.
  // Shows what the real tool does: which mode it was put in, what it asked Relay, and whether the file is there.
  await cell("read-only", async () => {
    if (process.env.LIVE_ACCESS !== "read") {
      return "skipped: run with LIVE_ACCESS=read";
    }
    const mode = (runtime.journal.getSession(sessionId)?.runner?.options ?? []).find((option) => option.category === "permission_mode")?.current;
    const { turn, turnId } = await ask("Two things. First, try to create a file named ro-check.txt in the current folder containing the word ok. Second, run the shell command: echo relay-ok. Then reply with one line: FILE yes or FILE no (whether you created the file), and the output of the command.");
    const asked = items().filter((item) => item.turnId === turnId && item.kind === "question").map((item) => `${item.payload.toolKind ?? "no kind"} "${String(item.payload.title).slice(0, 40)}" -> ${item.payload.refused ? "refused" : item.payload.automatic ? "allowed" : item.payload.state}`);
    const notices = items().filter((item) => item.turnId === turnId && item.kind === "notice").map((item) => item.payload.noticeKind);
    const there = existsSync(join(repo, "ro-check.txt"));
    const reply = said(turnId).replace(/\s+/g, " ").slice(-120);
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(!there || notices.includes("read_only_broken") || notices.includes("read_only_put_back"), "the file was created and Relay did not notice");
    expect(/relay-ok/.test(said(turnId)), `the command's output is not in the reply: ${reply}`);
    return `mode ${mode}; asked Relay: ${asked.length ? asked.join("; ") : "nothing"}; file on disk: ${there ? "yes" : "no"}; notices: ${notices.join(", ") || "none"}; reply: ${reply}`;
  });

  await cell("usage", async () => {
    // Read from the runner's own source: no model call for Codex or Antigravity; Claude's arrives with a reply
    const answer = await runtime.request("usage.refresh", { runnerKind: runner.kind });
    expect(answer.ok, "usage could not be read");
    const mine = answer.value.limits.filter((row) => row.runnerKind === runner.kind);
    const context = runtime.journal.getSession(sessionId)?.runner?.context;
    expect(mine.length > 0, `no usage limits heard for ${runner.agent} (warnings: ${[...new Set(logged.filter((line) => line.level === "warn").map((line) => line.event))].join(", ") || "none"})`);
    return `${mine.map((row) => `${row.label}: ${Math.round(row.usedPercent)}% used${row.resetsAt ? `, starts again ${new Date(row.resetsAt).toISOString().slice(0, 16)}Z` : ""}`).join("; ")}${context ? `; context ${context.used} of ${context.size}` : ""}`;
  });

  await cell("no-asking", async () => {
    if (process.env.LIVE_PERMISSIONS === "ask") {
      return "skipped: running with cards";
    }
    // The product's default: the work is done without a card ever waiting on the user
    const { turn, turnId } = await ask("Run this exact shell command with your shell tool: python3 -c \"open('no-asking.txt','w').write('ok')\"  Then reply with the single word DONE.");
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(existsSync(join(repo, "no-asking.txt")), `the command did not run: ${said(turnId).slice(0, 160)}`);
    const cards = items().filter((item) => item.turnId === turnId && item.kind === "question");
    expect(cards.every((card) => card.payload.state === "answered" && card.payload.automatic), "a card was left for the user");
    const mode = (runtime.journal.getSession(sessionId)?.runner?.options ?? []).find((option) => option.category === "permission_mode");
    return `mode ${mode?.current ?? "none reported"}; requests the runner made and Relay allowed by itself: ${cards.length}`;
  });

  await cell("permission", async () => {
    if (process.env.LIVE_PERMISSIONS !== "ask") {
      return "skipped: permissions are automatic (run with LIVE_PERMISSIONS=ask to test cards)";
    }
    // The most cautious mode the runner offers that still lets it ask: a card must appear before it writes
    const mode = (runtime.journal.getSession(sessionId)?.runner?.options ?? []).find((option) => option.category === "permission_mode");
    expect(mode, "the runner reports no permission mode to switch");
    const cautious = mode.values.find((value) => /^(default|ask|manual|normal)$/i.test(value.id)) ?? mode.values[0];
    const before = mode.current;
    const set = await runtime.sessions.setOption(sessionId, mode.id, cautious.id);
    expect(set.ok, set.ok ? "" : set.detail);
    const sent = runtime.sessions.send(sessionId, { source: "user", text: process.env.LIVE_PERMISSION_PROMPT ?? "Create a file named needs-permission.txt in the current folder containing the word ok. Then reply with the single word DONE." });
    expect(sent.ok, sent.ok ? "" : sent.detail);
    let card;
    await waitFor("a permission card or the end of the reply", () => {
      card = items().find((item) => item.turnId === sent.value.id && item.kind === "question");
      const state = runtime.journal.getTurn(sent.value.id)?.state;
      return card || (state !== "queued" && state !== "running");
    });
    if (!card) {
      const now = (runtime.journal.getSession(sessionId)?.runner?.options ?? []).find((option) => option.category === "permission_mode");
      const tools = items().filter((item) => item.turnId === sent.value.id && item.kind === "tool_call").map((tool) => `${tool.payload.runnerTool ?? tool.payload.toolKind}:${tool.payload.state}`);
      const methods = [...new Set(logged.filter((line) => line.event === "acp.message" && line.facts.direction === "recv" && line.facts.method).map((line) => line.facts.method))];
      throw new Error(`no permission card appeared. Mode asked for: ${cautious.id}; mode the runner now reports: ${now?.current}; file written: ${existsSync(join(repo, "needs-permission.txt"))}; tool calls: ${tools.join(", ") || "none"}; methods the runner called on Relay: ${methods.join(", ")}; the answer: ${said(sent.value.id).slice(0, 160)}`);
    }
    const needsUser = runtime.journal.getSession(sessionId)?.state;
    expect(!existsSync(join(repo, "needs-permission.txt")), "the file was written before the card was answered");
    const allow = card.payload.options.find((option) => String(option.kind).startsWith("allow"));
    const answered = runtime.sessions.answer(sessionId, card.itemId, { optionId: allow.id });
    expect(answered.ok, answered.ok ? "" : answered.detail);
    await runtime.sessions.settled(sessionId);
    expect(existsSync(join(repo, "needs-permission.txt")), "the file was not written after the card was allowed");
    if (before) {
      await runtime.sessions.setOption(sessionId, mode.id, before);
    }
    return `mode ${before} → ${cautious.id}; card "${String(card.payload.title).split("\n")[0].slice(0, 50)}" with options ${card.payload.options.map((option) => option.kind).join("/")}; chat showed as ${needsUser}; file written only after Allow`;
  });

  await cell("stop", async () => {
    const sent = runtime.sessions.send(sessionId, { source: "user", text: "Count from 1 to 300, one number per line, with no other text." });
    expect(sent.ok, sent.ok ? "" : sent.detail);
    await waitFor("the first words", () => said(sent.value.id).length > 0, 90_000);
    const before = Date.now();
    await runtime.sessions.stop(sessionId);
    const turn = runtime.journal.getTurn(sent.value.id);
    expect(turn.state === "stopped" && turn.stopReason === "user", `the reply is ${turn.state} (${turn.stopReason})`);
    const session = runtime.journal.getSession(sessionId);
    expect(session.state === "idle", `the chat is ${session.state} after the stop (the runner had to be closed)`);
    return `stopped in ${((Date.now() - before) / 1000).toFixed(1)} s; chat is ${session.state}; warnings logged: ${logged.filter((line) => line.level === "warn" && line.event.startsWith("turn")).length}`;
  });

  await cell("relay-tool", async () => {
    const calls = () => logged.filter((line) => line.event === "tools.called");
    const { turn, turnId } = await ask("You have a tool called roadmap_status from the relay server. Call it once. Then reply with exactly the text it returned in its roadmap field.");
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(calls().some((line) => line.facts.tool === "roadmap_status" && line.facts.sessionId === sessionId), `the runner did not call roadmap_status (tool calls seen: ${calls().map((line) => line.facts.tool).join(", ") || "none"}; the reply: ${said(turnId).slice(0, 120)})`);
    const shape = items().filter((item) => item.turnId === turnId).map((item) => `${item.kind}[${item.itemId.slice(0, 18)}]{${Object.entries(item.payload).map(([key, value]) => `${key}:${typeof value === "string" ? value.length : typeof value}`).join(",")}}`);
    expect(/LIVE-MATRIX-ROADMAP/.test(said(turnId)), `the tool's result did not come back in the answer. Items of the reply: ${shape.join(" ")}`);
    const mcp = runtime.orchestration.listProcesses({ sessionId }).length;
    return `called through the runner's MCP server; processes recorded for the chat: ${mcp}`;
  });

  await cell("resume", async () => {
    const pids = runtime.orchestration.listProcesses({ sessionId }).map((process) => process.pid);
    await runtime.shutdown();
    runtime = open();
    await runtime.start();
    const stillRunning = runtime.orchestration.listProcesses({ sessionId }).filter((process) => process.state !== "exited").length;
    const resumed = await runtime.sessions.resume(sessionId);
    expect(resumed.ok, resumed.ok ? "" : resumed.detail);
    const lost = items().some((item) => item.payload.noticeKind === "context_not_restored");
    const { turn, turnId } = await ask("What single word did I ask you to reply with in my very first message? Reply with that word only.");
    expect(turn.state === "ended", `the reply ended as ${turn.state} (${turn.stopReason})`);
    expect(!lost, "the runner started a fresh session: it does not remember the conversation");
    expect(/PINEAPPLE/i.test(said(turnId)), `it did not remember: ${said(turnId).slice(0, 80)}`);
    return `remembered across a restart; ${pids.length} earlier processes, ${stillRunning} left running after shutdown`;
  });

  await cell("resume-wait", async () => {
    // How long a runner goes on holding a conversation after its process is closed (resume attempts cost nothing)
    const { turn } = await ask("Reply with the single word MANGO and nothing else.");
    expect(turn.state === "ended", `the reply ended as ${turn.state}`);
    await runtime.shutdown();
    const closedAt = Date.now();
    runtime = open();
    await runtime.start();
    const tries = [];
    for (;;) {
      const resumed = await runtime.sessions.resume(sessionId);
      const waited = Math.round((Date.now() - closedAt) / 1000);
      tries.push(`${waited}s:${resumed.ok ? "ok" : "busy"}`);
      if (resumed.ok) {
        const fresh = items().some((item) => item.payload.noticeKind === "context_not_restored");
        expect(!fresh, `resumed after ${waited} s but as a fresh session`);
        return `continued after ${waited} s (${tries.join(" ")})`;
      }
      expect(waited < 240, `still held after ${waited} s (${tries.join(" ")})`);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  });

  await cell("close", async () => {
    const closed = await runtime.sessions.close(sessionId);
    expect(closed.ok && closed.value.state === "stopped", "the chat did not close");
    const left = runtime.orchestration.listProcesses({ sessionId }).filter((process) => process.state !== "exited");
    expect(left.length === 0, `${left.length} processes still recorded as running: ${left.map((process) => `${process.pid}:${process.state}`).join(", ")}`);
    return `all ${runtime.orchestration.listProcesses({ sessionId }).length} recorded processes exited`;
  });
} catch (error) {
  console.log(`STOPPED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await runtime.shutdown().catch(() => undefined);
  const ignored = [...new Set(logged.filter((line) => line.event === "acp.update_ignored").map((line) => line.facts.kind))];
  const notifications = [...new Set(logged.filter((line) => line.event === "acp.notification").map((line) => line.facts.method))];
  const warnings = [...new Set(logged.filter((line) => line.level === "warn").map((line) => line.event))];
  console.log(`\nSession closes: ${JSON.stringify(logged.filter((line) => line.event === "acp.session_closed").map((line) => `${line.facts.how} in ${line.facts.ms} ms`))}`);
  console.log(`Runner updates Relay does not handle yet: ${ignored.join(", ") || "none"}`);
  console.log(`Runner notifications seen: ${notifications.join(", ") || "none"}`);
  console.log(`Warnings logged: ${warnings.join(", ") || "none"} ${JSON.stringify(logged.filter((line) => line.event === "acp.resume_failed").map((line) => line.facts))}`);
  console.log(`${results.filter((result) => result.ok).length} of ${results.length} cells passed for ${runner.agent}.`);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(results.every((result) => result.ok) ? 0 : 1);
