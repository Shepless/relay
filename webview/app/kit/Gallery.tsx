import { GalleryKind } from './GalleryKind';
import { GalleryListDetail } from './GalleryListDetail';
import { GalleryGit } from './GalleryGit';
import { GalleryNotes } from './GalleryNotes';
import { Case, Piece, noop } from './GalleryParts';
import { About, CheckBadge, Bar, Box, Button, Chip, PageBar, Choices, Empty, Facts, Field, Fold, Hint, Label, Line, ListHead, Mark, Panel, Row, Select, Spinner, Stack, Table, Tabs, TextInput, Tile, type Tone } from './index';

/** What the gallery is filled with: a project's milestones and slices, its agents and its chats. */
export interface GalleryData {
  project: string;
  milestones: { key: string; title: string; state: string; branch: string; base_branch: string | null; slices: { n: string; title: string; state: string; commit: string | null; into: string | null; mins: number; tries: number; sentBackBy: string[] }[] }[];
  agents: string[];
  knowledge: string[];
  chats: { title: string; agent: string; state: string; mins: number }[];
  checks: { command: string; state: string; secs: number | null }[];
}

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

      <GalleryGit all={all} pick={pick} last={last} />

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

      <GalleryNotes data={data} all={all} done={done} />
      <GalleryListDetail />
      <GalleryKind />
    </div>
  );
}
