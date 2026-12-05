import { createHash } from 'node:crypto';
import type { UploadedFileRef } from '../../shared/contracts/items';
import type { Session, Turn } from '../../shared/contracts/journal';
import type { PromptPart } from '../runners/RunnerAdapter';
import type { Live, SessionHost } from './sessionTypes';

/** How much of the project's state an agent started fresh is given at most; the rest it reads with its tools. */
const STATE_CHARS = 8000;

function formatUploadBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** What one message is, as the AI tool is sent it: its text (with who it is from), pictures and attached files. */
export function partsOf(payload: Record<string, unknown>): PromptPart[] {
  const parts: PromptPart[] = [];
  const from = typeof payload.from === 'string' ? `[Message from ${payload.from}]\n` : '';
  parts.push({ type: 'text', text: `${from}${String(payload.text ?? '')}` });
  for (const image of Array.isArray(payload.images) ? (payload.images as { mimeType: string; data: string }[]) : []) {
    parts.push({ type: 'image', mimeType: image.mimeType, data: image.data });
  }
  const files = Array.isArray(payload.files) ? (payload.files as UploadedFileRef[]) : [];
  // Staged uploads (uploadId present): emit metadata block ONLY — NEVER `{ type: 'file' }` / ACP resource_link,
  // so runners never attempt to auto-inline large binaries (APKs) or private secret files into LLM context.
  const staged = files.filter((file) => Boolean(file.uploadId));
  const local = files.filter((file) => !file.uploadId);
  if (staged.length) {
    const lines = staged.map((file) => {
      const details = [formatUploadBytes(file.size), file.sha256 ? `sha256 \`${file.sha256}\`` : ''].filter(Boolean).join(', ');
      return `- \`${file.name}\`${details ? ` (${details})` : ''} — \`${file.path}\``;
    });
    parts.push({ type: 'text', text: `Uploaded file${staged.length === 1 ? '' : 's'} (staged outside git, mode 0600):\n${lines.join('\n')}` });
  }
  if (local.length) {
    parts.push({ type: 'text', text: `Attached file${local.length === 1 ? '' : 's'} (read ${local.length === 1 ? 'it' : 'them'} from disk):\n${local.map((file) => `- ${file.path}`).join('\n')}` });
    for (const file of local) {
      parts.push({ type: 'file', path: file.path, name: file.name });
    }
  }
  return parts;
}

export function promptFor(host: SessionHost, sessionId: string, turn: Turn, live: Live): { parts: PromptPart[]; sentChars: number; preambleChars: number } {
  const parts: PromptPart[] = [];
  const session = host.deps.journal.getSession(sessionId) as Session;
  const preamble = live.preambleDue ? host.deps.preambleFor?.(session) : undefined;
  const changed = instructionsChanged(host, session, preamble !== undefined || live.preambleDue);
  for (const item of host.deps.journal.listTurnItems(turn.id)) {
    // (a steer the AI tool did not take is kept, unseen, and never sent)
    if (item.kind !== 'user_message' || item.hidden) {
      continue;
    }
    // (its pictures read back from their files: the AI tool is sent the message whole)
    parts.push(...partsOf(host.deps.journal.full(item).payload));
  }
  // (what Relay has to say beside the message: only ahead of the owner's own words, and not with the preamble, which says it all)
  const aside = !preamble && turn.source === 'user' ? host.deps.asideFor?.(session) : undefined;
  if (aside) {
    parts.unshift({ type: 'text', text: aside });
  }
  // A fresh start of this chat's agent: the hand-over note the one before it left, and the project as it stands,
  // right after what every agent is told first. (Said again whenever the agent starts with no memory of the chat.)
  const brief = preamble !== undefined || live.preambleDue ? briefFor(host, session) : undefined;
  if (brief) {
    parts.unshift({ type: 'text', text: brief });
  }
  if (preamble) {
    const copy = live.lookFolder ? `\n\nYou work in your own copy of the project (${live.lookFolder}), whose project files are set to what is merged before each reply. Put files you make in $TMPDIR; it is removed with your copy when this chat is closed. A file your report cites that must be kept goes in the project's records with your save tool.` : '';
    parts.unshift({ type: 'text', text: preamble + copy });
  } else if (changed) {
    parts.unshift({ type: 'text', text: `<instructions-changed>\nYour instructions changed: these replace the ones you were given when this conversation started.\n\n${changed}\n</instructions-changed>` });
  }
  // (said once, at the start of the next prompt: no reply of its own is asked for)
  if (live.wroteOutside) {
    const { project, files } = live.wroteOutside;
    parts.unshift({ type: 'text', text: `[From Relay] In your last reply you wrote ${files.join(', ')} in the project folder (${project}). You work in your own copy of the project, ${session.cwd}: write only there, and give tools paths inside it. Relay moved what you wrote into your copy, and put the project folder back as it was.` });
    live.wroteOutside = undefined;
  }
  const sentChars = parts.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0);
  return { parts, sentChars, preambleChars: (preamble?.length ?? 0) + (brief?.length ?? 0) };
}

/**
 * Keeps on the chat a hash of the instructions its agent was given. A chat sent the whole preamble (`fresh`) just
 * records it; a resumed one whose instructions differ from what it was given is sent the new ones, once.
 * (A chat from before the hash was kept records it and is sent nothing.)
 */
export function instructionsChanged(host: SessionHost, session: Session, fresh: boolean): string | undefined {
  if (!host.deps.instructionsFor || host.deps.journal.isInternal(session.id)) {
    return undefined;
  }
  const now = host.deps.instructionsFor(session) ?? '';
  const hash = createHash('sha256').update(now).digest('hex').slice(0, 16);
  const given = session.runner?.instructionsHash;
  if (given === hash) {
    return undefined;
  }
  host.deps.journal.setRunnerInfo(session.id, { runner: { ...(host.deps.journal.getSession(session.id)?.runner ?? {}), instructionsHash: hash } });
  return !fresh && typeof given === 'string' && now.trim() ? now : undefined;
}

/** What an agent started fresh in a chat is told of what came before: the hand-over note, and the project's state. */
export function briefFor(host: SessionHost, session: Session): string | undefined {
  const handover = session.runner?.handover as { note?: unknown } | undefined;
  if (!handover || typeof handover.note !== 'string' || !handover.note.trim()) {
    return undefined;
  }
  const state = host.deps.stateFor?.(session)?.trim();
  return [
    '<fresh-start>',
    `You are carrying on a conversation with the user that is already under way, from a fresh start: the agent before you in this chat (the same role as you) ${(handover as { from?: unknown }).from === 'records' ? 'could not carry on, and Relay wrote you the hand-over note below from its records of the chat' : 'was running out of room, and wrote you the hand-over note below'}. Everything said earlier is still in the chat for the user to read. You can read it back with the chat_history tool: by words, or the last messages before the fresh start. When the user refers to something said earlier, look it up; never ask them to repeat themselves.`,
    'Knowledge packs you were given before went with the old conversation: read one again with knowledge_get and again: true when you need it.',
    '',
    '<hand-over-note>',
    handover.note.trim(),
    '</hand-over-note>',
    ...(state ? ['', '<project-state>', 'The project as it stands now, from Relay\'s records (newer than the note where they differ):', state.length > STATE_CHARS ? `${state.slice(0, STATE_CHARS)}\n… (cut: read the rest with roadmap_status)` : state, '</project-state>'] : []),
    '</fresh-start>',
  ].join('\n');
}
