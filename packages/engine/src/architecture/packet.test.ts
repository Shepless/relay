import { expect, test } from 'vitest';
import { freezeAreas, packets, sourceLines, splitRange } from './packet';

const context = { host: [{ do: 'Global', dont: 'Skip' }], project: [{ do: 'Local', dont: 'Hide' }],
  rules: ['Use the store'], target: 'main', task: 'Check calls', windowTokens: 12400, secrets: [] };
const spans = sourceLines({ id: 's', path: 'a', startLine: 4,
  text: Array.from({ length: 129 }, () => '🌿"\\'.repeat(6)).join('\n') });
const question = { id: 'q', responsibilityId: 'job', anchorId: 'save', subject: { type: 'module' as const, id: 'a' }, required: [spans[0]!], contrary: [spans[1]!], operations: [{ id: 'op', spans }] };
const root = { areaId: 'a', rangeId: 'r', questions: [question] };

test('freezes stable alternating parents including empty groups and unmatched obligations', () => {
  const areas = freezeAreas((['prior','doc','module','module','concern','prior'] as const).map((kind,i) =>
    ({ kind, id: i === 5 ? '2' : String(i), candidateIds: i === 4 ? [] : [String(i)] })));
  expect(areas.map(a => a.id)).toEqual(['2','4','3','1','0']);
  expect(areas[0]?.candidateIds).toEqual(['2','5']);
  expect(Object.isFrozen(areas)).toBe(true);
  expect(freezeAreas([
    { kind: 'prior', id: 'old', candidateIds: ['same'] },
    { kind: 'module', id: 'home', candidateIds: ['same'] },
  ])).toEqual([{ id: 'home', candidateIds: ['same'] }]);
});

test('covers every line once with repeated seam context and exact escaped UTF-8 admission', () => {
  const pages = [...packets(root, context)];
  const seen = [];
  for (const page of pages) {
    if (!('prompt' in page)) throw new Error(page.reason);
    expect(page.bytes).toBe(Buffer.byteLength(page.prompt));
    expect(page.bytes).toBeLessThanOrEqual(1108);
    const q = page.range.questions[0]!;
    expect(q.contrary).toEqual(question.contrary);
    expect(q.required).toEqual(question.required);
    expect(page.prompt.indexOf('Global')).toBeLessThan(page.prompt.indexOf('Local'));
    expect(page.prompt).toContain(context.rules[0]);
    expect(q.operations[0]?.context).toEqual(seen.at(-1));
    seen.push(...q.operations[0]!.spans);
  }
  expect(seen).toEqual(spans);
});

test('resume strictly reduces question, operation, then span, and blocks an indivisible comparison', () => {
  const q = { ...question, operations: [...question.operations, { id: 'b', spans }] };
  const [first] = splitRange({ ...root, questions: [q, question] });
  expect(first!.questions).toEqual([q]);
  const [next] = splitRange(first!);
  expect(next!.questions).toEqual([question]);
  expect(splitRange(next!)[0]!.questions[0]!.operations[0]!.spans).toHaveLength(64);
  expect([...packets(root, { ...context, windowTokens: null })][0]?.reason).toBe('context_unknown');
  expect([...packets(root, { ...context, tokens: () => 1, rules: ['x'.repeat(262144)] })][0]?.reason).toBe('context_too_small');
  expect([...packets(root, { ...context, rules: ['password="do-not-send"'] })][0]?.reason).toBe('insufficient_evidence');
});

test('admits an exact byte fit, blocks one byte over, and charges the tokenizer when supplied', () => {
  const atom = { ...root, questions: [{ ...question, operations: [] }] };
  const [page] = packets(atom, context);
  if (!page || !('prompt' in page)) throw new Error('Expected a prompt');
  const windowTokens = Math.ceil((page.bytes + 8192) * 4 / 3);
  const exact = { ...context, windowTokens };
  expect([...packets(atom, exact)]).toEqual([page]);
  const over = { ...exact, task: context.task + '!' };
  expect([...packets(atom, over)][0]?.reason).toBe('context_too_small');
  expect([...packets(atom, { ...over, tokens: () => 1 })][0]?.reason).toBeUndefined();
});

