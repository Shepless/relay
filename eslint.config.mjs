import { defineConfig } from "eslint/config";
import typescriptEslint from "typescript-eslint";

export default defineConfig(
  {
    ignores: ["src/proposed/**"],
  },
  {
    files: ["**/*.ts"],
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
    // The run journal and run receipts stay on this machine: no network modules there
    files: ["src/trace/**/*.ts", "src/roadmap/Receipts.ts", "src/roadmap/Verification.ts"],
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
);
