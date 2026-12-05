import { defineConfig } from "eslint/config";
import typescriptEslint from "typescript-eslint";
import relay from "./scripts/eslint/layerBoundaries.mjs";

export default defineConfig(
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: typescriptEslint.configs.recommended,
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/naming-convention": [
        "warn",
        {
          selector: "import",
          format: ["camelCase", "PascalCase"],
        },
      ],
      curly: "warn",
      eqeqeq: "warn",
      "no-throw-literal": "warn",
      semi: "warn",
    },
  },
  {
    // Run receipts stay on this machine: no network modules there
    files: ["src/roadmap/Receipts.ts", "src/roadmap/Verification.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        "http",
        "https",
        "net",
        "tls",
        "http2",
        "dgram",
        "node:http",
        "node:https",
        "node:net",
        "node:tls",
        "node:http2",
        "node:dgram",
      ],
    },
  },
  {
    // Acceptance checks are pure: besides no network, no vscode, no file access, no processes
    // (this block replaces the one above for this file, so it repeats the network modules)
    files: ["src/roadmap/Verification.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        "http", "https", "net", "tls", "http2", "dgram",
        "node:http", "node:https", "node:net", "node:tls", "node:http2", "node:dgram",
        "vscode", "fs", "node:fs", "fs/promises", "node:fs/promises", "child_process", "node:child_process",
      ],
    },
  },
  {
    // The app's engine is a process of its own, run by Electron as plain Node (A.13): only the main process may use
    // Electron, so the engine, like everything below it, may not import it
    files: ["src/app/engine/**/*.ts", "src/app/projectList.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": ["error", { layer: "engine", allowedRoots: ["src", "resources"], bannedModules: ["vscode", "electron"] }],
    },
  },
  {
    // What is left of the host is plain server code: VS Code is gone, so it may not come back
    files: ["src/host/**/*.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": ["error", { layer: "host", allowedRoots: ["src", "resources"], bannedModules: ["vscode"] }],
    },
  },
  {
    // The rewrite's layers (docs/history/rewrite-brief.md, section 6): dependencies point downward only
    files: ["src/shared/**/*.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": [
        "error",
        { layer: "shared", allowedRoots: ["src/shared"], bannedModules: ["vscode", "electron"], banNodeBuiltins: true },
      ],
    },
  },
  {
    files: ["src/runtime/**/*.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": [
        "error",
        { layer: "runtime", allowedRoots: ["src/runtime", "src/shared"], bannedModules: ["vscode", "electron"] },
      ],
    },
  },
  {
    // Tests of the shared contracts run in plain Node and may use its modules
    files: ["src/shared/**/*.test.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": ["error", { layer: "shared", allowedRoots: ["src/shared"], bannedModules: ["vscode", "electron"] }],
    },
  },
  {
    files: ["webview/app/**/*.ts", "webview/app/**/*.tsx"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": [
        "error",
        { layer: "app", allowedRoots: ["webview/app", "src/shared"], bannedModules: ["vscode", "electron"], banNodeBuiltins: true },
      ],
    },
  },
  {
    // The app's component tests run in plain Node and may use its modules
    files: ["webview/app/**/*.test.ts", "webview/app/**/*.test.tsx"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": ["error", { layer: "app", allowedRoots: ["webview/app", "src/shared"], bannedModules: ["vscode", "electron"] }],
    },
  },
  {
    // The agent-facing MCP server is a process of its own: it shares contracts only
    files: ["src/mcp/**/*.ts"],
    plugins: { relay },
    rules: {
      "relay/layer-boundaries": ["error", { layer: "mcp", allowedRoots: ["src/mcp", "src/shared"], bannedModules: ["vscode", "electron"] }],
    },
  },
);
