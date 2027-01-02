// The architectural boundary rules Oxlint cannot express, walked over the TypeScript syntax tree of one source file.
// `fitness/gates.test.mjs` runs them against violating and valid fixtures and against every package source file.
import { dirname, posix } from 'node:path';
import ts from 'typescript';

const LEGACY_HOLD = new Set(['holdKind', 'holdCode', 'holdReason']);
const WEB_STATUS_PROPS = new Set(['hold', 'nextRetryAt']);
const SLICE_ONLY_STATES = new Set(['planned', 'active', 'completed']);
const ERROR_NAMES = new Set(['e', 'err', 'error', 'cause', 'caught', 'failure', 'reason']);
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);

const isTest = (path) => /\.test\.tsx?$/.test(path);
const unparen = (node) => (ts.isParenthesizedExpression(node) ? unparen(node.expression) : node);
const packageOf = (path) => /^packages\/([^/]+)\//.exec(path)?.[1] ?? null;
const screenEntry = (path) => /^packages\/web\/src\/screens\/([^/]+)/.exec(path)?.[1]?.replace(/\.[^.]+$/, '') ?? null;

/** Every module specifier a file imports, re-exports, requires or loads dynamically, with its node for the line number. */
function* moduleSpecifiers(sf) {
  const stack = [sf];
  while (stack.length > 0) {
    const node = stack.pop();
    const literal = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0]
        : undefined;
    if (literal && ts.isStringLiteralLike(literal)) yield { text: literal.text, node };
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
}

const propertyName = (node) => (ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null);

const SCOPED_COMPONENT = /^packages\/web\/src\/components\/(?:(?:preview|diff|code)\/|(?:relay\/OwnerSurface|ask-lead)\.tsx$)/;
const HANDOFF = 'enqueueLeadDraftHandoff';

/**
 * Operational errors render through OwnerSurface, which owns the alert role. These are the hand-written alerts that
 * remain, mostly form field hints, as a count per file under packages/web/src: any further one is a violation.
 */
const RAW_ALERTS = {
  'components/Composer.tsx': 1,
  'components/ChartBlock.tsx': 1,
  'components/FileAttachDialog.tsx': 1,
  'components/FolderPicker.tsx': 1,
  'components/HostAccessPanel.tsx': 2,
  'components/OwnerEditSheet.tsx': 3,
  'components/PipelineCompanionsEditor.tsx': 1,
  'components/PipelineIssuesStage.tsx': 1,
  'components/PipelinePublishStage.tsx': 2,
  'components/ReleasePublishPlan.tsx': 1,
  'components/RemoveProjectDialog.tsx': 1,
  'components/TriggerSheet.tsx': 1,
  'components/architecture/ArchitectureModelPicker.tsx': 1,
  'components/home/GlobalSetupTile.tsx': 1,
  'components/home/HomeQuickTaskModal.tsx': 1,
  'components/preview/ConsoleView.tsx': 1,
  'components/relay/ToastRegion.tsx': 1,
  'components/settings/ProjectSetupTab.tsx': 1,
  'components/work-pulls/PullsPage.tsx': 1,
  'components/workflow-canvas/WorkflowDialogs.tsx': 2,
  'components/workflow-canvas/WorkflowDrawer.tsx': 2,
  'components/workflow-canvas/WorkflowNotices.tsx': 1,
  'screens/ProjectSettings.tsx': 1,
};

const mentionsAlert = node => (ts.isStringLiteralLike(node) ? node.text === 'alert' : Boolean(ts.forEachChild(node, mentionsAlert)));
const isRawAlert = node => ts.isJsxAttribute(node) && node.name.getText() === 'role' && node.initializer !== undefined && mentionsAlert(node.initializer);

const referenceName = node => ts.isIdentifier(node) ? node.text : propertyName(node);

function bypassesAgentScope(node, checker) {
  if (ts.isImportSpecifier(node)) return (node.propertyName ?? node.name).text === HANDOFF;
  if (!ts.isCallExpression(node)) return false;
  const callee = ts.skipOuterExpressions(node.expression);
  if (referenceName(callee) === HANDOFF) return true;

  // Both the wire RPC and direct chat.open syntax must defer recipient selection to agent-scope.
  const [first, second] = node.arguments;
  let input;
  if (first && ts.isStringLiteralLike(first) && first.text === 'chat.open') input = second;
  else if (propertyName(callee) === 'open' && referenceName(callee.expression) === 'chat') input = first;
  if (!input) return false;
  const kind = checker?.getTypeAtLocation(input).getProperty('kind');
  if (kind && checker.getTypeOfSymbolAtLocation(kind, input).value === 'lead') return true;

  // Inline properties can widen to string on the object even when the value is a literal.
  const options = ts.skipOuterExpressions(input);
  return ts.isObjectLiteralExpression(options) && options.properties.some(prop => {
    if (prop.name?.text !== 'kind') return false;
    if (ts.isShorthandPropertyAssignment(prop)) {
      const binding = checker?.getShorthandAssignmentValueSymbol(prop);
      return binding && checker.getTypeOfSymbolAtLocation(binding, prop.name).value === 'lead';
    }
    if (!ts.isPropertyAssignment(prop)) return false;
    const value = ts.skipOuterExpressions(prop.initializer);
    return (ts.isStringLiteralLike(value) && value.text === 'lead') || checker?.getTypeAtLocation(value).value === 'lead';
  });
}

