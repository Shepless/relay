import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import type { AuditIssueKind } from '@relay-v3/contract';
import { packets } from './packet';
import { decide, issueState, protectArea, refreshIssue, validateReply } from './findings';

type Batch = Parameters<typeof validateReply>[0];
type Question = Batch['questions'] extends ReadonlyMap<string, infer Q> ? Q : never;
const sha = 'a'.repeat(40);
const fixRef = 'b'.repeat(40);
const snapshot = 'c'.repeat(64);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const a = digest('a'), b = digest('b'), doc = digest('doc'), extra = digest('extra');
const areaId = digest('area'), rangeId = digest('range');
const responsibilityId = digest('storage'), anchorId = digest('save');
const first = 'queue(order)';
const instruction = 'Always queue the order.';
const docHash = digest(instruction);

function fixture(kind: AuditIssueKind = 'Duplicate logic', commitSha = sha, move = false, outcome = 'drop', primary = 'queue', peer = b, peerPath = 'two.ts', peerSnippet = outcome + '(order)') {
  const git = new Map<string,string>();
  const docs = new Map([['guide', instruction]]);
  const witnesses = new Map<string, Question['witnesses'] extends ReadonlyMap<string, infer W> ? W : never>();
  function behavior(moduleId: string, id: string, outcome: string) {
    return { moduleId, roleId: id === a ? 'home' : 'peer', operationId: kind === 'Doing too much' ? id : 'save',
      condition: 'offline', outcome, witnessIds: [id], delegateId: id === extra ? 'store' : null, alternative: false };
  }
  function add(id: string, path: string, snippet: string, result: string) {
    const living = id === doc;
    const startLine = move && !living ? 2 : 1;
    const body = (startLine === 2 ? '\n' : '') + snippet;
    if (!living) git.set(path, body);
    const blob = createHash('sha1').update('blob ' + Buffer.byteLength(body) + '\0' + body).digest('hex');
    const moduleId = kind === 'Doing too much' ? a : id;
    const citation = {
      id, source: living ? 'livingDoc' as const : 'git' as const, path, snippet, startLine, startColumn: 1,
      endLine: startLine, endColumn: snippet.length + 1, docHash: living ? docHash : null,
      commitSha: living ? null : commitSha, blob: living ? null : blob,
    };
    const decision = behavior(moduleId, id, result);
    witnesses.set(id, { citation, moduleId, edgeIds: [id], concernIds: [areaId], ...(!living && { decision }) });
  }
  add(a, 'one.ts', primary + '(order)', primary);
  add(peer, peer === b ? peerPath : 'three.ts', peerSnippet, outcome);
  add(doc, 'guide', instruction, '');
  add(extra, 'extra.ts', 'store.save(order)', 'pass');
  const q: Question = { responsibilityId, anchorId, witnesses, required: [a,peer], contrary: [], owners: [],
    independentChanges: [[
      { witnessId: a, responsibilityId: 'checkout', partnerId: 'payments' },
      { witnessId: peer, responsibilityId: 'reporting', partnerId: 'analytics' },
    ]],
    rule: { source: 'document', id: doc, meaning: 'use queue' },
    violations: new Map([[peer, new Set([doc])]]),
    instruction: { id: doc, meaning: 'always queue', contradicts: new Set([peer]) } };
  const questions = new Map([['q',q]]);
  const batch: Batch = { areaId, rangeId, commitSha, questions, git, docs, secrets: [] };
  const claim = { kind, responsibilityId, anchorId, witnessIds: [a,peer,doc], contraryIds: [] as string[],
    title: 'Orders can disappear', problem: 'Offline orders are dropped, so buyers lose their work.',
    howToFix: 'Route offline orders through the queue.', verify: 'Disconnect and check that the order is saved.',
    canonicalHome: 'Order store', preserve: 'Keep online checkout working.', counterEvidence: 'Online orders are saved.' };
  const result = { questionId: 'q', outcome: 'issue', witnessIds: claim.witnessIds, contraryIds: [], claims: [claim],
    decisions: [{ operationId: kind === 'Doing too much' ? a : 'save', condition: 'offline',
      outcome: primary, witnessIds: [a], delegateId: null }] };
  const reply = { areaId, rangeId, results: [result], complete: true };
  function finding() {
    const parsed = validateReply(batch, reply);
    if (!parsed.complete) throw new Error('Expected a complete reply');
    return [...parsed.findings.values()][0]!;
  }
  return { batch, reply, finding, q, result, claim, git, docs, questions, witnesses };
}

