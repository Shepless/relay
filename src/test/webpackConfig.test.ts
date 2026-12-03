import * as assert from 'assert';
import * as path from 'node:path';
import type { Configuration, FileCacheOptions, RuleSetRule, RuleSetUseItem } from 'webpack';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WEBPACK_CONFIG_PATH = path.join(REPO_ROOT, 'webpack.config.js');
const MANAGED_ENV_KEYS = ['RELAY_WEBPACK_TRANSPILE_ONLY', 'RELAY_WEBPACK_CACHE_DIR'] as const;

type TsLoaderOptions = {
  transpileOnly?: boolean;
  configFile?: string;
};

function loadConfigs(envOverrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string>> = {}): Configuration[] {
  const previous = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  try {
    delete require.cache[WEBPACK_CONFIG_PATH];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(WEBPACK_CONFIG_PATH) as Configuration[];
  } finally {
    delete require.cache[WEBPACK_CONFIG_PATH];
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function byName(configs: Configuration[], name: string): Configuration {
  const found = configs.find((config) => config.name === name);
  assert.ok(found, `expected webpack config "${name}" to exist`);
  return found;
}

function tsLoaderOptions(config: Configuration): TsLoaderOptions {
  const rules = (config.module?.rules ?? []).filter((rule): rule is RuleSetRule => Boolean(rule && typeof rule === 'object'));
  for (const rule of rules) {
    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const entry of uses as RuleSetUseItem[]) {
      if (entry && typeof entry === 'object' && 'loader' in entry && entry.loader === 'ts-loader') {
        return (entry.options ?? {}) as TsLoaderOptions;
      }
    }
  }
  assert.fail(`expected ts-loader rule in webpack config "${config.name}"`);
}

function validateConfigs(configs: Configuration[]): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const webpack = require('webpack') as { validate: (config: Configuration[]) => void };
  webpack.validate(configs);
}

suite('Webpack config', () => {
  test('Node server bundles disable minification while app retains production minification and strict CSP', () => {
    const configs = loadConfigs();
    validateConfigs(configs);

    for (const name of ['app-engine', 'relay-server', 'mcp']) {
      const config = byName(configs, name);
      assert.strictEqual(config.target, 'node', `${name} should target node`);
      assert.strictEqual(config.optimization?.minimize, false, `${name} should disable JS minification`);
    }

    const app = byName(configs, 'app');
    assert.strictEqual(app.target, 'web');
    assert.notStrictEqual(app.optimization?.minimize, false, 'app must keep production minification enabled');
    assert.strictEqual(app.optimization?.nodeEnv, 'production');
    assert.strictEqual(app.devtool, false, 'app must not use eval or inline source maps under strict CSP');
    assert.ok((app.plugins?.length ?? 0) > 0, 'app must emit its stylesheet as a separate asset');

    const rulesText = JSON.stringify(app.module?.rules ?? []);
    assert.ok(!rulesText.includes('style-loader'), 'app must not inject styles at runtime under strict CSP');
  });

  test('RELAY_WEBPACK_TRANSPILE_ONLY=1 opts into ts-loader transpileOnly without changing default type-checking', () => {
    const defaultConfigs = loadConfigs();
    for (const config of defaultConfigs) {
      assert.strictEqual(
        tsLoaderOptions(config).transpileOnly,
        false,
        `${config.name} should keep full type-checking enabled by default`,
      );
    }
    const defaultAppLoader = tsLoaderOptions(byName(defaultConfigs, 'app'));
    assert.strictEqual(defaultAppLoader.configFile, path.resolve(REPO_ROOT, 'webview', 'tsconfig.json'));

    for (const nonEnabling of ['', '0', 'false', 'true']) {
      const configs = loadConfigs({ RELAY_WEBPACK_TRANSPILE_ONLY: nonEnabling });
      for (const name of ['app', 'app-engine', 'relay-server', 'mcp']) {
        assert.strictEqual(
          tsLoaderOptions(byName(configs, name)).transpileOnly,
          false,
          `${name} should not enable transpileOnly for RELAY_WEBPACK_TRANSPILE_ONLY=${JSON.stringify(nonEnabling)}`,
        );
      }
    }

    const fastConfigs = loadConfigs({ RELAY_WEBPACK_TRANSPILE_ONLY: '1' });
    validateConfigs(fastConfigs);
    for (const config of fastConfigs) {
      assert.strictEqual(
        tsLoaderOptions(config).transpileOnly,
        true,
        `${config.name} should enable ts-loader transpileOnly when RELAY_WEBPACK_TRANSPILE_ONLY=1`,
      );
    }
    assert.strictEqual(
      tsLoaderOptions(byName(fastConfigs, 'app')).configFile,
      path.resolve(REPO_ROOT, 'webview', 'tsconfig.json'),
    );
  });

  test('RELAY_WEBPACK_CACHE_DIR enables per-bundle filesystem caching with distinct directories', () => {
    for (const empty of [undefined, '', '   ']) {
      const configs = loadConfigs(empty === undefined ? {} : { RELAY_WEBPACK_CACHE_DIR: empty });
      for (const config of configs) {
        assert.strictEqual(config.cache, undefined, `${config.name} should not enable filesystem cache by default`);
      }
    }

    const cacheRoot = path.resolve(REPO_ROOT, 'tmp-webpack-cache-test');
    const cachedConfigs = loadConfigs({ RELAY_WEBPACK_CACHE_DIR: cacheRoot });
    validateConfigs(cachedConfigs);

    const seenDirs = new Set<string>();
    for (const config of cachedConfigs) {
      const cache = config.cache as FileCacheOptions | undefined;
      assert.ok(cache && typeof cache === 'object', `${config.name} should configure filesystem cache`);
      assert.strictEqual(cache.type, 'filesystem');
      assert.strictEqual(cache.cacheDirectory, path.join(cacheRoot, config.name!));
      assert.ok(path.isAbsolute(cache.cacheDirectory!), `${config.name} cacheDirectory must be absolute`);
      assert.deepStrictEqual(cache.buildDependencies?.config, [WEBPACK_CONFIG_PATH]);
      assert.strictEqual(cache.version, 'typecheck');
      seenDirs.add(cache.cacheDirectory!);
    }
    assert.strictEqual(seenDirs.size, cachedConfigs.length, 'each bundle config must have its own cache directory');

    const relativeAndFast = loadConfigs({
      RELAY_WEBPACK_CACHE_DIR: '.relay-webpack-cache',
      RELAY_WEBPACK_TRANSPILE_ONLY: '1',
    });
    validateConfigs(relativeAndFast);
    const appCache = byName(relativeAndFast, 'app').cache as FileCacheOptions;
    assert.strictEqual(appCache.type, 'filesystem');
    assert.strictEqual(appCache.cacheDirectory, path.join(path.resolve('.relay-webpack-cache'), 'app'));
    assert.strictEqual(appCache.version, 'transpile-only');
  });
});