const LOG_PRODUCER = /^packages\/engine\/src\/(?:pipeline\/(?:adapters|playbook-runner|fsm)|release\/runner|views\/inbox-(?:waits|results))\.ts$/;

function rawLog(node) {
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) return /full\s+log\s*:/i.test(node.text);
  if (propertyName(node) !== 'stderr' && !(ts.isIdentifier(node) && node.text === 'stderr' && !ts.isDeclarationName(node)
    && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node))) return false;
  for (let value = node; value.parent; value = value.parent) {
    const parent = value.parent;
    if (ts.isTemplateSpan(parent)) return true;
    if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) continue;
    if (ts.isCallExpression(parent) && (parent.expression === value || parent.expression.getText() === 'String')) continue;
    if (propertyName(parent) !== null && parent.expression === value) continue;
    return false;
  }
  return false;
}

const statusOf = (node) => ts.isIdentifier(node) ? node.text === 'status' : propertyName(node) === 'status';

function rawKind(node) {
  const name = propertyName(node);
  if (name === 'lastError' || name === 'error' || (name === 'reason' && statusOf(unparen(node.expression)))) return 'raw';
  if (!ts.isCallExpression(node)) return null;
  const callee = unparen(node.expression);
  const fn = referenceName(callee);
  return fn === 'rawTextOf' || fn === 'messageOf' ? 'flattened' : null;
}

function isSurface(type) {
  return ['code', 'title', 'body', 'actions', 'details', 'highlights'].every((key) => type.getProperty(key));
}

// Only a structured surface, or a record carrying one, is ready to forward. A string stays raw however its controller worded it.
function surfaceType(checker, type) {
  const value = checker.getNonNullableType(type);
  if (isSurface(value)) return true;
  const surface = value.getProperty('surface');
  return !!surface && isSurface(checker.getNonNullableType(checker.getTypeOfSymbol(surface)));
}

const surfaceAt = (checker, node) => !!checker && surfaceType(checker, checker.getTypeAtLocation(node));

// Resolve local aliases in their lexical scope. A parameter or a new declaration shadows an outer binding.
function surfaceBindings(checker) {
  const scopes = new Map();
  function lookup(id) {
    for (let scope = id.parent; scope; scope = scope.parent) {
      const locals = scopes.get(scope);
      if (locals?.has(id.text)) return locals.get(id.text);
    }
    return null;
  }
  function bindingKind(input) {
    if (!input) return null;
    const value = unparen(input);
    if (ts.isIdentifier(value)) return lookup(value);
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(value.operatorToken.kind)) {
      return bindingKind(value.left) ?? bindingKind(value.right);
    }
    if (propertyName(value) === 'sentence') return bindingKind(value.expression);
    if (ts.isCallExpression(value) && value.expression.getText() === 'parseSurfaceDetails') return bindingKind(value.arguments[0]);
    return rawKind(value);
  }
  function bind(node) {
    const base = node.initializer && unparen(node.initializer);
    let scope = node.parent;
    while (!ts.isBlock(scope) && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    const locals = scopes.get(scope);
    if (ts.isIdentifier(node.name)) {
      locals.set(node.name.text, bindingKind(base));
    } else if (ts.isObjectBindingPattern(node.name)) {
      for (const part of node.name.elements) {
        const key = (part.propertyName ?? part.name).text;
        const raw = key === 'lastError' || (key === 'error' && !surfaceAt(checker, part.name))
          || (key === 'reason' && base && statusOf(base)) || (key === 'sentence' && bindingKind(base));
        if (ts.isIdentifier(part.name)) locals.set(part.name.text, raw ? 'raw' : null);
      }
    } else {
      for (const part of node.name.elements) {
        if (ts.isBindingElement(part) && ts.isIdentifier(part.name)) locals.set(part.name.text, part.name.text === 'error' && !surfaceAt(checker, part.name) ? 'raw' : null);
      }
    }
  }
  return (node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) bind(node);
    const reference = ts.isIdentifier(node) && !ts.isDeclarationName(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node);
    const kind = rawKind(node) ?? (reference ? lookup(node) : null);
    return kind && renderedInJsx(node, kind, checker);
  };
}

// Follow values to JSX, ignoring guards and callbacks. Only the renderer may receive a raw failure.
function renderedInJsx(node, kind, checker) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isJsxSpreadAttribute(parent)) return kind === 'flattened' || parent.parent.parent.tagName.getText() !== 'OwnerSurface';
    if (ts.isJsxExpression(parent)) {
      const attr = parent.parent;
      if (!ts.isJsxAttribute(attr)) return true;
      if (kind === 'flattened') return true;
      if (attr.name.text === 'error' && surfaceAt(checker, child)) return false;
      const tag = attr.parent.parent.tagName.getText();
      if (tag === 'OwnerSurface' && ['failure', 'surface'].includes(attr.name.text)) return false;
      return /^(error|children|title|description|message|body|text|label|aria-label|alt|value|hint|subtitle|placeholder|content|prefix|detail|tooltip|summary|validation)$/.test(attr.name.text);
    }
    if (ts.isFunctionLike(parent) || ts.isStatement(parent) || ts.isPrefixUnaryExpression(parent)) return false;
    if (ts.isConditionalExpression(parent) && parent.condition === child) return false;
    if (ts.isBinaryExpression(parent) && (COMPARISONS.has(parent.operatorToken.kind)
      || (parent.left === child && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken))) return false;
    if (ts.isCallExpression(parent) && rawKind(parent) === 'flattened') return false;
    // A formatted lifecycle title has passed through the shared prose formatter. Parsing alone preserves raw input.
    if (checker && propertyName(node) === 'reason' && ts.isCallExpression(parent) && propertyName(child) === 'sentence') {
      const formatter = checker.getResolvedSignature(parent)?.declaration;
      if (formatter && ts.isFunctionDeclaration(formatter) && formatter.body?.statements.some((statement) =>
        ts.isReturnStatement(statement) && statement.expression && ts.isCallExpression(statement.expression)
        && statement.expression.expression.getText() === 'cleanPlainText')) return false;
    }
  }
  return false;
}

