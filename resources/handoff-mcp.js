#!/usr/bin/env node
// MCP server (stdio) that gives an agent Relay's tools: `ask_user` (multiple-choice
// questions shown in the chat) and `propose_note` / `propose_agent` / `propose_knowledge`
// (a note, a new project agent, starter knowledge: each kept once the user approves) always, `handoff` / `handoff_parallel` when it has a team.
// Was: the `handoff` tool only. Each call is
// forwarded to the Relay extension, which runs the target agent in the
// caller's chat and answers with that agent's report.
//
// Started by the agent itself (agent session/new `mcpServers`), configured through env:
//   RELAY_TEAM_URL     http://127.0.0.1:<port>/handoff
//   RELAY_TEAM_TOKEN   shared secret for the extension's local server
//   RELAY_TEAM_CALLER  id of the calling session's registration
//   RELAY_TEAM_AGENTS  JSON [{ name, description }] the caller may hand off to
//   RELAY_HANDOFF_WAIT_MS  how long one handoff / handoff_wait call waits before answering
//                      "still running" (default 150000: MCP clients give up on a tool call after
//                      a few minutes, Antigravity's after 3)
"use strict";
const crypto = require("node:crypto");
const http = require("node:http");
const readline = require("node:readline");

const url = new URL(process.env.RELAY_TEAM_URL || "http://127.0.0.1:0/handoff");
const token = process.env.RELAY_TEAM_TOKEN || "";
const caller = process.env.RELAY_TEAM_CALLER || "";
const waitMs =
  Number(process.env.RELAY_HANDOFF_WAIT_MS) > 0
    ? Number(process.env.RELAY_HANDOFF_WAIT_MS)
    : 150000;
const waitSecs = Math.round(waitMs / 1000);
let agents = [];
try {
  agents = JSON.parse(process.env.RELAY_TEAM_AGENTS || "[]");
} catch {
  agents = [];
}
/** The user's runners and what each offers (from Relay's roster): [{ name, models, efforts }]. */
let runners = [];
/** Servers agents can run commands on (from Relay's roster): [{ name, root, notes, policy }]. */
let remotes = [];

// The team list is live: re-read from Relay (agent files can change while this session runs)
const rosterText = () =>
  agents
    .map((a) => `- ${a.name}${a.description ? `: ${a.description}` : ""}`)
    .join("\n");
const agentField = () => ({
  type: "string",
  description: `Agent to hand the task to. Currently: ${agents.map((a) => a.name).join(", ") || "none"}`,
});

