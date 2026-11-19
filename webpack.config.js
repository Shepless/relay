//@ts-check
"use strict";

const path = require("path");

/** @type {import('webpack').Configuration} */
const extensionConfig = {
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
        use: [{ loader: "ts-loader" }],
      },
    ],
  },
  devtool: "nosources-source-map",
  infrastructureLogging: {
    level: "log",
  },
};

/**
 * The Plan tab's flow diagram (React + React Flow), a browser bundle loaded by the board editor
 * and the Cockpit as `resources/roadmap/flow.bundle.js`. No eval-based source maps and no
 * style-loader: the webview's CSP runs only nonce'd script files, and React Flow's stylesheet
 * is a file of its own (`resources/roadmap/xyflow.css`).
 * @type {import('webpack').Configuration}
 */
const planFlowConfig = {
  target: "web",
  mode: extensionConfig.mode,
  entry: "./webview/plan/index.tsx",
  output: {
    path: path.resolve(__dirname, "resources", "roadmap"),
    filename: "flow.bundle.js",
  },
  resolve: {
    extensions: [".tsx", ".ts", ".js"],
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        use: [
          {
            loader: "ts-loader",
            options: {
              configFile: path.resolve(__dirname, "webview", "tsconfig.json"),
              transpileOnly: false,
            },
          },
        ],
      },
    ],
  },
  // (React reads process.env.NODE_ENV: its production build, whatever the mode)
  optimization: { nodeEnv: "production" },
  devtool: false,
  performance: { hints: false },
  infrastructureLogging: {
    level: "log",
  },
};

/**
 * The one webview application for every Relay surface (docs/design/relay-rewrite-brief.md,
 * section 11.1), built to `dist/app/app.js`. Same constraints as the Plan bundle: no eval, no
 * injected styles, so a strict content security policy can run it.
 * @type {import('webpack').Configuration}
 */
const appConfig = {
  ...planFlowConfig,
  entry: "./webview/app/index.tsx",
  plugins: [
    {
      // The app's one stylesheet is a plain file beside the bundle (no injected styles under the CSP)
      apply(compiler) {
        const source = path.resolve(__dirname, "webview", "app", "app.css");
        compiler.hooks.thisCompilation.tap("RelayAppCss", (compilation) => {
          compilation.fileDependencies.add(source);
          compilation.hooks.processAssets.tap({ name: "RelayAppCss", stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
            compilation.emitAsset("app.css", new compiler.webpack.sources.RawSource(require("fs").readFileSync(source)));
          });
        });
      },
    },
  ],
  output: {
    path: path.resolve(__dirname, "dist", "app"),
    filename: "app.js",
  },
};

/**
 * The agent-facing MCP server (docs/design/relay-rewrite-brief.md, section 9.2): a small Node
 * program runners start per session, built to `dist/mcp/server.js`.
 * @type {import('webpack').Configuration}
 */
const mcpConfig = {
  ...extensionConfig,
  entry: "./src/mcp/server.ts",
  output: {
    path: path.resolve(__dirname, "dist", "mcp"),
    filename: "server.js",
  },
};

module.exports = [extensionConfig, planFlowConfig, appConfig, mcpConfig];