/** The rule name for a node in a package source file, or null. `rel` is the repo-relative posix path. */
function syntaxViolation(node, rel, rawDisplay) {
  const web = rel.startsWith('packages/web/src/');
  const name = propertyName(node);
  if (name !== null && LEGACY_HOLD.has(name)) return 'legacy-hold-member';
  if (!web) return null;
  if (name !== null && WEB_STATUS_PROPS.has(name)) return 'web-slice-status';
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !ts.isComputedPropertyName(node.propertyName ?? node.name)) {
    const key = node.propertyName ?? node.name;
    if (ts.isIdentifier(key) && WEB_STATUS_PROPS.has(key.text)) return 'web-slice-status';
  }
  if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
    const [state, literal] = ts.isStringLiteralLike(node.right) ? [node.left, node.right] : [node.right, node.left];
    if (ts.isStringLiteralLike(literal) && SLICE_ONLY_STATES.has(literal.text) && ts.isPropertyAccessExpression(state) && state.name.text === 'state') return 'web-slice-status';
  }
  if (isTest(rel) || rel.startsWith('packages/web/src/transport/')) return null;
  if (rawDisplay?.(node)) return 'web-raw-surface';
  const isMessage = ts.isPropertyAccessExpression(node) && node.name.text === 'message';
  if (isMessage && ts.isIdentifier(node.expression) && ERROR_NAMES.has(node.expression.text)) return 'web-raw-error';
  if (isMessage && ts.isAsExpression(unparen(node.expression))) return 'web-raw-error';
  if (isMessage && ts.isConditionalExpression(node.parent) && node.parent.whenTrue === node) {
    const { condition } = node.parent;
    if (ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && ts.isIdentifier(condition.right) && condition.right.text === 'Error') return 'web-raw-error';
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'String') {
    const [arg] = node.arguments;
    if (arg && ts.isIdentifier(arg) && ERROR_NAMES.has(arg.text)) return 'web-raw-error';
  }
  return null;
}

/** Returns `line:rule` for each boundary violation in `code`, which sits at repo-relative posix path `rel`. */
export function boundaryViolations(rel, code, program) {
  const checked = program?.getSourceFile(rel);
  const sf = checked ?? ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const report = (node, rule) => found.push(`${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}:${rule}`);
  const pkg = packageOf(rel);
  const entry = isTest(rel) ? null : screenEntry(rel);
  for (const { text, node } of moduleSpecifiers(sf)) {
    if (!text.startsWith('.')) continue;
    const target = posix.join(dirname(rel), text);
    if (pkg && target.startsWith('packages/') && packageOf(`${target}/`) !== pkg) report(node, 'cross-package-relative-import');
    const targetEntry = screenEntry(target);
    if (entry && targetEntry && targetEntry !== entry && !/\.test(\.[^.]+)?$/.test(target)) report(node, 'screen-imports-screen');
  }
  const checker = checked && program.getTypeChecker();
  const rawDisplay = pkg === 'web' && rel.endsWith('.tsx') && rel !== 'packages/web/src/components/relay/OwnerSurface.tsx' ? surfaceBindings(checker) : null;
  const producer = LOG_PRODUCER.test(rel);
  const scoped = SCOPED_COMPONENT.test(rel) && !isTest(rel);
  const alertFile = rel.startsWith('packages/web/src/') && !isTest(rel);
  let alertsLeft = RAW_ALERTS[rel.slice('packages/web/src/'.length)] ?? 0;
  const visit = (node) => {
    if (alertFile && isRawAlert(node) && alertsLeft-- <= 0) report(node, 'web-raw-alert');
    if (scoped && bypassesAgentScope(node, checker)) report(node, 'agent-scope');
    const rule = producer && rawLog(node) ? 'engine-raw-log' : syntaxViolation(node, rel, rawDisplay);
    if (rule) report(node, rule);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
}

const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx'];

/**
 * Files that sit on an import cycle of any length, through runtime and `import type` edges alike (Oxlint's cycle rule
 * skips type-only edges). `sources` maps repo-relative posix paths to code; only relative specifiers are followed.
 */
export function importCycleFiles(sources) {
  const edges = new Map();
  for (const [path, code] of sources) {
    const next = new Set();
    // the scanner alone (no syntax tree) lists static, type-only, re-export, require and dynamic specifiers
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const base = posix.join(dirname(path), fileName.replace(/\.[cm]?jsx?$/, ''));
      const hit = EXTENSIONS.map((ext) => base + ext).find((candidate) => sources.has(candidate));
      if (hit) next.add(hit);
    }
    edges.set(path, [...next]);
  }
  // Tarjan's strongly connected components: a component of two or more files (or a self-import) is a cycle.
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cyclic = [];
  let counter = 0;
  const connect = (start) => {
    const work = [[start, 0]];
    index.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, cursor] = frame;
      const targets = edges.get(node);
      if (cursor < targets.length) {
        frame[1]++;
        const to = targets[cursor];
        if (!index.has(to)) {
          index.set(to, counter);
          low.set(to, counter++);
          stack.push(to);
          onStack.add(to);
          work.push([to, 0]);
        } else if (onStack.has(to)) low.set(node, Math.min(low.get(node), index.get(to)));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        if (component.length > 1 || edges.get(node).includes(node)) cyclic.push(...component);
      }
    }
  };
  for (const path of edges.keys()) if (!index.has(path)) connect(path);
  return cyclic.sort();
}