function teamTools() {
  const tool = {
    name: "handoff",
    description:
      "Hand a task to another agent on your team and wait for its report. " +
      "The agent works in the same workspace and its work is shown to the user. " +
      "Calling the same agent again continues its earlier conversation, so follow-ups can be short: if a report is " +
      'incomplete, ask that agent to finish from what it has ("send your final report; do not redo the work"), never send the whole task again. ' +
      "Give a complete, self-contained task: the agent has not seen your conversation.\n\nAgents:\n" +
      rosterText(),
    inputSchema: {
      type: "object",
      properties: {
        agent: agentField(),
        task: {
          type: "string",
          description:
            "What the agent should do, with all the context it needs",
        },
      },
      required: ["agent", "task"],
    },
  };
  const parallel = {
    name: "handoff_parallel",
    description:
      "Hand several independent tasks to agents on your team at the same time and wait for all their reports. " +
      "Each agent that may edit files works in its own git worktree (a separate checkout on its own branch), so they " +
      "cannot overwrite each other; optionally give each shard `owns` file globs to enforce disjoint lanes and set `integrate: true` " +
      "to merge all clean branches and run the project check automatically. " +
      "Use it only for tasks that do not depend on each other. Give each a complete, self-contained task.\n\nAgents:\n" +
      rosterText(),
    inputSchema: {
      type: "object",
      properties: {
        handoffs: {
          type: "array",
          minItems: 2,
          items: {
            type: "object",
            properties: {
              agent: agentField(),
              task: {
                type: "string",
                description:
                  "What the agent should do, with all the context it needs",
              },
              owns: {
                type: "array",
                items: { type: "string" },
                description:
                  'Optional repo-relative glob patterns this shard owns (e.g. ["src/api/**"]); overlapping lanes are rejected up front and out-of-lane edits fail the shard',
              },
            },
            required: ["agent", "task"],
          },
        },
        integrate: {
          type: "boolean",
          description:
            "When true, merge all clean worktree branches into the main checkout and run the project check once all shards succeed",
        },
      },
      required: ["handoffs"],
    },
  };
  const reviewLoop = {
    name: "review_loop",
    description:
      "Run an engine-driven Generator → ProjectCheck → Rival-Model Critic loop outside your own context window, " +
      "and receive one compact report when it finishes (status, rounds used, files changed, check result, critic findings). " +
      "Check failures bounce straight back to the generator without spending a critic turn.\n\nAgents:\n" +
      rosterText(),
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Complete, self-contained specification of what to build or fix",
        },
        generator: {
          type: "string",
          description: "Builder agent (default: Coder)",
        },
        critic: {
          type: "string",
          description: "Primary reviewer agent (default: Reviewer)",
        },
        check: {
          type: "string",
          enum: ["auto", "none"],
          description:
            "Whether to run the project check automatically (default: auto) or skip it (none)",
        },
        maxRounds: {
          type: "number",
          minimum: 1,
          maximum: 6,
          description: "Maximum generator-check-critic rounds (default: 3)",
        },
        thoroughness: {
          type: "string",
          enum: ["fast", "balanced", "thorough"],
          description:
            "fast (skip critic when check passes), balanced (default: rival-family critic), thorough (two-family critic ensemble)",
        },
      },
      required: ["task"],
    },
  };
  const wait = {
    name: "handoff_wait",
    description:
      `Wait for hand-offs that are still running. When handoff, handoff_parallel, or review_loop answers that work is still running (after ${waitSecs}s) ` +
      "and gives its handoff id, call this with those ids: it waits the next stretch and returns each report once it is done (or says " +
      "again which are still running; then call it again). Never send the task again, and never end your turn while hand-offs are still running.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "The handoff ids to wait for",
        },
      },
      required: ["ids"],
    },
  };
  return [tool, parallel, reviewLoop, wait];
}

/** Fetch the caller's current team from Relay; tell the agent its tools changed when it did. */
async function refreshRoster(notify) {
  const result = await forward(null, new URL("/roster", url), { caller });
  if (!Array.isArray(result.agents)) {
    return;
  }
  const changed =
    JSON.stringify(result.agents) !== JSON.stringify(agents) ||
    JSON.stringify(result.runners ?? []) !== JSON.stringify(runners) ||
    JSON.stringify(result.remotes ?? []) !== JSON.stringify(remotes);
  remotes = Array.isArray(result.remotes) ? result.remotes : remotes;
  agents = result.agents;
  runners = Array.isArray(result.runners) ? result.runners : runners;
  if (changed && notify) {
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
}
setInterval(() => {
  refreshRoster(true).catch(() => {});
}, 15000).unref();

const ASK = {
  name: "ask_user",
  description:
    "Ask the user one to four multiple-choice questions and wait for the answers. Use it for decisions that are " +
    "the user's to make (a design choice, which option to take, missing requirements) instead of writing the questions " +
    'in your reply. Give 2-4 clear options per question, put your recommendation first and add "(Recommended)" to its label. ' +
    "The user can always type their own answer instead.",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The full question, ending with a question mark",
            },
            header: {
              type: "string",
              description: "A very short label for it (max 12 characters)",
            },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  label: {
                    type: "string",
                    description: "The choice, 1-5 words",
                  },
                  description: {
                    type: "string",
                    description: "What it means or its trade-off",
                  },
                },
                required: ["label"],
              },
            },
            multiSelect: {
              type: "boolean",
              description: "Whether several options may be chosen",
            },
          },
          required: ["question", "options"],
        },
      },
    },
    required: ["questions"],
  },
};
const askUrl = new URL("/ask", url);

