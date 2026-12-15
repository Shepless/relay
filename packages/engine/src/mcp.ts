// The `relay-mcp` program: the stateless stdio bridge between one agent session and the engine's ToolServer. Given
// arguments it is the `relay-tool` command instead (`tools/cli.ts`), which a session without MCP runs through its shim.
import { httpToolClient, runBridge } from './tools/bridge';
import { runToolCli } from './tools/cli';

if (process.argv.length > 2) {
  const write = (stream: 'stdout' | 'stderr', text: string): void => void process[stream].write(text);
  void runToolCli(process.argv.slice(2), { env: process.env, stdin: process.stdin, write }).then((code) => { process.exitCode = code; });
} else {
  const url = process.env.RELAY_TOOL_URL;
  const token = process.env.RELAY_TOOL_TOKEN;
  delete process.env.RELAY_TOOL_TOKEN;
  if (!url || !token) {
    process.stderr.write('relay-mcp needs RELAY_TOOL_URL and RELAY_TOOL_TOKEN\n');
    process.exitCode = 1;
  } else {
    runBridge(httpToolClient(url, token), process.stdin, process.stdout);
  }
}