// Use the same module graph for virtual fixtures and production, even before dist exists.
function policyProgram(sources) {
  const options = {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve, types: [], lib: ['lib.es2023.d.ts'], strict: true, moduleDetection: ts.ModuleDetectionKind.Force,
    baseUrl: '.', paths: { '@relay-v3/*': ['packages/*/src/index.ts'] },
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => '/';
  const local = path => path.replace(/^\//, '');
  const dirs = new Set();
  for (const path of sources.keys()) {
    for (let dir = posix.dirname(path); !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  }
  const { readFile } = host;
  host.directoryExists = path => dirs.has(local(path));
  host.fileExists = path => sources.has(local(path));
  host.readFile = path => sources.get(local(path)) ?? readFile(path);
  return ts.createProgram([...sources.keys()], options, host);
}

const moduleId = node => node.getSourceFile().fileName.replace(/^\/?packages\/(\w+)\/src\//, '$1/').replace(/\.tsx?$/, '');
function owner(node) {
  let binding;
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p)) binding = p.name.text;
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) binding = p.name?.text;
  }
  return moduleId(node) + '#' + (binding ?? '');
}

// Pin authority to the operation, including the few migration and recovery statements.
const migration = 'storage/migrations/project/062_primary_lead#';
const primaryWriters = ['engine/views/primary-lead#primaryLead', 'engine/views/handover-cutover#SUCCEED', migration];
const grants = {
  'mail-write': [
    'engine/pipeline/mail#ADD_MAIL', 'engine/pipeline/mail#promotePending', 'engine/views/handover-targets#MOVE_MAIL',
    ...['MARK_READ', 'CLAIM', 'MOVE_CLAIMS', 'ACKNOWLEDGE', 'RELEASE'].map(key => 'engine/acp/wakes#' + key),
    'storage/migrator/work#MAIL', migration,
  ],
  'unresolved-write': [
    'engine/files/store#BUMP', 'storage/roadmap/store#bump', 'storage/roadmap/store#remove',
    'storage/roadmap/store#updatePart', 'storage/migrations/project/063_delivery_occurrences#waitGeneration',
  ],
  'outbox-write': [
    ...['insert', 'claim', 'finish', 'prune'].map(key => 'storage/project/domain-events#' + key),
    // Settles receipts of the retired architecture schedule once, during the upgrade.
    'storage/migrations/project/067_system_audit#',
  ],
  'lead-identity': [
    ...primaryWriters, 'engine/views/handover-cutover#DEMOTE',
    'engine/views/chat-writes#INSERT_SESSION', 'engine/acp/records#OPEN_SESSION', 'engine/acp/btw-runner#ADD_SESSION',
    'engine/acp/handover-fork#ADD_SESSION', 'engine/architecture/review-report#ENSURE_BACKGROUND_OWNER',
    'storage/migrator/work#SESSIONS',
  ],
  'turn-write': [
    'engine/views/chat-queue#INSERT_TURN', 'engine/acp/records#START_TURN', 'engine/acp/chat-runner#OPEN_COMPACT',
    'storage/migrator/work#TURNS', 'engine/views/chat-queue#steerNow', 'engine/views/chat-writes#SUPERSEDE',
  ],
  keepMail: ['engine/events/lead#leadListener', 'engine/pipeline/mail#conversationListener'],
  captureMail: [
    'engine/pipeline/outcomes#recordOutcome', 'engine/architecture/review-report#report', 'engine/pipeline/reminders#capture',
    'engine/pipeline/playbook-runner#finish',
  ],
  wakeDelivery: ['engine/main#scheduler'],
  claimWakeMail: ['engine/views/chat-queue#append'],
  append: ['engine/views/chat-writes#wakeDelivery', 'engine/views/chat-writes#append', 'engine/acp/btw-runner#ask'],
  record: [
    'engine/pipeline/mail#captureMail', 'engine/pipeline/fsm#settleMove', 'engine/pipeline/fsm#complete',
    'engine/git/milestone-branch#commitLandings', 'engine/git/milestone-branch#landDirect', 'engine/git/milestone-branch#settleVerified',
    'engine/release/store#release', 'engine/views/chat-writes#recordReply', 'storage/blobs/payloads#recordOpenCard',
  ],
  withPrepared: [
    'engine/events/listeners#previewImporter', 'engine/pipeline/project-check#keepBaseline', 'engine/release/store#release',
    'engine/pipeline/playbook-runner#finish', 'engine/pipeline/abtest-runner#finish',
  ],
  claim: ['engine/events/dispatcher#tick', 'engine/events/dispatcher#finish'],
  settle: ['engine/events/dispatcher#finish'],
  prune: ['engine/files/cleanup#pruneOldRecords'],
  open: [
    'engine/views/chat-handlers#chatHandlers', ...['start', 'startWorkspace', 'startMilestone'].map(key => 'engine/external/github-actions#' + key),
    ...['startPrototype', 'handToLead'].map(key => 'engine/worktree-sessions/service#' + key),
  ],
  send: ['engine/views/chat-handlers#chatHandlers', 'engine/worktree-sessions/service#startPrototype'],
  startTurn: ['engine/acp/session#prompt'],
};

