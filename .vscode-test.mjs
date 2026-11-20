import { defineConfig } from "@vscode/test-cli";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never read or write the real ~/.relay: each run gets a Relay folder of its own
const RELAY_HOME = mkdtempSync(join(tmpdir(), "relay-test-home-"));

// The small suite that needs a real extension host: the host wiring, and the carried-over modules
// whose tests still use the vscode API. Everything else runs in plain Node (npm run test:runtime).
export default defineConfig([
  {
    label: "unit",
    env: { RELAY_HOME },
    files: ["out/test/*.test.js"],
    // The downloaded builds (1.143+) no longer ship the binary @vscode/test-electron looks for
    useInstallation: {
      fromPath: "/Applications/Visual Studio Code.app/Contents/MacOS/Code",
    },
    launchArgs: ["--disable-extension=aminballoon.acp-chat", "--disable-extension=formulahendry.acp-client"],
    mocha: { ui: "tdd", timeout: 120000 },
  },
]);
