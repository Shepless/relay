// v3's structural gates: the five-package import order, no import cycles, no screen importing a screen,
// and a complexity limit in place of v2's retired 400-line file cap.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'eslint/config';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import importX from 'eslint-plugin-import-x';
import tseslint from 'typescript-eslint';

const PACKAGES = ['contract', 'storage', 'engine', 'server', 'web'];

/** What each package may import from its siblings; anything else is refused with the reason given. */
const ALLOWED = {
  contract: { may: [], why: 'contract imports no other package and no Node or DOM module', also: ['react', 'react-dom', 'react-dom/*'] },
  storage: { may: ['contract'], why: 'storage imports contract only' },
  engine: { may: ['storage', 'contract'], why: 'engine imports storage and contract only' },
  server: { may: ['storage', 'contract'], why: 'server imports storage and contract and reaches the engine only over IPC' },
  web: { may: ['contract'], why: 'web imports contract only' },
};

const SRC = (pkg) => `packages/${pkg}/src/**/*.{ts,tsx}`;
const TESTS = ['**/*.test.{ts,tsx}'];
const isTest = (name) => /\.test\.tsx?$/.test(name);

const WEB_BANNED_STATUS_IMPORTS = [
  'LIFECYCLE_STATES', 'LifecycleState', 'isLifecycleState',
  'HOLD_CODES', 'OWNER_HOLD_CODES', 'SYSTEM_HOLD_CODES', 'isHoldCode', 'isOwnerHoldCode',
];

const LEGACY_HOLD_SELECTORS = [
  {
    selector: 'MemberExpression[computed=false][property.name=/^(holdKind|holdCode|holdReason)$/]',
    message: 'Legacy hold member access (.holdKind/.holdCode/.holdReason) is retired; use sliceStatusOf() or unified hold.',
  },
  {
    selector: 'MemberExpression[computed=true][property.value=/^(holdKind|holdCode|holdReason)$/]',
    message: 'Legacy hold member access (.holdKind/.holdCode/.holdReason) is retired; use sliceStatusOf() or unified hold.',
  },
];

// `released` and `queued` are words other entities' states use too, which syntax alone cannot tell apart: comparing a
// slice's to them is left to the type-aware status gate in `fitness/gates.test.mjs`.
const SLICE_ONLY_STATES = 'value=/^(planned|active|completed)$/';
const STATE_EXPR = ":matches(MemberExpression[computed=false][property.name='state'], ChainExpression[expression.type='MemberExpression'][expression.computed=false][expression.property.name='state'])";
const SLICE_STATE_COMPARISONS = [
  `BinaryExpression[operator=/^[!=]==?$/]:has(> ${STATE_EXPR}.left):has(> Literal[${SLICE_ONLY_STATES}].right)`,
  `BinaryExpression[operator=/^[!=]==?$/]:has(> Literal[${SLICE_ONLY_STATES}].left):has(> ${STATE_EXPR}.right)`,
];

// Raw system text reaches the owner only through transport/error.ts (messageOf), which words it.
const WEB_RAW_ERROR_SELECTORS = [
  {
    selector: 'MemberExpression[computed=false][property.name="message"][object.name=/^(e|err|error|cause|caught|failure|reason)$/]',
    message: 'Do not read .message off a caught error; call messageOf(error) from transport/error.',
  },
  {
    selector: 'CallExpression[callee.name="String"][arguments.0.name=/^(e|err|error|cause|caught|failure|reason)$/]',
    message: 'Do not String() a caught error; call messageOf(error) from transport/error.',
  },
  {
    selector: 'ConditionalExpression[test.operator="instanceof"][test.right.name="Error"] > MemberExpression.consequent[property.name="message"]',
    message: 'Do not read .message off a caught error; call messageOf(error) from transport/error.',
  },
  {
    selector: 'MemberExpression[property.name="message"] > TSAsExpression.object',
    message: 'Do not read .message off a cast error; call messageOf(error) from transport/error.',
  },
];

const WEB_SLICE_STATUS_SELECTORS = [
  {
    selector: 'MemberExpression[computed=false][property.name=/^(hold|nextRetryAt)$/]',
    message: 'Web code must not read .hold or .nextRetryAt directly; call sliceStatusOf(slice).',
  },
  {
    selector: 'MemberExpression[computed=true][property.value=/^(hold|nextRetryAt)$/]',
    message: 'Web code must not read .hold or .nextRetryAt directly; call sliceStatusOf(slice).',
  },
  {
    selector: 'ObjectPattern > Property[computed=false][key.name=/^(hold|nextRetryAt)$/]',
    message: 'Web code must not destructure hold or nextRetryAt; call sliceStatusOf(slice).',
  },
  ...SLICE_STATE_COMPARISONS.map((selector) => ({
    selector,
    message: 'Web code must not compare slice .state directly; call sliceStatusOf(slice).',
  })),
];