function sqlRules(text) {
  const sql = text.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ').replace(/["'`\[\]]/g, '').toLowerCase();
  const rules = new Set();
  if (/\b(?:into|delete\s+from|update(?:\s+or\s+\w+)?)\s+(?:main\.)?\?(?:\s+(?:set|where|values|select)|\s*\(|$)/.test(sql)) {
    rules.add('unresolved-write');
  }
  for (const [, verb, table, tail] of sql.matchAll(/\b(insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+(?:\w+\s*\.\s*)?(\w+)\b(?=([^;]*))/g)) {
    const update = verb.startsWith('update');
    const insert = verb.endsWith('into');
    const assignments = tail.split(/\bwhere\b/)[0];
    if (table === 'agent_mail') rules.add('mail-write');
    if (['domain_events', 'event_deliveries', 'outbox', 'event_outbox'].includes(table)) rules.add('outbox-write');
    if (table === 'sessions' && (insert || (update && /\b(agent_name|is_primary_lead)\b/.test(assignments)))) rules.add('lead-identity');
    if (table === 'sessions' && ((insert && /\bis_primary_lead\b/.test(assignments.split(/\b(values|select)\b/)[0])) ||
        (update && /\bis_primary_lead\s*=(?!\s*0\s*(?:,|$))/.test(assignments)))) rules.add('primary-only');
    if (table === 'turns' && (insert || (update && /\bsource\b/.test(assignments)))) rules.add('turn-write');
    if (/^(slices|runs|milestones|releases|release_runs|step_dispatches|merge_queue)$/.test(table)) rules.add('pipeline-write');
  }
  return rules;
}

// SQLite numbers anonymous parameters after the largest slot already used.
function agentSlot(text) {
  const sql = text.replace(/["`\[\]]/g, '').replace(/'(?:''|[^'])*'/g, "''").toLowerCase();
  const insert = /\bsessions\s*\(([^)]+)\)\s*values\s*\(([^)]+)\)/.exec(sql);
  let prefix;
  if (insert) {
    const index = insert[1].split(',').findIndex(column => column.trim() === 'agent_name');
    if (index < 0) return -1;
    prefix = insert[2].split(',').slice(0, index + 1).join(',');
  } else {
    prefix = /^(.*?\bagent_name\s*=\s*\?\d*)/s.exec(sql)?.[1];
  }
  if (!prefix) return;
  if (!/\?\d*\s*$/.test(prefix)) return -1;
  let max = 0;
  let slot;
  for (const [, number] of prefix.matchAll(/\?(\d*)/g)) {
    slot = number ? Number(number) : max + 1;
    max = Math.max(max, slot);
  }
  return slot - 1;
}

