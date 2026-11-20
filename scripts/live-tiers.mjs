// The live tiers run: easy, medium and hard tasks built at the same time by REAL agents, each in its own
// copy of the project, watched while they run (each build's state, the agents at work, warnings, and Relay's
// own health checks), then added to the project one after another and checked end to end. Alongside them,
// a chat with Lead that hands a job to Coder, the way the owner works.
// It works on a clone of the calculator sandbox (only read). It spends a fair number of replies of the
// owner's subscription, so it is never part of `npm test` and is run only with the owner's yes.
//
//   npm run compile-tests && node scripts/live-tiers.mjs claude
//   LIVE_EFFORT=medium LIVE_DIR=/some/scratch node scripts/live-tiers.mjs claude
//
// Everything it writes goes to a temporary folder (or LIVE_DIR): its own store, the clone, the copies.
// The folder is kept when anything failed, so it can be looked at.

import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
try {
  await import('node:sqlite');
} catch {
  const code = process.env.RELAY_TEST_VSCODE ?? '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  if (process.env.RELAY_LIVE_AGAIN || !existsSync(code)) {
    console.error('This needs Node 22.13 or newer (node:sqlite).');
    process.exit(1);
  }
  const again = spawnSync(code, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', RELAY_LIVE_AGAIN: '1' }, stdio: 'inherit' });
  process.exit(again.status ?? 1);
}