test.each(['Duplicate logic','Wrong layer','No owner','Doing too much','Outdated doc'] as const)(
  '%s needs the corresponding evidence, including pinned Git', kind => {
    const { finding, q, witnesses } = fixture(kind);
    expect(finding()).toMatchObject({ kind, problem: expect.stringContaining('buyers'), verify: expect.stringContaining('Disconnect') });
    const d = witnesses.get(b)!.decision!;
    witnesses.set(b, { ...witnesses.get(b)!, decision: { ...d, delegateId: 'store' } });
    q.owners = ['store'];
    q.violations = new Map();
    q.instruction!.contradicts = new Set();
    expect(finding).toThrow('insufficient_evidence');
  });

test('does not substitute another occurrence or trust changed docs, invented quotes, secrets or unchecked contrary evidence', () => {
  const { finding, git, docs, claim, witnesses, q } = fixture();
  git.set('one.ts', '\n' + first);
  expect(finding).toThrow('evidence_changed');
  git.set('one.ts', first);
  docs.set('guide', instruction.replace('queue','print'));
  expect(finding).toThrow('evidence_changed');
  docs.set('guide', instruction);
  const c = witnesses.get(a)!.citation;
  witnesses.set(a, { ...witnesses.get(a)!, citation: { ...c, startColumn: 2 } });
  expect(finding).toThrow('evidence_changed');
  witnesses.set(a, { ...witnesses.get(a)!, citation: c });
  for (const title of ['See made-up.ts:12', 'It says "delete(order)"', 'password=secret123', "The code calls ('eraseAll()')", 'See src/Makefile#L42', 'One. Two. Three.' ]) {
    claim.title = title;
    expect(finding).toThrow('invalid_reply');
  }
  claim.title = "Buyers can't save orders";
  expect(finding().title).toBe(claim.title);
  q.contrary = [extra];
  expect(finding).toThrow('invalid_reply');
});

test('splits long verified witnesses at character boundaries without losing the original text', () => {
  const outcome = '🌿'.repeat(400);
  const { finding } = fixture('Duplicate logic', sha, false, outcome);
  const parts = [...finding().where.values()].filter(c => c.path === 'two.ts');
  expect(parts.map(c => c.snippet).join('')).toBe(outcome + '(order)');
  expect(parts[0]!.endColumn).toBe(parts[1]!.startColumn);
  for (const c of parts) expect(Buffer.byteLength(JSON.stringify(c.snippet))).toBeLessThanOrEqual(1024);
});

test('applies an annotation only to the supplied subject with verified witnesses', () => {
  const { q, result, reply, batch } = fixture();
  q.subject = { type: 'module', id: a };
  const annotation = { subject: q.subject, label: 'Orders', role: 'Saves orders.', layerId: 'data', witnessIds: [a] };
  const annotated = { ...reply, results: [{ ...result, annotation }] };
  expect(validateReply(batch, annotated)).toMatchObject({ results: [{ annotation: { role: 'Saves orders.' } }] });
  annotation.subject = { type: 'module', id: b };
  expect(() => validateReply(batch, annotated)).toThrow('invalid_reply');
});