function resolver(checker) {
  function declaration(node) {
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    return original(symbol);
  }
  function original(symbol) {
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }
  const strings = new Map();
  function value(node) {
    if (!node || strings.has(node)) return strings.get(node);
    strings.set(node, undefined);
    const result = evaluate(node);
    strings.set(node, result);
    return result;
  }
  function evaluate(node, read = value) {
    node = ts.skipOuterExpressions(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => (read(s.expression) ?? '?') + s.literal.text).join('');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return (read(node.left) ?? '?') + (read(node.right) ?? '?');
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return read(reference(node)?.initializer);
    }
  }
  function knownKey(node) {
    const text = value(node);
    return text?.includes('?') ? undefined : text;
  }
  function key(node) {
    if (ts.isElementAccessExpression(node)) return knownKey(node.argumentExpression);
    if (ts.isIdentifier(node)) return node.text;
    const name = node.propertyName ?? node.name;
    return name && ts.isComputedPropertyName(name) ? knownKey(name.expression) : name?.text;
  }
  function member(base, name) {
    return original(checker.getTypeAtLocation(base).getNonNullableType().getProperty(name));
  }
  function reference(node) {
    let decl = ts.isElementAccessExpression(node) ? member(node.expression, key(node) ?? '') : declaration(node);
    if (decl && ts.isBindingElement(decl)) {
      if (ts.isObjectBindingPattern(decl.parent)) decl = member(decl.parent, key(decl));
    }
    if (decl && ts.isShorthandPropertyAssignment(decl)) decl = checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration;
    return decl;
  }
  function target(node, seen = new Set()) {
    if (!node || seen.has(node)) return;
    seen.add(node);
    node = ts.skipOuterExpressions(node);
    if (ts.isFunctionLike(node)) return node;
    const decl = reference(node);
    return decl?.initializer ? target(decl.initializer, seen) ?? decl : decl;
  }
  function source(node, bindings = new Map(), seen = new Set()) {
    if (!node || seen.has(node)) return;
    seen.add(node);
    node = ts.skipOuterExpressions(node);
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return node;
    const decl = reference(node);
    const next = bindings.get(decl) ?? decl?.initializer;
    return next ? source(next, bindings, seen) : node;
  }
  // Interpret only string composition at SQL sinks. Local bindings must not enter the global constant cache.
  function sql(node, bindings = new Map(), active = new Set()) {
    node = source(node, bindings);
    if (!node || active.has(node)) return;
    active.add(node);
    const read = child => sql(child, bindings, active);
    try {
      if (!ts.isCallExpression(node)) return evaluate(node, read);
      if (key(node.expression) === 'join') {
        const list = source(node.expression.expression, bindings);
        const separator = node.arguments.length ? read(node.arguments[0]) : ',';
        if (list && ts.isArrayLiteralExpression(list) && separator !== undefined) {
          return list.elements.map(item => read(item) ?? '?').join(separator);
        }
      }
      const fn = target(node.expression);
      if (!fn?.body || fn.getSourceFile().isDeclarationFile) return;
      const result = ts.isBlock(fn.body) ? fn.body.statements.find(ts.isReturnStatement)?.expression : fn.body;
      const local = new Map(bindings);
      fn.parameters.forEach((p, i) => local.set(p, source(node.arguments[i], bindings)));
      return sql(result, local, active);
    } finally {
      active.delete(node);
    }
  }
  function statement(call, bindings) {
    const expr = ts.skipOuterExpressions(call.expression);
    if (!['run', 'get', 'all', 'iterate'].includes(key(expr))) return;
    const prepared = source(expr.expression, bindings);
    if (prepared && ts.isCallExpression(prepared) && key(prepared.expression) === 'prepare') return prepared.arguments[0];
  }
  return { value, key, member, target, declaration, source, statement, sql };
}

const callback = /^(?:onLanded|(?:on|publish|emit|notify)(?:Domain|Pipeline|Delivery)?Event|dispatchDomainEvent|on(?:Slice|Milestone|Release|Batch|Baseline|Playbook|Preview|Pr|Audit|Merge)(?:Completed|Failed|Shipped|Held|Ready|Merged|Landed|Unhealthy))$/;
const protectedFunctions = new Set(['keepMail', 'captureMail', 'wakeDelivery', 'claimWakeMail']);
const eventMethods = new Set(['record', 'withPrepared', 'claim', 'settle', 'prune']);
const core = new Set(['PipelineCoordinator', 'MergeQueue', 'Releases', 'ReleaseRunner', 'ReleaseStore']);
const namedCoreWrite = /^(?:writeMove|settleMove|applyMove|assertTransition|transitionSlice|moveSlice|writeLanded|shipRelease|openRelease)$/;

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

function isSubscription(type) {
  return !!type?.getProperty('prepare') && !!type.getProperty('revision');
}

function listenerRoot(node, resolve, checker) {
  // TriggerReceiver is injected through an interface, so its methods have no body at the call site.
  if (ts.isMethodDeclaration(node) && node.parent.name?.text === 'TriggerEngine' &&
      ['accept', 'revision'].includes(resolve.key(node))) return true;
  if (ts.isObjectLiteralExpression(node) || ts.isClassDeclaration(node)) {
    const keys = (node.properties ?? node.members).map(resolve.key);
    if (keys.includes('prepare') && keys.includes('revision')) return true;
    if (ts.isObjectLiteralExpression(node) && (keys.includes('prepare') || node.properties.some(ts.isSpreadAssignment))) {
      return isSubscription(checker.getContextualType(node)) || isSubscription(checker.getTypeAtLocation(node));
    }
    return false;
  }
  return ts.isFunctionLike(node) && node.body && (
    /Listener$/.test(node.name?.text ?? node.parent.name?.text ?? '') ||
    node.parameters.some(p => p.type?.typeName?.text === 'DomainEvent'));
}

