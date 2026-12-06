import { useState } from 'react';
import type { ChangedFile } from '../../../src/shared/contracts/git';
import { Button, Changes, Code, Delta, FileRow, Label, Line, Panel, noteKey } from './index';
import { Case, Piece, noop, type GalleryMilestone, type GallerySlice } from './GalleryParts';

const SAMPLE_CHANGES: ChangedFile[] = [
  {
    path: 'alerts/discord.py',
    from: null,
    status: 'changed',
    added: 3,
    removed: 1,
    binary: false,
    big: false,
    who: 'Coder',
    why: 'Long alerts are split on sentences, not mid-word',
    hunks: [
      {
        header: 'def send(message):',
        lines: [
          { kind: ' ', old: 40, new: 40, text: '    chunks = []' },
          { kind: '-', old: 41, new: null, text: '    for i in range(0, len(message), 2000):' },
          { kind: '+', old: null, new: 41, text: '    for part in split_sentences(message, limit=2000):' },
          { kind: '+', old: null, new: 42, text: '        chunks.append(part)' },
          { kind: '+', old: null, new: 43, text: '    return post_all(chunks)' },
        ],
      },
    ],
  },
  { path: 'tests/test_discord.py', from: null, status: 'added', added: 24, removed: 0, binary: false, big: false, who: 'Coder', why: 'Proves check 2 with a 5,000-character alert', hunks: [] },
  { path: 'docs/alerts.png', from: null, status: 'changed', added: 0, removed: 0, binary: true, big: false, who: null, why: null, hunks: [] },
];

function ChangesSample() {
  const [notes, setNotes] = useState<Record<string, string>>({ [noteKey('alerts/discord.py', SAMPLE_CHANGES[0].hunks[0].lines[2])]: 'Keep the 2,000 limit in one named constant.' });
  return <Changes files={SAMPLE_CHANGES} notes={notes} onNotes={setNotes} send={{ label: 'Send to its builder', to: 'its builder', run: noop }} onOpen={noop} />;
}

/** The gallery's Button, Git and Changes cases. */
export function GalleryGit({ all, pick, last }: { all: GallerySlice[]; pick(index: number): GallerySlice; last: GalleryMilestone }) {
  return (
    <>
      <Piece name="Button" what="One button, the height of a tab or a field. Primary for the one thing a page is for, plain for the rest, danger for what cannot be undone, quiet for what is minor. A button that goes somewhere is quiet with an arrow. There is no link that looks like text.">
        <Case says="The kinds">
          <Line>
            <Button variant="primary">Build</Button>
            <Button>Open its chat</Button>
            <Button variant="danger">Delete</Button>
            <Button variant="quiet">Show the log</Button>
            <Button to>Its receipt</Button>
            <Button disabled>Not now</Button>
          </Line>
        </Case>
        <Case says="With an icon; small, inside a row; large, for an answer">
          <Line>
            <Button icon="refresh">Read usage again</Button>
            <Button icon="add">Add an AI tool</Button>
            <Button size="sm">Build</Button>
            <Button size="sm" to>See why</Button>
            <Button variant="primary" size="lg">Send them as a file</Button>
            <Button size="lg">Split long alerts</Button>
          </Line>
        </Case>
      </Piece>

      <Piece name="Git" what="A commit and what it changed, from the same pieces: a label, the commit's name in code letters, and one row per file. A file's name comes first and its folder quietly under it, so a path never wraps. Lines added and removed are always green and red.">
        <Case says="A commit, beside the list" narrow>
          <Panel title="A commit" open hint="">
            <div className="k-file">
              <span className="codicon codicon-git-commit" aria-hidden="true" />
              <span className="k-file-name">Milestone: {last.title}</span>
              <Code>{pick(all.length - 1).commit ?? '48788d8'}</Code>
              <span className="k-file-dir">merged into {last.base_branch ?? 'your branch'} · 7m ago</span>
            </div>
          </Panel>
          <Label end={<Delta added={271} removed={540} />}>What it changed · 8 files</Label>
          <Panel title="Files" open>
            <FileRow path=".relay/agents/Coder.agent.md" added={1} removed={1} onClick={noop} />
            <FileRow path=".relay/agents/LTX-Trainer.agent.md" added={0} removed={44} onClick={noop} />
            <FileRow path=".relay/knowledge/backend/backend.md" added={47} removed={39} onClick={noop} />
            <FileRow path=".relay/knowledge/blender-scripts/conventions.md" from=".relay/agents/Blender-Expert.agent.md" added={7} removed={14} onClick={noop} />
            <FileRow path=".relay/knowledge/ltx-2-5/dataset-design.md" added={88} removed={0} onClick={noop} />
            <FileRow path=".relay/knowledge/ltx-2-5/03-run3-plan.md" added={0} removed={130} onClick={noop} />
          </Panel>
        </Case>
        <Case says="In a chat: what an agent changed in one reply, and what is left to keep or undo (deleted is struck through; a picture is binary)">
          <div className="k-files">
            <FileRow path="frontend/src/components/characters/characterSliderDna.config.ts" added={82} removed={4} status="modified" onClick={noop} />
            <FileRow path="frontend/src/components/characters/old.config.ts" added={0} removed={40} status="deleted" onClick={noop} />
            <FileRow path="frontend/public/plate.png" added={null} removed={null} status="added" onClick={noop} />
            <FileRow path="frontend/scripts/body-stop.test.ts" added={76} removed={0} status="added" onClick={noop} end={<><Button>Keep</Button><Button>Undo</Button></>} />
          </div>
        </Case>
        <Case says="Counts on their own, wherever they appear">
          <Line>
            <Delta added={47} removed={39} />
            <Delta added={88} removed={0} />
            <Delta added={0} removed={130} />
            <Code>milestone/{last.key}</Code>
            <Code>{pick(all.length - 1).commit ?? '48788d8'}</Code>
          </Line>
        </Case>
      </Piece>

      <Piece name="Changes" what="A change, file by file, from git's own diff: Relay's diff viewer. Each file is a box headed by its name, its lines added and removed, and who changed it and why; opened, its lines are numbered, added in green and removed in red, with a few around them. Click a line to write a note to the agent that made it; the notes wait in a tray and go together.">
        <Case says="A slice's Changes tab, with one note kept">
          <ChangesSample />
        </Case>
      </Piece>

    </>
  );
}
