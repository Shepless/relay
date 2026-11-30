import type { Item, Session } from '../../shared/contracts/journal';
import { NOTE_KIND, noteOf, type Note, type NoteAction } from '../../shared/notes';
import type { JournalStore } from '../store/JournalStore';
import { ok, refuse, type Outcome, type StoreCore } from '../store/StoreCore';
import type { OpenInput } from './SessionManager';

export interface ProjectChatsDeps {
  core: StoreCore;
  journal: JournalStore;
  /** Writes a chat's row with its agent not started: it starts when the owner first writes to it. */
  openClosed(input: OpenInput): Session;
  /** The team: the agent in charge is the one chats start with (`isDefault`), else its first. */
  agents(): { name: string; runnerKind: string; isDefault?: boolean }[];
}

/**
 * The project's own chat: the one permanent conversation with the agent in charge, for each project. The one rule:
 *
 * - Which chat it is is a row in `project_chats`, and nothing else says so. A chat is the project's chat when, and
 *   only when, it is named there.
 * - It is made the first time it is needed (the Project page is shown, or Relay has a note to leave), with its
 *   agent not started: the owner's first message starts it.
 * - It is kept for good: never renamed, marked done or deleted (`Runtime` refuses each), and never in a list of
 *   chats. Should its row ever be gone from the store, a new one is made in its place.
 *
 * Relay's own notes to the owner are items of this chat (see `post`): a suggestion with its buttons, written once.
 */
export class ProjectChats {
  constructor(private readonly deps: ProjectChatsDeps) {}

  /** The project's chat, when it has been made. */
  of(project: string): Session | undefined {
    const row = this.deps.core.get<{ id: string }>('SELECT session_id AS id FROM project_chats WHERE project = ?', project);
    return row ? this.deps.journal.getSession(row.id) : undefined;
  }

  /** Whether a chat is some project's own. */
  is(sessionId: string): boolean {
    return !!this.deps.core.get('SELECT 1 FROM project_chats WHERE session_id = ?', sessionId);
  }

  /** Every project's own chat in this store. */
  all(): string[] {
    return this.deps.core.all<{ id: string }>('SELECT session_id AS id FROM project_chats ORDER BY created_at').map((row) => row.id);
  }

  /** The project's chat, made now when there is none yet. `agentName`: the agent in charge as the host knows it. */
  ensure(project: string, agentName?: string): Outcome<Session> {
    const have = this.of(project);
    if (have) {
      return ok(have);
    }
    const team = this.deps.agents();
    const agent = agentName ? { name: agentName, runnerKind: team.find((candidate) => candidate.name === agentName)?.runnerKind ?? 'generic' } : (team.find((candidate) => candidate.isDefault) ?? team[0]);
    if (!agent) {
      return refuse('conflict', 'There is no agent to talk to. Add one under Agents.');
    }
    return this.deps.core.transaction(() => {
      const session = this.deps.openClosed({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: project });
      this.deps.core.run('INSERT INTO project_chats (project, session_id, created_at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET session_id = excluded.session_id, created_at = excluded.created_at', project, session.id, this.deps.core.clock.now());
      // (said as a change to the chat itself, which the lists of chats and the Project page are made from)
      this.deps.core.emit({ table: 'sessions', op: 'update', id: session.id, sessionId: session.id });
      this.deps.core.log.info('project_chat.made', { sessionId: session.id });
      return ok(session);
    });
  }

  // Relay's notes

  /** Every note Relay has left in the project's chat, oldest first. */
  notes(project: string): Note[] {
    const chat = this.of(project);
    return chat ? this.noteItems(chat.id).map(noteOf).filter((note): note is Note => !!note) : [];
  }

  private noteItems(sessionId: string): Item[] {
    return this.deps.journal.listItems(sessionId).filter((item) => item.kind === 'notice' && item.payload.noticeKind === NOTE_KIND);
  }

  /**
   * Leaves a note in the project's chat: what Relay suggests, and the buttons that do it. Once per suggestion: one
   * that was ever left under this id (waiting, acted on, put off or closed) is not left again. It starts no reply
   * and is not a message to the agent. True when it was written now.
   */
  post(project: string, note: { id: string; text: string; actions: NoteAction[] } & Pick<Note, 'head' | 'lines' | 'hint'>, agentName?: string): boolean {
    const chat = this.ensure(project, agentName);
    if (!chat.ok || this.deps.journal.getItem(chat.value.id, itemIdOf(note.id))) {
      return false;
    }
    const { id, ...said } = note;
    return this.deps.journal.upsertItem({ sessionId: chat.value.id, itemId: itemIdOf(id), kind: 'notice', payload: { noticeKind: NOTE_KIND, noteId: id, ...said, state: 'open' } }).ok;
  }