// Start at the subscription contract, then follow helpers across modules, including
// the closures returned by prepare. A renamed handler keeps the same authority.
function inspectListeners(roots, resolve, report) {
  const seen = new Map();
  function inspect(body, bindings = new Map()) {
    if (!body) return;
    const signature = [...bindings].filter(([param]) => param.parent.body === body).map(([param]) => param.pos).join(',');
    if (!seen.has(body)) seen.set(body, new Set());
    if (seen.get(body).has(signature)) return;
    seen.get(body).add(signature);
    walk(body, node => {
      if (ts.isSpreadAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
        inspect(resolve.source(node.expression, bindings), bindings);
      }
      if (ts.isReturnStatement(node) && node.expression && ts.isIdentifier(node.expression)) {
        inspect(resolve.target(node.expression)?.body, bindings);
      }
      if (ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node)) {
        const name = resolve.key(node);
        if (name === 'prepare' || name === 'revision') inspect(resolve.target(node.initializer ?? node.name)?.body, bindings);
      }
      if (!ts.isCallExpression(node)) return;
      const decl = resolve.target(node.expression);
      const name = decl?.name?.text ?? resolve.key(node.expression);
      // A trigger may request a thinking run. Its execution belongs to the runner.
      if (name === 'runTriggered' && decl && moduleId(decl) === 'engine/pipeline/playbook-runner' &&
          decl.parent.name?.text === 'PlaybookRunner' && owner(node) === 'engine/pipeline/triggers#launch') return;
      if (core.has(decl?.parent.name?.text) || namedCoreWrite.test(name) ||
          /^(pipeline|coordinator|mergeQueue|releases)$/.test(resolve.key(node.expression.expression ?? node.expression))) {
        report(node, 'listener-pipeline-write');
        return;
      }
      const sql = resolve.statement(node, bindings) ?? (['prepare', 'exec', 'run'].includes(name) ? node.arguments[0] : undefined);
      if (sql && sqlRules(resolve.sql(sql, bindings) ?? '').has('pipeline-write')) report(node, 'listener-pipeline-write');
      if (decl?.body && !decl.getSourceFile().isDeclarationFile) {
        const local = new Map(bindings);
        decl.parameters.forEach((param, i) => {
          const arg = resolve.source(node.arguments[i], bindings);
          if (!arg) return;
          const query = ts.isCallExpression(arg) && resolve.key(arg.expression) === 'prepare' ? arg.arguments[0] : arg;
          if (sqlRules(resolve.sql(query, bindings) ?? '').has('pipeline-write')) local.set(param, arg);
        });
        inspect(decl.body, local);
      }
    });
  }
  for (const root of roots) inspect(root);
}