const NOTE = {
  name: "propose_note",
  description:
    "Propose a note for one of your knowledge areas: something lasting you learned in this work that you " +
    "or the team will need again (a result, a gotcha, a decision and why). Short and specific, one fact per note. " +
    "The user approves each note before it is kept; you do not need to wait for that.",
  inputSchema: {
    type: "object",
    properties: {
      note: {
        type: "string",
        description:
          "The note: one or two sentences, specific (numbers, names, dates)",
      },
      area: {
        type: "string",
        description:
          "Which of your knowledge areas it belongs to (default: your first)",
      },
    },
    required: ["note"],
  },
};

const runnersText = () =>
  runners
    .map(
      (r) =>
        `- ${r.name}${r.models?.length ? `: models ${r.models.join(", ")}` : ""}${r.efforts?.length ? `; effort ${r.efforts.join(", ")}` : ""}`,
    )
    .join("\n") ||
  "(Relay has not listed them yet: call the tool and it says which exist)";

/**
 * Tools that only ask, record or propose (nothing in the workspace changes until the user
 * approves): marked read-only so a runner in plan mode (Claude Code checks readOnlyHint)
 * still lets a read-only agent call them.
 */
const PROPOSES = { readOnlyHint: true, destructiveHint: false };

/** Proposing a new agent (a project agent), and starter knowledge for it: the user approves each. */
function creatorTools() {
  return creatorToolList().map((t) => ({ ...t, annotations: PROPOSES }));
}

