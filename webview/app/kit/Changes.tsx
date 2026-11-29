import { memo, useCallback, useRef, useState } from 'react';
import type { ChangedFile } from '../../../src/shared/contracts/git';
import { Button } from './Button';
import { Chevron } from './Panel';

/** Where a note is: its file, and its line before and after. */
export const noteKey = (path: string, line: ChangedFile['hunks'][number]['lines'][number]) => `${path}\u0000${line.kind}${line.old ?? ''}/${line.new ?? ''}`;

const lineNo = (line: ChangedFile['hunks'][number]['lines'][number]) => (line.kind === '-' ? line.old : line.new) ?? 0;

/** The owner's notes, as one message: each with its file, its line and what the line says, then the note. */
export function notesText(files: ChangedFile[], notes: Record<string, string>): string {
  const out: string[] = [];
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const note = notes[noteKey(file.path, line)]?.trim();
        if (note) {
          out.push(`- ${file.path}, line ${lineNo(line)} (${line.kind === '+' ? 'added' : line.kind === '-' ? 'removed' : 'unchanged'}): \`${line.text.trim()}\`\n  ${note.replace(/\n/g, '\n  ')}`);
        }
      }
    }
  }
  return out.join('\n');
}

/**
 * A change, file by file (docs/plans/relay-app.md, A.7), from git's own diff: each file headed by its name, its
 * lines added and removed, and who changed it and why; opened, its lines numbered, added in green and removed in
 * red, with a few around them. Click a line to write a note to the agent that made it; the notes wait in a tray
 * at the foot and go together. Every file starts closed, and opens with a click.
 */
