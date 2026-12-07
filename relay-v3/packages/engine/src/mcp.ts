// The `relay-mcp` program: the stateless stdio bridge between one agent session and the engine's ToolServer. The
// engine starts each runner with the ToolServer's loopback URL and the session's own token in its environment.
import { httpToolClient, runBridge } from './tools/bridge';

const url = process.env.RELAY_TOOL_URL;
const token = process.env.RELAY_TOOL_TOKEN;
if (!url || !token) {
  process.stderr.write('relay-mcp needs RELAY_TOOL_URL and RELAY_TOOL_TOKEN\n');
  process.exitCode = 1;
} else {
  runBridge(httpToolClient(url, token), process.stdin, process.stdout);
}