function creatorToolList() {
  return [
    {
      name: "propose_agent",
      description:
        "Propose a new agent for the user's team, usually a project agent for one subject in this project. Relay checks it and shows " +
        "the user a card (Create / Open in editor / Drop); it is only created when they approve. Before proposing: ask the user what " +
        "they need (ask_user), and give it knowledge (propose_knowledge) unless the project already has it. Write instructions that " +
        "say its job, how to do it well, its limits (e.g. never launch paid jobs) and what to report back. Only use runners and " +
        `models the user has:\n${runnersText()}`,
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Short name, e.g. LTX-Trainer (letters, digits, -)",
          },
          description: {
            type: "string",
            description:
              "One short, specific line (at most 120 characters): other agents read it to decide when to ask this one. Detail goes in instructions",
          },
          icon: {
            type: "string",
            description:
              "A codicon name, e.g. mortar-board, beaker, graph, book",
          },
          runner: {
            type: "string",
            description: "Which runner it runs on (one listed above)",
          },
          model: {
            type: "string",
            description:
              "A model id that runner offers (optional: the runner's default)",
          },
          effort: {
            type: "string",
            description: "An effort level that runner offers (optional)",
          },
          fallbacks: {
            type: "array",
            items: { type: "string" },
            description:
              "Models to try when its model is used up: a model id of its runner, or Runner/model for another runner",
          },
          readOnly: {
            type: "boolean",
            description:
              "true for an adviser that must never edit files or run commands",
          },
          handoffs: {
            type: "array",
            items: { type: "string" },
            description:
              "Agents it may hand work to (usually none for a project agent)",
          },
          knowledge: {
            type: "array",
            items: { type: "string" },
            description:
              "The knowledge folders it OWNS: its subjects (it gets them at the start, and Lead hands work in them to it). Only for specialists; a general agent owns none (every agent sees all folders and can look them up). Name these subjects in its description",
          },
          instructions: {
            type: "string",
            description:
              "Its instructions (markdown): role, method, limits, what to report",
          },
          scope: {
            type: "string",
            enum: ["project", "shared"],
            description:
              "project (default): this project only; shared: every project (only if the user asked)",
          },
          extends: {
            type: "string",
            description:
              "Instead of a new agent: change this existing agent for this project only. Set only what differs (instructions are added after its own); name, description and runner may be left out",
          },
        },
        required: ["instructions"],
      },
    },
    {
      name: "propose_knowledge",
      description:
        "Propose starter knowledge for a knowledge area (a Knowledge Pack: a folder of topic files agents are given). Research first: read the " +
        "project's own docs, and use your web search and fetch tools, starting from primary sources (official docs, model cards, papers, " +
        "the official repository, release notes), then practical ones. Write focused topic files (architecture, how-to, known issues, ...), " +
        "facts not padding, with versions and dates where they matter; mark anything uncertain or disputed instead of choosing silently. " +
        "Point to this project's code as path:line (the health check notices when that code changes) rather than copying values the code holds. " +
        "List every source you used. The user reviews the files before they are kept.",
      inputSchema: {
        type: "object",
        properties: {
          area: {
            type: "string",
            description:
              'The area\'s title, e.g. "LTX 2.5" (its folder name is made from it)',
          },
          description: {
            type: "string",
            description: "One line on what the area covers",
          },
          everyone: {
            type: "boolean",
            description:
              "Give it in full to every agent: only for small essentials every agent needs (a project overview)",
          },
          files: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  description: "File name, e.g. architecture.md",
                },
                content: {
                  type: "string",
                  description: "Markdown, starting with a # heading",
                },
              },
              required: ["name", "content"],
            },
          },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                url: { type: "string" },
                read: { type: "string", description: "Date read, YYYY-MM-DD" },
              },
              required: ["title", "url"],
            },
          },
          copy: {
            type: "array",
            description:
              "Existing project files (or folders of .md files) to copy in as they are, instead of retyping them",
            items: {
              type: "object",
              properties: {
                from: {
                  type: "string",
                  description: "Path from the project root",
                },
                name: {
                  type: "string",
                  description: "File name in the area (default: the same)",
                },
              },
              required: ["from"],
            },
          },
        },
        required: ["area"],
      },
    },
    {
      name: "propose_knowledge_update",
      description:
        "Propose a corrected knowledge file (the whole file), or its removal, when refreshing knowledge that has gone stale. " +
        "Correct or delete wrong statements; never leave an old statement next to a new one that contradicts it. Point to code as " +
        "path:line rather than copying values the code holds; give sources with the date read. The user reviews the diff and keeps or drops it.",
      inputSchema: {
        type: "object",
        properties: {
          area: { type: "string", description: "The knowledge folder name" },
          file: {
            type: "string",
            description: "The file in it, e.g. training.md",
          },
          content: {
            type: "string",
            description: "The whole corrected file (Markdown)",
          },
          delete: { type: "boolean", description: "Remove the file instead" },
          why: {
            type: "string",
            description: "What was out of date, in a sentence or two",
          },
        },
        required: ["area", "file"],
      },
    },
    {
      name: "mark_verified",
      description:
        "Mark a knowledge file as checked and still true (its verified date becomes today). Use it only after checking it against the code and sources.",
      inputSchema: {
        type: "object",
        properties: { area: { type: "string" }, file: { type: "string" } },
        required: ["area", "file"],
      },
    },
    {
      name: "propose_rules",
      description:
        "Propose house rules for this project (.relay/rules.md): what every agent must always or never do here, one per line, with the " +
        "reason when it is not obvious. Every agent on every runner is given them. Leave out anything only about one tool, and anything " +
        "only one agent needs (that goes in its instructions). The user approves the card.",
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The rules (markdown: bullets or short sections)",
          },
        },
        required: ["text"],
      },
    },
    {
      name: "propose_skills",
      description:
        "Propose moving existing skills (a folder with a SKILL.md, or a single .md file) into .relay/skills/, copied as they are, where Relay " +
        "offers them to every agent. Used when adopting a project from another AI tool.",
      inputSchema: {
        type: "object",
        properties: {
          skills: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                from: {
                  type: "string",
                  description: "Path from the project root",
                },
                name: { type: "string" },
              },
              required: ["from"],
            },
          },
        },
        required: ["skills"],
      },
    },
    {
      name: "propose_cleanup",
      description:
        "Propose deleting other AI tools' agent setup files (CLAUDE.md, AGENTS.md, GEMINI.md, .claude/, .codex/, .gemini/, .agents/, Copilot and " +
        "Cursor files) once everything in them is in .relay/. Only those files can be listed; leave out any not fully carried over. " +
        "Propose it last, after the rules, agents, skills and knowledge.",
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            minItems: 1,
            items: { type: "string" },
            description: "Paths from the project root",
          },
          why: {
            type: "string",
            description: "What moved where, in a sentence or two",
          },
        },
        required: ["files"],
      },
    },
  ];
}
const REPORT = {
  name: "write_report",
  description:
    "Save a report as a document the user opens and shares: for a plan, a feature, a research question or a release. " +
    "Write it for the reader: the conclusion first (what was decided or found), then the details, evidence and sources; plain words; " +
    "diagrams as ```mermaid blocks (flowchart, sequenceDiagram) where a flow or structure is easier to see than to read. " +
    "Relay saves it in the project (.relay/reports) and shows an Open report button; mention it in one line rather than repeating it.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "The report title" },
      kind: {
        type: "string",
        enum: ["plan", "feature", "research", "release", "run", "other"],
      },
      markdown: {
        type: "string",
        description: "The report (Markdown, with mermaid blocks for diagrams)",
      },
    },
    required: ["title", "markdown"],
  },
};
const SUBMIT_RESULT = {
  name: "submit_result",
  description:
    "Record your result on Relay's shared Run Clipboard: a crisp summary, and for a review its verdict and findings. " +
    "Agents after you get this signal directly instead of re-reading your whole reply. Call it once before your final reply (never after writing your reply, or the chat collapses your summary above the tool step).",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["scope", "design", "review", "result"] },
      summary: {
        type: "string",
        description:
          "Crisp 1-2 sentence summary of what was decided, changed, or found",
      },
      body: {
        type: "string",
        description:
          "Optional detailed markdown (design spec, migration notes, or explanation)",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description: "Key repo-relative file paths touched or in scope",
      },
      verdict: { type: "string", enum: ["approved", "changes-needed"] },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            severity: { type: "string", enum: ["must-fix", "nit"] },
            file: { type: "string" },
            line: { type: "number" },
            message: { type: "string" },
          },
          required: ["message"],
        },
      },
      acceptance: {
        type: "array",
        maxItems: 100,
        description:
          "Only when asked to verify a spec's acceptance items: one entry per item, with its number, whether it is met, " +
          "and up to five project-relative paths of the files (code or tests) that show it. Recorded with no verdict.",
        items: {
          type: "object",
          properties: {
            item: { type: "integer", minimum: 1 },
            met: { type: "boolean" },
            evidence: {
              type: "array",
              maxItems: 5,
              items: { type: "string", maxLength: 200 },
            },
          },
          required: ["item", "met"],
        },
      },
    },
    required: ["summary"],
  },
};
/** The project's roadmap (read-only: every agent may call it, read-only ones too). */
const ROADMAP_STATUS = {
  name: "roadmap_status",
  description:
    "Read the project's roadmap: its milestones with progress, each slice's status (draft, agreed, drifted, building, verified, shipped), " +
    "what each slice depends on and which lanes it changes, the slices that can start now, and recent run receipts. Changes nothing.",
  inputSchema: { type: "object", properties: {} },
};
/** A quick read-only question to another agent (every agent may ask; the answer comes from a session locked read-only). */
const CONSULT = {
  name: "consult",
  description:
    "Ask another agent of the team a quick question mid-task, without handing it work: for example Security about an auth " +
    "change, or Architect about where something belongs. The agent answers from a read-only session (it cannot edit files or " +
    "run changing commands) and its answer is returned to you. Keep the question short and self-contained.",
  inputSchema: {
    type: "object",
    properties: {
      agent: {
        type: "string",
        description:
          "The agent to ask (by name, e.g. Security, Architect, Reviewer)",
      },
      question: {
        type: "string",
        description:
          "The question, with the context the agent needs to answer it",
      },
      toolSummary: {
        type: "string",
        description: "Optional: one or two lines on what you have done so far",
      },
    },
    required: ["agent", "question"],
  },
};
/** A spec drafted, objected to by rival critics, revised, and signed off before any code is written. */
const SIGNOFF_SPEC = {
  name: "signoff_spec",
  description:
    "Have a spec signed off before any code is written: Architect drafts or refines it, rival critics (Reviewer, and Security when " +
    "a Knowledge Pack requires it) raise objections once, Architect revises once, and the user decides if must-fix objections remain. " +
    "Relay then writes the spec inside .relay/ with its agreed-hash, so the roadmap shows the slice as agreed. Read-only agents cannot call it.",
  inputSchema: {
    type: "object",
    properties: {
      spec: {
        type: "string",
        description:
          "Optional: the spec file to refine or create, relative to the project and inside .relay/ (e.g. .relay/milestones/v1/02-login.md)",
      },
      request: {
        type: "string",
        description: "What the spec should cover or change",
      },
    },
  },
};
/** Running commands on the user's servers over SSH (only when some are configured). */
function remoteTool() {
  const list = remotes
    .map(
      (r) =>
        `- ${r.name}${r.root ? ` (commands run in ${r.root})` : ""}${r.notes ? `: ${r.notes}` : ""}${r.policy === "ask" ? " [every command needs the user's approval]" : r.policy === "trusted" ? "" : " [read-only commands run at once; anything that changes something needs the user's approval]"}`,
    )
    .join("\n");
  return {
    name: "remote_run",
    description:
      "Run a shell command on one of the user's servers over SSH and get its output (for checking a deploy, reading logs, " +
      "troubleshooting). Prefer commands that only look (logs, status, health checks); one that changes something (restart, deploy, " +
      "edit) is shown to the user to allow first, so say why you need it. Never print secrets (.env files, keys, tokens). Servers:\n" +
      list,
    inputSchema: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description: `Which server: ${remotes.map((r) => r.name).join(", ")}`,
        },
        command: {
          type: "string",
          description: "The shell command (one line; use && to chain)",
        },
      },
      required: ["command"],
    },
  };
}
const remoteUrl = new URL("/remote", url);
const waitUrl = new URL("/wait", url);
const resultUrl = new URL("/result", url);
const roadmapUrl = new URL("/roadmap", url);
const consultUrl = new URL("/consult", url);
const signoffUrl = new URL("/signoff", url);
const proposeUrl = new URL("/propose", url);
const loopUrl = new URL("/loop", url);
const parallelUrl = new URL("/parallel", url);

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function forward(args, target = url, payload) {
  return new Promise((resolve) => {
    // (each hand-off has an id: still running after waitMs, it is answered as pending and waited for with handoff_wait)
    const body = JSON.stringify(
      payload ?? {
        caller,
        agent: args.agent,
        task: args.task,
        parallel: !!args.parallel,
        requestId: crypto.randomUUID(),
        waitMs,
      },
    );
    const req = http.request(
      target,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({
              ok: false,
              report: `Bad answer from the extension (HTTP ${res.statusCode}): ${data.slice(0, 500)}`,
            });
          }
        });
      },
    );
    req.on("error", (e) =>
      resolve({
        ok: false,
        report: `The Relay extension could not be reached: ${e.message}`,
      }),
    );
    req.end(body);
  });
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) {
    return;
  } // notifications
  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "relay-team", version: "0.1.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      await refreshRoster(false).catch(() => {});
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            ...(agents.length ? teamTools() : []),
            { ...ASK, annotations: PROPOSES },
            { ...NOTE, annotations: PROPOSES },
            REPORT,
            { ...SUBMIT_RESULT, annotations: PROPOSES },
            { ...ROADMAP_STATUS, annotations: PROPOSES },
            { ...CONSULT, annotations: PROPOSES },
            SIGNOFF_SPEC,
            ...creatorTools(),
            ...(remotes.length ? [remoteTool()] : []),
          ],
        },
      });
    case "tools/call": {
      if (params?.name === "ask_user") {
        const result = await forward(null, askUrl, {
          caller,
          questions: params.arguments?.questions ?? [],
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "submit_result") {
        const result = await forward(null, resultUrl, {
          caller,
          args: params.arguments ?? {},
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "roadmap_status") {
        const result = await forward(null, roadmapUrl, { caller });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "consult") {
        const result = await forward(null, consultUrl, {
          caller,
          agent: params.arguments?.agent,
          question: params.arguments?.question,
          toolSummary: params.arguments?.toolSummary,
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "signoff_spec") {
        // (several agent turns: still running after waitMs it is answered as pending, and handoff_wait gets the result)
        const result = await forward(null, signoffUrl, {
          caller,
          spec: params.arguments?.spec,
          request: params.arguments?.request,
          // (only an agent with a team has handoff_wait: others wait for the whole sign-off)
          ...(agents.length ? { requestId: crypto.randomUUID(), waitMs } : {}),
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "remote_run") {
        const result = await forward(null, remoteUrl, {
          caller,
          server: params.arguments?.server,
          command: params.arguments?.command,
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      const proposal = {
        propose_note: "note",
        propose_agent: "agent",
        propose_knowledge: "knowledge",
        propose_rules: "rules",
        propose_skills: "skills",
        propose_cleanup: "cleanup",
        write_report: "report",
        propose_knowledge_update: "knowledge-update",
        mark_verified: "verified",
      }[params?.name];
      if (proposal) {
        const result = await forward(null, proposeUrl, {
          caller,
          kind: proposal,
          args: params.arguments ?? {},
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "handoff_wait") {
        const ids = Array.isArray(params.arguments?.ids)
          ? params.arguments.ids.map(String)
          : [];
        const result = await forward(null, waitUrl, { caller, ids, waitMs });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "review_loop") {
        const a = params.arguments ?? {};
        const result = await forward(null, loopUrl, {
          caller,
          task: a.task,
          generator: a.generator,
          critic: a.critic,
          check: a.check === "none" ? "none" : "auto",
          maxRounds: a.maxRounds,
          thoroughness: a.thoroughness,
          requestId: crypto.randomUUID(),
          waitMs,
        });
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(result.report ?? "") }],
            isError: !result.ok,
          },
        });
      }
      if (params?.name === "handoff_parallel") {
        const items = Array.isArray(params.arguments?.handoffs)
          ? params.arguments.handoffs
          : [];
        const integrate = !!params.arguments?.integrate;
        const useHubParallel =
          integrate ||
          items.some((h) => Array.isArray(h?.owns) && h.owns.length > 0);
        if (useHubParallel) {
          const result = await forward(null, parallelUrl, {
            caller,
            handoffs: items,
            integrate,
            requestId: crypto.randomUUID(),
            waitMs,
          });
          return send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: String(result.report ?? "") }],
              isError: !result.ok,
            },
          });
        }
        const results = await Promise.all(
          items.map((h) => forward({ ...h, parallel: true })),
        );
        const pendingIds = results.flatMap((r) =>
          r.pending && Array.isArray(r.pendingIds) ? r.pendingIds : [],
        );
        const text =
          results
            .map((r, i) => `## ${items[i].agent}\n${String(r.report ?? "")}`)
            .join("\n\n") +
          (pendingIds.length
            ? `\n\nStill running: call handoff_wait with ids: ${JSON.stringify(pendingIds)}. Do not send the tasks again and do not end your turn yet.`
            : "");
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            isError: results.some((r) => !r.ok),
          },
        });
      }
      if (params?.name !== "handoff") {
        return send({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${params?.name}` },
        });
      }
      const result = await forward(params.arguments || {});
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(result.report ?? "") }],
          isError: !result.ok,
        },
      });
    }
    default:
      return send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg).catch((e) =>
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: String(e?.message || e) },
    }),
  );
});