test('requires a terminal disposition for every question and validates decision joins', () => {
  const { batch, reply, result, finding } = fixture();
  for (const results of [[], [result,result], [{ ...result, questionId: 'invented' }]]) {
    expect(() => validateReply(batch, { ...reply, results })).toThrow('invalid_reply');
  }
  expect(validateReply(batch, { ...reply, complete: false })).toEqual({ complete: false });
  const split = { ...result, claims: [], outcome: 'split' };
  expect(validateReply(batch, { ...reply, results: [split] })).toEqual({ complete: false });
  const uncertain = { ...split, outcome: 'uncertain', explanation: 'The offline path is unclear.' };
  expect(validateReply(batch, { ...reply, results: [uncertain] })).toMatchObject({ results: [{
    outcome: 'uncertain', explanation: uncertain.explanation,
  }] });
  result.decisions[0]!.outcome = 'invented';
  expect(finding).toThrow('invalid_reply');
});

test('keeps all 67 distinct anchors in the same files and unions repeated evidence', () => {
  const { questions, q, result, claim, reply, batch } = fixture();
  questions.clear();
  reply.results = Array.from({ length: 67 }, (_,i) => {
    const questionId = String(i), anchorId = digest(questionId);
    questions.set(questionId, { ...q, anchorId });
    const item = { ...claim, anchorId };
    const extended = { ...item, witnessIds: [...item.witnessIds, extra] };
    return { ...result, questionId, witnessIds: extended.witnessIds, claims: [item, extended] };
  });
  const parsed = validateReply(batch, reply);
  expect(parsed.findings?.size).toBe(67);
  for (const issue of parsed.findings!.values()) expect(issue.moduleIds.has(extra)).toBe(true);
});

const now = Date.UTC(2026,0,1);
const approval = { actor: 'owner', confirmed: true, snapshot, now, target: sha, mapRun: 'one',
  fixes: new Map<string,Set<string>>() };
const initial = refreshIssue(null, fixture().finding(), 'one', sha, new Set(), 'settled').issue;
const close = { id: initial.finding.id, reason: 'Reviewed with the team', expected: { status: 'open' as const, rev: 1, snapshot } };

test('omissions stay open and ignored decisions survive moves and callers until midnight UTC', () => {
  expect(issueState(initial,'two',now)).toMatchObject({ status: 'open', needsRecheck: true });
  const ignore = { ...close, op: 'ignore' as const, expiresOn: '2026-01-02' };
  for (const expiresOn of ['2026-02-30','2026-01-01']) expect(() => decide(initial,{ ...ignore, expiresOn },approval)).toThrow();
  const ignored = decide(initial,ignore,approval).issue;
  const moved = fixture('Duplicate logic',fixRef,true);
  moved.claim.witnessIds.push(extra);
  const next = refreshIssue(ignored,moved.finding(),'two',fixRef,new Set([sha]), 'settled').issue;
  expect(issueState(next,'two',now)).toMatchObject({ status: 'ignored', expiresAt: now + 86400000 });
  expect(issueState(next,'two',now + 86400000).status).toBe('open');
  expect(next.finding.where.get(a)?.startLine).toBe(2);
});

test('resolve requires a confirmed relevant reachable commit and only newer material recurrence reopens it', () => {
  const resolve = { ...close, op: 'resolve' as const, fixRef };
  expect(() => decide(initial,resolve,approval)).toThrow('insufficient_evidence');
  const approved = { ...approval, fixes: new Map([[fixRef,new Set([close.id])]]) };
  expect(() => decide(initial,resolve,{ ...approved, confirmed: false })).toThrow('forbidden');
  const resolved = decide(initial,resolve,approved).issue;
  expect(() => decide(resolved,resolve,approved)).toThrow('stale_issue');
  const newer = 'd'.repeat(40);
  const changed = fixture('Duplicate logic',newer,false,'reject').finding();
  expect(refreshIssue(resolved,changed,'two',newer,new Set(), 'settled').issue.choice).toEqual(resolved.choice);
  const reopened = refreshIssue(resolved,changed,'two',newer,new Set([fixRef]), 'settled');
  expect(reopened.previous).toEqual(resolved.choice);
  expect(issueState(reopened.issue,'two',now).status).toBe('open');
  expect(decide(resolved,{ op: 'reopen', id: close.id, expected: { status: 'resolved', rev: 2, snapshot } },approved)
    .issue.choice.status).toBe('open');
});