const RUNNERS = {
  claude: { kind: 'claude', command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@0.108.1'] },
  antigravity: { kind: 'antigravity', command: 'agy', args: ['acp'] },
  codex: { kind: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@latest'] },
};
const which = process.argv[2];
const runner = RUNNERS[which];
if (!runner) {
  console.error(`Usage: node scripts/live-tiers.mjs <${Object.keys(RUNNERS).join('|')}>`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { Runtime } = require(join(root, 'out', 'runtime', 'Runtime.js'));

const AGENTS = ['Lead', 'Coder', 'Reviewer'];
const logged = [];
const t0 = Date.now();
const clock = () => `${String(Math.floor((Date.now() - t0) / 60000)).padStart(2, '0')}:${String(Math.floor(((Date.now() - t0) % 60000) / 1000)).padStart(2, '0')}`;
const log = {
  info: (event, facts = {}) => logged.push({ at: Date.now(), level: 'info', event, facts }),
  warn: (event, facts = {}) => {
    logged.push({ at: Date.now(), level: 'warn', event, facts });
    console.log(`[${clock()}] WARN ${event} ${JSON.stringify(facts).slice(0, 300)}`);
  },
};
const mcpEnv = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {};
const open = () =>
  new Runtime({
    storePath: join(dir, 'relay.db'),
    log,
    clientInfo: { name: 'relay-live-tiers', version: '0' },
    agents: () => AGENTS.map((name) => ({ name, runnerKind: runner.kind, handoffs: name === 'Lead' ? ['Coder', 'Reviewer'] : [] })),
    launchFor: () => ({ command: runner.command, args: runner.args, shell: 'login' }),
    mcpServer: { script: join(root, 'out', 'mcp', 'server.js'), command: process.execPath, env: mcpEnv },
    worktreesHome: join(dir, 'worktrees'),
    runnerCommandFor: (kind) => (kind === runner.kind ? runner.command : undefined),
    permissions: 'auto',
    continueAfterRestart: true,
    settingsFor: (session) => ({ model: process.env.LIVE_MODEL, effort: process.env.LIVE_EFFORT ?? 'medium', access: session.agentName === 'Reviewer' ? 'read' : undefined }),
  });

const problems = [];
const problem = (text) => {
  problems.push(text);
  console.log(`[${clock()}] PROBLEM ${text}`);
};
const value = (outcome, what) => {
  if (!outcome.ok) {
    throw new Error(`${what}: ${outcome.detail ?? outcome.error?.issues?.[0] ?? outcome.error?.code ?? 'refused'}`);
  }
  return outcome.value;
};
const waitFor = async (what, check, ms) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
};

// The tasks, from easy to hard. Each says which files it changes, and no two share a file.
const TASKS = [
  {
    tier: 'easy',
    file: '01-rounding.md',
    title: 'Rounding helpers',
    lanes: ['calculator/rounding.js', 'calculator/rounding.test.js'],
    body: 'Add `calculator/rounding.js`, a CommonJS module (`module.exports`) with `roundTo(value, places)` (half away from zero, so `roundTo(2.345, 2)` is 2.35 and `roundTo(-2.5, 0)` is -3, with no floating point surprises such as 1.005 rounding to 1.00) and `clamp(value, min, max)`. Add `calculator/rounding.test.js` with tests using `node:test` and `node:assert/strict`.',
    checks: ['`roundTo(1.005, 2)` is 1.01.', '`roundTo(-2.5, 0)` is -3.', '`clamp(5, 0, 3)` is 3.', 'The project tests pass.'],
  },
  {
    tier: 'easy',
    file: '02-length.md',
    title: 'Length units',
    lanes: ['calculator/length.js', 'calculator/length.test.js'],
    body: 'Add `calculator/length.js`, a CommonJS module (`module.exports`) with `convertLength(value, from, to)` for the units `mm`, `cm`, `m`, `km`, `in`, `ft`, `mi`. An unknown unit throws a `RangeError` naming it. Add `calculator/length.test.js` with tests using `node:test` and `node:assert/strict`.',
    checks: ['`convertLength(1, "mi", "km")` is 1.609344.', '`convertLength(12, "in", "ft")` is 1.', 'An unknown unit throws a RangeError.', 'The project tests pass.'],
  },
  {
    tier: 'medium',
    file: '03-more-stats.md',
    title: 'More statistics',
    lanes: ['calculator/stats.js', 'calculator/stats.test.js'],
    body: 'Extend the existing `calculator/stats.js` (keep `mean` and `median` working as they are) with `mode(values)` (an array of every most frequent value, in ascending order), `variance(values, { sample })` and `standardDeviation(values, { sample })` (population by default; `sample: true` divides by n - 1). An empty array throws a `RangeError`, and so does a sample variance of one value. Extend `calculator/stats.test.js` to cover them.',
    checks: ['`mode([1, 2, 2, 3, 3])` is [2, 3].', '`variance([2, 4, 4, 4, 5, 5, 7, 9])` is 4.', '`standardDeviation([2, 4, 4, 4, 5, 5, 7, 9], { sample: true })` is about 2.138.', 'The existing mean and median tests still pass.', 'The project tests pass.'],
  },
  {
    tier: 'medium',
    file: '04-fractions.md',
    title: 'Fractions',
    lanes: ['calculator/fraction.js', 'calculator/fraction.test.js'],
    body: 'Add `calculator/fraction.js`, a CommonJS module (`module.exports`) with an immutable `Fraction` class: `Fraction.parse(text)` reads "3/4", "-3/4", "2" and "1 1/2" (a mixed number); `add`, `sub`, `mul`, `div` return new fractions, always in lowest terms with a positive denominator; `toString()` gives "3/4" (or "2" for a whole number) and `toNumber()` the decimal value. A zero denominator, dividing by zero and text that is not a fraction throw a `RangeError`. Add `calculator/fraction.test.js` with tests using `node:test` and `node:assert/strict`.',
    checks: ['`Fraction.parse("1/2").add(Fraction.parse("1/3")).toString()` is "5/6".', '`Fraction.parse("1 1/2").toNumber()` is 1.5.', '`Fraction.parse("2/-4").toString()` is "-1/2".', 'Dividing by zero throws a RangeError.', 'The project tests pass.'],
  },
  {
    tier: 'hard',
    file: '05-derivative.md',
    title: 'Symbolic derivative',
    lanes: ['calculator/derivative.js', 'calculator/derivative.test.js'],
    body: 'Add `calculator/derivative.js`, a "universal" module written like `calculator/expression.js` (it exposes `globalThis.CalcDerivative` in the browser and exports the same object in Node), with `differentiate(text, variable = "x")` that returns `{ ok: true, text, fn }` or `{ ok: false, error }`. It parses with the existing `calculator/expression.js` (read it to learn its syntax tree; do not change it), differentiates the tree symbolically for sums, differences, products, quotients, powers with a constant exponent, and the functions sin, cos, tan, exp, ln and sqrt (chain rule throughout), simplifies the result (0 + u, 1 * u, u ^ 1, constants folded), and gives it back as text that `expression.js` can parse again, plus `fn(scope)` that evaluates it. Anything it cannot differentiate (such as x ^ x) is `{ ok: false }` with a message saying what. Add `calculator/derivative.test.js` that checks the results against a central finite difference at several points for at least ten expressions, and checks the simplified text for a few simple ones.',
    checks: ['The derivative of `x^3` is `3*x^2` (or the same expression written equivalently) and evaluates to 12 at x = 2.', 'The derivative of `sin(x)^2` matches a finite difference at five points.', '`x^x` gives `{ ok: false }` with a message.', '`calculator/expression.js` is unchanged.', 'The project tests pass.'],
  },
];

const source = process.env.LIVE_PROJECT ?? join(homedir(), 'Development', 'relay-sandbox');
const base = process.env.LIVE_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(join(base, 'relay-live-tiers-'));
const repo = join(dir, 'ws');
execFileSync('git', ['clone', '-q', '--no-local', source, repo]);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
git('config', 'user.email', 'live@localhost');
git('config', 'user.name', 'Live tiers');
const milestone = join(repo, '.relay', 'milestones', 'LT');
mkdirSync(milestone, { recursive: true });
writeFileSync(join(milestone, 'roadmap.md'), `---\ntitle: Live tiers\nmilestone: LT\n---\n# Live tiers\n\n${TASKS.map((task) => `- [ ] \`${task.file}\` ${task.title} (lanes: ${task.lanes.join(', ')})`).join('\n')}\n`);
for (const task of TASKS) {
  writeFileSync(join(milestone, task.file), `---\ntitle: ${task.title}\n---\n# ${task.title}\n\n${task.body}\n\nChange only: ${task.lanes.join(', ')}.\n\n## Acceptance\n\n${task.checks.map((check) => `- [ ] ${check}`).join('\n')}\n`);
}
git('add', '.relay/milestones/LT');
git('commit', '-q', '-m', 'test milestone for the live tiers run');
const startCommit = git('rev-parse', 'HEAD').trim();
const testsPass = () => spawnSync(process.execPath, ['--test', 'calculator/*.test.js'], { cwd: repo, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
{
  const first = testsPass();
  if (first.status !== 0) {
    console.error(`The project's own tests do not pass before anything is built:\n${(first.stdout ?? '').slice(-1200)}`);
    process.exit(1);
  }
}
console.log(`[${clock()}] clone ready in ${dir}`);

let runtime = open();
await runtime.start();
const health = [];
const lookAtHealth = (when) => {
  for (const finding of runtime.health.check(Date.now())) {
    health.push({ when, ...finding });
    console.log(`[${clock()}] HEALTH ${finding.severity} ${finding.kind}: ${finding.what} (${finding.count})`);
  }
};

const summary = { runner: which, effort: process.env.LIVE_EFFORT ?? 'medium', tasks: [], lead: null, problems, health, warnings: {} };
let failed = false;
try {
  const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: runner.kind, cwd: repo }), 'opening Lead');

  // All at once: the five builds, and a job handed off from a chat with Lead
  const loops = TASKS.map((task) => {
    const specPath = `.relay/milestones/LT/${task.file}`;
    const started = value(
      runtime.reviewLoop.start(lead.id, {
        title: `LT · ${task.title}`,
        spec: `Build the roadmap slice specified in ${specPath}. Read the spec first: it says what to build and what done means. Change only the files it names. When you are done, report with report_done.`,
        builder: 'Coder',
        reviewers: [{ agent: 'Reviewer' }],
        lanes: task.lanes,
        specPath,
      }),
      `starting "${task.title}"`,
    );
    return { ...started, ...task, startedAt: Date.now() };
  });
  const chat = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: runner.kind, cwd: repo }), 'opening a chat with Lead');
  value(
    runtime.sessions.send(chat.id, {
      source: 'user',
      text: 'Please hand this to Coder rather than doing it yourself: write docs/calculator-modules.md, a short list of every JavaScript module in calculator/ (not the tests) with one line each on what it does. Tell me when it is done.',
    }),
    'sending to Lead',
  );
  console.log(`[${clock()}] started ${loops.length} builds and a chat with Lead`);

  // Watching: a line a minute with where each build stands, and Relay's own health checks
  let lastLine = '';
  const watch = setInterval(() => {
    const states = loops.map((loop) => {
      const row = runtime.orchestration.getLoop(loop.loopId);
      const progress = row?.config?.progress;
      return `${loop.tier[0].toUpperCase()}:${row?.state === 'running' ? `${progress?.phase ?? '?'}${progress?.round ? `#${progress.round}` : ''}` : row?.state}`;
    });
    const working = runtime.journal.listSessions().filter((session) => session.state === 'working' || session.state === 'starting').length;
    const line = `${states.join(' ')} | agents at work ${working} | lead chat ${runtime.journal.getSession(chat.id)?.state}`;
    if (line !== lastLine) {
      console.log(`[${clock()}] ${line}`);
      lastLine = line;
    }
  }, 15_000);
  const healthWatch = setInterval(() => lookAtHealth('during'), 60_000);

  // Relay closed and started again while builds are under way, as when VS Code is reloaded: the work carries on
  if (process.env.LIVE_RESTART) {
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.LIVE_RESTART) * 1000));
    const under = loops.filter((loop) => runtime.orchestration.getLoop(loop.loopId)?.state === 'running').length;
    console.log(`[${clock()}] RESTART: closing Relay with ${under} build(s) under way`);
    await runtime.shutdown();
    runtime = open();
    await runtime.start();
    summary.restarted = { buildsUnderWay: under };
    console.log(`[${clock()}] RESTART: Relay started again`);
  }

  try {
    await waitFor('every build to end', () => loops.every((loop) => runtime.orchestration.getLoop(loop.loopId)?.state !== 'running'), 60 * 60_000);
    await runtime.reviewLoop.quiet();
    // (both Leads: the chat, and the one the builds report to, which replies to each report)
    const quiet = (id) => {
      const session = runtime.journal.getSession(id);
      const helpers = runtime.journal.listSessions().filter((other) => other.parentSessionId === id);
      return session && session.state !== 'working' && session.state !== 'starting' && helpers.every((helper) => helper.state !== 'working' && helper.state !== 'starting');
    };
    await waitFor('both chats with Lead to settle', () => quiet(chat.id) && quiet(lead.id), 30 * 60_000);
    await runtime.sessions.settled(lead.id).catch(() => undefined);
    await runtime.sessions.settled(chat.id).catch(() => undefined);
  } finally {
    clearInterval(watch);
    clearInterval(healthWatch);
  }
  lookAtHealth('after the builds');

  // Each build: how it ended, its rounds, checks and reviews
  for (const loop of loops) {
    const ended = runtime.orchestration.getLoop(loop.loopId);
    const checks = runtime.orchestration.listChecks(loop.runId);
    const reviews = runtime.orchestration.listReviews(loop.runId);
    const row = { tier: loop.tier, title: loop.title, state: ended.state, reason: ended.endedReason, minutes: (((ended.endedAt ?? Date.now()) - loop.startedAt) / 60000).toFixed(1), checks: checks.map((check) => check.state).join(','), reviews: reviews.map((review) => review.verdict).join(','), added: null };
    summary.tasks.push(row);
    if (ended.state !== 'approved') {
      problem(`"${loop.title}" (${loop.tier}) ended ${ended.state} (${ended.endedReason})`);
    }
    // What its copy changed must be only its own files
    const copy = runtime.worktrees.get(runtime.orchestration.getRun(loop.runId)?.worktreeId);
    if (copy) {
      const changed = execFileSync('git', ['diff', '--name-only', `${copy.baseCommit}`, '--'], { cwd: copy.path, encoding: 'utf8' }).split('\n').filter(Boolean);
      const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: copy.path, encoding: 'utf8' }).split('\n').filter(Boolean);
      const outside = [...changed, ...untracked].filter((file) => !loop.lanes.includes(file) && !file.startsWith('.relay/'));
      if (outside.length) {
        problem(`"${loop.title}" changed files outside its lanes: ${outside.join(', ')}`);
      }
    }
  }

  // Added one after another, easiest first
  for (const loop of loops) {
    if (runtime.orchestration.getLoop(loop.loopId)?.state !== 'approved') {
      continue;
    }
    const landed = await runtime.request('run.land', { runId: loop.runId });
    const row = summary.tasks.find((task) => task.title === loop.title);
    row.added = landed.ok ? landed.value.state : `refused: ${landed.error?.issues?.[0] ?? landed.error?.code}`;
    if (!landed.ok || landed.value.state !== 'added') {
      problem(`adding "${loop.title}": ${row.added} ${landed.ok ? (landed.value.text ?? '') : ''}`);
    }
  }

  // The job Lead handed off: it ends up in the project, and nothing was written there behind its back
  {
    const runs = runtime.orchestration.listRuns().filter((run) => run.coordinatorSessionId === chat.id);
    const helpers = runtime.journal.listSessions().filter((other) => other.parentSessionId === chat.id).map((other) => other.agentName);
    const outsideNotices = runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'outside_copy'));
    const docInProjectBefore = existsSync(join(repo, 'docs', 'calculator-modules.md'));
    const landed = [];
    for (const run of runs) {
      if (run.worktreeId && runtime.worktrees.get(run.worktreeId)?.state === 'ready') {
        const answer = await runtime.request('run.land', { runId: run.id });
        landed.push(answer.ok ? answer.value.state : 'refused');
      }
    }
    const doc = join(repo, 'docs', 'calculator-modules.md');
    summary.lead = { runs: runs.map((run) => run.state), helpers, landed, inProjectBeforeAdding: docInProjectBefore, outsideNotices: outsideNotices.length, written: existsSync(doc) };
    if (!helpers.includes('Coder')) {
      problem(`Lead did not hand the job to Coder (helpers: ${helpers.join(', ') || 'none'})`);
    }
    if (!existsSync(doc)) {
      problem('docs/calculator-modules.md is not in the project after the job Lead handed off');
    }
    const last = runtime.journal.listTurns(chat.id).at(-1);
    if (last?.state !== 'ended') {
      problem(`the chat with Lead's last reply ended ${last?.state}`);
    }
  }

  // The project at the end: its tests pass, nothing is half merged, nothing is left marked as running
  const tests = testsPass();
  if (tests.status !== 0) {
    problem(`the project's tests fail at the end:\n${(tests.stdout ?? '').slice(-1500)}`);
  }
  if (existsSync(join(repo, '.git', 'MERGE_HEAD'))) {
    problem('a merge was left half done in the project');
  }
  const dirty = git('status', '--porcelain').trim();
  if (dirty) {
    problem(`the project has changes not committed at the end:\n${dirty}`);
  }
  for (const task of TASKS) {
    for (const lane of task.lanes) {
      if (summary.tasks.find((row) => row.title === task.title)?.added === 'added' && !existsSync(join(repo, lane))) {
        problem(`${lane} is not in the project although "${task.title}" was added`);
      }
    }
  }
  if (summary.tasks.find((row) => row.title === 'Symbolic derivative')?.added === 'added' && git('diff', '--name-only', startCommit, '--', 'calculator/expression.js').trim()) {
    problem('calculator/expression.js was changed');
  }
  const stuck = runtime.journal.listSessions().filter((session) => session.state === 'working' || session.state === 'starting');
  if (stuck.length) {
    problem(`${stuck.length} chat(s) still marked as working at the end: ${stuck.map((session) => session.agentName).join(', ')}`);
  }
  const active = runtime.orchestration.listRuns().filter((run) => run.state === 'active');
  if (active.length) {
    problem(`${active.length} job(s) still marked active at the end`);
  }
  const leftCopies = runtime.worktrees.list().filter((copy) => copy.state === 'ready');
  summary.copiesLeft = leftCopies.length;
  lookAtHealth('at the end');
} catch (error) {
  failed = true;
  problem(`STOPPED: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  await runtime.shutdown().catch(() => undefined);
  // Nothing Relay started is left running once it has shut down (a runner left behind kept running for good)
  {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const left = spawnSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    const runners = left.filter((pid) => /claude-agent-acp|agy|codex-acp|npm exec/.test(spawnSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout));
    summary.processesLeft = runners.length;
    if (runners.length) {
      problem(`${runners.length} runner process(es) still running after Relay shut down: ${runners.join(', ')}`);
      for (const pid of runners) {
        try {
          process.kill(Number(pid), 'SIGKILL');
        } catch {
          // (gone meanwhile)
        }
      }
    }
  }
  for (const line of logged.filter((entry) => entry.level === 'warn')) {
    summary.warnings[line.event] = (summary.warnings[line.event] ?? 0) + 1;
  }
  summary.minutes = ((Date.now() - t0) / 60000).toFixed(1);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  writeFileSync(join(dir, 'log.json'), JSON.stringify(logged));
  console.log('\n' + JSON.stringify(summary, null, 2));
  console.log(`\n${problems.length ? `${problems.length} problem(s)` : 'No problems'}. Folder: ${dir}${problems.length || failed ? ' (kept)' : ''}`);
  if (!problems.length && !failed && !process.env.LIVE_KEEP) {
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(problems.length || failed ? 1 : 0);
