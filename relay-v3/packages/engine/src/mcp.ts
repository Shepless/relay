// The `relay-mcp` program: the stateless stdio bridge between one agent session and the engine's ToolServer. The
// engine gives each runner the ToolServer's loopback URL and the path of the session's 0600 token file
// (`RELAY_TOOL_TOKEN_FILE`), never the token itself, so it is in no process's `/proc/<pid>/environ`.
import { readToolToken } from './sandbox/provider-dirs';
import { httpToolClient, runBridge } from './tools/bridge';

const url = process.env.RELAY_TOOL_URL;
const token = readToolToken(process.env);
// a standalone token is not handed on to anything this bridge might start
delete process.env.RELAY_TOOL_TOKEN;
if (!url || !token) {
  process.stderr.write('relay-mcp needs RELAY_TOOL_URL and a readable RELAY_TOOL_TOKEN_FILE\n');
  process.exitCode = 1;
} else {
  runBridge(httpToolClient(url, token), process.stdin, process.stdout);
}