test('admits source declarations but blocks credential literals and known values before escaping', () => {
  function packet(text: string, path = 'a.ts') {
    const required = [{ ...spans[0]!, text, path }];
    return [...packets({ ...root, questions: [{ ...question, required, operations: [] }] },
      { ...context, secrets: ['internal_value'] })][0]!;
  }
  for (const source of ['token: string\nconst password = input', "if (token === '') {", "token == 'end' || token !== 'x'",
    'this.token = options.token', 'send({ token: options.token, password })', "const token = ''", 'token => token.id',
    "const label = token ? token : 'none'", 'const url = `/login?token=${token}`',
    'headers = { authorization: `Bearer ${token}` }', "type={shown ? 'password' : 'text'}", "ask('Pairing code: ', input)",
    '// Basic credentials are optional.']) {
    expect(packet(source), source).toHaveProperty('prompt');
  }
  for (const source of ['const password = "secret"', "token: 'abc'", 'const password = internal_value',
    "this.token = 'abc'", 'const password: string = "secret"', '{"password": "secret"}', 'password := "secret"',
    'password = """secret"""', "password = '\\'secret'", 'password = 12345678', "a ?? b\ntoken = 'abc'", 'token = `abc${suffix}`', "token === '' || (token = 'abc')",
    "fetch('/login?token=abc')", "if (token === 'ghp_" + 'a'.repeat(24) + "')", "auth('Bearer abcdefgh')"]) {
    expect(packet(source).reason, source).toBe('insufficient_evidence');
  }
  for (const path of ['.env.local', 'deploy.yml', 'run.sh']) {
    expect(packet('TOKEN=hunter2', path).reason).toBe('insufficient_evidence');
    expect(packet('TOKEN=$TOKEN', path)).toHaveProperty('prompt');
  }
  for (const [path, source] of [
    ['a.ts', "const password = '$Hunter42'"], ['a.ts', 'const password = "$Hunter42"'], ['a.ts', 'const password = `$Hunter42`'],
    ['a.ts', "const password = '${Hunter42}'"], ['a.ts', "fetch('/login?token=$Hunter42')"], ['a.py', "password = '$Hunter42'"],
    ['a.go', 'password := "$Hunter42"'], ['a.php', "$password = '$Hunter42';"], ['run.sh', "PASSWORD='$Hunter42'"],
    ['run.sh', 'PASSWORD="\\$Hunter42"'], ['run.sh', 'PASSWORD=${PASSWORD:-hunter2}'], ['deploy.yml', "password: '$Hunter42'"],
    ['docker-compose.yml', 'RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-hunter2}'],
    ['compose.yaml', 'password: hunter2'], ['settings.yaml', 'password: ${PASSWORD:-}'],
    ['settings.yaml', 'password: "$Hunter42!"'], ['settings.yaml', 'password: $Hunter42!'],
    ['Dockerfile', 'ENV DB_PASSWORD=hunter2'], ['Dockerfile', "ENV DB_PASSWORD='$Hunter42'"], ['docker/Dockerfile.web', 'ENV DB_PASSWORD hunter2'],
    ['Dockerfile', 'ARG API_KEY=hunter2'], ['Makefile', 'TOKEN ?= hunter2'], ['.npmrc', '_authToken=hunter2'],
    ['app.properties', 'db.password=$Hunter42'], ['settings.unknown', 'password=hunter2'], ['README.md', 'DB_PASSWORD=hunter2'],
    ['README.md', 'password: hunter2'],
  ] as const) {
    expect(packet(source, path).reason, path + ' ' + source).toBe('insufficient_evidence');
  }
  for (const [path, source] of [
    ['a.ts', 'const body = `{"token":"${token}"}`'], ['a.ts', 'const password = `${user.password}`'], ['a.py', 'connect(password=password)'],
    ['a.kt', 'val token = "$token"'], ['a.php', '$password = "$input";'], ['run.sh', 'PASSWORD="$DB_PASSWORD"'],
    ['run.sh', 'curl "https://x.test/?token=$TOKEN"'], ['run.sh', 'TOKEN=$(cat token.txt)'], ['deploy.yml', "token: '${{ secrets.TOKEN }}'"],
    ['docker-compose.yml', '      RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-}'],
    ['deploy/compose.yaml', 'password: ${PASSWORD}'],
    ['.github/workflows/release.yml', 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'],
    ['Dockerfile', 'ARG TOKEN\nENV TOKEN=${TOKEN} DB_PASSWORD="$DB_PASSWORD"'], ['Dockerfile', 'ENV DB_PASSWORD $DB_PASSWORD'],
    ['Makefile', 'TOKEN ?= $(shell cat token.txt)'], ['app.properties', 'db.password=${DB_PASSWORD}'], ['query.sql', 'SET token = excluded.token'],
    ['README.md', 'Password: at least 8 characters.'], ['prices.json', '{"cost_per_token": 1.5e-05}'],
  ] as const) {
    expect(packet(source, path), path + ' ' + source).toHaveProperty('prompt');
  }
  for (const field of ['host', 'project']) {
    const settings = { ...context, [field]: [{ do: 'Hide internal_value', dont: 'Publish' }], secrets: ['internal_value'] };
    expect([...packets(root, settings)][0]?.reason).toBe('insufficient_evidence');
  }
});

test('keeps emitting every range after an ordinary token comparison', () => {
  const lines = spans.map((span, i) => i === 3 ? { ...span, text: "if (token === '') return;" } : span);
  const pages = [...packets({ ...root, questions: [{ ...question, operations: [{ id: 'op', spans: lines }] }] }, context)];
  expect(pages.flatMap(page => {
    if (!('prompt' in page)) throw new Error(page.reason);
    return page.range.questions[0]!.operations[0]!.spans;
  })).toEqual(lines);
});