export function Changes({ files, notes, onNotes, send, onOpen, onHistory, empty, head = true }: { files: ChangedFile[]; /** The notes written so far, by line (noteKey). */ notes: Record<string, string>; onNotes(notes: Record<string, string>): void; /** Where the notes go, and its button's words ("Send to the Coder"). Left out: no notes can be written. */ send?: { label: string; to: string; run(text: string): void }; /** A file's name: opens it in Relay's viewer. */ onOpen?(path: string): void; /** Opens a file's history: which slices and agents changed it, when and why. */ onHistory?(path: string): void; empty?: string; /** Its head (how many files and lines): left out where the line above already says it (a slice's Activity). */ head?: boolean }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // (the line a note is being written on; its words are the note box's own, so typing draws that box and nothing else)
  const [writing, setWriting] = useState<string | null>(null);
  // What each file's lines do, the same functions for as long as the change is shown: they read the latest of
  // everything here, so a file whose lines did not change is not drawn again (FileDiff)
  const now = useRef({ notes, onNotes, onOpen, onHistory });
  now.current = { notes, onNotes, onOpen, onHistory };
  const toggle = useCallback((path: string) => setOpen((was) => ({ ...was, [path]: !(was[path] ?? false) })), []);
  const keep = useCallback((key: string, text: string) => {
    const next = { ...now.current.notes };
    if (text.trim()) {
      next[key] = text;
    } else {
      delete next[key];
    }
    now.current.onNotes(next);
    setWriting(null);
  }, []);
  const openFile = useCallback((path: string) => now.current.onOpen?.(path), []);
  const history = useCallback((path: string) => now.current.onHistory?.(path), []);
  if (!files.length) {
    return <p className="k-empty">{empty ?? 'Nothing changed.'}</p>;
  }
  const added = files.reduce((sum, file) => sum + file.added, 0);
  const removed = files.reduce((sum, file) => sum + file.removed, 0);
  const count = Object.values(notes).filter((note) => note.trim()).length;
  return (
    <div className="k-changes">
      {head ? (
        <div className="k-changes-head">
          <span className="k-label-text">
            {files.length} file{files.length === 1 ? '' : 's'}
          </span>
          <span className="k-delta">
            <span className="k-delta-add">+{added}</span>
            <span className="k-delta-del">−{removed}</span>
          </span>
          {send ? <span className="k-changes-hint">Click a line to write a note to the agent that made it.</span> : null}
        </div>
      ) : null}
      {files.map((file) => (
        <FileDiff
          key={file.path}
          file={file}
          shown={open[file.path] ?? false}
          notes={notes}
          // (only the file being written on is told so: the others are as they were)
          writing={writing !== null && writing.startsWith(`${file.path}\u0000`) ? writing : null}
          sendTo={send?.to}
          onToggle={toggle}
          onWrite={setWriting}
          onKeep={keep}
          onOpen={onOpen ? openFile : undefined}
          onHistory={onHistory ? history : undefined}
        />
      ))}
      {count && send ? (
        <div className="k-tray">
          <span>
            {count} note{count === 1 ? '' : 's'} for {send.to}
          </span>
          <div className="k-line">
            <Button variant="quiet" onClick={() => onNotes({})}>
              Discard
            </Button>
            <Button variant="primary" onClick={() => send.run(notesText(files, notes))}>
              {send.label}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** One file of a change: its head, and, opened, its lines. Drawn again only when something of its own changed. */
const FileDiff = memo(function FileDiff({ file, shown, notes, writing, sendTo, onToggle, onWrite, onKeep, onOpen, onHistory }: { file: ChangedFile; shown: boolean; notes: Record<string, string>; /** The line of this file a note is being written on (its noteKey), if any. */ writing: string | null; /** Who notes go to; left out, no notes can be written. */ sendTo: string | undefined; onToggle(path: string): void; onWrite(key: string | null): void; onKeep(key: string, text: string): void; onOpen?(path: string): void; onHistory?(path: string): void }) {
  return (
    <section className="k-diff" aria-label={file.path}>
      <div className="k-diff-head">
        <button type="button" className="k-diff-toggle" aria-expanded={shown} onClick={() => onToggle(file.path)}>
          <Chevron open={shown} />
          <span className="k-diff-path">
            {file.from ? `${file.from} → ` : ''}
            {file.path}
          </span>
          {file.status === 'added' ? <span className="k-diff-tag">new</span> : file.status === 'removed' ? <span className="k-diff-tag">deleted</span> : null}
          {file.binary ? (
            <span className="k-delta k-delta-none">binary</span>
          ) : (
            <span className="k-delta">
              <span className="k-delta-add">+{file.added}</span>
              <span className="k-delta-del">−{file.removed}</span>
            </span>
          )}
          {/* (who and why; who left out (empty) where the line above says it; a file not explained says so) */}
          <span className="k-diff-who">
            {file.who === null ? (
              'Not committed yet: still being worked on'
            ) : (
              <>
                {file.who ? `${file.who} · ` : ''}
                {file.why ?? <span className="rl-muted">no reason given</span>}
              </>
            )}
          </span>
        </button>
        {onOpen && file.status !== 'removed' ? (
          <Button variant="quiet" title="Opens the file as it is now in Relay's viewer" onClick={() => onOpen(file.path)}>
            Open
          </Button>
        ) : null}
        {onHistory ? (
          <Button variant="quiet" title="Which slices and agents changed it, when and why" onClick={() => onHistory(file.path)}>
            History
          </Button>
        ) : null}
      </div>
      {shown ? (
        file.binary ? (
          <p className="k-diff-says">A binary file: it is not shown line by line.</p>
        ) : file.big ? (
          <p className="k-diff-says">Too long to show line by line ({file.added + file.removed} lines changed).</p>
        ) : !file.hunks.length ? (
          <p className="k-diff-says">{file.from ? 'Moved, with nothing in it changed.' : 'Only how it is stored changed (its mode), not what is in it.'}</p>
        ) : (
          <div className="k-diff-code" role="list">
            {file.hunks.map((hunk, at) => (
              <div key={at} role="presentation">
                {at > 0 || hunk.header ? <div className="k-code-gap">{hunk.header || '⋯'}</div> : null}
                {hunk.lines.map((line) => {
                  const key = noteKey(file.path, line);
                  const note = notes[key];
                  const editing = writing === key;
                  return (
                    <div key={key} role="listitem">
                      <div
                        className={`k-cl${line.kind === '+' ? ' k-cl-add' : line.kind === '-' ? ' k-cl-del' : ''}${sendTo !== undefined ? ' k-cl-pick' : ''}`}
                        title={sendTo !== undefined ? 'Write a note on this line' : undefined}
                        onClick={sendTo !== undefined ? () => onWrite(key) : undefined}
                      >
                        <span className="k-cl-no">{lineNo(line) || ''}</span>
                        <span className="k-cl-sign">{line.kind === ' ' ? '' : line.kind === '-' ? '−' : '+'}</span>
                        <span className="k-cl-text">{line.text || ' '}</span>
                      </div>
                      {editing && sendTo !== undefined ? (
                        <NoteBox to={file.who ?? sendTo} line={lineNo(line)} note={note} onKeep={(text) => onKeep(key, text)} onCancel={() => onWrite(null)} />
                      ) : note ? (
                        <button type="button" className="k-note k-note-kept" title="Change this note" onClick={() => onWrite(key)}>
                          {note}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )
      ) : null}
    </section>
  );
});

/** A note being written on a line. What is typed is its own: each letter draws this box, not the change around it. */
function NoteBox({ to, line, note, onKeep, onCancel }: { to: string; line: number; /** The note already kept on this line, if any. */ note: string | undefined; onKeep(text: string): void; onCancel(): void }) {
  const [text, setText] = useState(note ?? '');
  return (
    <div className="k-note">
      <b>
        Note to {to} on line {line}
      </b>
      <textarea className="k-input" autoFocus rows={3} value={text} placeholder="What should change here?" onChange={(event) => setText(event.target.value)} />
      <div className="k-line">
        <Button variant="primary" disabled={!text.trim() && !note} onClick={() => onKeep(text)}>
          {note && !text.trim() ? 'Remove note' : 'Keep note'}
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
