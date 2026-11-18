import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import type * as vscode from 'vscode';

import { resolveProjectCheck, runProjectCheck } from '../workflows/ProjectCheck';
import { runReviewLoop } from '../workflows/ReviewLoop';
import { parseWorkflow } from '../workflows/WorkflowDefinitions';
import { runWorkflow, type GateCards, type GateDecision, type WorkflowDeps } from '../workflows/WorkflowRunner';
import { RunLedgerStore, RunSessionRegistry } from '../workflows/RunLedger';
import { readArea } from '../team/Knowledge';
import { getAgentConfigs } from '../config/AgentConfig';

const makeTmp = (prefix = 'relay-rloop-') => fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix)));

const noopStream = new Proxy({}, { get: () => () => undefined }) as unknown as vscode.ChatResponseStream;
const noopToken: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() { /* noop */ } }),
};

suite('ProjectCheck and ReviewLoop', () => {
  test('resolveProjectCheck detects Rust, C#, Python, Go, CMake/CTest, Node lockfiles, rules override, and empty folders', () => {
    const empty = makeTmp();
    assert.deepStrictEqual(resolveProjectCheck(empty), { command: undefined, source: 'none', label: 'no project check detected' });

    // Explicit overrides
    assert.deepStrictEqual(resolveProjectCheck(empty, 'none'), { command: undefined, source: 'explicit', label: 'none' });
    assert.deepStrictEqual(resolveProjectCheck(empty, 'make verify'), { command: 'make verify', source: 'explicit', label: 'make verify' });

    // Rust
    const rust = makeTmp();
    fs.writeFileSync(nodePath.join(rust, 'Cargo.toml'), '[package]\nname = "demo"\n');
    assert.deepStrictEqual(resolveProjectCheck(rust, 'auto'), { command: 'cargo test', source: 'detected', label: 'cargo test' });

    // C# (.csproj / .sln)
    const csharp = makeTmp();
    fs.writeFileSync(nodePath.join(csharp, 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />\n');
    assert.deepStrictEqual(resolveProjectCheck(csharp), { command: 'dotnet test', source: 'detected', label: 'dotnet test' });

    // Python (pyproject.toml mentioning pytest)
    const py = makeTmp();
    fs.writeFileSync(nodePath.join(py, 'pyproject.toml'), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    assert.deepStrictEqual(resolveProjectCheck(py), { command: 'pytest', source: 'detected', label: 'pytest' });

    // Go
    const go = makeTmp();
    fs.writeFileSync(nodePath.join(go, 'go.mod'), 'module example.com/app\ngo 1.23\n');
    assert.deepStrictEqual(resolveProjectCheck(go), { command: 'go test ./...', source: 'detected', label: 'go test ./...' });

    // CMake + CTest
    const cmake = makeTmp();
    fs.writeFileSync(nodePath.join(cmake, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\n');
    fs.mkdirSync(nodePath.join(cmake, 'build'), { recursive: true });
    fs.writeFileSync(nodePath.join(cmake, 'build', 'CTestTestfile.cmake'), '# ctest\n');
    assert.deepStrictEqual(resolveProjectCheck(cmake), {
      command: 'ctest --test-dir build --output-on-failure',
      source: 'detected',
      label: 'ctest --test-dir build --output-on-failure',
    });

    // Node: placeholder test script ignored; real script respects lockfiles
    const nodeDir = makeTmp();
    fs.writeFileSync(nodePath.join(nodeDir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    assert.strictEqual(resolveProjectCheck(nodeDir).source, 'none');

    fs.writeFileSync(nodePath.join(nodeDir, 'package.json'), JSON.stringify({ scripts: { test: 'mocha' } }));
    assert.strictEqual(resolveProjectCheck(nodeDir).command, 'npm test');
    fs.writeFileSync(nodePath.join(nodeDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    assert.strictEqual(resolveProjectCheck(nodeDir).command, 'pnpm test');
    fs.unlinkSync(nodePath.join(nodeDir, 'pnpm-lock.yaml'));
    fs.writeFileSync(nodePath.join(nodeDir, 'yarn.lock'), '');
    assert.strictEqual(resolveProjectCheck(nodeDir).command, 'yarn test');
    fs.unlinkSync(nodePath.join(nodeDir, 'yarn.lock'));
    fs.writeFileSync(nodePath.join(nodeDir, 'bun.lock'), '');
    assert.strictEqual(resolveProjectCheck(nodeDir).command, 'bun test');

    // .relay/rules.md override wins over manifest auto-detection
    fs.mkdirSync(nodePath.join(rust, '.relay'), { recursive: true });
    // (a prose bullet is not the key: only a line-start `check-command:` counts)
    fs.writeFileSync(nodePath.join(rust, '.relay', 'rules.md'), '# Rules\n- Check command: see the README\n');
    assert.strictEqual(resolveProjectCheck(rust).source, 'detected');
    fs.writeFileSync(nodePath.join(rust, '.relay', 'rules.md'), '# Rules\n- Check command: see the README\ncheck-command: `cargo nextest run`\n');
    assert.deepStrictEqual(resolveProjectCheck(rust), { command: 'cargo nextest run', source: 'rules', label: 'cargo nextest run' });
  });

  test('runReviewLoop bounces round 1 check failure straight to Coder (0 critic calls), fixes critic findings in round 2, and approves in round 3 with librarian report', async () => {
    const ws = makeTmp();
    // Area so Librarian evaluates suggestNote on >=2 rounds
    const areaDir = nodePath.join(ws, '.relay', 'knowledge', 'api');
    fs.mkdirSync(areaDir, { recursive: true });
    fs.writeFileSync(nodePath.join(areaDir, 'README.md'), '---\ntitle: API\ndescription: HTTP handlers\n---\n');
    fs.writeFileSync(nodePath.join(areaDir, 'conventions.md'), '# Conventions\nValidate payloads in `src/api.ts`.\n');
    const area = readArea(areaDir, 'project', ws);

    const checkScript = nodePath.join(ws, 'check.js');
    // Initially fails until Coder writes pass=true in state.json
    fs.writeFileSync(nodePath.join(ws, 'state.json'), JSON.stringify({ pass: false }));
    fs.writeFileSync(checkScript, 'const fs = require("node:fs"); const s = JSON.parse(fs.readFileSync("state.json", "utf8")); if (!s.pass) { console.error("compile error: missing handler"); process.exit(1); } console.log("all tests green");');

    const callsByAgent: Array<{ roundSnapshot: number; sessionId: string; agent: string; prompt: string; parent?: string; kind?: string; round?: number }> = [];
    const closedSessions: string[] = [];
    const sessionAgents = new Map<string, string>();
    let seq = 0;

    const sessionManager = {
      isAgentBusy: () => false,
      createDetachedSession: async (agentName: string) => {
        const sessionId = `sess-${++seq}-${agentName}`;
        sessionAgents.set(sessionId, agentName);
        return { sessionId };
      },
      getSession: (id: string) => {
        const agentName = sessionAgents.get(id);
        return agentName ? { sessionId: id, agentName } : undefined;
      },
      closeSession: async (id: string) => { closedSessions.push(id); },
    } as any;

    let coderTurns = 0;
    let reviewerTurns = 0;
    let reviewerCallsAfterRound1 = -1;

    const ledger = new RunLedgerStore(makeTmp()).create('Implement validated POST /items endpoint');
    const registry = new RunSessionRegistry();

    const result = await runReviewLoop({
      task: 'Implement validated POST /items endpoint in src/api.ts',
      generator: 'Coder',
      critic: 'Reviewer',
      maxRounds: 3,
      checkCommand: `"${process.execPath}" "${checkScript}"`,
      cwd: ws,
      areas: [area],
      ledger,
      registry,
      sessionManager,
      stream: noopStream,
      token: noopToken,
      trace: { chatId: 'chat-x', parentSession: 'lead-session', parentTurn: 4 },
      runTurn: async (sessionId, req, _stream, _token, opts) => {
        const agent = sessionAgents.get(sessionId!) ?? 'unknown';
        callsByAgent.push({ roundSnapshot: coderTurns, sessionId: sessionId!, agent, prompt: req.prompt, parent: opts?.trace?.parentSession, kind: opts?.trace?.kind, round: opts?.trace?.round });
        if (agent.startsWith('Coder')) {
          coderTurns++;
          if (coderTurns === 1) {
            // Leave state.json failing on round 1 so check fails!
            return { metadata: { outcome: { text: 'Drafted initial endpoint.', changedFiles: ['src/api.ts'] } } };
          }
          if (coderTurns === 2) {
            // Record that Reviewer was NOT called on round 1!
            reviewerCallsAfterRound1 = reviewerTurns;
            assert.match(req.prompt, /compile error: missing handler/, 'round 2 generator receives check failure output');
            fs.writeFileSync(nodePath.join(ws, 'state.json'), JSON.stringify({ pass: true }));
            return { metadata: { outcome: { text: 'Fixed handler compile error.', changedFiles: ['src/api.ts'] } } };
          }
          assert.match(req.prompt, /sanitize input/i, 'round 3 generator receives critic finding');
          return { metadata: { outcome: { text: 'Added input sanitization.', changedFiles: ['src/api.ts'] } } };
        }
        reviewerTurns++;
        if (reviewerTurns === 1) {
          return {
            metadata: {
              outcome: {
                text: '- Please sanitize input payload before saving.\n\nVERDICT: CHANGES NEEDED',
                changedFiles: [],
              },
            },
          };
        }
        return {
          metadata: {
            outcome: {
              text: 'Validation and tests look clean.\n\nVERDICT: APPROVED',
              changedFiles: [],
            },
          },
        };
      },
    });

    assert.strictEqual(reviewerCallsAfterRound1, 0, 'Reviewer must NOT be invoked when round 1 ProjectCheck fails');
    assert.strictEqual(coderTurns, 3);
    assert.strictEqual(reviewerTurns, 2);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.approved, true);
    assert.strictEqual(result.escalated, false);
    assert.strictEqual(result.roundsUsed, 3);
    assert.deepStrictEqual(result.changedFiles, ['src/api.ts']);
    assert.ok(result.lastCheck?.ok);
    assert.ok(result.librarian, 'librarian report attached');
    assert.strictEqual(result.librarian!.suggestNote, true, '3 rounds with a knowledge area suggests a note');
    assert.strictEqual(result.librarian!.staleRefs.length, 1, 'flags modified src/api.ts referenced in conventions.md');
    assert.strictEqual(closedSessions.length, 2, 'both detached sessions closed at loop end');
    // Every turn of every role and round names the caller: the views nest them under it
    assert.deepStrictEqual(callsByAgent.map(c => [c.agent.replace(/#\d+$/, ''), c.round, c.kind, c.parent]), [
      ['Coder', 1, 'review-loop', 'lead-session'],
      ['Coder', 2, 'review-loop', 'lead-session'],
      ['Reviewer', 2, 'review-loop', 'lead-session'],
      ['Coder', 3, 'review-loop', 'lead-session'],
      ['Reviewer', 3, 'review-loop', 'lead-session'],
    ]);
  });

  test('runReviewLoop reports only the files the loop changed, never files already dirty before it', async () => {
    const ws = makeTmp();
    const git = (...args: string[]) => execFileSync('git', ['-C', ws, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Relay Test');
    for (const f of ['a.txt', 'b.txt', 'target.txt']) { fs.writeFileSync(nodePath.join(ws, f), `${f} committed\n`); }
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    // Three files dirty before the loop: two modified, one untracked
    fs.writeFileSync(nodePath.join(ws, 'a.txt'), 'a.txt edited by the user\n');
    fs.writeFileSync(nodePath.join(ws, 'b.txt'), 'b.txt edited by the user\n');
    fs.writeFileSync(nodePath.join(ws, 'notes.txt'), 'untracked user notes\n');

    let seq = 0;
    const agents = new Map<string, string>();
    const sessionManager = {
      isAgentBusy: () => false,
      createDetachedSession: async (agentName: string) => { const sessionId = `s${++seq}`; agents.set(sessionId, agentName); return { sessionId }; },
      getSession: (id: string) => agents.has(id) ? { sessionId: id, agentName: agents.get(id)! } : undefined,
      closeSession: async () => undefined,
    } as any;
    let criticPrompt = '';
    const res = await runReviewLoop({
      task: 'Edit target.txt',
      maxRounds: 1,
      checkCommand: 'none',
      cwd: ws,
      areas: [],
      sessionManager,
      stream: noopStream,
      token: noopToken,
      runTurn: async (sessionId, req) => {
        if (agents.get(sessionId!)?.startsWith('Coder')) {
          fs.writeFileSync(nodePath.join(ws, 'target.txt'), 'target.txt edited by the loop\n');
          return { metadata: { outcome: { text: 'Edited target.', changedFiles: [] } } };
        }
        criticPrompt += req.prompt;
        return { metadata: { outcome: { text: 'VERDICT: APPROVED', changedFiles: [] } } };
      },
    });
    assert.deepStrictEqual(res.changedFiles, ['target.txt'], 'only the file the loop changed');
    assert.ok(!/a\.txt edited by the user|b\.txt edited by the user/.test(criticPrompt), 'the critic is not sent the diff of files dirty before the loop');
  });

  test('runReviewLoop escalates at maxRounds via GateCards: Approve anyway vs Stop', async () => {
    const runWithDecision = async (decision: GateDecision) => {
      let seq = 0;
      const agents = new Map<string, string>();
      const askedPrompts: string[] = [];
      const gates = {
        ask: async (_s: unknown, _t: unknown, text: string) => {
          askedPrompts.push(text);
          return decision;
        },
      } as unknown as GateCards;

      const res = await runReviewLoop({
        task: 'Hard refactor',
        maxRounds: 2,
        checkCommand: 'none',
        gates,
        sessionManager: {
          isAgentBusy: () => false,
          createDetachedSession: async (a: string) => {
            const sessionId = `s-${++seq}`;
            agents.set(sessionId, a);
            return { sessionId };
          },
          closeSession: async () => undefined,
        } as any,
        stream: noopStream,
        token: noopToken,
        runTurn: async sessionId => {
          const a = agents.get(sessionId!) ?? '';
          if (a.startsWith('Coder')) {
            return { metadata: { outcome: { text: 'Attempted refactor.', changedFiles: ['src/core.ts'] } } };
          }
          return { metadata: { outcome: { text: '- Edge case still broken.\nVERDICT: CHANGES NEEDED', changedFiles: [] } } };
        },
      });
      return { res, askedPrompts };
    };

    const approvedCase = await runWithDecision({ action: 'approve' });
    assert.strictEqual(approvedCase.askedPrompts.length, 1);
    assert.strictEqual(approvedCase.res.roundsUsed, 2);
    assert.strictEqual(approvedCase.res.approved, true);
    assert.strictEqual(approvedCase.res.escalated, true);
    assert.strictEqual(approvedCase.res.stopped, false);

    const stoppedCase = await runWithDecision({ action: 'stop' });
    assert.strictEqual(stoppedCase.askedPrompts.length, 1);
    assert.strictEqual(stoppedCase.res.roundsUsed, 2);
    assert.strictEqual(stoppedCase.res.approved, false);
    assert.strictEqual(stoppedCase.res.escalated, true);
    assert.strictEqual(stoppedCase.res.stopped, true);
    assert.strictEqual(stoppedCase.res.ok, false);
  });

  test('parseWorkflow supports loop: review, check: auto, critic: Reviewer and runWorkflow executes review loops', async () => {
    const md = [
      '---',
      'name: Verified Build',
      'command: verified-build',
      '---',
      '## Implement',
      'agent: Coder',
      'loop: review',
      'critic: Reviewer',
      'check: auto',
      'max-rounds: 3',
      'Build the feature cleanly.',
    ].join('\n');

    const wf = parseWorkflow(md, 'verified.md', 'project');
    assert.ok(typeof wf !== 'string', String(wf));
    assert.strictEqual(wf.stages.length, 1);
    assert.strictEqual(wf.stages[0].loop, 'review');
    assert.strictEqual(wf.stages[0].critic, 'Reviewer');
    assert.strictEqual(wf.stages[0].check, 'auto');
    assert.strictEqual(wf.stages[0].maxRounds, 3);
    assert.strictEqual(wf.stages[0].instructions, 'Build the feature cleanly.');

    // Extension preserves loop/critic/check from base stage
    const ext = parseWorkflow('## Implement\nmax-rounds: 4\n', 'ext.md', 'project', wf);
    assert.ok(typeof ext !== 'string', String(ext));
    assert.strictEqual(ext.stages[0].loop, 'review');
    assert.strictEqual(ext.stages[0].critic, 'Reviewer');
    assert.strictEqual(ext.stages[0].check, 'auto');
    assert.strictEqual(ext.stages[0].maxRounds, 4);

    // Bad loop value is rejected cleanly
    assert.match(String(parseWorkflow('## S\nagent: Coder\nloop: magic\nGo.', 'bad.md', 'project')), /unknown loop "magic"/);

    // runProjectCheck executes a shell command cleanly
    const checkOk = await runProjectCheck(`"${process.execPath}" -e "console.log('check-ok')"`, undefined, noopToken);
    assert.strictEqual(checkOk.ok, true);
    assert.match(checkOk.output, /check-ok/);

    // Drive runWorkflow with a loop: review stage using a configured agent
    const configuredAgent = Object.keys(getAgentConfigs())[0];
    assert.ok(configuredAgent);
    const runnableWf = parseWorkflow(
      `## Build\nagent: ${configuredAgent}\nloop: review\ncritic: ${configuredAgent}\ncheck: none\nShip it.`,
      'run.md',
      'project',
    );
    assert.ok(typeof runnableWf !== 'string');
    let turns = 0;
    let seq = 0;
    const parents: Array<string | undefined> = [];
    const deps: WorkflowDeps = {
      sessionManager: {
        isAgentBusy: () => false,
        createDetachedSession: async () => ({ sessionId: `loop-s-${++seq}` }),
        closeSession: async () => undefined,
      } as any,
      runTurn: async (_sid, _req, _stream, _token, opts) => {
        parents.push(opts?.trace?.parentSession);
        turns++;
        const text = turns === 1 ? 'Built feature.' : 'VERDICT: APPROVED';
        return { metadata: { outcome: { text, changedFiles: ['a.ts'], stopReason: 'end_turn' } } };
      },
      gates: { ask: async () => ({ action: 'stop' }) } as unknown as GateCards,
      chatAgent: configuredAgent,
      chatSessionId: 'chat-main',
      stream: noopStream,
      token: noopToken,
      autoApprove: () => undefined,
    };
    const chatRes = await runWorkflow(runnableWf, 'add caching', deps);
    assert.strictEqual((chatRes.metadata as any)?.outcome?.error, undefined);
    assert.strictEqual(turns, 2, 'ran generator then critic inside workflow stage');
    assert.deepStrictEqual(parents, ['chat-main', 'chat-main'], 'a workflow loop\'s turns work under the chat\'s session');
  });

  test('thoroughness: fast skips critic when check passes and runs required domain reviewers when packs demand it', async () => {
    const ws = makeTmp();
    let criticCalls = 0;
    let seq = 0;
    const sessionAgents = new Map<string, string>();
    const sessionManager = {
      isAgentBusy: () => false,
      createDetachedSession: async (a: string) => {
        const sessionId = `fast-${++seq}`;
        sessionAgents.set(sessionId, a);
        return { sessionId };
      },
      closeSession: async () => undefined,
    } as any;

    const fastRes = await runReviewLoop({
      task: 'Tiny typo fix',
      thoroughness: 'fast',
      checkCommand: `"${process.execPath}" -e "process.exit(0)"`,
      cwd: ws,
      sessionManager,
      stream: noopStream,
      token: noopToken,
      runTurn: async sid => {
        const a = sessionAgents.get(sid!) ?? '';
        if (!a.startsWith('Coder')) { criticCalls++; }
        return { metadata: { outcome: { text: 'Fixed typo.', changedFiles: ['README.md'] } } };
      },
    });
    assert.strictEqual(fastRes.approved, true);
    assert.strictEqual(criticCalls, 0, 'fast mode with passing check and no required reviewers skips LLM critic');

    // Pack with require-review: [Security] runs both Reviewer and Security
    const secDir = nodePath.join(ws, '.relay', 'knowledge', 'auth');
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(nodePath.join(secDir, 'README.md'), '---\ntitle: Auth\nrequire-review: [Security]\n---\n');
    fs.writeFileSync(nodePath.join(secDir, 'security.md'), '# Security\nCheck JWT tokens in `src/jwt.ts`.\n');
    const secArea = readArea(secDir, 'project', ws);

    const calledCritics: string[] = [];
    const reqRes = await runReviewLoop({
      task: 'Update JWT verification in src/jwt.ts',
      thoroughness: 'balanced',
      checkCommand: 'none',
      cwd: ws,
      areas: [secArea],
      sessionManager,
      stream: noopStream,
      token: noopToken,
      runTurn: async sid => {
        const a = sessionAgents.get(sid!) ?? '';
        if (a.startsWith('Coder')) {
          return { metadata: { outcome: { text: 'Updated JWT check.', changedFiles: ['src/jwt.ts'] } } };
        }
        calledCritics.push(a.replace(/#\d+$/, ''));
        return { metadata: { outcome: { text: 'VERDICT: APPROVED', changedFiles: [] } } };
      },
    });
    assert.strictEqual(reqRes.approved, true);
    assert.deepStrictEqual(calledCritics.sort(), ['Reviewer', 'Security']);
  });
});