test('offers an editable owner draft and leaves unsupported patterns blank', () => {
  const draft = { ownerId: 'orders', job: 'Save orders', pattern: 'store.save(', ownersRev: 4 };
  const proposal = { ...draft, path: 'one.ts', base: sha };
  expect(protectArea(initial, a, draft)).toEqual(proposal);
  expect(() => protectArea(initial, doc, draft)).toThrow('evidence_changed');
  expect(protectArea(initial, a, { ...draft, pattern: '*.save' })).toEqual({ ...proposal, pattern: null });
});

test('a serialized child supplies all identities for a claim and annotation', () => {
  const { batch, q, claim } = fixture();
  q.subject = { type: 'module', id: a };
  const required = q.required.map(id => {
    const { path, startLine, snippet } = q.witnesses.get(id)!.citation;
    return { id, path, startLine, text: snippet };
  });
  const question = { id: 'q', responsibilityId, anchorId, subject: q.subject, required, contrary: [],
    operations: ['save','retry'].map(id => ({ id, spans: required })) };
  const pages = packets({ areaId, rangeId, questions: [question] }, {
    host: [], project: [], rules: [], target: sha, task: 'Review', secrets: [], windowTokens: 12000,
    tokens: prompt => JSON.parse(prompt).questions[0].operations.length * 700,
  });
  let count = 0;
  for (const page of pages) {
    if (!('prompt' in page)) throw new Error(page.reason);
    const packet = JSON.parse(page.prompt);
    const sent: typeof question = packet.questions[0];
    const witnessIds = sent.required.map(w => w.id);
    const result = { questionId: sent.id, witnessIds, contraryIds: [], outcome: 'issue', decisions: [],
      claims: [{ ...claim, responsibilityId: sent.responsibilityId, anchorId: sent.anchorId, witnessIds }],
      annotation: { subject: sent.subject, label: 'Orders', role: 'Saves orders.', layerId: 'data', witnessIds: [witnessIds[0]] } };
    const reply = { areaId: packet.areaId, rangeId: packet.rangeId, results: [result], complete: true };
    expect(validateReply({ ...batch, rangeId: page.range.rangeId }, reply).complete).toBe(true);
    count++;
  }
  expect(count).toBe(2);
});

test('different checkout steps and partners do not establish unrelated responsibilities', () => {
  const { q, finding } = fixture('Doing too much');
  const [left, right] = q.independentChanges![0]!;
  q.independentChanges = [[left, { ...right, responsibilityId: left.responsibilityId }]];
  expect(finding).toThrow('insufficient_evidence');
  q.independentChanges = [[left, { ...right, partnerId: left.partnerId }]];
  expect(finding).toThrow('insufficient_evidence');
  q.independentChanges = [];
  expect(finding).toThrow('insufficient_evidence');
});

test('an approved settings rule needs a matching violation and only the Git site as evidence', () => {
  const { q, claim, result, finding } = fixture('Wrong layer');
  q.rule = { source: 'settings', id: 'orders', meaning: 'Save through the store' };
  q.violations = new Map([[b, new Set(['orders'])]]);
  q.required = [b];
  result.decisions = [];
  result.witnessIds = claim.witnessIds = [b];
  expect([...finding().where.keys()]).toEqual([b]);
  q.rule.id = 'reports';
  expect(finding).toThrow('insufficient_evidence');
});

