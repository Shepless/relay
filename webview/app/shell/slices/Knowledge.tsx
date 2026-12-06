import { useState } from 'react';
import type { SliceKnowledge } from '../../../../src/shared/contracts/slices';
import type { SliceChanges } from '../../../../src/shared/contracts/git';
import type { Bridge, HostResult } from '../../bridge';
import { useView } from '../../views';
import { Changes, Empty, Hint, Row, Spinner } from '../../kit';
import { Panel } from '../../kit/Panel';
import { agoOf, type SliceEntry } from '../model';
import type { SliceActions } from '../Slices';

/** What an agent was doing for the slice when it was given knowledge, in a few words. */
const ROLE_SAYS: Record<SliceKnowledge['role'], string> = { lead: 'in charge of the build', build: 'built it', check: 'checked it', review: 'reviewed it', other: 'helped' };
/** A size in tokens, counted roughly (four characters to a token), as the Knowledge screen counts. */
const tokensOf = (characters: number) => {
  const tokens = Math.round(characters / 4);
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tokens` : `${tokens} tokens`;
};

/** One agent's share of the knowledge given during a slice's work: the topics it was given, in the order they were. */
export function knowledgeByAgent(given: SliceKnowledge[]): { key: string; agent: string; role: SliceKnowledge['role']; task: string | null; current: boolean; rows: SliceKnowledge[] }[] {
  const groups = new Map<string, { key: string; agent: string; role: SliceKnowledge['role']; task: string | null; current: boolean; rows: SliceKnowledge[] }>();
  for (const row of given) {
    const key = `${row.runId}:${row.sessionId}`;
    const group = groups.get(key) ?? { key, agent: row.agent, role: row.role, task: row.task, current: row.current, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Knowledge: which topics each agent that worked on the slice was given, whether in full or only the contents
 * page, when, and how large. From the engine's record of what was sent, over every build of the slice.
 */
export function KnowledgeTab({ bridge, entry, act, now }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number }) {
  const specPath = entry.slice.specPath;
  const given = useView<HostResult<'host.plan.knowledge'>>(bridge, `given:${specPath}`);
  if (!given) {
    return <Spinner label="Reading what its agents were given" />;
  }
  if (!given.length) {
    return <Empty>{entry.slice.record ? 'No knowledge was given to the agents that worked on this slice.' : 'Nothing yet. Knowledge is given to agents when the slice is built, and what each was given shows here.'}</Empty>;
  }
  const groups = knowledgeByAgent(given);
  const topics = new Set(given.map((row) => row.topic)).size;
  return (
    <div className="k-stack">
      <Hint>
        {topics} topic{topics === 1 ? '' : 's'} given to {groups.length} agent{groups.length === 1 ? '' : 's'}, about {tokensOf(given.reduce((sum, row) => sum + row.characters, 0))} in all.
      </Hint>
      {groups.map((group) => (
        <Panel key={group.key} title={`${group.agent || 'An agent'}, ${ROLE_SAYS[group.role]}${group.current ? '' : ' (an earlier build)'}`} open>
          {group.rows.map((row) => (
            <Row
              key={`${row.topic}:${row.hash}:${row.full}`}
              title={row.title ?? row.topic}
              when={agoOf(row.at, now)}
              sub={`${row.full ? 'In full' : 'Its contents page only'} · ${tokensOf(row.characters)}${row.notResent ? ` · asked for again ${row.notResent === 1 ? 'once' : `${row.notResent} times`}, unchanged, so not sent again` : ''}${row.known === false ? ' · no longer in the project\'s knowledge' : ''}`}
              onClick={row.known !== false && act.openTopic ? () => act.openTopic?.(row.topic) : undefined}
            />
          ))}
        </Panel>
      ))}
    </div>
  );
}

/**
 * The owner's notes on a slice's change, kept while the window is open, so a tab switch or a new view loses none. Kept
 * by the slice's build (`notesKey`): a slice built again is different code, and notes on the old lines do not carry over.
 */
const drafts = new Map<string, Record<string, string>>();

/** Which build of a slice its line notes are on: its plan's path and the job that built it. */
export const notesKey = (slice: { specPath: string; runId: string | null }): string => `${slice.specPath}#${slice.runId ?? ''}`;

/**
 * Changes: what the slice changed, line by line, from git (Relay's own diff viewer, docs/plans/relay-app.md, A.7):
 * in its copy as it is now while it is built, as merged once it is in. Notes on lines go where the engine says.
 */
export function ChangesTab({ bridge, entry, act }: { bridge: Bridge; entry: SliceEntry; act: SliceActions }) {
  const { specPath } = entry.slice;
  const changes = useView<SliceChanges | null>(bridge, `changes:${specPath}`);
  const build = notesKey(entry.slice);
  const [notes, setNotes] = useState<Record<string, string>>(() => drafts.get(build) ?? {});
  const [notesOf, setNotesOf] = useState(build);
  if (notesOf !== build) {
    // (built again while shown: the notes on the old build's lines go)
    setNotesOf(build);
    setNotes(drafts.get(build) ?? {});
  }
  const keep = (next: Record<string, string>) => {
    for (const key of drafts.keys()) {
      if (key.startsWith(`${specPath}#`) && key !== build) {
        drafts.delete(key);
      }
    }
    drafts.set(build, next);
    setNotes(next);
  };
  if (changes === undefined) {
    return <p className="k-empty">Reading its changes…</p>;
  }
  if (!changes) {
    return <p className="k-empty">{entry.phase === 'plan' ? 'Nothing is built yet: its changes show here once it is.' : 'Its changes are not to be found: its copy is gone and it was not merged.'}</p>;
  }
  const go = changes.notes;
  return (
    <>
      <p className="rl-muted">
        {changes.from === 'merge' ? (
          <>
            As merged into your project: <code>{changes.base}</code> → <code>{changes.tip}</code>.
          </>
        ) : (
          <>
            In its own copy, as it is now, against where it started (<code>{changes.base}</code>).
          </>
        )}
      </p>
      <Changes
        files={changes.files}
        notes={notes}
        onNotes={keep}
        empty={changes.from === 'copy' ? 'Nothing changed yet: its builder is still reading.' : 'Its merge changed no files.'}
        onOpen={changes.from === 'copy' ? undefined : (file) => act.openFile(file)}
        onHistory={(file) => act.openFile(file, 'history')}
        send={go && act.notes ? { label: go.label, to: go.to, run: (text) => void act.notes?.(specPath, text).then((sent) => sent && keep({})) } : undefined}
      />
    </>
  );
}
