//@ts-check
"use strict";

const path = require("path");

const transpileOnly = process.env.RELAY_WEBPACK_TRANSPILE_ONLY === "1";
const rawCacheDir = process.env.RELAY_WEBPACK_CACHE_DIR?.trim();
const cacheDir = rawCacheDir ? path.resolve(rawCacheDir) : undefined;

/** @type {import('webpack').Configuration} */
const extensionConfig = {
  name: "extension",
  target: "node",
  mode: "none",
  entry: "./src/extension.ts",
  output: {
    path: path.resolve(__dirname, "dist"),
    filename: "extension.js",
    libraryTarget: "commonjs2",
  },
  externals: {
    vscode: "commonjs vscode",
  },
  resolve: {
    extensions: [".ts", ".js"],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [{ loader: "ts-loader", options: { transpileOnly } }],
      },
    ],
  },
  devtool: "nosources-source-map",
  infrastructureLogging: {
    level: "log",
  },
};

/**
 * The one webview application for every Relay surface (docs/design/relay-rewrite-brief.md,
 * section 11.1), built to `dist/app/app.js`. No eval-based source maps and no injected styles, so
 * a strict content security policy can run it.
 * @type {import('webpack').Configuration}
 */
const appConfig = {
  name: "app",
  target: "web",
  mode: extensionConfig.mode,
  entry: "./webview/app/index.tsx",
  resolve: {
    extensions: [".tsx", ".ts", ".js"],
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        use: [{ loader: "ts-loader", options: { configFile: path.resolve(__dirname, "webview", "tsconfig.json"), transpileOnly } }],
      },
    ],
  },
  // (React reads process.env.NODE_ENV: its production build, whatever the mode)
  optimization: { nodeEnv: "production" },
  devtool: false,
  performance: { hints: false },
  infrastructureLogging: { level: "log" },
  plugins: [
    {
      // The app's one stylesheet is a plain file beside the bundle (no injected styles under the CSP)
      apply(compiler) {
        // (theme.css first: every other rule takes its colours from it; then the Roadmap canvas's library, which needs
        // its own few rules for panning and zooming; then the screens' styles; then the kit's, the one look of every piece)
        const { theme, screens, kit } = require("./scripts/app-styles.cjs").styleFiles(__dirname);
        const flow = path.resolve(__dirname, "node_modules", "@xyflow", "react", "dist", "base.css");
        const fs = require("fs");
        compiler.hooks.thisCompilation.tap("RelayAppCss", (compilation) => {
          for (const file of [theme, ...screens, ...kit]) {
            compilation.fileDependencies.add(file);
          }
          compilation.hooks.processAssets.tap({ name: "RelayAppCss", stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
            const parts = [theme, flow, ...screens, ...kit].map((file) => fs.readFileSync(file));
            const joined = parts.flatMap((part, i) => (i ? [Buffer.from("\n"), part] : [part]));
            compilation.emitAsset("app.css", new compiler.webpack.sources.RawSource(Buffer.concat(joined)));
            // (the Viewer's PDF reader does its work in this file, loaded beside the bundle)
            const worker = path.resolve(__dirname, "node_modules", "pdfjs-dist", "build", "pdf.worker.min.mjs");
            compilation.emitAsset("pdf.worker.min.mjs", new compiler.webpack.sources.RawSource(require("fs").readFileSync(worker)));
          });
        });
      },
    },
  ],
  output: {
    path: path.resolve(__dirname, "dist", "app"),
    filename: "app.js",
    chunkFilename: "[name].[contenthash:8].chunk.js",
  },
};

/**
 * The agent-facing MCP server (docs/design/relay-rewrite-brief.md, section 9.2): a small Node
 * program runners start per session, built to `dist/mcp/server.js`.
 * @type {import('webpack').Configuration}
 */
const mcpConfig = {
  ...extensionConfig,
  name: "mcp",
  entry: "./src/mcp/server.ts",
  optimization: {
    minimize: false,
  },
  output: {
    path: path.resolve(__dirname, "dist", "mcp"),
    filename: "server.js",
  },
};

/**
 * The Relay app: its thin macOS main process, the remote window's preload, and the Node engine/server bundles.
 * @type {import('webpack').Configuration[]}
 */
const appProcessConfigs = [
  { ...extensionConfig, name: "app-main", target: "electron-main", entry: "./src/app/main/main.ts", externals: {}, output: { path: path.resolve(__dirname, "dist"), filename: "app-main.js", libraryTarget: "commonjs2" } },
  { ...extensionConfig, name: "app-remote-preload", target: "electron-preload", entry: "./src/app/main/remotePreload.ts", externals: {}, output: { path: path.resolve(__dirname, "dist"), filename: "app-remote-preload.js", libraryTarget: "commonjs2" } },
  { ...extensionConfig, name: "app-engine", target: "node", entry: "./src/app/engine/main.ts", externals: { vscode: "commonjs vscode" }, optimization: { minimize: false }, output: { path: path.resolve(__dirname, "dist"), filename: "app-engine.js", libraryTarget: "commonjs2" } },
  { ...extensionConfig, name: "relay-server", target: "node", entry: "./src/server/main.ts", externals: {}, optimization: { minimize: false }, output: { path: path.resolve(__dirname, "dist"), filename: "relay-server.js", libraryTarget: "commonjs2" } },
];

/**
 * @param {import('webpack').Configuration} config
 * @returns {import('webpack').Configuration}
 */
const withCache = (config) => {
  if (!cacheDir || !config.name) {
    return config;
  }
  return {
    ...config,
    cache: {
      type: "filesystem",
      cacheDirectory: path.join(cacheDir, config.name),
      buildDependencies: {
        config: [__filename],
      },
      version: transpileOnly ? "transpile-only" : "typecheck",
    },
  };
};

module.exports = [extensionConfig, appConfig, mcpConfig, ...appProcessConfigs].map(withCache);
