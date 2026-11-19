import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Runtime } from '../runtime/Runtime';
import type { KnowledgeMap } from '../shared/contracts/knowledge';
import { areaOwners, projectAreas, watchKnowledge } from '../team/AgentKnowledge';
import { createArea, setEveryone } from '../team/Knowledge';
import { checkArea, checkSources, verifiedDate, type HealthIssue } from '../team/KnowledgeHealth';
import { log } from '../utils/Logger';

const DAY = 24 * 60 * 60 * 1000;
const STORE_KEY = 'relay.knowledge.health';

/**
 * The Knowledge tab's side of the host: the topics on disk, their health (checked without any
 * model: files a topic points to that are gone or changed, topics past their review date, too many
 * loose notes), and how much use each gets.
 */
export function knowledgeHost(context: vscode.ExtensionContext, runtime: Runtime, changed: () => void) {
  const saved = context.workspaceState.get<{ issues: HealthIssue[]; at: number }>(STORE_KEY);
  let issues = saved?.issues ?? [];
  let checkedAt = saved?.at ?? 0;
  let checking: Promise<void> | undefined;

  const check = (): Promise<void> => {
    checking ??= (async () => {
      changed();
      const found: HealthIssue[] = [];
      // Looking up newer releases of a topic's cited sources asks outside services, so it is off unless turned on
      const sources = vscode.workspace.getConfiguration('relay').get<boolean>('knowledge.checkSources', false);
      for (const area of projectAreas()) {
        try {
          found.push(...(await checkArea(area, area.reviewEvery)));
          if (sources) {
            found.push(...(await checkSources(area)));
          }
        } catch {
          log(`knowledge health: a topic could not be checked`);
        }
      }
      issues = found;
      checkedAt = Date.now();
      void context.workspaceState.update(STORE_KEY, { issues, at: checkedAt });
    })().finally(() => {
      checking = undefined;
      changed();
    });
    return checking;
  };
  // Soon after start when the last check is over a day old, then daily
  const first = setTimeout(() => Date.now() - checkedAt > DAY && void check(), 30_000);
  const daily = setInterval(() => void check(), DAY);
  // Topic files changed (by an agent, by hand, by git): contents pages are kept up to date and the tab reads again
  let timer: NodeJS.Timeout | undefined;
  const watchers = (vscode.workspace.workspaceFolders ?? []).map((folder) => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.relay/knowledge/**'));
    const touched = () => (timer ??= setTimeout(() => ((timer = undefined), changed()), 400));
    return vscode.Disposable.from(watcher, watcher.onDidCreate(touched), watcher.onDidChange(touched), watcher.onDidDelete(touched));
  });
  context.subscriptions.push(watchKnowledge(), ...watchers, { dispose: () => (clearTimeout(first), clearInterval(daily)) });

  return {
    check,
    get(): KnowledgeMap {
      const owners = areaOwners();
      const used = new Map<string, { given: number; saved: number; characters: number; last: number | null }>();
      for (const row of runtime.orchestration.knowledgeUse()) {
        // (a contents page and the full text are both use of the same topic)
        const name = row.packName.replace(/#contents$/, '');
        const sum = used.get(name) ?? { given: 0, saved: 0, characters: 0, last: null };
        used.set(name, { given: sum.given + row.given, saved: sum.saved + row.saved, characters: sum.characters + row.characters, last: Math.max(sum.last ?? 0, row.last ?? 0) || null });
      }
      return {
        topics: projectAreas().map((area) => {
          const dates = area.files
            .filter((file) => file.path.startsWith(area.dir + path.sep) && !/(README|sources|notes)\.md$/i.test(file.path))
            .map((file) => {
              try {
                return verifiedDate(fs.readFileSync(file.path, 'utf8'));
              } catch {
                return undefined;
              }
            })
            .filter((date): date is string => !!date)
            .sort();
          const use = used.get(area.name);
          return {
            name: area.name,
            title: area.title,
            description: area.description ?? null,
            scope: area.scope,
            everyone: area.everyone === true,
            dir: area.dir,
            files: area.files.length,
            tokens: area.tokens,
            covers: area.include,
            owners: owners.get(area.name) ?? [],
            verified: dates[0] ?? null,
            toCheck: issues.filter((issue) => issue.area === area.name).map((issue) => ({ kind: issue.kind, text: issue.text, file: issue.file ?? null })),
            given: use?.given ?? 0,
            saved: use?.saved ?? 0,
            tokensGiven: Math.round((use?.characters ?? 0) / 4),
            lastGivenAt: use?.last ?? null,
          };
        }),
        checkedAt,
        checking: !!checking,
        hasProject: !!vscode.workspace.workspaceFolders?.length,
      };
    },
    /** A new topic in this project: asks for its name and what it is about, makes its folder, and opens it. */
    async create(): Promise<void> {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!root) {
        void vscode.window.showInformationMessage('Open a project folder first: a knowledge topic is kept in the project.');
        return;
      }
      const title = await vscode.window.showInputBox({ title: 'New knowledge topic', prompt: 'What is it called?', placeHolder: 'For example: Payments, or How we deploy', validateInput: (value) => (value.trim() ? undefined : 'Give it a name.') });
      if (!title?.trim()) {
        return;
      }
      const description = await vscode.window.showInputBox({ title: 'New knowledge topic', prompt: 'One line on what it covers, so agents know when it applies', placeHolder: 'For example: how card payments are taken and refunded' });
      if (description === undefined) {
        return;
      }
      const area = createArea(path.join(root, '.relay', 'knowledge'), title.trim(), description.trim(), 'project', root);
      changed();
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(area.dir, 'README.md')), { preview: false });
    },
    everyone(name: string, on: boolean): void {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        setEveryone(area.dir, on);
        changed();
      }
    },
    async open(name: string): Promise<void> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        await vscode.window.showTextDocument(vscode.Uri.file(path.join(area.dir, 'README.md')), { preview: true });
      }
    },
  };
}
