import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { areaSlug, refreshContents, type KnowledgeArea } from '../team/Knowledge';
import { rulesTemplate } from '../team/HouseRules';
import { topicSettings, type TopicSettings } from '../team/TopicEdit';
import type { PutCard } from './leadCards';
import { names, refused, said, type LeadShared } from './leadTypes';

const TOPIC_FIELDS: Record<string, string> = { title: 'its name', description: 'what it covers', covers: 'the files it points at', everyone: 'who gets it', review_every: 'how often it is confirmed', min_effort: 'the least effort', reviewers: 'who must review' };

/** Lead's tools for the Knowledge page and the house rules: each acts as the page's button does. */
export function topicActions({ parts, tell, team, project, topicOf }: LeadShared, card: PutCard): Pick<RelayActions, 'saveTopic' | 'writeTopicFile' | 'mergeTopics' | 'splitTopic' | 'removeTopics' | 'rules'> {
  const noTopic = (name: string) => refused(`there is no knowledge topic "${name}". Topics: ${names((parts?.topics?.list() ?? []).map((area) => area.name)) || 'none'}`);
  /** A topic file's name from what Lead called it: a slug ending .md, never the topic's front page. */
  const fileName = (file: string) => `${areaSlug(file.replace(/\.md$/i, ''))}.md`;
  const moveFile = (from: string, toDir: string): string => {
    let target = nodePath.join(toDir, nodePath.basename(from));
    for (let n = 2; fs.existsSync(target); n++) {
      target = nodePath.join(toDir, `${nodePath.basename(from, '.md')}-${n}.md`);
    }
    fs.renameSync(from, target);
    return target;
  };
  const ownFiles = (area: KnowledgeArea) => area.files.filter((file) => file.path.startsWith(area.dir + nodePath.sep) && nodePath.basename(file.path) !== 'README.md');

  return {
    async saveTopic(who, input) {
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      let area = input.topic ? topicOf(input.topic) : undefined;
      if (input.topic && !area) {
        return noTopic(input.topic);
      }
      let added = false;
      if (!area) {
        if (!input.title || !input.description) {
          return refused('a new topic needs its title and one line on what it covers (description)');
        }
        if ((parts.topics.list() ?? []).some((candidate) => candidate.name === areaSlug(input.title as string) || candidate.title.toLowerCase() === (input.title as string).trim().toLowerCase())) {
          return refused(`there is already a topic called "${input.title}"`);
        }
        const made = parts.topics.create(input.title.trim(), input.description.trim());
        if ('problem' in made) {
          return refused(made.problem);
        }
        area = topicOf(made.name);
        added = true;
        if (!area) {
          return refused('the topic could not be made');
        }
      }
      const now = topicSettings(area);
      const next: TopicSettings = {
        title: input.title ?? now.title,
        description: input.description ?? now.description,
        covers: input.covers ?? now.covers,
        everyone: input.everyone ?? now.everyone,
        reviewEvery: input.review_every ?? now.reviewEvery,
        minEffort: input.min_effort === undefined ? now.minEffort : input.min_effort === 'none' ? '' : input.min_effort,
        reviewers: input.reviewers ?? now.reviewers,
      };
      const fields = Object.keys(TOPIC_FIELDS).filter((key) => (input as Record<string, unknown>)[key] !== undefined).map((key) => TOPIC_FIELDS[key]);
      if (!added && !fields.length) {
        return refused('say what changes: title, description, covers, everyone, review_every, min_effort or reviewers');
      }
      const saved = parts.topics.save(area.name, next);
      if (saved.problem) {
        return refused(saved.problem);
      }
      return said(`${tell(who.sessionId, { kind: 'topic_saved', title: next.title, added, fields })}${added ? ` Its name is ${area.name}; write its files with topic_write.` : ''}`);
    },
    async writeTopicFile(who, input) {
      const area = parts?.topics ? topicOf(input.topic) : undefined;
      if (!area) {
        return parts?.topics ? noTopic(input.topic) : refused('knowledge topics cannot be changed from a chat here');
      }
      const name = fileName(input.file);
      if (name.toLowerCase() === 'readme.md') {
        return refused('the topic\'s front page is Relay\'s (its name, what it covers, its contents): change those with topic_save, and write the knowledge in files of its own');
      }
      // (a file it has already, by any case of its name, is written over; else a new one)
      const file = ownFiles(area).find((one) => nodePath.basename(one.path).toLowerCase() === name.toLowerCase())?.path ?? nodePath.join(area.dir, name);
      const added = !fs.existsSync(file);
      const text = input.text.trim();
      fs.mkdirSync(area.dir, { recursive: true });
      fs.writeFileSync(file, /^#\s/.test(text) ? `${text}\n` : `# ${input.file.replace(/\.md$/i, '')}\n\n${text}\n`);
      refreshContents(area.dir, area.scope, area.root);
      parts?.topics?.changed?.();
      return said(tell(who.sessionId, { kind: 'topic_file', topic: area.title, file: nodePath.basename(file), added }));
    },
    async mergeTopics(who, input) {
      const from = parts?.topics ? topicOf(input.from) : undefined;
      const into = parts?.topics ? topicOf(input.into) : undefined;
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      if (!from || !into) {
        return noTopic(!from ? input.from : input.into);
      }
      if (from.dir === into.dir) {
        return refused('those are the same topic');
      }
      // (its notes are added to the notes of the topic it goes into, not kept as a second notes file)
      const notes = (file: { path: string }) => nodePath.basename(file.path).toLowerCase() === 'notes.md';
      const files = ownFiles(from).filter((file) => !notes(file));
      for (const file of files) {
        moveFile(file.path, into.dir);
      }
      for (const file of ownFiles(from).filter(notes)) {
        const kept = fs.readFileSync(file.path, 'utf8').replace(/^#[^\n]*\n+(Learnings kept[^\n]*\n+)?/, '').trim();
        const target = nodePath.join(into.dir, nodePath.basename(file.path));
        if (kept && fs.existsSync(target)) {
          fs.appendFileSync(target, `\n${kept}\n`);
        } else if (kept) {
          moveFile(file.path, into.dir);
        }
      }
      // (its front page goes with its folder, to the bin: what it covered is added to the topic it went into)
      const covers = [...new Set([...topicSettings(into).covers, ...topicSettings(from).covers])];
      parts.topics.save(into.name, { ...topicSettings(into), covers });
      refreshContents(into.dir, into.scope, into.root);
      const gone = await parts.topics.remove(from.name);
      if (gone.problem) {
        return refused(`its files moved into "${into.title}", but "${from.title}" could not be removed: ${gone.problem}`);
      }
      const owners = team()?.agents.filter((agent) => agent.knowledge.includes(from.name)).map((agent) => agent.name) ?? [];
      return said(`${tell(who.sessionId, { kind: 'topic_merged', from: from.title, into: into.title, files: files.length })}${owners.length ? ` ${names(owners)} had "${from.title}" as their own: give them "${into.name}" with agent_save (knowledge).` : ''}`);
    },
    async splitTopic(who, input) {
      const from = parts?.topics ? topicOf(input.from) : undefined;
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      if (!from) {
        return noTopic(input.from);
      }
      const own = ownFiles(from);
      const picked = input.files.map((wanted) => own.find((file) => file.rel === wanted || nodePath.basename(file.path) === wanted || nodePath.basename(file.path) === fileName(wanted)));
      const missing = input.files.filter((_wanted, index) => !picked[index]);
      if (missing.length) {
        return refused(`"${from.title}" has no file ${names(missing)}. Its files: ${names(own.map((file) => nodePath.basename(file.path))) || 'none'}`);
      }
      if (picked.length === own.length) {
        return refused('that is every file of the topic: rename it with topic_save instead');
      }
      const made = parts.topics.create(input.title.trim(), input.description.trim());
      if ('problem' in made) {
        return refused(made.problem);
      }
      const into = topicOf(made.name);
      if (!into) {
        return refused('the new topic could not be made');
      }
      for (const file of picked) {
        moveFile((file as { path: string }).path, into.dir);
      }
      refreshContents(from.dir, from.scope, from.root);
      refreshContents(into.dir, into.scope, into.root);
      parts.topics.changed?.();
      return said(`${tell(who.sessionId, { kind: 'topic_split', from: from.title, into: input.title.trim(), files: picked.length })} Its name is ${into.name}.`);
    },
    async removeTopics(who, input) {
      if (!parts?.topics) {
        return refused('knowledge topics cannot be removed from a chat here');
      }
      const found: KnowledgeArea[] = [];
      for (const name of input.topics) {
        const area = topicOf(name);
        if (!area) {
          return noTopic(name);
        }
        found.push(area);
      }
      const one = found.length === 1;
      const titles = names(found.map((area) => `"${area.title}"`));
      const what = `delete the knowledge topic${one ? '' : 's'} ${titles}`;
      return card(who, { steps: found.map((area) => ({ do: 'topic_remove', name: area.name })), what, did: `The knowledge topic${one ? '' : 's'} ${titles} ${one ? 'is' : 'are'} deleted (${one ? 'its files are' : 'their files are'} in your computer's bin)`, yes: 'Delete', no: 'Keep' }, `Delete the knowledge topic${one ? '' : 's'} ${titles}? ${one ? 'Its files go' : 'Their files go'} to your computer's bin.`);
    },

    async rules(who, input) {
      const file = parts?.rulesFile?.(input.scope);
      if (!file) {
        return refused(input.scope === 'project' ? 'no project folder is open' : 'the house rules cannot be read here');
      }
      const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (input.text === undefined) {
        return said(now.trim() ? `The house rules ${input.scope === 'project' ? `for ${project()}` : 'for every project'}, as written:\n\n${now.trim()}` : `There are no house rules ${input.scope === 'project' ? 'for this project' : 'for every project'} yet.`);
      }
      if (!input.note?.trim()) {
        return refused('say in one line what you changed (note): it is what the user reads in the chat');
      }
      const text = input.text.trim();
      const title = rulesTemplate(input.scope === 'project' ? 'project' : 'shared', project()).split('\n')[0];
      fs.mkdirSync(nodePath.dirname(file), { recursive: true });
      fs.writeFileSync(file, /^#\s/.test(text) ? `${text}\n` : `${title}\n\n${text}\n`);
      parts?.setupChanged?.();
      return said(`${tell(who.sessionId, { kind: 'rules', scope: input.scope, note: input.note.trim() })} Every agent is given them from its next start.`);
    },
  };
}
