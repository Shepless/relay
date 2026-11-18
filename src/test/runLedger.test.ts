import * as assert from 'assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { RunLedgerStore, RunSessionRegistry } from '../workflows/RunLedger';
import { TeamHub } from '../team/Handoffs';

const tmp = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-ledger-'));

function post(url: string, token: string, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve(JSON.parse(out)));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

suite('Run clipboard (RunLedger)', () => {
  test('items get readable ids, bodies become artifact files, runs reload and prune', () => {
    const dir = tmp();
    const store = new RunLedgerStore(dir);
    const run = store.create('Add rate limiting', 'root-1');
    const scope = run.append({ kind: 'scope', author: 'Lead', round: 1, summary: 'Limit the API' });
    const design = run.append({ kind: 'design', author: 'Architect', round: 1, summary: 'Token bucket', body: 'Use a token bucket per key.' });
    assert.deepStrictEqual([scope.id, design.id], ['scope-1', 'design-1']);
    assert.strictEqual(scope.artifactPath, undefined);
    assert.ok(design.artifactPath!.startsWith(nodePath.join(dir, 'runs', run.runId)));
    assert.strictEqual(fs.readFileSync(design.artifactPath!, 'utf8'), '# design: Token bucket\n\nUse a token bucket per key.\n');
    assert.strictEqual(new RunLedgerStore(dir).load(run.runId)!.getItem('design-1')!.summary, 'Token bucket');
    assert.strictEqual(run.latest('design')!.id, 'design-1');
    const old = store.create('old');
    const t = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(nodePath.join(dir, 'runs', old.runId, 'ledger.json'), t, t);
    store.prune();
    assert.ok(!fs.existsSync(nodePath.join(dir, 'runs', old.runId)));
    assert.ok(fs.existsSync(nodePath.join(dir, 'runs', run.runId)));
    store.prune(0);
    assert.deepStrictEqual(fs.readdirSync(nodePath.join(dir, 'runs')), []);
  });

  test('a reply without submit_result: verdict and summary are read from it', () => {
    const run = new RunLedgerStore(tmp()).create('g');
    const r = run.recordOutcomeFallback({ author: 'Reviewer', round: 2, text: '## Review\n\n**Two** problems in the parser.\n\nVERDICT: CHANGES NEEDED' });
    assert.deepStrictEqual([r.id, r.kind, r.verdict, r.summary], ['review-1', 'review', 'changes-needed', 'Two problems in the parser.']);
    assert.strictEqual(run.recordOutcomeFallback({ author: 'Reviewer', round: 3, text: 'Looks good.\nVERDICT: APPROVED' }).verdict, 'approved');
    assert.strictEqual(run.recordOutcomeFallback({ author: 'Coder', round: 1, text: 'Done.' }).kind, 'result');
  });

  test('context packets send each item once per session and save most of the text', () => {
    const run = new RunLedgerStore(tmp()).create(`Goal: build the export feature.\n${'Details. '.repeat(200)}`);
    const big = (w: string) => `${w} `.repeat(1500);
    run.append({ kind: 'scope', author: 'Lead', round: 1, summary: 'Scope', body: big('scope') });
    const p1 = run.contextPacket({ sessionId: 'arch', job: 'Design it' });
    assert.ok(p1.includes('## Goal') && p1.includes('scope scope'));
    run.append({ kind: 'design', author: 'Architect', round: 1, summary: 'Design', body: big('design') });
    const p2 = run.contextPacket({ sessionId: 'coder', job: 'Build it', resolvedKnowledgeText: 'KNOW', knowledgeAreaNames: ['core'] });
    assert.ok(p2.includes('design design') && p2.includes('KNOW'));
    run.append({ kind: 'diff', author: 'Coder', round: 1, summary: 'Diff', body: big('diff'), baseSha: 'a1', headSha: 'b2' });
    run.append({ kind: 'check', author: 'Relay', round: 1, summary: 'npm test', body: big('stdout'), passed: true });
    const p3 = run.contextPacket({ sessionId: 'rev', job: 'Review it' });
    assert.ok(p3.includes('diff diff') && !p3.includes('stdout stdout') && p3.includes('[check-1] check') && p3.includes('a1..b2'));
    run.append({ kind: 'review', author: 'Reviewer', round: 1, summary: 'Fix X', body: big('review'), verdict: 'changes-needed' });
    const p4 = run.contextPacket({ sessionId: 'coder', job: 'Fix it', feedback: 'Fix X', resolvedKnowledgeText: 'KNOW', knowledgeAreaNames: ['core'] });
    assert.ok(p4.startsWith('Goal (as before)') && p4.includes('review review') && !p4.includes('design design') && !p4.includes('scope scope') && !p4.includes('KNOW'));
    // two more fix rounds between the same Coder and Reviewer sessions
    for (let r = 2; r <= 3; r++) {
      run.append({ kind: 'diff', author: 'Coder', round: r, summary: `Fix ${r}`, body: 'small fix' });
      run.contextPacket({ sessionId: 'rev', job: 'Review again' });
      run.append({ kind: 'review', author: 'Reviewer', round: r, summary: `Nit ${r}`, body: 'one nit' });
      run.contextPacket({ sessionId: 'coder', job: 'Fix again' });
    }
    const m = run.metrics;
    assert.strictEqual(m.packetsBuilt, 8);
    assert.ok(m.savedChars > m.rawBaselineChars / 2, JSON.stringify(m));
  });

  test('one phonebook for workflows and hand-offs', () => {
    const reg = new RunSessionRegistry();
    reg.bind('run1', 'Coder', 's1');
    reg.bind('run1', 'Coder', 's2', 'shard-b');
    assert.strictEqual(reg.get('run1', 'Coder'), 's1');
    assert.deepStrictEqual(reg.lookupSession('s2'), { runId: 'run1', role: 'Coder', shard: 'shard-b' });
    reg.forgetSession('s1');
    assert.strictEqual(reg.get('run1', 'Coder'), undefined);
    reg.clearRun('run1');
    assert.strictEqual(reg.lookupSession('s2'), undefined);
  });

  test('submit_result reaches the run clipboard through the hub', async () => {
    execFileSync(process.execPath, ['--check', nodePath.resolve(__dirname, '..', '..', 'resources', 'handoff-mcp.js')]);
    const sessions = { getSession: (id: string) => (id === 'sess-r' ? { agentName: 'Reviewer' } : undefined) };
    const h = new TeamHub(nodePath.resolve(__dirname, '..', '..'), sessions as never, { events: new EventEmitter(), get: () => undefined } as never, (async () => ({})) as never);
    await h.start();
    try {
      const store = new RunLedgerStore(tmp());
      const registry = new RunSessionRegistry();
      h.setRunSupport({ registry, ledgers: store });
      const run = store.create('goal');
      registry.bind(run.runId, 'Reviewer', 'sess-r');
      const { servers, bind } = h.mcpServersFor('Reviewer');
      bind('sess-r');
      const env = Object.fromEntries((servers[0] as { env: Array<{ name: string; value: string }> }).env.map(e => [e.name, e.value]));
      const url = new URL('/result', env.RELAY_TEAM_URL).toString();
      const empty = await post(url, env.RELAY_TEAM_TOKEN, { caller: env.RELAY_TEAM_CALLER, args: { summary: ' ' } });
      assert.deepStrictEqual(empty, { ok: false, report: 'submit_result requires a non-empty summary.' });
      const ok = await post(url, env.RELAY_TEAM_TOKEN, { caller: env.RELAY_TEAM_CALLER, args: { kind: 'review', summary: 'One race', verdict: 'changes-needed', findings: [{ severity: 'must-fix', file: 'a.rs', line: 3, message: 'race' }, { bad: 1 }] } });
      assert.strictEqual(ok.ok, true);
      const item = run.latest('review')!;
      assert.deepStrictEqual([item.id, item.author, item.verdict, item.findings], ['review-1', 'Reviewer', 'changes-needed', [{ message: 'race', severity: 'must-fix', file: 'a.rs', line: 3 }]]);
      assert.strictEqual(h.takeSubmittedResult('sess-r')!.id, 'review-1');
      assert.strictEqual(h.takeSubmittedResult('sess-r'), undefined);
    } finally { h.dispose(); }
  });
});
