#!/usr/bin/env node
// Fake agent for e2e tests. Mimics claude-agent-acp's edit flow:
// tool_call with empty locations -> unrelated tool completes -> update with
// locations/diff -> request_permission -> agent writes the file itself ->
// completed. The prompt names the file to edit (absolute, or relative to the
// session cwd).
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { Readable, Writable } from "node:stream";
import * as protocol from "../node_modules/@agentclientprotocol/sdk/dist/acp.js";

// --no-fork: a runner without session/fork (side questions then start a fresh session)
const NO_FORK = process.argv.includes("--no-fork");
// `--label two`: named in its answers (tells which runner answered)
const LABEL = process.argv.includes("--label")
  ? process.argv[process.argv.indexOf("--label") + 1]
  : "";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeAgent {
  constructor(conn) {
    this.conn = conn;
    this.cwds = new Map();
    this.rawSdk = new Set();
    this.calls = 0;
  }
  async initialize() {
    return {
      protocolVersion: protocol.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        // Like claude-agent-acp and codex-acp: images and embedded resources in prompts
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: {
          resume: {},
          list: {},
          ...(NO_FORK ? {} : { fork: {} }),
        },
      },
    };
  }
  // Like claude-agent-acp: a copy of a session with its context (side questions)
  async unstable_forkSession(params) {
    const sessionId = `fork-${params.sessionId}-${++this.calls}`;
    this.cwds.set(sessionId, params.cwd || process.cwd());
    (this.forkedFrom ??= new Map()).set(sessionId, params.sessionId);
    return { sessionId, configOptions: this.configOptions() };
  }
  // Like a CLI's saved sessions, in any folder (Antigravity ignores the cwd filter, so this does too)
  async listSessions() {
    const hour = 3_600_000;
    return {
      sessions: [
        {
          sessionId: "cli-login",
          cwd: nodePath.resolve(process.cwd()),
          title: "Fix the login bug",
          updatedAt: new Date(Date.now() - 2 * hour).toISOString(),
        },
        {
          sessionId: "cli-parser",
          cwd: "/tmp/relay-other-project",
          title: "Refactor the parser",
          updatedAt: new Date(Date.now() - 26 * hour).toISOString(),
        },
      ],
    };
  }
  // Any session id loads, replaying a fixed exchange (a real agent reads its saved history)
  async loadSession(params) {
    this.cwds.set(params.sessionId, params.cwd || process.cwd());
    this.config ??= { model: "fake-smart", effort: "medium" };
    const send = (update) =>
      this.conn.sessionUpdate({ sessionId: params.sessionId, update });
    await send({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "earlier question" },
    });
    // A step whose title is a multi-line command, like an agent writing a file with a heredoc
    await send({
      sessionUpdate: "tool_call",
      toolCallId: "replay-1",
      title:
        "cat > validate.ts <<'EOF'\n// checks\nexport function check(x: number) {\n  return x;\n}\nEOF",
      kind: "execute",
      status: "completed",
    });
    await send({
      sessionUpdate: "tool_call",
      toolCallId: "replay-2",
      title: "Read math.ts",
      kind: "read",
      status: "completed",
    });
    await send({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "earlier answer with code:\n\n```ts\nexport const x = 1;\n```",
      },
    });
    return { configOptions: this.configOptions() };
  }
  // Any session id resumes (a real agent reads its saved history from disk)
  async resumeSession(params) {
    this.cwds.set(params.sessionId, params.cwd || process.cwd());
    this.config ??= { model: "fake-smart", effort: "medium" };
    return { configOptions: this.configOptions() };
  }
  async newSession(params) {
    const sessionId = `fake-${Date.now()}-${++this.calls}`;
    this.cwds.set(sessionId, params.cwd || process.cwd());
    // Like claude-agent-acp: raw SDK messages only when the client asks for them
    if (params._meta?.claudeCode?.emitRawSDKMessages) {
      this.rawSdk.add(sessionId);
    }
    // Like claude-agent-acp: tools the client disallows for the session (e.g. its own subagents)
    (this.disallowed ??= new Map()).set(
      sessionId,
      params._meta?.claudeCode?.options?.disallowedTools ?? [],
    );
    this.config = { model: "fake-smart", effort: "medium" };
    // Relay's hand-off server, as a real agent's hand-off tool reaches it (see resources/handoff-mcp.js)
    const team = params.mcpServers?.find((s) => s.name === "team");
    if (team) {
      (this.teams ??= new Map()).set(
        sessionId,
        Object.fromEntries(team.env.map((e) => [e.name, e.value])),
      );
    }
    // Like codex-acp: account and plan as an agent extension notification
    await this.conn.extNotification("_auth/status_update", {
      authStatus: {
        kind: "account",
        label: "Fake Pro",
        account: { email: "dev@example.com", plan: "pro" },
      },
    });
    // Like claude-agent-acp: commands (skills) arrive right after the session is created
    setTimeout(
      () =>
        void this.conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "compact", description: "Compact" },
              { name: "review", description: "Review code changes" },
              { name: "simplify", description: "Simplify the changed code" },
            ],
          },
        }),
      50,
    );
    return { sessionId, configOptions: this.configOptions() };
  }
  // Session Config Options, so the chat pickers have a model and effort to show
  configOptions() {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: this.config.model,
        options: [
          { value: "fake-fast", name: "Fake Fast" },
          { value: "fake-smart", name: "Fake Smart" },
        ],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: this.config.effort,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: this.config.mode ?? "default",
        options: [
          { value: "auto", name: "Auto" },
          { value: "default", name: "Ask first" },
          { value: "readonly", name: "Read only" },
        ],
      },
    ];
  }
  async setSessionConfigOption(params) {
    this.config[params.configId] = params.value;
    return { configOptions: this.configOptions() };
  }
  async authenticate() {
    return {};
  }
  async cancel() {}
  async prompt(params) {
    const sessionId = params.sessionId;
    const text = params.prompt.map((p) => p.text ?? "").join(" ");
    // The file named in the task (the last paragraph: a worktree note may come before it)
    const name = (text
      .split("\n\n")
      .pop()
      .match(/(\S+\.\w+)/) || [])[1];
    const path =
      name && nodePath.resolve(this.cwds.get(sessionId) || process.cwd(), name);
    const send = (update) => this.conn.sessionUpdate({ sessionId, update });
    // The acceptance verifier's prompt (src/workflows/AcceptanceVerify.ts), whose last paragraph
    // asks for `submit_result` with an `acceptance` list. Stands for a real read-only reviewer
    // answering it: one claim per item through Relay's submit_result tool (resources/handoff-mcp.js
    // posts to /result). Words in an item's text steer the claim: FAKE-NOT-MET (not met),
    // FAKE-NO-EVIDENCE (met, no evidence), FAKE-BAD-PATH (met, a path leaving the project);
    // otherwise met, with the first changed file that exists as evidence.
    // (first: the items' text could match a scenario below)
    if ((text.split("\n\n").pop() ?? "").startsWith("For every item, call `submit_result` once with `summary` and `acceptance`")) {
      const section = (heading) => (text.split(`## ${heading}\n\n`)[1] ?? "").split("\n\n")[0].split("\n");
      const items = section("Acceptance items")
        .map((l) => /^(\d+)\. (.*)$/.exec(l))
        .filter(Boolean)
        .map((m) => ({ item: Number(m[1]), text: m[2] }));
      const cwd = this.cwds.get(sessionId) || process.cwd();
      const evidence = section("Files this run changed")
        .map((l) => l.replace(/^- /, "").trim())
        .filter((f) => f && fs.existsSync(nodePath.resolve(cwd, f)))
        .slice(0, 1);
      const acceptance = items.map(({ item, text: t }) =>
        /FAKE-NOT-MET/.test(t) ? { item, met: false, evidence: [] }
          : /FAKE-NO-EVIDENCE/.test(t) ? { item, met: true, evidence: [] }
            : /FAKE-BAD-PATH/.test(t) ? { item, met: true, evidence: ["../outside-the-project.txt"] }
              : { item, met: true, evidence });
      const team = this.teams?.get(sessionId);
      let report = "no team server";
      if (team) {
        const res = await fetch(new URL("/result", team.RELAY_TEAM_URL), {
          method: "POST",
          headers: { authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, args: { summary: `Checked ${items.length} items.`, acceptance } }),
        });
        report = (await res.json()).report;
      }
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Verified ${items.length} acceptance items: ${report}` },
      });
      return { stopReason: "end_turn" };
    }
    // Attachments (pasted images, #file, #selection): says what content blocks arrived, as
    // a real runner would see them (decoded sizes only, never the contents)
    const attached = params.prompt.filter((p) => p.type !== "text");
    if (attached.length && /what did I attach/i.test(text)) {
      const describe = (p) => {
        if (p.type === "image") {
          return `image ${p.mimeType} ${Buffer.from(p.data, "base64").length} bytes`;
        }
        if (p.type === "resource") {
          const r = p.resource;
          return "text" in r
            ? `resource ${r.mimeType ?? "?"} ${r.text.length} chars ${r.uri}`
            : `resource ${r.mimeType ?? "?"} ${Buffer.from(r.blob, "base64").length} bytes ${r.uri}`;
        }
        return `${p.type} ${p.uri ?? ""}`;
      };
      const noted = /<attachments>/.test(text) ? " (with a note)" : "";
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `You attached ${attached.length}${noted}: ${attached.map(describe).join("; ")}` },
      });
      return { stopReason: "end_turn" };
    }
    // A workflow stage: a verdict stage asks for changes in round 1 and approves from round 2; others say what they did
    const stageOf =
      /You are doing the "([^"]+)" stage of the "([^"]+)" workflow(?: \(round (\d+)\))?/.exec(
        text,
      );
    if (stageOf) {
      const round = Number(stageOf[3] ?? 1);
      const verdict = /End your reply with one line: "VERDICT: APPROVED"/.test(
        text,
      );
      const reply = verdict
        ? round >= 2
          ? `Round ${round} looks right. VERDICT: APPROVED`
          : "The delay is wrong. VERDICT: CHANGES NEEDED: set it to 10"
        : `Did ${stageOf[1]} (round ${round})${/This stage was sent back/.test(text) ? " with the feedback" : ""}.`;
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      });
      return { stopReason: "end_turn" };
    }
    // A follow-up turn Relay runs with the user's steering note (as any runner reads the
    // <steering-note> block Relay puts before its prompt at a turn boundary): says what it was told
    const steered =
      /<steering-note>\n[^\n]*\n\n([\s\S]*?)\n<\/steering-note>/.exec(text);
    if (
      steered &&
      /^Continue the work with the steering note above\.$/m.test(
        text.split("\n\n").pop() ?? "",
      )
    ) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Steered: ${steered[1].trim()}` },
      });
      return { stopReason: "end_turn" };
    }
    // Like claude-agent-acp's structured /usage reply (answered locally, no model call)
    // Says which folder its session runs in (an external session continues in its own)
    // A side question: says how it was set up, and tries a write (the client must refuse it)
    if (text.includes("Side question:")) {
      const perm = await this.conn.requestPermission({
        sessionId,
        toolCall: {
          toolCallId: `w${++this.calls}`,
          title: "Edit hello.py",
          kind: "edit",
          status: "pending",
        },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
      });
      const from = this.forkedFrom?.get(sessionId);
      await send({
        sessionUpdate: "tool_call",
        toolCallId: `r${this.calls}`,
        title: "Read hello.py",
        kind: "read",
        status: "completed",
      });
      await delay(800);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: [
            `**Status:** ${from ? `answering from a copy of \`${from}\`` : "answering from a fresh session"}.`,
            "",
            `- mode: \`${this.config.mode ?? "default"}\``,
            `- write attempt: ${perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled"}`,
            `- chat turns in prompt: ${text.includes("The main chat's latest turns") ? "yes" : "no"}`,
            `- team status in prompt: ${text.includes("Team status in Relay") ? "yes" : "no"}`,
          ].join("\n"),
        },
      });
      return { stopReason: "end_turn" };
    }
    // "plan and exit": like Claude Code in plan mode: some text, a tool call (the text before it is
    // not the answer), then its exit-plan request carrying the answer; refused, the turn is cancelled
    if (/plan and exit/i.test(text.split("\n\n").pop() ?? "")) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Looking around first." },
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: `p${++this.calls}`,
        title: "Read hello.py",
        kind: "read",
        status: "completed",
      });
      const perm = await this.conn.requestPermission({
        sessionId,
        toolCall: {
          toolCallId: `x${this.calls}`,
          title: "Approve Plan",
          kind: "switch_mode",
          status: "pending",
          _meta: { claudeCode: { toolName: "ExitPlanMode" } },
          rawInput: { plan: "PLAN: marker-7731" },
          content: [
            {
              type: "content",
              content: { type: "text", text: "PLAN: marker-7731" },
            },
          ],
        },
        options: [
          { optionId: "plan-yes", name: "Yes", kind: "allow_once" },
          { optionId: "plan-no", name: "No", kind: "reject_once" },
        ],
      });
      if (
        perm.outcome.outcome === "selected" &&
        perm.outcome.optionId === "plan-yes"
      ) {
        await send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "LEFT PLAN MODE" },
        });
        return { stopReason: "end_turn" };
      }
      return { stopReason: "cancelled" };
    }
    // "rules?": the house rules it was given (they come with the first prompt)
    if (/^rules\?$/im.test(text.split("\n\n").pop() ?? "")) {
      const rule =
        /<house-rules>[\s\S]*?(Always answer in haiku\.)[\s\S]*?<\/house-rules>/.exec(
          text,
        )?.[1];
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Rules: ${rule ?? "none"}` },
      });
      return { stopReason: "end_turn" };
    }
    // "folders?": the knowledge folder list it was given, and who owns them
    if (/^folders\?$/im.test(text.split("\n\n").pop() ?? "")) {
      const line = /^- (\S+) \(owner: ([^)]+)\)/m.exec(text);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: line
            ? `Folders: ${line[1]} owned by ${line[2]}`
            : "Folders: none",
        },
      });
      return { stopReason: "end_turn" };
    }
    // "progress first": ends with a progress note, its "subagent" result lands after the turn, and
    // when asked for its final answer it gives it
    if (/Your last reply was a progress note/.test(text)) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Final report: 3 findings${this.late?.has(sessionId) ? " (cross-check included)" : ""}.`,
        },
      });
      return { stopReason: "end_turn" };
    }
    if (/^progress first$/im.test(text.split("\n\n").pop() ?? "")) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Waiting briefly for the two cross-check subagents to finish before compiling the report.",
        },
      });
      setTimeout(() => {
        (this.late ??= new Set()).add(sessionId);
        void send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "cross-check finished" },
        });
      }, 2000);
      return { stopReason: "end_turn" };
    }
    // "folded summary": like a runner that writes a note, runs a tool and ends its turn with nothing
    // after it (VS Code folds the note into "Completed N steps"); asked for its summary, it gives it
    if (/no visible summary below them/.test(text)) {
      const silent = this.silentHandoffs?.get(sessionId);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: silent
            ? `Summary: ${silent} finished the hand-off; nothing else is open.`
            : "Requested: check status. Done: status verified.",
        },
      });
      return { stopReason: "end_turn" };
    }
    if (/^folded summary$/im.test(text.split("\n\n").pop() ?? "")) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Pre-tool note." },
      });
      const id = `fs-${++this.calls}`;
      await send({ sessionUpdate: "tool_call", toolCallId: id, title: "Check status", kind: "execute", status: "in_progress" });
      await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      return { stopReason: "end_turn" };
    }
    // "magic number?": what its knowledge areas told it (they come with the first prompt)
    if (/magic number\?/i.test(text) && !/hand off to/i.test(text)) {
      const n = /The magic number is (\d+)/.exec(text)?.[1];
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Knows: ${n ?? "nothing"}.` },
      });
      return { stopReason: "end_turn" };
    }
    // "propose an expert NAME": propose_knowledge then propose_agent (as Lead would after its research)
    const expert = /propose an expert (\S+)/i.exec(
      text.split("\n\n").pop() ?? "",
    )?.[1];
    if (expert) {
      const team = this.teams?.get(sessionId);
      const post = (kind, args) =>
        fetch(new URL("/propose", team.RELAY_TEAM_URL), {
          method: "POST",
          headers: {
            authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, kind, args }),
        }).then((r) => r.json());
      const bad = await post("agent", {
        name: expert,
        description: "x",
        runner: "No Such Runner",
        instructions: "x",
      });
      const knowledge = await post("knowledge", {
        area: "Sandbox Maths",
        description: "Rules for this project",
        files: [
          {
            name: "rounding.md",
            content: "# Rounding\n\nThe magic number is 7.",
          },
        ],
        sources: [{ title: "Spec", url: "https://example.com/spec" }],
      });
      const agent = await post("agent", {
        name: expert,
        description: "Knows the sandbox maths rules",
        runner: "Fake Agent",
        model: "fake-fast",
        readOnly: true,
        knowledge: ["Sandbox Maths"],
        instructions: "You advise on maths rules.",
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Bad runner: ${bad.ok ? "accepted" : "refused"}. Knowledge: ${knowledge.report} Agent: ${agent.report}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "adopt it": the proposals of a project adoption, as Lead would make them after reading the files
    if (/^adopt it$/im.test(text.split("\n\n").pop() ?? "")) {
      const team = this.teams?.get(sessionId);
      const post = (kind, args) =>
        fetch(new URL("/propose", team.RELAY_TEAM_URL), {
          method: "POST",
          headers: {
            authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, kind, args }),
        }).then((r) => r.json());
      const results = [
        await post("rules", { text: "- Never touch production." }),
        await post("skills", { skills: [{ from: ".agents/skills/ship" }] }),
        await post("agent", {
          extends: "Helper",
          name: "Helper-Plus",
          instructions: "Also run the tests.",
        }),
        await post("knowledge", {
          area: "Backend",
          copy: [{ from: "backend/AGENTS.md", name: "backend-guide.md" }],
        }),
        await post("cleanup", { files: ["hello.py"] }),
        await post("cleanup", {
          files: [
            "CLAUDE.md",
            "AGENTS.md",
            "backend/AGENTS.md",
            ".agents/skills/ship/SKILL.md",
          ],
          why: "All moved to .relay/.",
        }),
      ];
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Adopt: ${results.map((r) => (r.ok ? "ok" : "refused")).join(", ")}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "remote: <command>": the remote_run tool on the test server
    const remoteCmd = /^remote: (.+)$/im.exec(
      text.split("\n\n").pop() ?? "",
    )?.[1];
    if (remoteCmd) {
      const team = this.teams?.get(sessionId);
      const res = await fetch(new URL("/remote", team.RELAY_TEAM_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          server: "box",
          command: remoteCmd,
        }),
      });
      const answer = await res.json();
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Remote ${answer.ok ? "ok" : "refused"}: ${answer.report.split("\n").slice(-1)[0]}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "report it": the write_report tool (a report with a diagram)
    if (/^report it$/im.test(text.split("\n\n").pop() ?? "")) {
      const team = this.teams?.get(sessionId);
      const res = await fetch(new URL("/propose", team.RELAY_TEAM_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          kind: "report",
          args: {
            title: "Delay change",
            kind: "feature",
            markdown:
              "## Summary\n\nThe delay is now 10 seconds.\n\n```mermaid\nflowchart LR\n  A[Request] --> B[Build] --> C[Review]\n```\n\n| Step | Result |\n|---|---|\n| Build | done |\n",
          },
        }),
      });
      const answer = await res.json();
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Report: ${answer.ok ? "saved" : answer.report}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "refresh knowledge AREA": mark_verified for one file, propose_knowledge_update for another (as a refresh would)
    const refresh = /refresh knowledge (\S+)/i.exec(
      text.split("\n\n").pop() ?? "",
    )?.[1];
    if (refresh) {
      const team = this.teams?.get(sessionId);
      const post = (kind, args) =>
        fetch(new URL("/propose", team.RELAY_TEAM_URL), {
          method: "POST",
          headers: {
            authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, kind, args }),
        })
          .then((r) => r.json())
          .then((a) => (a.ok ? "ok" : "refused"));
      const results = [
        await post("verified", { area: refresh, file: "steady.md" }),
        await post("knowledge-update", {
          area: refresh,
          file: "greeting.md",
          content: "# Greeting\n\nThe greeting lives in `hello.py:1`.\n",
          why: "The old file named a function that is gone.",
        }),
        await post("knowledge-update", {
          area: refresh,
          file: "../escape.md",
          content: "x",
        }),
      ];
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Refresh: ${results.join(", ")}` },
      });
      return { stopReason: "end_turn" };
    }
    // "note: text": the propose_note tool (Relay shows a Keep / Edit / Drop card)
    const noteText = /^note: (.+)$/im.exec(text.split("\n\n").pop() ?? "")?.[1];
    if (noteText) {
      const team = this.teams?.get(sessionId);
      const res = await fetch(new URL("/propose", team.RELAY_TEAM_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          kind: "note",
          args: { note: noteText },
        }),
      });
      const answer = await res.json();
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Note: ${answer.report}` },
      });
      return { stopReason: "end_turn" };
    }
    // "consult <Agent>: <question>": Relay's consult tool (resources/handoff-mcp.js posts to /consult),
    // as a real runner calls an MCP tool mid-turn; the consulted agent's answer is the tool result.
    // "consult Helper: edit hello.py" makes the consulted agent try an edit (the default edit path
    // below): Relay must refuse it, since a consult session is read-only whatever its agent
    const consultAsk = /^consult (\w+): (.+)$/im.exec(
      text.split("\n\n").pop() ?? "",
    );
    if (consultAsk) {
      const team = this.teams?.get(sessionId);
      const res = await fetch(new URL("/consult", team.RELAY_TEAM_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          agent: consultAsk[1],
          question: consultAsk[2],
          toolSummary: "Read the task.",
        }),
      });
      const answer = await res.json();
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Consult ${answer.ok ? "ok" : "refused"}: ${answer.report.trim().split("\n").slice(-1)[0]}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "hand off to X: task" (one or more lines): calls Relay's hand-off server, like the handoff tool
    // "ask me: Question? A | B | C": the ask_user tool (Relay shows the question carousel)
    const askMe = /ask me: ([^?]+\?)\s*(.+)/i.exec(text);
    if (askMe) {
      const team = this.teams?.get(sessionId);
      const res = await fetch(new URL("/ask", team.RELAY_TEAM_URL), {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          questions: [
            {
              question: askMe[1],
              header: "Shape",
              options: askMe[2]
                .split("|")
                .map((l, i) => ({
                  label: `${l.trim()}${i === 0 ? " (Recommended)" : ""}`,
                  description: `Option ${i + 1}`,
                })),
            },
            {
              question: "Move the shared test helper into its own file?",
              header: "Helpers",
              options: [{ label: "Yes (Recommended)" }, { label: "No" }],
            },
          ],
        }),
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Answers:\n${(await res.json()).report}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "in parallel: X: task | Y: task": the handoff_parallel tool (concurrent calls, parallel: true)
    const par = /in parallel: ([^\n]+)/i.exec(text);
    if (par) {
      const team = this.teams?.get(sessionId);
      const items = par[1]
        .split("|")
        .map((s) => s.trim().split(/:\s*/))
        .map(([agent, ...task]) => ({ agent, task: task.join(": ") }));
      const results = await Promise.all(
        items.map(async ({ agent, task }) => {
          const res = await fetch(team.RELAY_TEAM_URL, {
            method: "POST",
            headers: {
              authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              caller: team.RELAY_TEAM_CALLER,
              agent,
              task,
              parallel: true,
            }),
          });
          return (await res.json()).report;
        }),
      );
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: results
            .map((r) =>
              r
                .split("\n")
                .filter((l) => /^(Agent|Status|Files|Worktree)/.test(l))
                .join(" / "),
            )
            .join("\n\n"),
        },
      });
      return { stopReason: "end_turn" };
    }
    // "hand off and go silent: Agent: task": writes a note, calls the handoff tool (drawn as the
    // hand-off's block, which folds the note) and ends its turn with no text after it
    const silent = /hand off and go silent: (\w+): ([^\n]+)/i.exec(text);
    if (silent) {
      const team = this.teams?.get(sessionId);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Handing off now." },
      });
      const id = `hs-${++this.calls}`;
      await send({ sessionUpdate: "tool_call", toolCallId: id, title: "mcp__team__handoff", kind: "other", status: "in_progress" });
      await fetch(team.RELAY_TEAM_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, agent: silent[1], task: silent[2] }),
      }).then((r) => r.json());
      await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
      (this.silentHandoffs ??= new Map()).set(sessionId, silent[1]);
      return { stopReason: "end_turn" };
    }
    // "hand off and leave: Agent: task": starts a hand-off and ends its turn without waiting for it
    // (like a runner whose tool call timed out)
    const leave = /hand off and leave: (\w+): ([^\n]+)/i.exec(text);
    if (leave) {
      const team = this.teams?.get(sessionId);
      void fetch(team.RELAY_TEAM_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          caller: team.RELAY_TEAM_CALLER,
          agent: leave[1],
          task: leave[2],
        }),
      }).catch(() => {});
      await delay(1500);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Left it running." },
      });
      return { stopReason: "end_turn" };
    }
    const handoffs = [...text.matchAll(/hand off to (\w+): ([^\n]+)/gi)];
    if (handoffs.length) {
      const team = this.teams?.get(sessionId);
      const reports = [];
      for (const [, agent, task] of handoffs) {
        const res = await fetch(team.RELAY_TEAM_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${team.RELAY_TEAM_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ caller: team.RELAY_TEAM_CALLER, agent, task }),
        });
        reports.push((await res.json()).report.split("\n")[1]);
      }
      // "then touch hello.py yourself": the lead edits a file too, outside any edit tool (shown at the turn's end)
      if (/then touch hello\.py yourself/i.test(text)) {
        const file = nodePath.join(
          this.cwds.get(sessionId) ?? process.cwd(),
          "hello.py",
        );
        fs.appendFileSync(file, "# touched by the lead\n");
      }
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Hand-offs: ${reports.join("; ")}. This is the lead's answer.`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // Whether it was given the conversation so far (a session new to the chat, after a runner switch)
    if (/what do you know/i.test(text)) {
      const caught = /The conversation so far/.test(text)
        ? "yes"
        : /While this conversation ran on another model/.test(text)
          ? "missed turns"
          : "no";
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Caught up: ${caught}${LABEL ? ` (${LABEL})` : ""}.`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // A model out of quota: fails on fake-smart, answers on fake-fast (the fallback)
    if (/hit the limit/i.test(text)) {
      if (this.config.model !== "fake-fast") {
        throw new Error(`Usage limit reached for ${this.config.model}`);
      }
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Answered on ${this.config.model}${LABEL ? ` (${LABEL})` : ""}.`,
        },
      });
      return { stopReason: "end_turn" };
    }
    // "hang": stuck, ignores cancel (only killing the process ends it)
    if (/^hang\b/i.test(text.split("\n\n").pop())) {
      await new Promise(() => {});
    }
    // Silent for a while, like a model thinking before it answers
    if (/think slowly/i.test(text)) {
      // Reasoning first (VS Code shows a "Thinking" header), then quiet
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Considering where " },
      });
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "the delay is set…" },
      });
      await delay(9000);
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done thinking." },
      });
      return { stopReason: "end_turn" };
    }
    if (/where are you/i.test(text)) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Working in ${this.cwds.get(sessionId)}`,
        },
      });
      return { stopReason: "end_turn" };
    }
    if (text === "/usage") {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text:
            "## Usage\n\n> Claude pro subscription usage\n\n### Limits\n\n**5-hour limit** — **62%** · Resets Oct 7, 2:29 PM GMT+7\n\n`████░░`\n\n" +
            "**Weekly · all models** — **2%** · Resets Oct 14, 12:59 PM GMT+7\n",
        },
      });
      return { stopReason: "end_turn" };
    }
    await send({
      sessionUpdate: "usage_update",
      used: 12000,
      size: 200000,
      cost: { amount: 0.25, currency: "USD" },
    });
    if (this.rawSdk.has(sessionId)) {
      await this.conn.extNotification("_claude/sdkMessage", {
        sessionId,
        message: {
          type: "rate_limit_event",
          session_id: sessionId,
          uuid: "u1",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.42,
            resetsAt: Math.floor(Date.now() / 1000) + 3600,
          },
        },
      });
    }
    if (text.startsWith("/")) {
      await send({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "compact", description: "Compact" }],
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Command: ${text}` },
      });
      return {
        stopReason: "end_turn",
        usage: { totalTokens: 1500, inputTokens: 1000, outputTokens: 500 },
      };
    }
    // Like claude-agent-acp with Claude Code's own subagent (Agent tool): its steps and
    // messages arrive in this session, tagged with the Agent call's id (parentToolUseId)
    if (text.includes("delegate")) {
      if ((this.disallowed?.get(sessionId) ?? []).includes("Agent")) {
        await send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "My own subagents are disallowed in this session.",
          },
        });
        return { stopReason: "end_turn" };
      }
      const n = ++this.calls,
        a1 = `agent-${n}`,
        c1 = `grep-${n}`,
        c2 = `read-${n}`;
      const own = { claudeCode: { toolName: "Agent" } };
      const child = (toolName) => ({
        claudeCode: { toolName, parentToolUseId: a1 },
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: a1,
        title: "Agent",
        kind: "think",
        status: "pending",
        rawInput: {},
        _meta: own,
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: a1,
        status: "in_progress",
        _meta: own,
        rawInput: {
          subagent_type: "Explore",
          description: "Find where the delay is set",
          prompt:
            "Search the project for the sleep call and report where it is.",
        },
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: c1,
        title: "Grep sleep",
        kind: "search",
        status: "pending",
        _meta: child("Grep"),
      });
      await delay(300);
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: c1,
        status: "completed",
        _meta: child("Grep"),
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: c2,
        title: "Read hello.py",
        kind: "read",
        status: "in_progress",
        _meta: child("Read"),
      });
      await delay(6000);
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: c2,
        status: "completed",
        _meta: child("Read"),
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "The delay is time.sleep(2) in hello.py, line 5.",
        },
        _meta: child("Agent"),
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: a1,
        status: "completed",
        _meta: own,
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "The delay is time.sleep(2) in hello.py, line 5.",
            },
          },
        ],
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Explore found the delay in hello.py." },
      });
      return { stopReason: "end_turn" };
    }
    if (!path || !fs.existsSync(path)) {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "No path given." },
      });
      return { stopReason: "end_turn" };
    }
    const oldText = fs.readFileSync(path, "utf8");
    // Tool call ids are unique across turns, as with real agents
    const n = ++this.calls,
      l1 = `l1-${n}`,
      s1 = `s1-${n}`,
      e1 = `e1-${n}`,
      g1 = `g1-${n}`;
    const newText = oldText.includes("sleep(2)")
      ? oldText.replace("sleep(2)", "sleep(10)")
      : oldText + "# edited\n";

    // An edit tool call that names its file but carries no diff, written while it is reported
    // (before the chat's snapshot): nothing but Relay's own snapshot of the file knows the change
    if (/\bblind-edit\b/.test(text)) {
      await send({
        sessionUpdate: "tool_call",
        toolCallId: e1,
        title: `Edit ${name}`,
        kind: "edit",
        status: "pending",
        locations: [{ path }],
      });
      await delay(300);
      fs.writeFileSync(path, oldText + "# blind edit\n");
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: e1,
        status: "completed",
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Edited blind." },
      });
      return { stopReason: "end_turn" };
    }

    // Like Codex: the patch is already applied when the edit tool call arrives
    if (text.startsWith("late-edit")) {
      fs.writeFileSync(path, newText);
      await send({
        sessionUpdate: "tool_call",
        toolCallId: l1,
        title: "Editing files",
        kind: "edit",
        status: "in_progress",
        content: [
          { type: "diff", path, oldText: "sleep(2)", newText: "sleep(10)" },
        ],
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: l1,
        status: "completed",
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Patched." },
      });
      return { stopReason: "end_turn" };
    }

    // Like an agent running `sed -i` in its terminal tool: no paths, no diff
    if (text.startsWith("shell-edit")) {
      await send({
        sessionUpdate: "tool_call",
        toolCallId: s1,
        title: `sed -i '' 's/sleep(2)/sleep(10)/' ${name}`,
        kind: "execute",
        status: "in_progress",
      });
      fs.writeFileSync(path, newText);
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: s1,
        status: "completed",
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Edited with sed." },
      });
      return { stopReason: "end_turn" };
    }

    const plan = (s) =>
      send({
        sessionUpdate: "plan",
        entries: [
          { content: "Find the delay", status: s[0], priority: "medium" },
          {
            content: "Change sleep(2) to sleep(10) in hello.py",
            status: s[1],
            priority: "medium",
          },
          {
            content: "Check nothing else calls sleep",
            status: s[2],
            priority: "low",
          },
        ],
      });
    await plan(["completed", "in_progress", "pending"]);
    await send({
      sessionUpdate: "tool_call",
      toolCallId: e1,
      title: "Preparing file…",
      kind: "edit",
      status: "pending",
      content: [],
      locations: [],
    });
    await send({
      sessionUpdate: "tool_call",
      toolCallId: g1,
      title: "Grep sleep",
      kind: "search",
      status: "pending",
    });
    await send({
      sessionUpdate: "tool_call_update",
      toolCallId: e1,
      title: "Edit hello.py",
      locations: [{ path }],
      content: [
        { type: "diff", path, oldText: "sleep(2)", newText: "sleep(10)" },
      ],
    });
    await send({
      sessionUpdate: "tool_call_update",
      toolCallId: g1,
      status: "completed",
    });

    // Like a runner's auto mode: ordinary edits go ahead without asking
    const perm =
      this.config.mode === "auto"
        ? { outcome: { outcome: "selected", optionId: "allow-once" } }
        : await this.conn.requestPermission({
            sessionId,
            toolCall: {
              toolCallId: e1,
              title: "Edit hello.py",
              kind: "edit",
              status: "pending",
              locations: [{ path }],
              content: [
                {
                  type: "diff",
                  path,
                  oldText: "sleep(2)",
                  newText: "sleep(10)",
                },
              ],
            },
            options: [
              { optionId: "allow-once", name: "Yes", kind: "allow_once" },
              { optionId: "reject", name: "No", kind: "reject_once" },
            ],
          });
    const allowed =
      perm.outcome.outcome === "selected" &&
      perm.outcome.optionId === "allow-once";
    if (allowed) {
      fs.writeFileSync(path, newText);
    }
    await delay(20);
    await send({
      sessionUpdate: "tool_call_update",
      toolCallId: e1,
      status: allowed ? "completed" : "failed",
    });
    if (allowed) {
      await plan(["completed", "completed", "in_progress"]);
    }
    await send({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: allowed ? "Edited the file." : "Edit rejected.",
      },
    });
    return { stopReason: "end_turn" };
  }
}

const stream = protocol.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
new protocol.AgentSideConnection((conn) => new FakeAgent(conn), stream);
