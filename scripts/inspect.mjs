// A read-only look at a workspace's Relay store (the rewrite's replacement for attach.mjs): sessions,
// turns, runs, tasks, dispatches, checks, loops, mail and processes, as ids, states, counts and times.
// It never prints conversation content: items are counted by kind, messages by type.
//
//   npm run inspect                      the most recently used store on this machine
//   npm run inspect -- --project relay   the store of the workspace whose folder name contains "relay"
//   npm run inspect -- --db <relay.db>   a store by path
//   npm run inspect -- --session <id>    one session's turns and item counts
//   npm run inspect -- --run <id>        one run's tasks, attempts, checks, reviews and gates
//
// It needs a Node with node:sqlite; with an older one it runs itself again on VS Code's own Node.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let sqlite;
try {
  sqlite = await import("node:sqlite");
} catch {
  const code = process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  if (process.env.RELAY_INSPECT_AGAIN || !existsSync(code)) {
    console.error("This needs Node 22.13 or newer (node:sqlite).");
    process.exit(1);
  }
  const again = spawnSync(code, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", RELAY_INSPECT_AGAIN: "1" }, stdio: "inherit" });
  process.exit(again.status ?? 1);
}

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

/** Every workspace store on this machine, with the folder it belongs to. */
function stores() {
  const roots = [join(homedir(), "Library", "Application Support", "Code", "User", "workspaceStorage"), join(homedir(), ".config", "Code", "User", "workspaceStorage"), join(homedir(), ".relay", "vscode-dev", "user", "User", "workspaceStorage")];
  const found = [];
  for (const root of roots.filter(existsSync)) {
    for (const entry of readdirSync(root)) {
      const db = join(root, entry, "shepless.relay", "relay.db");
      if (!existsSync(db)) {
        continue;
      }
      let folder = "";
      try {
        folder = decodeURIComponent(JSON.parse(readFileSync(join(root, entry, "workspace.json"), "utf8")).folder ?? "").replace(/^file:\/\//, "");
      } catch {
        // no workspace.json: listed without its folder
      }
      found.push({ db, folder, used: statSync(db).mtimeMs });
    }
  }
  return found.sort((a, b) => b.used - a.used);
}

let dbPath = flag("--db");
if (!dbPath) {
  const all = stores();
  const wanted = flag("--project");
  const picked = wanted ? all.find((store) => store.folder.toLowerCase().includes(wanted.toLowerCase())) : all[0];
  if (!picked) {
    console.error(wanted ? `No Relay store for a workspace matching "${wanted}".` : "No Relay store found on this machine.");
    if (all.length) {
      console.error(`Stores: ${all.map((store) => store.folder || store.db).join(", ")}`);
    }
    process.exit(1);
  }
  dbPath = picked.db;
  console.log(`Workspace: ${picked.folder || "(unknown folder)"}`);
}
console.log(`Store: ${dbPath}\n`);

// Opened read-only: looking never changes anything
const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
const rows = (sql, ...params) => db.prepare(sql).all(...params);
const time = (ms) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : "—");
const table = (title, list, columns) => {
  console.log(`${title} (${list.length})`);
  if (!list.length) {
    return console.log("  none\n");
  }
  const widths = columns.map((column) => Math.max(column.length, ...list.map((row) => String(row[column] ?? "—").length)));
  const line = (cells) => `  ${cells.map((cell, index) => String(cell ?? "—").padEnd(widths[index])).join("  ")}`;
  console.log(line(columns));
  for (const row of list) {
    console.log(line(columns.map((column) => row[column])));
  }
  console.log("");
};

const version = db.prepare("PRAGMA user_version").get().user_version;
console.log(`Schema version: ${version}\n`);

const sessionId = flag("--session");
const runId = flag("--run");
if (sessionId) {
  table("Turns", rows("SELECT ordinal, id, source, state, stop_reason AS reason, started_at, ended_at FROM turns WHERE session_id = ? ORDER BY ordinal", sessionId).map((turn) => ({ ...turn, started_at: time(turn.started_at), ended_at: time(turn.ended_at) })), ["ordinal", "id", "source", "state", "reason", "started_at", "ended_at"]);
  table("Items by kind (counts only)", rows("SELECT kind, COUNT(*) AS items, SUM(revision) AS writes, SUM(LENGTH(payload_json)) AS bytes FROM items WHERE session_id = ? GROUP BY kind ORDER BY kind", sessionId), ["kind", "items", "writes", "bytes"]);
  table("Processes", rows("SELECT pid, state, command_hash AS command, recorded_at, closed_at FROM processes WHERE session_id = ? ORDER BY recorded_at", sessionId).map((process) => ({ ...process, recorded_at: time(process.recorded_at), closed_at: time(process.closed_at) })), ["pid", "state", "command", "recorded_at", "closed_at"]);
  table("Knowledge delivered", rows("SELECT pack_name AS pack, pack_hash AS hash, delivered_at FROM knowledge_deliveries WHERE session_id = ? ORDER BY delivered_at", sessionId).map((delivery) => ({ ...delivery, delivered_at: time(delivery.delivered_at) })), ["pack", "hash", "delivered_at"]);
} else if (runId) {
  table("Tasks", rows("SELECT id, role, state FROM tasks WHERE run_id = ? ORDER BY created_at", runId), ["id", "role", "state"]);
  table("Attempts", rows("SELECT d.task_id AS task, d.attempt, d.agent_name AS agent, d.state, d.outcome, d.last_error AS error, d.session_id AS session FROM dispatches d JOIN tasks t ON t.id = d.task_id WHERE t.run_id = ? ORDER BY d.created_at", runId), ["task", "attempt", "agent", "state", "outcome", "error", "session"]);
  table("Checks", rows("SELECT state, exit_code AS exit, pass_count AS passed, fail_count AS failed, SUBSTR(tree_stamp, 1, 12) AS tree, started_at FROM checks WHERE run_id = ? ORDER BY started_at", runId).map((check) => ({ ...check, started_at: time(check.started_at) })), ["state", "exit", "passed", "failed", "tree", "started_at"]);
  table("Reviews", rows("SELECT reviewer_agent AS reviewer, shard, round, verdict, SUBSTR(tree_stamp, 1, 12) AS tree FROM reviews WHERE run_id = ? ORDER BY created_at", runId), ["reviewer", "shard", "round", "verdict", "tree"]);
  table("Loops", rows("SELECT id, kind, state, round, max_rounds AS max, ended_reason AS reason FROM loops WHERE run_id = ? ORDER BY created_at", runId), ["id", "kind", "state", "round", "max", "reason"]);
  table("Gates", rows("SELECT g.id, g.state, g.resolved_by AS by FROM gates g JOIN tasks t ON t.id = g.task_id WHERE t.run_id = ? ORDER BY g.created_at", runId), ["id", "state", "by"]);
  table("Mail by type (counts only)", rows("SELECT type, COUNT(*) AS messages, SUM(delivered_at IS NULL) AS undelivered, SUM(read = 0) AS unread FROM messages WHERE run_id = ? GROUP BY type ORDER BY type", runId), ["type", "messages", "undelivered", "unread"]);
} else {
  table(
    "Sessions",
    rows("SELECT s.id, s.agent_name AS agent, s.runner_kind AS runner, s.state, s.parent_session_id AS parent, (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turns, (SELECT COUNT(*) FROM items i WHERE i.session_id = s.id) AS items, s.updated_at FROM sessions s ORDER BY s.updated_at DESC LIMIT 40").map((session) => ({ ...session, updated_at: time(session.updated_at) })),
    ["id", "agent", "runner", "state", "parent", "turns", "items", "updated_at"],
  );
  table("Runs", rows("SELECT r.id, r.state, r.spec_path AS spec, (SELECT COUNT(*) FROM tasks t WHERE t.run_id = r.id) AS tasks, r.worktree_id AS worktree, r.created_at FROM runs r ORDER BY r.created_at DESC LIMIT 20").map((run) => ({ ...run, created_at: time(run.created_at) })), ["id", "state", "spec", "tasks", "worktree", "created_at"]);
  table("Processes still recorded as running", rows("SELECT pid, session_id AS session, state, recorded_at FROM processes WHERE state != 'exited' ORDER BY recorded_at").map((process) => ({ ...process, recorded_at: time(process.recorded_at) })), ["pid", "session", "state", "recorded_at"]);
  if (version >= 5) {
    table("Worktrees", rows("SELECT id, state, step, branch, run_id AS run FROM worktrees WHERE state != 'removed' ORDER BY created_at"), ["id", "state", "step", "branch", "run"]);
  }
  console.log("More: --session <id> for a session's turns, --run <id> for a run's tasks and evidence.");
}
db.close();
