import { useState, type ReactNode } from 'react';
import { GalleryKind } from './GalleryKind';
import { GalleryListDetail } from './GalleryListDetail';
import type { ChangedFile } from '../../../src/shared/contracts/git';
import { DidNote, FoundList, FoundRow, Segmented, StepRow, StepRows, StepSub, MemoryMeter, RelayNote, Changes, noteKey, About, CheckBadge, Setting, Settings, Switch, AskDialog, ConfirmDialog, Notices, PickDialog, Bar, Box, Button, Chip, PageBar, Choices, Code, Delta, FileRow, Empty, Facts, Field, Fold, Hint, Label, Line, ListHead, Mark, Panel, Row, Select, Spinner, Stack, Table, Tabs, TextInput, Tile, type Tone } from './index';

/** What the gallery is filled with: a project's milestones and slices, its agents and its chats. */
export interface GalleryData {
  project: string;
  milestones: { key: string; title: string; state: string; branch: string; base_branch: string | null; slices: { n: string; title: string; state: string; commit: string | null; into: string | null; mins: number; tries: number; sentBackBy: string[] }[] }[];
  agents: string[];
  knowledge: string[];
  chats: { title: string; agent: string; state: string; mins: number }[];
  checks: { command: string; state: string; secs: number | null }[];
}

const noop = () => undefined;
const ago = (mins: number) => (mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : mins < 60 * 24 ? `${Math.floor(mins / 60)}h ago` : `${Math.floor(mins / (60 * 24))}d ago`);
const STANDING: Record<string, { word: string; tone: Tone; spin?: boolean }> = {
  done: { word: 'Done', tone: 'done' },
  building: { word: 'Building', tone: 'work', spin: true },
  checking: { word: 'Testing', tone: 'work', spin: true },
  reviewing: { word: 'Check', tone: 'work', spin: true },
  merging: { word: 'Merging', tone: 'work', spin: true },
  failed: { word: 'Failed', tone: 'bad' },
  planned: { word: 'Planned', tone: 'quiet' },
};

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

function Piece({ name, what, children }: { name: string; what: string; children: ReactNode }) {
  return (
    <section className="kg-piece" id={name.toLowerCase().replace(/[^a-z]+/g, '-')}>
      <div className="kg-say">
        <h2>{name}</h2>
        <p>{what}</p>
      </div>
      <div className="kg-show">{children}</div>
    </section>
  );
}

const Case = ({ says, children, narrow }: { says: string; children: ReactNode; narrow?: boolean }) => (
  <div className={`kg-case${narrow ? ' kg-narrow' : ''}`}>
    <span className="kg-cap">{says}</span>
    {children}
  </div>
);

/**
 * Every piece of the kit, in every state, on one page: what the owner signs off, and what a new screen is checked
 * against. It is filled with a real project's names; states that project does not have at the moment are shown
 * on its own slices as examples, and say so.
 */