export function deliveryViolations(sources) {
  const program = policyProgram(sources);
  const checker = program.getTypeChecker();
  const resolve = resolver(checker);
  const findings = new Set();
  const roots = [];
  const catalog = program.getSourceFile('packages/contract/src/event-policy.ts');
  const kinds = new Set();
  if (catalog) walk(catalog, node => {
    if (ts.isVariableDeclaration(node) && node.name.text === 'catalog') {
      for (const prop of ts.skipOuterExpressions(node.initializer).properties) kinds.add(resolve.key(prop));
    }
  });
  if (catalog && !kinds.size) throw new Error('Cannot resolve the domain event catalog');
  function report(node, rule) {
    const sf = node.getSourceFile();
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    findings.add(`${sf.fileName.replace(/^\//, '')}:${line}:${rule}`);
  }
  function restrict(node, rule) {
    if (!grants[rule].includes(owner(node))) report(node, rule);
  }
  function inspectReference(node) {
    const name = resolve.key(node);
    if (ts.isBindingElement(node) && !ts.isObjectBindingPattern(node.parent)) return;
    const base = ts.isBindingElement(node) ? node.parent : node.expression;
    if (!name && base) {
      const type = checker.getTypeAtLocation(base).getNonNullableType();
      if (['onEvent', ...protectedFunctions, 'withPrepared'].some(k => type.getProperty(k)) ||
          ['DomainEventsStore', 'ChatQueue', 'ChatWrites', 'SessionRecords', ...core].includes(type.symbol?.name)) report(node, 'unresolved-dispatch');
    }
    if (!name) return;
    if (base) {
      const original = (ts.isPropertyAccessExpression(node) ? resolve.declaration(node.name) : resolve.member(base, name))?.name?.text;
      if (protectedFunctions.has(original)) restrict(node, original);
      if (callback.test(original)) report(node, 'event-callback');
    }
    if (callback.test(name)) report(node, 'event-callback');
    if (protectedFunctions.has(name)) restrict(node, name);
    if (!base) return;
    if (name === 'emit') {
      const decl = resolve.member(base, name);
      const symbol = decl && moduleId(decl) + '#' + decl.parent.name?.text;
      if (!['engine/git/events#RepoEventBus', 'web/components/card-draft-store#CardDraftStore', 'web/components/attachments#AttachmentStore'].includes(symbol)
          && !(owner(node) === 'engine/acp/remote-process#finish' && resolve.key(base) === 'events' &&
            ['error', 'exit'].includes(resolve.value(node.parent.arguments?.[0])))) report(node, 'domain-emitter');
    }
    if (eventMethods.has(name) || ['append', 'startTurn', 'open', 'send'].includes(name)) {
      const receiver = resolve.member(base, name)?.parent.name?.text;
      if (receiver === 'ChatWrites' && ['open', 'send'].includes(name)) restrict(node, name);
      if (receiver === 'DomainEventsStore' || (name === 'append' && receiver === 'ChatQueue') ||
          (name === 'startTurn' && (receiver === 'SessionRecords' || resolve.value(node.parent.arguments?.[0]) === 'system')) ||
          (name === 'append' && node.parent.arguments?.some(arg => resolve.value(arg) === 'system'))) restrict(node, name);
    }
  }
  function isDomainArgument(input, seen = new Set()) {
    if (!input || seen.has(input)) return false;
    seen.add(input);
    input = ts.skipOuterExpressions(input);
    if (ts.isStringLiteralLike(input)) return kinds.has(input.text);
    if (ts.isIdentifier(input) || ts.isPropertyAccessExpression(input) || ts.isElementAccessExpression(input)) {
      const type = checker.getTypeAtLocation(input).getNonNullableType();
      const kind = type.getProperty('kind');
      if (kind?.declarations?.some(d => moduleId(d) === 'contract/event-policy') ||
          type.aliasSymbol?.name === 'DomainEvent' ||
          type.aliasTypeArguments?.some(t => t.aliasSymbol?.name === 'Fact')) return true;
    }
    if (ts.isIdentifier(input)) {
      const decl = resolve.declaration(input);
      const type = decl?.type?.typeName;
      if (type && resolve.declaration(type)?.name?.text === 'DomainEvent') return true;
      return isDomainArgument(decl?.initializer, seen);
    }
    return ts.isObjectLiteralExpression(input) && input.properties.some(prop =>
      ['kind', 'type'].includes(resolve.key(prop)) && kinds.has(resolve.value(prop.initializer ?? prop.name)));
  }
  function inspectSql(node, text) {
    if (!text || !/insert|replace|update|delete/i.test(text)) return;
    const rules = sqlRules(text);
    if ((rules.has('primary-only') || (rules.has('lead-identity') && /['"]\s*lead\s*['"]/i.test(text))) &&
        !primaryWriters.includes(owner(node))) report(node, 'lead-identity');
    for (const rule of rules) {
      if (rule === 'unresolved-write' && ts.isCallExpression(node)) {
        const factory = resolve.target(node.expression);
        if (factory?.body && grants[rule].includes(owner(factory.body))) continue;
      }
      if (rule !== 'pipeline-write' && rule !== 'primary-only') restrict(node, rule);
    }
  }
  function inspectCall(node) {
    const expr = ts.skipOuterExpressions(node.expression);
    if (ts.isIdentifier(expr) && expr.text === 'emit' &&
        !['server/previews/local-process#collectLines', 'server/previews/served#followLogs'].includes(owner(node))) report(node, 'domain-emitter');
    const called = resolve.key(expr);
    if (['prepare', 'exec'].includes(called)) {
      const source = resolve.source(node.arguments[0]);
      if (source) inspectSql(source, resolve.sql(source));
    }
    const statement = resolve.statement(node);
    if (statement && !primaryWriters.includes(owner(node)) &&
        node.arguments.some(arg => resolve.value(arg)?.trim().toLowerCase() === 'lead')) {
      const text = resolve.sql(statement) ?? '';
      const slot = agentSlot(text);
      if (sqlRules(text).has('lead-identity') && (slot === undefined ||
          resolve.value(node.arguments[slot])?.trim().toLowerCase() === 'lead')) report(node, 'lead-identity');
    }
    if (called === 'set' && node.arguments.length === 2) {
      const entry = node.arguments[1];
      if (isSubscription(checker.getTypeAtLocation(entry))) roots.push(resolve.source(entry));
    }
    if (/^(?:subscribe|registerListener|addListener|listen|on)$/.test(called)) {
      const handler = node.arguments.at(-1);
      const body = resolve.target(handler)?.body;
      if (body && (called === 'registerListener' || kinds.has(resolve.value(node.arguments[0])))) roots.push(body);
    }
    if (!node.arguments.some(arg => isDomainArgument(arg))) return;
    const consumer = resolve.target(expr);
    if (consumer && ['contract/event-policy#eventPolicy', 'engine/events/listeners#context',
      'engine/events/listeners#baselineContext', 'engine/events/listeners#releaseContext',
      'storage/project/domain-events#encode', 'storage/project/domain-events#insert']
      .includes(moduleId(consumer) + '#' + consumer.name?.text)) return;
    if (called === 'record' || called === 'withPrepared' || called === 'captureMail') restrict(node, called);
    else report(node, 'event-callback');
  }
  const importedWriters = new Set();
  function visit(node) {
    if (listenerRoot(node, resolve, checker)) roots.push(node);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isBindingElement(node)) inspectReference(node);
    if (ts.isCallExpression(node)) inspectCall(node);
    if (ts.isNewExpression(node) && resolve.key(node.expression) === 'EventEmitter' &&
        !(moduleId(node) === 'engine/acp/remote-process' && node.parent.name?.text === 'events')) report(node, 'domain-emitter');
    if (ts.isIdentifier(node) && (importedWriters.has(node.text) || protectedFunctions.has(node.text) || callback.test(node.text)) &&
        ts.isExpressionNode(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
      const decl = resolve.declaration(node);
      const name = decl?.name?.text ?? node.text;
      if (protectedFunctions.has(name)) restrict(node, name);
      if (callback.test(name)) report(node, 'event-callback');
    }
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const key = resolve.key(node);
      if (['agent', 'agentName', 'agent_name'].includes(key) &&
          resolve.value(node.initializer ?? node.name)?.trim().toLowerCase() === 'lead') report(node, 'lead-identity');
      if (callback.test(key)) report(node, 'event-callback');
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      inspectSql(node, resolve.value(node));
    }
  }
  for (const path of sources.keys()) {
    const sf = program.getSourceFile(path);
    importedWriters.clear();
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.name) importedWriters.add(clause.name.text);
      for (const spec of bindings?.elements ?? []) {
        const name = resolve.declaration(spec.name)?.name?.text;
        if (protectedFunctions.has(name) || callback.test(name)) importedWriters.add(spec.name.text);
      }
    }
    walk(sf, visit);
  }
  inspectListeners(roots, resolve, report);
  return [...findings].sort();
}
