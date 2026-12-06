import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { makeBranch } from '../host/projectSetup';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { recordsRoot } from '../runtime/records';
import { dryRunSaid, validateRegistryRecipe } from '../runtime/release/recipe';
import type { PutCard } from './leadCards';
import { limitSaid } from './leadUsage';
import { removalDetail } from './subscriptions';
import { names, refused, said, type LeadShared } from './leadTypes';

/** Lead's tools for how the project is released, its AI tools, Relay's set-up notes and the Git page. */
export function setupActions({ runtime, rootOf, parts, tell, project, request }: LeadShared, card: PutCard): Pick<RelayActions, 'releaseRecipe' | 'aiTools' | 'setup' | 'gitTidy'> {
  return {
    async releaseRecipe(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      const found = await runtime.request('release.recipe', { project: root });
      const suggestion = found.ok ? found.value.suggestion : null;
      let recipe:
        | { kind: 'tag' }
        | { kind: 'none' }
        | { kind: 'command'; command: string }
        | { kind: 'registry'; registry: string; image: string; dockerfile?: string }
        | undefined;
      if (input.how === 'found') {
        recipe = suggestion?.recipe;
        if (!recipe) {
          return refused('Relay found no way of releasing in the project (no release script, no version tags): give tag, command, registry or none');
        }
      } else if (input.how === 'tag') {
        recipe = { kind: 'tag' };
      } else if (input.how === 'none') {
        recipe = { kind: 'none' };
      } else if (input.how === 'registry') {
        const checked = validateRegistryRecipe(root, {
          registry: input.registry?.trim() || process.env.RELAY_REGISTRY,
          image: input.image,
          dockerfile: input.dockerfile,
        });
        if ('problem' in checked) {
          return refused(checked.problem);
        }
        recipe = checked.recipe;
      } else {
        if (!input.command?.trim()) {
          return refused('give the command that releases it (command)');
        }
        recipe = { kind: 'command', command: input.command.trim() };
      }
      const saved = await runtime.request('release.saveRecipe', { project: root, recipe, from: input.how === 'found' && suggestion ? suggestion.why : `${who.agent} set it` });
      if (!saved.ok) {
        return refused('how it is released could not be saved');
      }
      const how =
        recipe.kind === 'none'
          ? 'it is not released'
          : recipe.kind === 'tag'
            ? 'by tagging the version and pushing'
            : recipe.kind === 'registry'
              ? `by tagging and publishing to \`${recipe.registry}/${recipe.image}\``
              : `with \`${recipe.command}\``;
      return said(`${tell(who.sessionId, { kind: 'release_recipe', how })} ${dryRunSaid(saved.value.proved)} Nothing was published.`);
    },

    async aiTools(who, input) {
      if (!parts?.subs) {
        return refused('the AI tools cannot be reached from a chat here');
      }
      const tools = parts.subs.list();
      if (input.do === 'list') {
        return said(tools.length
          ? tools.map((tool) => `- ${tool.name} (${tool.kind}): ${tool.version.current ?? tool.version.kind}${tool.version.available ? `, ${tool.version.available} available` : ''}; ${tool.working} at work; ${tool.models.length ? `models ${names(tool.models.map((model) => model.id))}` : `models ${tool.modelsState}`}${tool.limits.length ? `; usage ${tool.limits.map((limit) => limitSaid(limit)).join(', ')}` : ''}`).join('\n')
          : 'No AI tool is set up.');
      }
      if (input.do === 'refresh_usage' || input.do === 'carry_on') {
        if (input.do === 'refresh_usage') {
          const problem = await request('usage.refresh', input.name ? { runnerKind: tools.find((tool) => tool.name === input.name)?.kind ?? input.name } : {});
          return problem ? refused(problem) : said('Usage is read again; list shows it.');
        }
        const answer = await runtime.request('usage.carryOn', input.name ? { runnerKind: tools.find((tool) => tool.name === input.name)?.kind ?? input.name } : {});
        if (!answer.ok) {
          return refused(answer.error.issues[0] || 'they could not be carried on');
        }
        return said(tell(who.sessionId, { kind: 'ai_tool', did: `carried on ${answer.value.carriedOn} chat${answer.value.carriedOn === 1 ? '' : 's'} a usage limit had stopped` }));
      }
      if (input.do === 'read_models') {
        void parts.subs.readModels(input.name).catch(() => undefined);
        return said('Their models are being read again; list shows them in a moment.');
      }
      const tool = tools.find((candidate) => candidate.name === input.name);
      if (!tool) {
        return refused(`there is no AI tool "${input.name ?? ''}". Set up: ${names(tools.map((candidate) => candidate.name)) || 'none'}`);
      }
      if (input.do === 'update') {
        void parts.subs.update(tool.name, input.version).catch(() => undefined);
        return said(`${tell(who.sessionId, { kind: 'ai_tool', did: `is trying ${tool.name} on ${input.version ?? tool.version.available ?? 'its listed version'}: it moves to it only if it starts` })} list says how it went in a minute.`);
      }
      // (what removing it means is the tiers whose pools name it, said as the Subscriptions tab says it)
      return card(who, { steps: [{ do: 'tool_remove', name: tool.name }], what: `remove the AI tool ${tool.name}`, did: `${tool.name} is removed`, yes: 'Remove it', no: 'Keep it' }, `Remove the AI tool ${tool.name}? ${removalDetail(tool.tiers ?? [])}`);
    },

    async setup(who, input) {
      const root = rootOf();
      if (!root || !parts?.host) {
        return refused('Relay\'s set-up for this project cannot be reached here');
      }
      const host = parts.host;
      if (input.do === 'list') {
        const setup = (await host('host.setup.get', {})) as { items: { id: string; title: string; detail: string; state: string; actions: { id: string; label: string }[] }[] };
        const notes = runtime.projectChats.notes(root).filter((note) => note.state === 'open');
        const allowed = await runtime.request('answers.list', {});
        return said(
          [
            'Left to set up (fix with its id):',
            ...(setup.items.filter((item) => item.state === 'todo').map((item) => `- ${item.id}: ${item.title}. ${item.detail} Buttons: ${item.actions.map((action) => `${action.id} (${action.label})`).join(', ')}`) || []),
            '',
            'Relay\'s notes waiting in the project\'s chat (press with note, id and action):',
            ...notes.map((note) => `- ${note.id}: ${note.text} Buttons: ${note.actions.map((action) => `${action.id} (${action.label})`).join(', ')}, not_now`),
            '',
            'Things the user allowed once (forget with its key):',
            ...(allowed.ok ? allowed.value.map((row) => `- ${row.key}: ${row.label} (${row.value})`) : []),
          ].join('\n'),
        );
      }
      if (input.do === 'hide') {
        await host('host.setup.hide', {});
        return said(tell(who.sessionId, { kind: 'setup', did: 'put what is left to set up away until something else is' }));
      }
      if (input.do === 'forget') {
        if (!input.id) {
          return refused('say which allowance to forget, by its key');
        }
        const problem = await request('answers.remove', { key: input.id });
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'setup', did: `made Relay ask again before "${input.id}"` }));
      }
      if (!input.id) {
        return refused('say which item or note (id), from list');
      }
      // (what the window asks the owner in a dialog is given here as value: the test command, a branch's name)
      const action = input.do === 'fix' ? input.id : input.action;
      if (action === 'setCheck') {
        if (!input.value?.trim()) {
          return refused('give the command that runs the project\'s tests (value)');
        }
        const rules = nodePath.join(recordsRoot(root), 'rules.md');
        fs.mkdirSync(nodePath.dirname(rules), { recursive: true });
        fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', input.value.trim()));
        parts?.setupChanged?.();
        if (input.do === 'note') {
          runtime.projectChats.settle(root, input.id, { state: 'done', chose: 'Set the test command', did: `The test command is \`${input.value.trim()}\`.` });
        }
        return said(tell(who.sessionId, { kind: 'setup', did: `set the project's test command to \`${input.value.trim()}\`` }));
      }
      if (action === 'branch') {
        if (!input.value?.trim() || !/^[\w./-]+$/.test(input.value.trim())) {
          return refused('give the new branch\'s name (value): letters, numbers, / . - and _ only');
        }
        const problem = await makeBranch(root, input.value.trim());
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'setup', did: `made the branch ${input.value.trim()} for Relay to add finished work to` }));
      }
      if (action === 'releaseOther') {
        return refused('use release_recipe_save with the command');
      }
      if (action === 'scm') {
        return refused('that button only opens the owner\'s git view; read git_status instead');
      }
      const done = (input.do === 'fix' ? await host('host.setup.fix', { id: input.id }) : await host('host.note.act', { id: input.id, action: input.do === 'not_now' ? 'not_now' : (input.action ?? '') })) as { problem: string | null };
      if (done.problem) {
        return refused(done.problem);
      }
      return said(tell(who.sessionId, { kind: 'setup', did: input.do === 'not_now' ? `put Relay's note "${input.id}" away (not now)` : `pressed "${action}" on Relay's ${input.do === 'fix' ? 'set-up' : `note "${input.id}"`}` }));
    },

    async gitTidy(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.do === 'drop_stash') {
        if (!input.stash) {
          return refused('say which put-aside changes to drop (stash), as git_status names them');
        }
        return card(who, { steps: [{ do: 'stash_drop', stash: input.stash }], what: `drop the changes Relay put aside as ${input.stash}`, did: `The changes put aside as ${input.stash} are dropped`, yes: 'Drop them', no: 'Keep them' }, `Drop the changes Relay put aside as ${input.stash}? They cannot be got back.`);
      }
      if (input.do === 'commit_first') {
        if (!input.message?.trim()) {
          return refused('give the commit message (message)');
        }
        return card(who, { steps: [{ do: 'commit', message: input.message.trim() }], what: `commit everything uncommitted in ${project()} as "${input.message.trim()}"`, did: `Everything uncommitted is committed as "${input.message.trim()}", and the merge that waited carries on`, yes: 'Commit them', no: 'Not now' }, `Commit everything uncommitted in ${project()} as "${input.message.trim()}", so the merge that waits can carry on?`);
      }
      if (!input.copy) {
        return refused('say which copy to remove (copy), by its id or its branch');
      }
      const copy = (runtime.worktrees?.list() ?? []).find((one) => one.id === input.copy || one.branch === input.copy || one.path === input.copy);
      if (!copy) {
        return refused(`there is no copy "${input.copy}". Read git_status for the copies Relay made`);
      }
      const removed = await runtime.request('worktree.remove', { worktreeId: copy.id });
      if (removed.ok) {
        return said(tell(who.sessionId, { kind: 'setup', did: `removed the copy on ${copy.branch}, which held nothing that was not added` }));
      }
      return card(who, { steps: [{ do: 'copy_discard', worktreeId: copy.id }], what: `throw away the copy on ${copy.branch}, with work in it that was never added`, did: `The copy on ${copy.branch} is thrown away`, yes: 'Throw it away', no: 'Keep it' }, `The copy on ${copy.branch} still holds work that was never added to ${project()}. Throw it away? This cannot be undone.`);
    },
  };
}
