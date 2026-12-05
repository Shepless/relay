import * as path from 'node:path';
import type { TopicEdit, TopicLink } from '../shared/contracts/knowledge';
import { areaOwners, projectAreas } from '../team/AgentKnowledge';
import { createArea, setEveryone } from '../team/Knowledge';
import { getAgentConfigs } from '../config/AgentConfig';
import { addTopicFile, saveTopicSettings, topicFileRows, topicSettings } from '../team/TopicEdit';
import { resolveTopicLinks } from '../team/TopicLinks';
import { recordsRoot } from '../runtime/records';
import type { HostEnv } from './hostEnv';

/** A piece of knowledge upkeep waiting its turn. */
export type Waiting = { topic: string; kind: 'quick' | 'deep'; why: string };

/** What the Knowledge tab's file acts reach of `knowledgeHost`. */
export interface KnowledgeFileParts {
  readonly env: HostEnv;
  changed(): void;
  upkeepOf(name: string): TopicEdit['upkeep'];
  start(entry: Waiting): Promise<string | undefined>;
  readonly active: Map<string, unknown>;
  /** Takes a topic out of the upkeep queue and saves the queue. */
  dropQueued(name: string): void;
}

/** The Knowledge tab's acts on one topic and its files: read, save and open its files, refresh, everyone, open. */
export function knowledgeFiles(parts: KnowledgeFileParts) {
  return {
    /** A topic's settings and files, for its page. */
    read(name: string): { problem: string | null; topic?: TopicEdit } {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return { problem: 'That topic is no longer there.' };
      }
      return {
        problem: null,
        topic: {
          name: area.name,
          scope: area.scope,
          settings: topicSettings(area),
          files: topicFileRows(area).map(({ rel, heading, label, tokens, path: file }) => ({ rel, heading, label, tokens, path: file })),
          owners: areaOwners().get(area.name) ?? [],
          agents: Object.values(getAgentConfigs()).flatMap((config) => (config.definition && !config.definition.variantOf ? [config.definition.name] : [])),
          upkeep: parts.upkeepOf(name),
        },
      };
    },
    save(name: string, settings: TopicEdit['settings']): { problem: string | null } {
      const area = projectAreas().find((candidate) => candidate.name === name);
      const problem = area ? saveTopicSettings(area, settings) : 'That topic is no longer there.';
      parts.changed();
      return { problem: problem ?? null };
    },
    /** Where the links in one of a topic's files go (`resolveTopicLinks`, the one rule). */
    links(name: string, rel: string, hrefs: string[]): TopicLink[] {
      const area = projectAreas().find((candidate) => candidate.name === name);
      return area ? resolveTopicLinks(area, rel, hrefs) : [];
    },
    async openFile(name: string, rel: string): Promise<void> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      const file = area && topicFileRows(area).find((row) => row.rel === rel);
      if (file) {
        await parts.env.openToRead(file.path, { keep: true });
      }
    },
    async addFile(name: string): Promise<string | null> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return 'That topic is no longer there.';
      }
      const about = await parts.env.ask({ title: `New file in ${area.title}`, prompt: 'What is this file about? It becomes the file\'s name and heading.', placeHolder: 'For example: Known issues, or How refunds work' });
      if (!about?.trim()) {
        return null;
      }
      const made = addTopicFile(area, about);
      if (typeof made === 'string') {
        // (said on the topic's page, where it was asked for)
        return made;
      }
      parts.changed();
      // (just made, to be written: its source)
      await parts.env.openToEdit(made.path);
      return null;
    },
    async remove(name: string, /** Asked already, on a card of Lead's the owner clicked: not asked again. */ asked = false): Promise<boolean> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return false;
      }
      const owners = areaOwners().get(name) ?? [];
      const sure = asked || await parts.env.confirm({ message: `Delete the knowledge topic "${area.title}"?`, action: 'Delete', detail: `Its ${area.files.length} file${area.files.length === 1 ? '' : 's'} go to your computer's bin, so you can get them back.${owners.length ? ` ${owners.join(', ')} ${owners.length === 1 ? 'has' : 'have'} it as ${owners.length === 1 ? 'its' : 'their'} own and will simply no longer be given it.` : ''}` });
      if (!sure) {
        return false;
      }
      await parts.env.trash(area.dir);
      parts.dropQueued(name);
      parts.changed();
      return true;
    },
    /** A quick check or deep research of a topic, started by the user: now, whatever the limits on doing so automatically. */
    async refresh(name: string, kind: 'quick' | 'deep'): Promise<{ problem: string | null }> {
      if (parts.active.has(name)) {
        return { problem: 'It is already being worked on.' };
      }
      return { problem: (await parts.start({ topic: name, kind, why: 'you asked for it' })) ?? null };
    },
    settings: () => parts.env.openSettings('knowledge'),
    /** A new topic in this project: asks for its name and what it is about, makes its folder, and opens it. */
    async create(): Promise<string | null> {
      const root = parts.env.root();
      if (!root) {
        parts.env.notify('Open a project folder first: a knowledge topic is kept in the project.');
        return null;
      }
      const title = await parts.env.ask({ title: 'New knowledge topic', prompt: 'What is it called?', placeHolder: 'For example: Payments, or How we deploy' });
      if (!title?.trim()) {
        return null;
      }
      const description = await parts.env.ask({ title: 'New knowledge topic', prompt: 'One line on what it covers, so agents know when it applies', placeHolder: 'For example: how card payments are taken and refunded' });
      if (description === undefined) {
        return null;
      }
      const area = createArea(path.join(recordsRoot(root), 'knowledge'), title.trim(), description.trim(), 'project', root);
      parts.changed();
      // (it is opened where it was asked for, inside Relay: see the Knowledge screen)
      return area.name;
    },
    everyone(name: string, on: boolean): void {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        setEveryone(area.dir, on);
        parts.changed();
      }
    },
    async open(name: string): Promise<void> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        await parts.env.openToRead(path.join(area.dir, 'README.md'));
      }
    },
  };
}
