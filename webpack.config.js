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
        const source = path.resolve(__dirname, "webview", "app", "app.css");
        // (the kit's own stylesheet, the one look of every piece, goes out as part of it, after the screens' styles)
        const kit = path.resolve(__dirname, "webview", "app", "kit", "kit.css");
        // (Relay's colour tokens come first: every other rule takes its colours from them)
        const theme = path.resolve(__dirname, "webview", "app", "theme.css");
        // (the Roadmap canvas's library needs its own few rules for panning and zooming; its look is the kit's)
        const flow = path.resolve(__dirname, "node_modules", "@xyflow", "react", "dist", "base.css");
        compiler.hooks.thisCompilation.tap("RelayAppCss", (compilation) => {
          compilation.fileDependencies.add(source);
          compilation.fileDependencies.add(kit);
          compilation.fileDependencies.add(theme);
          compilation.hooks.processAssets.tap({ name: "RelayAppCss", stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
            compilation.emitAsset("app.css", new compiler.webpack.sources.RawSource(Buffer.concat([require("fs").readFileSync(theme), Buffer.from("\n"), require("fs").readFileSync(flow), Buffer.from("\n"), require("fs").readFileSync(source), Buffer.from("\n"), require("fs").readFileSync(kit)])));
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
 * The Relay app (docs/plans/relay-app.md, A.9): its main process, the window's preload, and the engine process.
 * The window itself loads today's app bundle (`dist/app/app.js`).
 * @type {import('webpack').Configuration[]}
 */
const appProcessConfigs = [
  { ...extensionConfig, name: "app-main", target: "electron-main", entry: "./src/app/main/main.ts", externals: {}, output: { path: path.resolve(__dirname, "dist"), filename: "app-main.js", libraryTarget: "commonjs2" } },
  { ...extensionConfig, name: "app-preload", target: "electron-preload", entry: "./src/app/main/preload.ts", externals: {}, output: { path: path.resolve(__dirname, "dist"), filename: "app-preload.js", libraryTarget: "commonjs2" } },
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
