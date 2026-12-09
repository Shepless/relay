// The `relay-mcp` program: the stateless stdio bridge between one agent session and the engine's ToolServer. The
// engine gives each runner the ToolServer's loopback URL and the path of the session's 0600 token file
// (`RELAY_TOOL_TOKEN_FILE`), never the token itself, so it is in no process's `/proc/<pid>/environ`; the bridge
// unlinks the file once read (`readToolToken`).
import { readToolToken } from './sandbox/provider-dirs';
import { httpToolClient, runBridge } from './tools/bridge';

const url = process.env.RELAY_TOOL_URL;
const token = readToolToken(process.env);
// A standalone token is not handed on to any child this bridge might start. This does not change this process's own
// `/proc/<pid>/environ`, which is fixed at exec: that is why the engine never puts the token in the environment.
delete process.env.RELAY_TOOL_TOKEN;
if (!url || !token) {
  process.stderr.write('relay-mcp needs RELAY_TOOL_URL and a readable RELAY_TOOL_TOKEN_FILE\n');
  process.exitCode = 1;
} else {
  runBridge(httpToolClient(url, token), process.stdin, process.stdout);
}
