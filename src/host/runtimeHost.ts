import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getAgentConfigs } from '../config/AgentConfig';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import { Runtime } from '../runtime/Runtime';
import type { LogFacts } from '../runtime/store/StoreCore';
import { formatRoadmapStatus, loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import { listRunReceipts } from '../roadmap/Receipts';
import { areasOf, everyoneAreas, projectAreas, rulesForAgents } from '../team/AgentKnowledge';
import { log } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';
import { version } from '../../package.json';

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Starts the headless runtime for this window: one store under the workspace's own storage folder,
 * runners taken from the agent files and `relay.agents`. The host is thin (brief, section 6): what
 * it knows about VS Code is passed in here, and the runtime knows nothing of VS Code.
 */
export function startRuntime(context: vscode.ExtensionContext): Runtime | undefined {
  const folder = (context.storageUri ?? context.globalStorageUri).fsPath;
  const line = (level: string) => (event: string, facts: LogFacts = {}) => log(`[runtime] ${level} ${event} ${JSON.stringify(facts)}`);
  try {
    fs.mkdirSync(folder, { recursive: true });
    const runtime = new Runtime({
      storePath: path.join(folder, 'relay.db'),
      log: { info: line('info'), warn: line('warn') },
      clientInfo: { name: 'relay', version },
      agents: () =>
        Object.entries(getAgentConfigs())
          .filter(([, config]) => !config.definition?.variantOf)
          .map(([name, config]) => ({ name, runnerKind: runnerKindOfCommand(config.command, config.args ?? []), description: config.definition?.description })),
      launchFor: (session) => {
        const config = getAgentConfigs()[session.agentName];
        return config && { command: config.command, args: config.args ?? [], env: config.env, shell: 'login', nativeSubagents: config.definition?.nativeSubagents ?? true };
      },
      worktreesHome: path.join(relayDir(), 'worktrees'),
      // The agent tools: one small Node program per session, run by this same binary as plain Node
      mcpServer: { script: path.join(context.extensionPath, 'dist', 'mcp', 'server.js'), command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } },
      // The packs that concern an agent: the ones every agent gets, then its own. Indexed in its
      // first turn; read in full with knowledge_get.
      knowledgeFor: (session) => {
        const own = [...everyoneAreas(), ...areasOf(getAgentConfigs()[session.agentName]?.definition).filter((area) => !area.everyone)];
        return own.map((area) => {
          const text = area.files.map((file) => `## ${file.rel}\n\n${readText(file.path)}`).join('\n\n');
          return { name: area.name, summary: area.description ?? area.title, text, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
        });
      },
      roadmapStatus: (folder) => {
        try {
          const receipts = listRunReceipts(folder);
          return formatRoadmapStatus(loadWorkspaceRoadmap(folder, { receipts }), receipts);
        } catch {
          return 'This project has no roadmap.';
        }
      },
      // Explicit path rules only: a pack that names reviewers (`require-review:`) requires them for
      // changes under the paths it covers (`include:`). Never a loose match on a pack's text.
      requiredReviewersFor: (files) => {
        const required: { agent: string; reason: string }[] = [];
        for (const area of projectAreas()) {
          const hit = (area.requireReview ?? []).length ? files.find((file) => area.include.some((covered) => file === covered || file.startsWith(`${covered.replace(/\/+$/, '')}/`))) : undefined;
          for (const agent of hit ? (area.requireReview ?? []) : []) {
            if (!required.some((entry) => entry.agent === agent)) {
              required.push({ agent, reason: `pack "${area.name}" requires ${agent} for ${hit}` });
            }
          }
        }
        return required;
      },
      // Told once, ahead of the session's first turn: the rules, then the agent's own instructions
      preambleFor: (session) => {
        const definition = getAgentConfigs()[session.agentName]?.definition;
        const rules = rulesForAgents();
        const parts = [
          rules ? `<house-rules>\n${rules}\n</house-rules>` : '',
          definition?.instructions ? `<agent-instructions name="${definition.name}">\n${definition.instructions}\n</agent-instructions>` : '',
        ].filter(Boolean);
        return parts.length ? parts.join('\n\n') : undefined;
      },
    });
    void runtime.start();
    context.subscriptions.push({ dispose: () => void runtime.shutdown() });
    return runtime;
  } catch (error) {
    // (for example a store written by a newer Relay: left untouched, and said plainly)
    log(`[runtime] could not start: ${error instanceof Error ? error.message : String(error)}`);
    void vscode.window.showErrorMessage(`Relay's new engine could not start: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
