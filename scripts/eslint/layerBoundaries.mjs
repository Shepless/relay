// Relay's layer rule (docs/design/relay-rewrite-brief.md, section 6): dependencies point downward only.
// A file may import relative paths only inside the folders its layer allows, and may not import
// the bare modules its layer bans. Paths are resolved, so `../roadmap/x` inside src/runtime is
// told apart from the old `src/roadmap/x`.
import { builtinModules } from "node:module";
import path from "node:path";

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
// Builtins that only exist with the prefix (node:sqlite, node:test, ...)
const isBuiltin = (name) => name.startsWith("node:") || builtins.has(name);

/** @type {import('eslint').Rule.RuleModule} */
const layerBoundaries = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          layer: { type: "string" },
          // Folders (relative to the project root) that relative imports may resolve into
          allowedRoots: { type: "array", items: { type: "string" } },
          // Bare module names that may not be imported at all
          bannedModules: { type: "array", items: { type: "string" } },
          // Ban Node's own modules except in `import type`
          banNodeBuiltins: { type: "boolean" },
        },
        required: ["layer", "allowedRoots"],
        additionalProperties: false,
      },
    ],
    messages: {
      outside: "The {{layer}} layer may not import '{{source}}': it resolves outside {{roots}}.",
      banned: "The {{layer}} layer may not import '{{source}}'.",
      builtin: "The {{layer}} layer may not use Node's '{{source}}' (types only).",
    },
  },
  create(context) {
    const { layer, allowedRoots, bannedModules = [], banNodeBuiltins = false } = context.options[0];
    const root = context.cwd;
    const roots = allowedRoots.map((dir) => path.resolve(root, dir) + path.sep);
    const fileDir = path.dirname(context.filename);

    function check(node, source, typeOnly) {
      if (typeof source !== "string") {
        return;
      }
      if (source.startsWith(".")) {
        const target = path.resolve(fileDir, source) + path.sep;
        if (!roots.some((allowed) => target.startsWith(allowed))) {
          context.report({ node, messageId: "outside", data: { layer, source, roots: allowedRoots.join(", ") } });
        }
        return;
      }
      if (bannedModules.some((banned) => source === banned || source.startsWith(`${banned}/`))) {
        context.report({ node, messageId: "banned", data: { layer, source } });
        return;
      }
      if (banNodeBuiltins && !typeOnly && isBuiltin(source)) {
        context.report({ node, messageId: "builtin", data: { layer, source } });
      }
    }

    return {
      ImportDeclaration: (node) => check(node, node.source.value, node.importKind === "type"),
      ExportNamedDeclaration: (node) => node.source && check(node, node.source.value, node.exportKind === "type"),
      ExportAllDeclaration: (node) => check(node, node.source.value, node.exportKind === "type"),
      ImportExpression: (node) => node.source.type === "Literal" && check(node, node.source.value, false),
      TSImportEqualsDeclaration: (node) =>
        node.moduleReference.type === "TSExternalModuleReference" &&
        check(node, node.moduleReference.expression.value, node.importKind === "type"),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments[0]?.type === "Literal") {
          check(node, node.arguments[0].value, false);
        }
      },
    };
  },
};

export default { rules: { "layer-boundaries": layerBoundaries } };
