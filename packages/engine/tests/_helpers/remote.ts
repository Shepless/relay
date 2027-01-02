// Test-only: never imported by a program. The stand-ins the remote-job suites build and run as real processes.

/** The real server side of remote jobs in a process of its own: the engine reaches it only over IPC, as in production. */
export const SERVER = `
  import { openGlobalStore } from '@relay-v3/storage';
  import { createServer } from 'node:http';
  import { join } from 'node:path';
  import { router } from './http/router';
  import { createWorkerFiles } from './http/worker-files';
  import { createJobRelay } from './worker/jobs';
  import { createWorkerLink } from './worker/link';
  const [workerId, credential, jobsDir] = process.argv.slice(2);
  const { conn, store } = openGlobalStore(':memory:');
  store.workers.create({ id: workerId, name: 'box', credential });
  // a paused worker is not auto-provisioned: the real daemon would install software on the computer running the tests
  store.workers.setPaused(workerId, true);
  conn.onChange(({ table }) => {
    if (table === 'workers' && store.workers.list()[0].status === 'online') process.send({ online: true });
  });
  const link = createWorkerLink({ workers: store.workers });
  const files = createWorkerFiles({ workers: store.workers });
  // the one request to hold, as "<method> <file>": a transfer caught half way
  let stall;
  const path = '/api/worker/jobs/:id/files/*';
  const routes = { [path]: (context) => {
    if (stall !== context.req.method + ' ' + context.rest) return files.routes[path](context);
    stall = undefined;
    process.send({ stalled: true });
    return new Promise(() => {});
  } };
  const relay = createJobRelay({
    link, files, dirOf: (_projectId, jobId) => join(jobsDir, jobId),
    placement: (_projectId, leaseId) => (leaseId === 'remote' ? workerId : undefined),
    send: (_projectId, message) => process.send(message),
  });
  process.on('message', (message) => {
    if (message.stall) stall = message.stall;
    else if (message.leaseEnded) relay.leaseEnded(message.leaseEnded); // as the supervisor does for an engine that exited
    else relay.receive('p', message);
  });
  process.on('disconnect', () => process.exit());
  const server = createServer(router(routes, (_req, res) => void res.writeHead(404).end()));
  server.on('upgrade', (req, socket, head) => link.accept(req, socket, head));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
`;

/**
 * Stands in for the worker's `claude-agent-acp`: its prompt says what it does. It reaches Relay as relay-mcp would, with the
 * address and token the worker gave its session.
 */
export const AGENT = `#!/usr/bin/env node
const { existsSync, unlinkSync, writeFileSync } = require('node:fs');
// "[hold:<folder, base64url so it is not taken for a file to send>]" stops the turn once, while the folder is armed, until it is released or gone
const hold = async (folder) => {
  try { unlinkSync(folder + '/arm'); } catch { return; }
  writeFileSync(folder + '/reached', '');
  await new Promise((done) => { const timer = setInterval(() => (existsSync(folder + '/release') || !existsSync(folder)) && done(clearInterval(timer)), 20); });
};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let env;
require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    env = Object.fromEntries(params.mcpServers[0].env.map(({ name, value }) => [name, value]));
    return send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
  }
  if (method !== 'session/prompt') return void (id !== undefined && send({ id, result: {} }));
  const [{ text }] = params.prompt;
  const call = (name, args) => fetch(env.RELAY_TOOL_URL + '/call', { method: 'POST', headers: { authorization: 'Bearer ' + env.RELAY_TOOL_TOKEN }, body: JSON.stringify({ name, arguments: args }) });
  if (text.includes('[write]')) writeFileSync('built.txt', 'built on the worker');
  // the prompt comes back in the worker's commit, written before the reply ends the turn
  if (text.includes('[capture]')) writeFileSync('built.txt', 'publish(' + JSON.stringify(text) + ')', { flag: 'wx' });
  if (text.includes('[stray]')) writeFileSync('stray.ts', 'out of scope');
  if (text.includes('[rule]')) await call('verdict', { verdict: 'approve', summary: 'Reads well on the worker' });
  if (text.includes('[cut]')) return void call('task_done', { task: 1 });
  const folder = /\\[hold:([^\\]]+)\\]/.exec(text)?.[1];
  if (folder) await hold(Buffer.from(folder, 'base64url').toString());
  send({ id, result: { stopReason: 'end_turn' } });
});
`;