function packageOrder(pkg) {
  const { may, why, also = [] } = ALLOWED[pkg];
  const banned = PACKAGES.filter((other) => other !== pkg && !may.includes(other));
  const paths = pkg === 'web'
    ? [{ name: '@relay-v3/contract', importNames: WEB_BANNED_STATUS_IMPORTS, message: 'Web code reads slice status via sliceStatusOf(), never raw lifecycle states or hold codes.' }]
    : [];
  return {
    files: [SRC(pkg)],
    rules: {
      'no-restricted-imports': ['error', {
        paths,
        patterns: [{ group: [...banned.map((other) => `@relay-v3/${other}`), ...also], message: `Package order: ${why}.` }],
      }],
    },
  };
}

/** Each direct child of `web/src/screens/` (tests aside) is one screen; it may import itself, never another screen. */
function screenZones() {
  const screens = 'packages/web/src/screens';
  const folder = join(import.meta.dirname, screens);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((entry) => !isTest(entry)).map((entry) => ({
    target: `./${screens}/${entry}`,
    from: `./${screens}`,
    except: [`./${entry}`],
    message: 'A screen never imports another screen; share it through components/ or layouts/.',
  }));
}

/** The screens rule, only once a screen exists (the rule refuses an empty zone list); paths resolve from this file wherever ESLint runs. */
function screensRule() {
  const zones = screenZones();
  if (zones.length === 0) return [];
  return [{
    files: ['packages/web/src/screens/**/*.{ts,tsx}'],
    ignores: TESTS,
    rules: { 'import-x/no-restricted-paths': ['error', { zones, basePath: import.meta.dirname }] },
  }];
}

export default defineConfig(
  { ignores: ['dist/**', 'fitness/fixtures/**', 'node_modules/**'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommended, importX.flatConfigs.typescript],
    settings: { 'import-x/resolver-next': [createTypeScriptImportResolver({ project: 'tsconfig.json' })] },
    rules: {
      // Cycles of any length, through runtime and type-only imports alike.
      'import-x/no-cycle': ['error', { includeTypes: true }],
      // A package never reaches into a sibling's files by relative path; it imports the package by name.
      'import-x/no-relative-packages': 'error',
      // 12 branches is where a function stops being readable at a glance; split it rather than raise this.
      complexity: ['error', 12],
    },
  },
  ...PACKAGES.map(packageOrder),
  // Flat config replaces no-restricted-syntax per matching block rather than merging it, so each narrower block repeats
  // the wider block's selectors and appends its own: everywhere, then all of web, then web outside transport/ and tests.
  {
    files: ['packages/*/src/**/*.{ts,tsx}'],
    rules: { 'no-restricted-syntax': ['error', ...LEGACY_HOLD_SELECTORS] },
  },
  {
    files: [SRC('web')],
    rules: { 'no-restricted-syntax': ['error', ...LEGACY_HOLD_SELECTORS, ...WEB_SLICE_STATUS_SELECTORS] },
  },
  {
    files: [SRC('web')],
    ignores: [...TESTS, 'packages/web/src/transport/**'],
    rules: { 'no-restricted-syntax': ['error', ...LEGACY_HOLD_SELECTORS, ...WEB_SLICE_STATUS_SELECTORS, ...WEB_RAW_ERROR_SELECTORS] },
  },
  {
    // contract and web run anywhere a browser or the engine does: no Node modules (contract has no DOM types either).
    files: [SRC('contract'), SRC('web')],
    ignores: TESTS,
    rules: { 'import-x/no-nodejs-modules': 'error' },
  },
  {
    // relay-docker holds the Docker socket and runs where Relay's own code may be broken: it imports Node's built-ins
    // and its own files only, so nothing outside this folder (no package, no other part of the server) is ever bundled in.
    files: ['packages/server/src/updater/**/*.ts'],
    ignores: TESTS,
    rules: {
      'no-restricted-imports': ['error', {
        // anything not node:* or ./, and any `..` segment, so `./../x` cannot climb out of the folder
        patterns: [{ regex: '^(?!node:|\\./)|(^|/)\\.\\.(/|$)', message: 'relay-docker has zero dependencies: import node:* modules and ./ files only.' }],
      }],
    },
  },
  ...screensRule(),
);