  /** The lines of a note of what Relay did, brought up to date as what is still under way moves on (its knowledge being built). */
  revise(project: string, id: string, lines: NonNullable<Note['lines']>): boolean {
    const chat = this.of(project);
    const item = chat ? this.deps.journal.getItem(chat.id, itemIdOf(id)) : undefined;
    if (!chat || !item || JSON.stringify(item.payload.lines) === JSON.stringify(lines)) {
      return false;
    }
    return this.deps.journal.upsertItem({ sessionId: chat.id, itemId: item.itemId, kind: 'notice', mode: 'merge', payload: { lines } }).ok;
  }

  /**
   * A waiting note comes to rest: the owner chose one of its buttons (`done`, with what Relay then did), put it off
   * (`not_now`), or what it was about went away by itself (`gone`, with how things stand now). One that is at rest
   * stays as it is.
   */
  settle(project: string, id: string, how: { state: 'done' | 'not_now' | 'gone'; chose?: string; did?: string }): boolean {
    const chat = this.of(project);
    const item = chat ? this.deps.journal.getItem(chat.id, itemIdOf(id)) : undefined;
    if (!chat || !item || item.payload.state !== 'open') {
      return false;
    }
    return this.deps.journal.upsertItem({ sessionId: chat.id, itemId: item.itemId, kind: 'notice', mode: 'merge', payload: { state: how.state, ...(how.chose ? { chose: how.chose } : {}), ...(how.did ? { did: how.did } : {}) } }).ok;
  }

  /**
   * What the chat's agent has not been told yet of Relay's notes, for the start of its next prompt: each note it has
   * not heard of as it stands now. Said once per standing; never a message of its own, and no reply is asked for.
   */
  untold(sessionId: string): string | undefined {
    if (!this.is(sessionId)) {
      return undefined;
    }
    const news = this.noteItems(sessionId).filter((item) => item.payload.told !== item.payload.state);
    if (!news.length) {
      return undefined;
    }
    for (const item of news) {
      this.deps.journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'notice', mode: 'merge', payload: { told: item.payload.state } });
    }
    return `[From Relay] ${NOTES_LEAD}\n${news.map((item) => noteLine(noteOf(item) as Note)).join('\n')}`;
  }

  /** Every note of the chat as its agent is told them when it starts: so it can say what Relay suggested. */
  told(sessionId: string): string | undefined {
    if (!this.is(sessionId)) {
      return undefined;
    }
    const items = this.noteItems(sessionId);
    for (const item of items.filter((candidate) => candidate.payload.told !== candidate.payload.state)) {
      this.deps.journal.upsertItem({ sessionId, itemId: item.itemId, kind: 'notice', mode: 'merge', payload: { told: item.payload.state } });
    }
    return items.length ? `<relay-notes>\n${NOTES_LEAD}\n${items.map((item) => noteLine(noteOf(item) as Note)).join('\n')}\n</relay-notes>` : undefined;
  }
}

const NOTES_LEAD = 'Relay itself (not you) leaves the user notes in this conversation: suggestions about setting the project up, each with buttons they press. You are not asked to do anything about them; they are here so you can answer if the user asks what Relay suggested.';

const itemIdOf = (id: string) => `note:${id}`;

/** One note in a line, as an agent is told it. */
function noteLine(note: Note): string {
  const stands =
    note.state === 'open'
      ? `waiting for the user (buttons: ${[...note.actions.map((action) => action.label), 'Not now'].join(', ')})`
      : note.state === 'done'
        ? `the user chose "${note.chose ?? ''}"${note.did ? `; ${note.did}` : ''}`
        : note.state === 'not_now'
          ? 'the user chose "Not now"'
          : `closed by Relay: no longer needed${note.did ? ` (${note.did})` : ''}`;
  return `- ${[note.text, ...(note.lines ?? []).map((line) => line.text)].filter(Boolean).join(' ')} [${stands}]`;
}
