// Proves, on a COPY of a project's records, that its plan can be moved into Relay's store (docs/plans/relay-core.md,
// rule 2, stage 4): the records are copied into a temporary folder, the move is run there against a temporary store,
// and it prints either
//
//   identical: N milestones, M slices, K checks
//
// or every difference between what the plan files say and what the store says. The records given are only read:
// nothing is written to them, to ~/.relay or to any project.
//
//   npm run compile-tests && node scripts/prove-plan-move.mjs <records dir>
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "..", "out");
const given = process.argv[2];
if (!given || !existsSync(given) || !statSync(given).isDirectory()) {
  console.error("Give the records folder of a project: node scripts/prove-plan-move.mjs <records dir>");
  process.exit(2);
}
if (!existsSync(join(out, "plan", "PlanStore.js"))) {
  console.error("Relay is not compiled for this yet. Run: npm run compile-tests");
  process.exit(2);
}

// (the store needs a Node with node:sqlite: the one running this, else the one the tests use)
const has = (command, env) => spawnSync(command, ["-e", "require('node:sqlite')"], { env, stdio: "ignore" }).status === 0;
if (!has(process.execPath, process.env)) {
  const code = process.env.RELAY_TEST_VSCODE ?? "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  const other = [process.env.RELAY_TEST_NODE && { command: process.env.RELAY_TEST_NODE, env: process.env }, existsSync(code) && { command: code, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }].filter(Boolean).find(({ command, env }) => has(command, env));
  if (!other) {
    console.error("No Node with node:sqlite found. Use Node 22.13 or newer, or set RELAY_TEST_NODE to one.");
    process.exit(2);
  }
  const again = spawnSync(other.command, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: other.env, stdio: "inherit" });
  process.exit(again.status ?? 1);
}

const require = createRequire(import.meta.url);
const { useRecordsRoot } = require(join(out, "runtime", "records.js"));
const { Runtime } = require(join(out, "runtime", "Runtime.js"));
const { planStore, pagesOf, differences, KEPT } = require(join(out, "plan", "PlanStore.js"));
const { roadmapFromFiles, loadWorkspaceRoadmap } = require(join(out, "roadmap", "Roadmap.js"));
const { listRunReceipts } = require(join(out, "roadmap", "Receipts.js"));
const { PAGE_HEADER } = require(join(out, "shared", "planData.js"));

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "relay-prove-plan-")));
const project = join(tmp, "project");
const records = join(tmp, "records");
let failed = false;
let runtime;
try {
  mkdirSync(project);
  cpSync(resolve(given), records, { recursive: true });
  useRecordsRoot(() => records);
  runtime = new Runtime({ storePath: join(tmp, "relay.db") });
  const logged = [];
  const store = planStore(runtime, { info: () => undefined, warn: (event, fields) => logged.push({ event, ...fields }) });

  // What the plan files say, as Relay reads them today: taken before anything is moved
  const receipts = listRunReceipts(project);
  const before = JSON.parse(JSON.stringify(roadmapFromFiles(project, { receipts })));
  const files = new Map();
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.name.endsWith(".md")) {
        files.set(relative(records, file), readFileSync(file, "utf8"));
      }
    }
  };
  if (existsSync(join(records, "roadmap.md"))) {
    files.set("roadmap.md", readFileSync(join(records, "roadmap.md"), "utf8"));
  }
  if (existsSync(join(records, "milestones"))) {
    walk(join(records, "milestones"));
  }

  const result = store.move(project);
  if (result.state === "refused") {
    failed = true;
    console.log(`different: ${result.differences.length} difference${result.differences.length === 1 ? "" : "s"} between the plan files and the store. Nothing would be switched.`);
    console.log(result.said);
    for (const difference of result.differences) {
      console.log(`  - ${difference}`);
    }
  } else {
    // Moved: the one reader every screen and tool uses now reads the store. It must say what the files said
    const after = JSON.parse(JSON.stringify(loadWorkspaceRoadmap(project, { receipts })));
    const found = differences(before, after);
    // The files as they were are kept, to the letter; and every page Relay wrote is the file it replaced under Relay's first line
    const notKept = [...files].filter(([file, text]) => !existsSync(join(records, KEPT, file)) || readFileSync(join(records, KEPT, file), "utf8") !== text).map(([file]) => file);
    const pages = pagesOf(runtime.planRows.read(project));
    const notWritten = [...pages].filter(([page, text]) => readFileSync(join(records, page.replace(/^\.relay\//, "")), "utf8") !== `${PAGE_HEADER}\n${text}` || files.get(page.replace(/^\.relay\//, "")) !== text).map(([page]) => page);
    // Asked again, nothing is done
    const again = store.move(project).state;
    if (found.length || notKept.length || notWritten.length || again !== "already") {
      failed = true;
      console.log("different: the move went through, but what was read afterwards is not what the files said.");
      for (const difference of found) {
        console.log(`  - ${difference}`);
      }
      for (const file of notKept) {
        console.log(`  - ${file}: not kept as it was`);
      }
      for (const page of notWritten) {
        console.log(`  - ${page}: the page written from the store is not the file, word for word`);
      }
      if (again !== "already") {
        console.log(`  - asked a second time, the move said "${again}", not "already"`);
      }
    } else {
      console.log(`identical: ${result.milestones} milestones, ${result.slices} slices, ${result.checks} checks`);
      console.log(`  ${pages.size} pages written from the store, each the file it replaced word for word; ${files.size} plan files kept as they were; the files' own problems carried over: ${before.errors.length}`);
      for (const error of before.errors) {
        console.log(`    · ${error}`);
      }
    }
  }
} catch (error) {
  failed = true;
  console.log(`different: the move could not be run: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  try {
    await runtime?.shutdown();
  } catch {
    // (a temporary store: nothing to keep)
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
process.exit(failed ? 1 : 0);
