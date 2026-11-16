#!/usr/bin/env node
// MCP server (stdio) that gives an agent Relay's tools: `ask_user` (multiple-choice
// questions shown in the chat) and `propose_note` (a note for its knowledge, kept once the
// user approves) always, `handoff` / `handoff_parallel` when it has a team.
// Was: the `handoff` tool only. Each call is
// forwarded to the Relay extension, which runs the target agent in the
// caller's chat and answers with that agent's report.
//
// Started by the agent itself (agent session/new `mcpServers`), configured through env:
//   RELAY_TEAM_URL     http://127.0.0.1:<port>/handoff
//   RELAY_TEAM_TOKEN   shared secret for the extension's local server
//   RELAY_TEAM_CALLER  id of the calling session's registration
//   RELAY_TEAM_AGENTS  JSON [{ name, description }] the caller may hand off to
'use strict';
const http = require('node:http');
const readline = require('node:readline');

const url = new URL(process.env.RELAY_TEAM_URL || 'http://127.0.0.1:0/handoff');
const token = process.env.RELAY_TEAM_TOKEN || '';
const caller = process.env.RELAY_TEAM_CALLER || '';
let agents = [];
try { agents = JSON.parse(process.env.RELAY_TEAM_AGENTS || '[]'); } catch { agents = []; }

// The team list is live: re-read from Relay (agent files can change while this session runs)
const rosterText = () => agents.map(a => `- ${a.name}${a.description ? `: ${a.description}` : ''}`).join('\n');
const agentField = () => ({ type: 'string', description: `Agent to hand the task to. Currently: ${agents.map(a => a.name).join(', ') || 'none'}` });

function teamTools() {
  const tool = {
    name: 'handoff',
    description: 'Hand a task to another agent on your team and wait for its report. '
      + 'The agent works in the same workspace and its work is shown to the user. '
      + 'Calling the same agent again continues its earlier conversation, so follow-ups can be short. '
      + 'Give a complete, self-contained task: the agent has not seen your conversation.\n\nAgents:\n' + rosterText(),
    inputSchema: {
      type: 'object',
      properties: {
        agent: agentField(),
        task: { type: 'string', description: 'What the agent should do, with all the context it needs' },
      },
      required: ['agent', 'task'],
    },
  };
  const parallel = {
    name: 'handoff_parallel',
    description: 'Hand several independent tasks to agents on your team at the same time and wait for all their reports. '
      + 'Each agent that may edit files works in its own git worktree (a separate checkout on its own branch), so they '
      + 'cannot overwrite each other; each report names its branch, and you merge the branches you want afterwards. '
      + 'Use it only for tasks that do not depend on each other. Give each a complete, self-contained task.\n\nAgents:\n' + rosterText(),
    inputSchema: {
      type: 'object',
      properties: {
        handoffs: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            properties: {
              agent: agentField(),
              task: { type: 'string', description: 'What the agent should do, with all the context it needs' },
            },
            required: ['agent', 'task'],
          },
        },
      },
      required: ['handoffs'],
    },
  };
  return [tool, parallel];
}

/** Fetch the caller's current team from Relay; tell the agent its tools changed when it did. */
async function refreshRoster(notify) {
  const result = await forward(null, new URL('/roster', url), { caller });
  if (!Array.isArray(result.agents)) { return; }
  const changed = JSON.stringify(result.agents) !== JSON.stringify(agents);
  agents = result.agents;
  if (changed && notify) { send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); }
}
setInterval(() => { refreshRoster(true).catch(() => {}); }, 15000).unref();

const ASK = {
  name: 'ask_user',
  description: 'Ask the user one to four multiple-choice questions and wait for the answers. Use it for decisions that are '
    + 'the user\'s to make (a design choice, which option to take, missing requirements) instead of writing the questions '
    + 'in your reply. Give 2-4 clear options per question, put your recommendation first and add "(Recommended)" to its label. '
    + 'The user can always type their own answer instead.',
  inputSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The full question, ending with a question mark' },
            header: { type: 'string', description: 'A very short label for it (max 12 characters)' },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'The choice, 1-5 words' },
                  description: { type: 'string', description: 'What it means or its trade-off' },
                },
                required: ['label'],
              },
            },
            multiSelect: { type: 'boolean', description: 'Whether several options may be chosen' },
          },
          required: ['question', 'options'],
        },
      },
    },
    required: ['questions'],
  },
};
const askUrl = new URL('/ask', url);

const NOTE = {
  name: 'propose_note',
  description: 'Propose a note for one of your knowledge areas: something lasting you learned in this work that you '
    + 'or the team will need again (a result, a gotcha, a decision and why). Short and specific, one fact per note. '
    + 'The user approves each note before it is kept; you do not need to wait for that.',
  inputSchema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'The note: one or two sentences, specific (numbers, names, dates)' },
      area: { type: 'string', description: 'Which of your knowledge areas it belongs to (default: your first)' },
    },
    required: ['note'],
  },
};
const noteUrl = new URL('/note', url);

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }

function forward(args, target = url, payload) {
  return new Promise(resolve => {
    const body = JSON.stringify(payload ?? { caller, agent: args.agent, task: args.task, parallel: !!args.parallel });
    const req = http.request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${token}` },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve({ ok: false, report: `Bad answer from the extension (HTTP ${res.statusCode}): ${data.slice(0, 500)}` }); }
      });
    });
    req.on('error', e => resolve({ ok: false, report: `The Relay extension could not be reached: ${e.message}` }));
    req.end(body);
  });
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) { return; } // notifications
  switch (method) {
    case 'initialize':
      return send({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'relay-team', version: '0.1.0' },
      } });
    case 'ping':
      return send({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      await refreshRoster(false).catch(() => {});
      return send({ jsonrpc: '2.0', id, result: { tools: agents.length ? [...teamTools(), ASK, NOTE] : [ASK, NOTE] } });
    case 'tools/call': {
      if (params?.name === 'ask_user') {
        const result = await forward(null, askUrl, { caller, questions: params.arguments?.questions ?? [] });
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(result.report ?? '') }], isError: !result.ok } });
      }
      if (params?.name === 'propose_note') {
        const result = await forward(null, noteUrl, { caller, note: params.arguments?.note ?? '', area: params.arguments?.area });
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(result.report ?? '') }], isError: !result.ok } });
      }
      if (params?.name === 'handoff_parallel') {
        const items = Array.isArray(params.arguments?.handoffs) ? params.arguments.handoffs : [];
        const results = await Promise.all(items.map(h => forward({ ...h, parallel: true })));
        const text = results.map((r, i) => `## ${items[i].agent}\n${String(r.report ?? '')}`).join('\n\n');
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: results.some(r => !r.ok) } });
      }
      if (params?.name !== 'handoff') {
        return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      }
      const result = await forward(params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(result.report ?? '') }], isError: !result.ok } });
    }
    default:
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).catch(e => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e?.message || e) } }));
});