test.each(['ignore','resolve'] as const)('%s survives reversed partial proofs after a line move', op => {
  const third = digest('third');
  const second = fixture('Duplicate logic',sha,false,'reject','queue',third).finding();
  const union = refreshIssue(initial,second,'one',sha,new Set(),'settled').issue;
  const expected = { ...close.expected, rev: union.rev };
  const action = op === 'ignore' ? { ...close, expected, op, expiresOn: '2026-01-02' } :
    { ...close, expected, op, fixRef };
  const closed = decide(union,action,{ ...approval, fixes: new Map([[fixRef,new Set([close.id])]]) }).issue;
  const newer = 'd'.repeat(40);
  const ancestors = new Set([sha,fixRef]);
  const moved = (outcome: string) => fixture('Duplicate logic',newer,true,outcome,'queue',outcome === 'reject' ? third : b).finding();
  const partial = refreshIssue(closed,moved('reject'),'two',newer,ancestors,'partial');
  expect(partial.issue.choice).toEqual(closed.choice);
  expect(partial.previous).toBeNull();
  const settled = refreshIssue(partial.issue,moved('drop'),'two',newer,ancestors,'settled');
  expect(settled.issue.finding.materialDigest).toBe(union.finding.materialDigest);
  expect(settled.issue.choice).toEqual(closed.choice);
});

test('a verified swap of owner and peer outcomes after a fix reopens the issue', () => {
  const resolved = decide(initial,{ ...close, op: 'resolve', fixRef },
    { ...approval, fixes: new Map([[fixRef,new Set([close.id])]]) }).issue;
  const newer = 'd'.repeat(40);
  const swapped = fixture('Duplicate logic',newer,true,'queue','drop').finding();
  const next = refreshIssue(resolved,swapped,'two',newer,new Set([fixRef]),'settled');
  expect(next.previous).toEqual(resolved.choice);
  expect(issueState(next.issue,'two',now).status).toBe('open');
});

test('another implementation with the same role and behavior preserves an ignore', () => {
  const ignored = decide(initial, { ...close, op: 'ignore', expiresOn: '2026-01-02' }, approval).issue;
  const moved = fixture('Duplicate logic',fixRef,true).finding();
  const repeated = fixture('Duplicate logic',fixRef,true,'drop','queue',digest('another peer')).finding();
  const ancestors = new Set([sha]);
  const partial = refreshIssue(ignored,moved,'two',fixRef,ancestors,'partial').issue;
  const next = refreshIssue(partial,repeated,'two',fixRef,ancestors,'settled').issue;
  expect(next.finding.where.size).toBe(initial.finding.where.size + 1);
  expect(next.choice).toEqual(ignored.choice);
});

test('cites ordinary token code from pinned Git but never a credential literal', () => {
  for (const code of ["if (token === '') drop", 'this.token = options.token; drop']) {
    const where = [...fixture('Duplicate logic', sha, false, code).finding().where.values()];
    expect(where.find(c => c.path === 'two.ts')?.snippet).toBe(code + '(order)');
  }
  for (const code of ["this.token = 'abc'; drop", 'const password = "secret"; drop']) {
    expect(fixture('Duplicate logic', sha, false, code).finding).toThrow('insufficient_evidence');
  }
  const cite = (path: string, code: string) => fixture('Duplicate logic', sha, false, 'drop', 'queue', b, path, code).finding;
  expect(cite('two.ts', "const password = '$Hunter42'; drop")).toThrow('insufficient_evidence');
  const line = '      RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-}';
  expect(cite('docker-compose.yml', line)().where.get(b)?.snippet).toBe(line);
  expect(cite('docker-compose.yml', 'RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-hunter2}')).toThrow('insufficient_evidence');
  expect(cite('docker-compose.yml', 'password: hunter2')).toThrow('insufficient_evidence');
  expect(cite('settings.yaml', 'password: "$Hunter42!" # drop')).toThrow('insufficient_evidence');
  expect(cite('.github/workflows/release.yml', 'password: "${{ secrets.PASSWORD }}" # drop')).not.toThrow();
  expect(cite('Dockerfile', 'ENV DB_PASSWORD=hunter2 drop')).toThrow('insufficient_evidence');
  expect(cite('two.ts', 'const password = `${input}`; drop')).not.toThrow();
  expect(cite('Dockerfile', 'ENV DB_PASSWORD=$DB_PASSWORD drop')).not.toThrow();
});