export function Gallery({ data }: { data: GalleryData }) {
  const all = data.milestones.flatMap((milestone) => milestone.slices.map((slice) => ({ ...slice, milestone })));
  const last = data.milestones.at(-1) ?? { key: 'm', title: 'Milestone', state: 'open', branch: 'milestone/m', base_branch: 'main', slices: [] };
  const pick = (index: number) => all[index % Math.max(1, all.length)] ?? { n: '01', title: 'A slice', state: 'done', commit: null, into: null, mins: 5, tries: 1, sentBackBy: [], milestone: last };
  const sliceRow = (slice: ReturnType<typeof pick>, state = slice.state, line?: string, current?: boolean) => {
    const standing = STANDING[state] ?? STANDING.planned;
    return (
      <Row
        key={`${slice.milestone.key}-${slice.n}-${state}`}
        lead={<Tile tone={state === 'done' ? 'done' : state === 'failed' ? 'bad' : undefined}>{slice.n}</Tile>}
        title={slice.title}
        when={ago(slice.mins)}
        current={current}
        onClick={noop}
        sub={
          <>
            <Chip tone={standing.tone} spin={standing.spin}>
              {standing.word}
            </Chip>
            {line ?? (state === 'done' ? `Merged into ${slice.into ?? slice.milestone.branch}${slice.commit ? ` as ${slice.commit}` : ''}` : '')}
          </>
        }
      />
    );
  };
  const done = all.filter((slice) => slice.state === 'done');
  const sentBack = all.filter((slice) => slice.tries > 1);
  return (
    <div className="kg">
      <header className="kg-top">
        <span className="kg-eyebrow">Relay · the kit</span>
        <h1>Every piece, once</h1>
        <p>
          These are the only pieces a Relay screen is built from. Names are real, from <b>{data.project}</b>: {data.milestones.length} milestones, {all.length} slices, {data.agents.length} agents. Every slice there is done at the moment, so the other states are shown on its own slices as examples.
        </p>
        <nav className="kg-nav">
          {['Panel', 'Row', 'Chip', 'Check badge', 'Mark', 'Tile', 'Box', 'Button', 'Git', 'Tabs', 'Field', 'Label', 'Fold', 'Table', 'Facts', 'Page bar', 'Bar', 'Dialog', 'Settings', 'Empty'].map((name) => (
            <a key={name} href={`#${name.toLowerCase().replace(/[^a-z]+/g, '-')}`}>
              {name}
            </a>
          ))}
        </nav>
      </header>

      <Piece name="Panel" what="A group that opens and closes: Home's groups, a milestone, a group of agents. Chevron on the left, a quiet heading, rows inside, no count. Closed, it says what is in it.">
        <Case says="Home, as it would be" narrow>
          <Stack>
            <ListHead title="Home" action={<Button variant="primary">New chat</Button>} />
            <Panel title="Needs you" mark={<Mark of="needs" />} open onToggle={noop}>
              {sliceRow(pick(all.length - 2), 'failed', 'The tests fail once it is combined with what was merged before it', true)}
            </Panel>
            <Panel title="Active" mark={<Mark of="work" />} open onToggle={noop}>
              {sliceRow(pick(all.length - 3), 'building', 'Try 2 of 3, fixing what the review asked for')}
              {sliceRow(pick(all.length - 4), 'checking', 'Tests running')}
            </Panel>
            <Panel title="Up next" mark={<Mark of="next" />} open={false} onToggle={noop} hint="2 ready to build" />
            <Panel title="Done" mark={<Mark of="done" />} open={false} onToggle={noop} hint={done.length ? `last one ${ago(Math.min(...done.map((slice) => slice.mins)))}` : 'none'} />
          </Stack>
        </Case>
        <Case says="The Roadmap: each milestone is the same panel" narrow>
          <Stack>
            <ListHead title="Roadmap" />
            {data.milestones.map((milestone, index) => {
              const merged = milestone.slices.filter((slice) => slice.state === 'done').length;
              return (
                <Panel key={milestone.key} title={milestone.title} mark={<Mark of={milestone.state === 'done' ? 'done' : 'work'} />} open={index === data.milestones.length - 1} onToggle={noop} onTitle={noop} current={index === data.milestones.length - 1} bar={<Bar value={merged} of={milestone.slices.length} says={`${merged} of ${milestone.slices.length} slices done`} />} hint={milestone.state === 'done' ? 'merged' : `${milestone.slices.length - merged} to go`}>
                  {milestone.slices.slice(0, 4).map((slice) => sliceRow({ ...slice, milestone }))}
                </Panel>
              );
            })}
            <Panel title="A milestone still to plan" mark={<Mark of="next" />} open onToggle={noop} onTitle={noop}>
              <Empty>Not broken into slices yet.</Empty>
            </Panel>
          </Stack>
        </Case>
      </Piece>

      <Piece name="Row" what="One thing in a list: what names it, its name, when it last moved, and one line under it. At most one button. The same row for a slice, a chat, an agent or a topic.">
        <Case says="Slices, in each state" narrow>
          <Stack>
            {sliceRow(pick(0))}
            {sliceRow(pick(1), 'building', sentBack[0] ? `Try 2 of 3, fixing what ${sentBack[0].sentBackBy.join(' and ') || 'the review'} asked for` : 'Being built')}
            {sliceRow(pick(2), 'merging', 'Settling a clash, then the tests again')}
            {sliceRow(pick(3), 'failed', 'The tests still fail after 3 tries')}
            {sliceRow(pick(4), 'planned', 'Ready to build', true)}
          </Stack>
        </Case>
        <Case says="Chats, agents and knowledge use it too" narrow>
          <Stack>
            {data.chats.slice(0, 3).map((chat, index) => (
              <Row key={`${chat.title}-${index}`} lead={<Tile round>{chat.agent.charAt(0)}</Tile>} title={chat.title} when={ago(chat.mins)} onClick={noop} sub={<>{chat.state === 'working' ? <Chip tone="work" spin>Working</Chip> : <Chip>Chat</Chip>}{chat.agent}</>} />
            ))}
            {data.agents.slice(0, 2).map((agent) => (
              <Row key={agent} lead={<Tile round>{agent.charAt(0)}</Tile>} title={agent} sub="Idle" onClick={noop} />
            ))}
            {data.knowledge.slice(0, 1).map((topic) => (
              <Row key={topic} lead={<Tile>K</Tile>} title={topic} sub="Knowledge topic" end={<Button size="sm">Open</Button>} />
            ))}
          </Stack>
        </Case>
      </Piece>

      <Piece name="Chip" what="How something stands, as one coloured word. It replaces every badge, pill and tag. Five colours, each with one meaning.">
        <Case says="In a list">
          <Line>
            <Chip tone="needs">Waits for your answer</Chip>
            <Chip tone="work" spin>Building</Chip>
            <Chip tone="work" spin>Testing</Chip>
            <Chip tone="done">Done</Chip>
            <Chip tone="bad">Failed</Chip>
            <Chip>Planned</Chip>
            <Chip tone="accent">R2</Chip>
          </Line>
        </Case>
        <Case says="At the top of a page">
          <Line>
            <Chip big tone="needs">Needs you</Chip>
            <Chip big tone="work" spin>Merging</Chip>
            <Chip big tone="done">Merged</Chip>
            <Chip big tone="bad">Not merged</Chip>
            <Chip big>In progress</Chip>
          </Line>
        </Case>
      </Piece>
      <Piece name="Check badge" what="How big a slice's check is, by riskOf: before it is built from its plan's lanes, then from its change. Outlined, never a state's colour, with a bar a step up. The same on the Board's card, the Roadmap's box and the slice's page.">
        <Case says="The four sizes">
          <Line>
            <CheckBadge size="small" />
            <CheckBadge size="normal" />
            <CheckBadge size="ui" />
            <CheckBadge size="risky" />
          </Line>
        </Case>
      </Piece>

      <Piece name="Mark" what="How something stands, as a small round sign: beside a panel's title, in a legend. And the one spinner, for work under way.">
        <Case says="The five, and the spinner">
          <Line>
            <Mark of="needs" /> needs you
            <Mark of="work" /> being worked on
            <Mark of="done" /> done
            <Mark of="bad" /> went wrong
            <Mark of="next" /> still to come
            <Spinner label="Working" /> working now
          </Line>
        </Case>
      </Piece>

      <Piece name="Tile" what="The square that names a thing: a slice's number, an agent's initial (round), a milestone's letters (large).">
        <Case says="Sizes and states">
          <Line>
            <Tile>04</Tile>
            <Tile tone="done">01</Tile>
            <Tile tone="needs">07</Tile>
            <Tile tone="bad">!</Tile>
            {data.agents.slice(0, 3).map((agent) => (
              <Tile key={agent} round>
                {agent.charAt(0)}
              </Tile>
            ))}
            <Tile big>{last.key.slice(0, 3).toUpperCase()}</Tile>
          </Line>
        </Case>
      </Piece>

      <Piece name="Box" what="One thing set apart: plain, waiting on you, or a problem. The Run panel on Home becomes a tight box with a field and a button.">
        <Case says="Run the product, rebuilt from the kit" narrow>
          <Box tight>
            <Line>
              <Field name="Run" inline>
                <Select value={last.key} options={data.milestones.map((milestone) => ({ value: milestone.key, label: milestone.title }))} onChange={noop} label="What to run" />
              </Field>
              <Button variant="primary">Start</Button>
            </Line>
            <Line>
              <Button variant="quiet" icon="output">Show the log</Button>
            </Line>
          </Box>
        </Case>
        <Case says="Waiting on you">
          <Box tone="needs" title={`${last.title} is ready to release`}>
            <p>Every slice of it is merged. Runs npm run release in the project’s folder. It can push to GitHub.</p>
            <Line>
              <Button variant="primary">Release</Button>
              <Button>Not yet</Button>
            </Line>
          </Box>
        </Case>
        <Case says="A problem, with what was tried">
          <Box tone="bad" title="The tests fail on the whole milestone.">
            <p>Every slice is done, but the milestone is not merged into {last.base_branch ?? 'your branch'} yet.</p>
            <Label>What Relay tried first</Label>
            <Facts rows={[[data.agents.find((agent) => /coder/i.test(agent)) ?? 'Coder', 'The frontend build cannot start: a package is missing in this folder. I put back the link to the project’s packages.']]} />
            <Fold title="The output" hint="the end of what failed">
              <Hint>{data.checks[0]?.command ?? 'npm test'}: Error: Cannot find module @rollup/rollup-darwin-arm64</Hint>
            </Fold>
            <Line>
              <Button variant="primary">Fix it with Lead</Button>
              <Button>Try again</Button>
            </Line>
            <Hint>Trying again brings the milestone up to date, runs the tests on all of it, and merges it.</Hint>
          </Box>
        </Case>
      </Piece>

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

      <Piece name="Tabs" what="The views of one thing: a slice's Overview, Plan and History; the sections of Settings.">
        <Case says="A slice">
          <Tabs tabs={[{ id: 'overview', label: 'Overview' }, { id: 'plan', label: 'Evidence' }, { id: 'history', label: 'History', n: 2 }]} value="overview" onChange={noop} />
        </Case>
        <Case says="Settings">
          <Tabs tabs={['General', 'Approvals', 'Usage', 'Agents', 'Knowledge', 'Worktrees'].map((label) => ({ id: label, label }))} value="Approvals" onChange={noop} />
        </Case>
      </Piece>

      <Piece name="Field" what="A setting or a choice, with its name and a line of help. A pick from a list, a line to type, or one of a few choices that each say what they mean.">
        <Case says="Pick and type" narrow>
          <Stack>
            <Field name="Runs on" help="The AI tool this agent uses.">
              <Select value="claude" options={[{ value: 'claude', label: 'Claude Code' }, { value: 'antigravity', label: 'Antigravity' }]} onChange={noop} />
            </Field>
            <Field name="Test command" help="Relay runs this before anything is merged.">
              <TextInput value={data.checks[0]?.command ?? 'npm test'} onChange={noop} />
            </Field>
          </Stack>
        </Case>
        <Case says="One of a few">
          <Choices
            label="What may an agent do?"
            value="auto"
            onChange={noop}
            options={[
              { value: 'read', title: 'Read only', means: 'It looks and answers, and changes nothing.' },
              { value: 'auto', title: 'Auto', means: 'It gets on with the work without asking.' },
              { value: 'ask', title: 'Asks', means: 'It asks before it changes a file or runs a command.' },
            ]}
          />
        </Case>
      </Piece>

      <Piece name="Label" what="The quiet heading over a run of things. The only small heading there is.">
        <Case says="Plain, and with something at its right" narrow>
          <Stack>
            <Label>Timeline</Label>
            <Label end={`${done.length} / ${all.length}`}>Slices done</Label>
            <Label end={<Button to size="sm">See the checks</Button>}>Checks</Label>
          </Stack>
        </Case>
      </Piece>

      <Piece name="Fold" what="Detail kept out of the way inside a page: a check's evidence, the plan as written, the output, a reviewer's words. Chevron on the left, as on a panel.">
        <Case says="Closed and open">
          <Stack>
            <Fold title="The plan as written" hint="its spec file">
              <Hint>The plan's text.</Hint>
            </Fold>
            <Fold title={sentBack[0]?.sentBackBy[0] ?? 'Reviewer'} hint="what it asked for" open>
              <Hint>Two findings: the job list reads the queue on every render, and a failed job has no empty state.</Hint>
            </Fold>
          </Stack>
        </Case>
      </Piece>

      <Piece name="Table" what="Things with the same few facts each. Numbers are set to the right.">
        <Case says={`${last.title}: its slices`}>
          <Table
            columns={[{ title: 'Slice' }, { title: 'Stands' }, { title: 'Sent back by' }, { title: 'Tries', num: true }, { title: 'Last moved', num: true }]}
            rows={last.slices.slice(0, 6).map((slice) => ({ key: slice.n, cells: [`${slice.n} ${slice.title}`, <Chip key="c" tone={(STANDING[slice.state] ?? STANDING.planned).tone}>{(STANDING[slice.state] ?? STANDING.planned).word}</Chip>, slice.sentBackBy.join(', ') || 'nobody', slice.tries, ago(slice.mins)] }))}
          />
        </Case>
      </Piece>

      <Piece name="Facts" what="A name and its value, down a page: a slice's git details, a revision.">
        <Case says="A slice's place in git" narrow>
          <Facts
            rows={[
              ['Merges into', last.branch],
              ['Then into', last.base_branch ?? 'your branch'],
              ['Merged', pick(all.length - 1).commit ? `as ${pick(all.length - 1).commit}` : 'Not yet'],
              ['Code review', pick(all.length - 1).tries > 1 ? `Approved on try ${pick(all.length - 1).tries}` : 'Approved'],
            ]}
          />
        </Case>
      </Piece>

      <Piece name="Page bar" what="The top of whatever is open in the middle, the same on every page. It stays put while the page scrolls. Three things only: Back, the name on one line, and what can be done. At most two buttons have words, the main one last; anything else is under More. How it stands, where it belongs and the tabs open the page under it. Try scrolling the first example.">
        <Case says="A slice that is ready to build">
          <div className="kg-frame">
            <PageBar onBack={noop} title={pick(1).title} onMore={noop} actions={<><Button>Open the file</Button><Button variant="primary">Build</Button></>} />
            <div className="kg-scroll">
              <About chip={<Chip>Planned</Chip>} where={`Slice ${pick(1).n} of ${last.title}`}>
                What this slice is for, in a sentence. It scrolls away with the rest; the name and the buttons stay.
              </About>
              <Tabs tabs={[{ id: 'overview', label: 'Overview' }, { id: 'plan', label: 'Evidence' }, { id: 'history', label: 'History' }, { id: 'git', label: 'Git' }]} value="plan" onChange={noop} />
              <Box title="Ready to build">
                <p>Its plan is written and nothing it needs is still to come. Start it with Build.</p>
              </Box>
              <Box title="Outcome">
                <p>Scroll: the bar above does not move.</p>
              </Box>
              <Box title="Checks">
                <p>More of the page.</p>
              </Box>
              <Box title="Tasks">
                <p>And more.</p>
              </Box>
            </div>
          </div>
        </Case>
        <Case says="A slice being built: nothing to do, so no buttons">
          <div className="kg-frame kg-frame-short">
            <PageBar onBack={noop} title={pick(2).title} onMore={noop} />
            <div className="kg-scroll">
              <About chip={<Chip tone="work" spin>Building</Chip>} where={`Slice ${pick(2).n} of ${last.title} · try 2 of 3`}>
                Nothing is waiting on you.
              </About>
            </div>
          </div>
        </Case>
        <Case says="A section: no Back, its own actions">
          <div className="kg-frame kg-frame-short">
            <PageBar title="Usage" actions={<><Button icon="add">Add an AI tool</Button><Button variant="primary" icon="refresh">Read usage again</Button></>} />
            <div className="kg-scroll">
              <About>The AI tools Relay runs agents on, and how much of each allowance is used.</About>
            </div>
          </div>
        </Case>
        <Case says="A milestone that is merged">
          <div className="kg-frame kg-frame-short">
            <PageBar onBack={noop} title={last.title} onMore={noop} />
            <div className="kg-scroll">
              <About chip={<Chip tone="done">Merged</Chip>} where={last.branch}>
                {last.slices.length} slices, merged into {last.base_branch ?? 'your branch'}.
              </About>
            </div>
          </div>
        </Case>
      </Piece>

      <Piece name="Bar" what="How far something is. Green as it fills; amber or red when the amount itself is the warning.">
        <Case says="Progress, and an allowance" narrow>
          <Stack>
            <div className="k-meter">
              {done.length} / {all.length}
              <Bar value={done.length} of={all.length} says={`${done.length} of ${all.length} slices done`} />
            </div>
            <div className="k-meter">
              82%
              <Bar value={82} of={100} tone="needs" says="82% of the allowance used" />
            </div>
            <div className="k-meter">
              100%
              <Bar value={100} of={100} tone="bad" says="All of the allowance used" />
            </div>
          </Stack>
        </Case>
      </Piece>

      <Piece name="MemoryMeter" what="An agent's memory, beside a chat's message box: a small bar and its words, then Start fresh. Plain until it fills; amber from 75%, red from 90%, as a usage bar.">
        <Case says="Plain, nearly full, full; and while the agent is mid-reply" narrow>
          <Stack>
            <Line>
              <MemoryMeter agent="Lead" percent={18} onFresh={noop} />
            </Line>
            <Line>
              <MemoryMeter agent="Lead" percent={77} onFresh={noop} />
            </Line>
            <Line>
              <MemoryMeter agent="Reviewer" percent={92} onFresh={noop} busy />
            </Line>
          </Stack>
        </Case>
      </Piece>

      <Piece name="RelayNote" what="A note from Relay in the project's conversation: a suggestion with its buttons and Not now. At rest, one line on what became of it.">
        <Case says="Waiting, with its buttons">
          <RelayNote when="18:18" text="Relay does not know how to test this project's builds. It looks like `npm test` does." state="open" actions={[{ id: 'useCheck', label: 'Use npm test' }, { id: 'setCheck', label: 'Something else…' }]} onAct={noop} />
        </Case>
        <Case says="Acted on; put off; no longer needed">
          <Stack>
            <RelayNote when="18:02" text="Each build works in its own copy of the project, made from git, so it would be missing node_modules and .env." state="done" chose="Give copies what they need" did="A build's own copy gets node_modules and .env." actions={[]} />
            <RelayNote when="18:05" text="Relay found no command that runs this project's tests." state="not_now" actions={[]} />
            <RelayNote when="18:09" text="Relay does not know how to test this project's builds." state="gone" did="Relay tests each build with `npm test` (from this project's rules)." actions={[]} />
          </Stack>
        </Case>
      </Piece>

      <Piece name="StepRows" what="Steps under way, a row each (adding a project; the Run page's start): a mark, the name with the command it runs, its own time, and under it what it did or the latest line it printed.">
        <Case says="Done, under way, still ahead, failed">
          <StepRows label="The check, step by step">
            <StepRow state="done" name="Make a fresh copy of main" time="1 s">
              <StepSub text="at 49ec3f0 · outside the project folder, which is not touched" />
            </StepRow>
            <StepRow state="now" name="Install" shown="npm --prefix frontend ci" time="0:09">
              <StepSub line="added 312 packages in 10s" wait="installing what it needs" />
            </StepRow>
            <StepRow state="ahead" name="Run its tests" shown="make test" time="" />
            <StepRow state="bad" name="Run its tests" shown="make test" time="1:07">
              <StepSub line="1 failed, 1566 passed, 1 skipped" />
            </StepRow>
          </StepRows>
        </Case>
      </Piece>

      <Piece name="FoundRow" what="What Relay found in a project being added: one word each (Found, Guessed, Needs you), a plain sentence, why it is a guess, and a control only where one is needed.">
        <Case says="Found, Guessed with its buttons, a choice of two, Needs you">
          <FoundList>
            <FoundRow state="found" title="How it’s tested" text={['`make test` runs its tests in containers (`docker-compose.test.yml`).']} />
            <FoundRow state="guessed" title="How it runs" text={['From its Makefile: `make dev` starts its 7 services. It answers at **localhost:5175**.']} why="Guessed: the start is two of its targets put together." actions={<><Button size="sm">Looks right</Button><Button variant="quiet" size="sm">Change</Button></>} />
            <FoundRow state="found" title="Its plan" text={['Bring in `IMPLEMENTATION_PLAN.md` as the roadmap? It has **9 phases**.']} actions={<Segmented label="Its plan" value="in" options={[{ value: 'in', label: 'Bring it in' }, { value: 'out', label: 'Leave it out' }]} onChange={noop} />} />
            <FoundRow state="needs" title="Main branch" text={['It is not in git. Relay builds each slice in a copy made with git.']} />
          </FoundList>
        </Case>
      </Piece>

      <Piece name="DidNote" what="What Relay did, said in the project's conversation once a project is added: a tick for each thing done, a spinner for what is still under way, and the one next step.">
        <Case says="Just added">
          <DidNote head="What Relay did" when="just now" lines={[{ text: 'Added tiktok. Nothing was written in its folder.', working: false }, { text: 'Knowledge is being built in the background: 2 of 7 topics.', working: true }]} action={{ id: 'planLead', label: 'Plan with Lead' }} hint="Lead plans M1 Safety fixes into slices you can build." onAct={noop} />
        </Case>
      </Piece>

      <Piece name="Dialog" what="The app's own questions: agree to one thing, type a line, pick one of a list. A card over the dimmed window; the main button last, red when it throws something away. Escape cancels. Notices go by themselves.">
        <Case says="Agree to one thing">
          <div className="kg-frame kg-frame-dialog">
            <ConfirmDialog message={`Delete the slice "${all[0]?.title ?? 'Add a percent key'}"?`} detail={`Its plan file and its line in ${data.milestones[0]?.title ?? 'the milestone'} are removed. The work it merged stays in your project.`} action="Delete" danger onAnswer={noop} />
          </div>
        </Case>
        <Case says="Type a line">
          <div className="kg-frame kg-frame-dialog">
            <AskDialog title="How does this project run its tests?" prompt="The command, as you would type it in a terminal from the project folder." placeHolder="npm test" onAnswer={noop} />
          </div>
        </Case>
        <Case says="Pick one of a list">
          <div className="kg-frame kg-frame-dialog">
            <PickDialog title="Which agent?" items={data.agents.map((name, index) => ({ label: name, description: index === 0 ? 'leads' : undefined }))} onAnswer={noop} />
          </div>
        </Case>
        <Case says="A notice">
          <div className="kg-frame kg-frame-dialog kg-frame-short">
            <Notices notices={[{ id: 1, message: 'The run recipe is saved.' }]} onGone={noop} />
          </div>
        </Case>
      </Piece>

      <Piece name="Settings" what="Settings: one bordered group; each setting is a row, its name and a line of help on the left and its one control on the right. On or off is a Switch; a pick from a few is a Select.">
        <Case says="Settings › General, in the app">
          <Settings>
            <Setting name="Start Relay when you log in" help="Relay waits in the menu bar, so agents can carry on with work cut off when the Mac last stopped.">
              <Switch label="Start at log-in" on onChange={noop} />
            </Setting>
            <Setting name="Theme" help="All four are dark. It can be changed any time.">
              <Select label="Theme" value="original" onChange={noop} options={[{ value: 'original', label: 'Original' }, { value: 'graphite', label: 'Graphite' }]} />
            </Setting>
            <Setting name="Notifications" help="Only for what needs you: a question, a decision, something agents couldn’t settle, a usage limit that stopped work.">
              <Switch label="Notifications" on={false} onChange={noop} />
            </Setting>
          </Settings>
        </Case>
      </Piece>

      <Piece name="Empty" what="There is nothing here, said in one plain line. And the one style of small print.">
        <Case says="Nothing here, and a hint" narrow>
          <Stack>
            <Empty>Nothing needs you.</Empty>
            <Hint>Its build waits on this question, and carries on with your answer.</Hint>
          </Stack>
        </Case>
      </Piece>

      <GalleryListDetail />
      <GalleryKind />
    </div>
  );
}
