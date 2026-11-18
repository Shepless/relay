import { defineConfig } from "@vscode/test-cli";
import { execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the real ~/.relay: each run gets a Relay folder of its own
const RELAY_HOME = mkdtempSync(join(tmpdir(), "relay-test-home-"));

const node = execSync('/bin/zsh -l -c "command -v node"').toString().trim();

export default defineConfig([
  {
    label: "unit",
    env: { RELAY_HOME },
    files: [
      "out/test/extension.test.js",
      "out/test/changes.test.js",
      "out/test/skills.test.js",
      "out/test/activity.test.js",
      "out/test/terminal.test.js",
      "out/test/modelChooser.test.js",
      "out/test/usageParse.test.js",
      "out/test/antigravityUsage.test.js",
      "out/test/chatPruning.test.js",
      "out/test/attachments.test.js",
      "out/test/modelRouting.test.js",
      "out/test/agentNames.test.js",
      "out/test/agentLayers.test.js",
      "out/test/knowledge.test.js",
      "out/test/houseRules.test.js",
      "out/test/adoption.test.js",
      "out/test/workflows.test.js",
      "out/test/legacyMigration.test.js",
      "out/test/knowledgeSelection.test.js",
      "out/test/sideQuestion.test.js",
      "out/test/workTree.test.js",
      "out/test/remotes.test.js",
      "out/test/finalReport.test.js",
      "out/test/knowledgeHealth.test.js",
      "out/test/frontMatter.test.js",
      "out/test/readOnlyEnforcement.test.js",
      "out/test/handoffWait.test.js",
      "out/test/gitWorktrees.test.js",
      "out/test/teamProcesses.test.js",
      "out/test/knowledgeResolver.test.js",
      "out/test/librarian.test.js",
      "out/test/runLedger.test.js",
      "out/test/ensembleRouting.test.js",
      "out/test/reviewLoop.test.js",
      "out/test/swarmLanes.test.js",
      "out/test/trace.test.js",
      "out/test/roadmap.test.js",
      "out/test/verification.test.js",
      "out/test/acceptanceVerify.test.js",
      "out/test/sliceRun.test.js",
      "out/test/steeringConsultSignoff.test.js",
      "out/test/cockpitTheater.test.js",
      "out/test/sessionReview.test.js",
      "out/test/staleRunners.test.js",
      "out/test/turnRouter.test.js",
    ],
    // The downloaded builds (1.143+) no longer ship the binary @vscode/test-electron looks for
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    launchArgs: [
      "--disable-extension=shepless.relay",
      "--disable-extension=aminballoon.acp-chat",
      "--disable-extension=formulahendry.acp-client",
    ],
  },
  {
    // Runs against the locally installed VS Code so proposed APIs and the
    // native Chat view behave like the user's setup.
    label: "e2e",
    files: ["out/test/chat.e2e.test.js", "out/test/codex.e2e.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: { RELAY_HOME, RELAY_TEST_NO_BUILTINS: "1", RELAY_E2E_NODE: node },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 120000 },
  },
  {
    // Drives the real Chat view; see scripts/ui-test.sh for screenshots.
    label: "ui",
    extensionDevelopmentPath: [".", "./test-fixtures/fake-lm"],
    files: ["out/test/chat.sessions.ui.test.js", "out/test/chat.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
      RELAY_UI_NATIVE: process.env.RELAY_UI_NATIVE ?? "1",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 180000 },
  },
  {
    // The side question pane: a forking runner and one without session/fork
    label: "ui-side",
    extensionDevelopmentPath: ["."],
    files: ["out/test/side.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 300000 },
  },
  {
    // The agent editor (screenshots only; saves nothing)
    label: "ui-agents",
    extensionDevelopmentPath: ["."],
    files: ["out/test/agentEditor.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 300000 },
  },
  {
    // Team features: fallbacks, read-only, hand-off summary, round cap
    label: "ui-teamwork",
    extensionDevelopmentPath: ["."],
    files: ["out/test/teamwork.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 400000 },
  },
  {
    // The sessions panel: Relay chats and external (CLI) sessions, continued in their own folder
    label: "ui-sessions",
    extensionDevelopmentPath: ["."],
    files: ["out/test/sessions.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 300000 },
  },
  {
    // A runner's own subagents (fake agent): chat block, team sub-row, native-subagents: false
    label: "ui-subagents",
    extensionDevelopmentPath: ["."],
    files: ["out/test/subagents.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 240000 },
  },
  {
    // The team panel through a fake agent's turn (no provider)
    label: "ui-team",
    extensionDevelopmentPath: ["."],
    files: ["out/test/team.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_TEST_NO_BUILTINS: "1",
      RELAY_E2E_NODE: node,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 240000 },
  },
  {
    // Relay's models in VS Code's own model picker, real runners (model lists only, no prompts)
    label: "ui-models",
    extensionDevelopmentPath: ["."],
    files: ["out/test/models.ui.test.js"],
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: ["--enable-proposed-api=shepless.relay"],
    env: {
      RELAY_HOME,
      RELAY_UI_SIGNAL_DIR: process.env.RELAY_UI_SIGNAL_DIR ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 240000 },
  },
  {
    // Codex edit turns through the real Chat view; checks VS Code's own editing session.
    label: "ui-codex",
    extensionDevelopmentPath: [".", "./test-fixtures/fake-lm"],
    files: "out/test/codex.ui.test.js",
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: { RELAY_HOME, RELAY_TEST_NO_BUILTINS: "1", RELAY_E2E_NODE: node },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 180000 },
  },
  {
    // Claude-style edit turns (fake agent) through the real Chat view, turn after turn.
    label: "ui-claude",
    extensionDevelopmentPath: [".", "./test-fixtures/fake-lm"],
    files: "out/test/claude.ui.test.js",
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: { RELAY_HOME, RELAY_TEST_NO_BUILTINS: "1", RELAY_E2E_NODE: node },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 180000 },
  },
  {
    // Real Claude Code (claude-agent-acp) through the real Chat view. Opt-in: uses the Claude account.
    label: "claude-live",
    extensionDevelopmentPath: [".", "./test-fixtures/fake-lm"],
    files: "out/test/claude.live.test.js",
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: {
      RELAY_HOME,
      RELAY_E2E_NODE: node,
      RELAY_CLAUDE_ADAPTER: process.env.RELAY_CLAUDE_ADAPTER ?? "",
      RELAY_DEBUG_SESSION: process.env.RELAY_DEBUG_SESSION ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 900000 },
  },
  {
    // Real Codex (codex-acp) through the real Chat view. Opt-in: uses the Codex account.
    label: "codex-live",
    extensionDevelopmentPath: [".", "./test-fixtures/fake-lm"],
    files: "out/test/codex.live.test.js",
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    workspaceFolder: "./test-fixtures/ws",
    launchArgs: [
      "--enable-proposed-api=shepless.relay",
      "--disable-extension=formulahendry.acp-client",
    ],
    env: {
      RELAY_HOME,
      RELAY_E2E_NODE: node,
      RELAY_CODEX_ADAPTER: process.env.RELAY_CODEX_ADAPTER ?? "",
    },
    mocha: { ui: "tdd", grep: process.env.UI_GREP, timeout: 900000 },
  },
]);
