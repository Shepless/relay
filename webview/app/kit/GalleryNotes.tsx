import { DidNote, FoundList, FoundRow, Segmented, StepRow, StepRows, StepSub, MemoryMeter, RelayNote, Setting, Settings, Switch, AskDialog, ConfirmDialog, Notices, PickDialog, Bar, Button, Empty, Hint, Line, Select, Stack } from './index';
import type { GalleryData } from './Gallery';
import { Case, Piece, noop, type GallerySlice } from './GalleryParts';

/** The gallery's Bar, MemoryMeter, RelayNote, StepRows, FoundRow, DidNote, Dialog, Settings and Empty cases. */
export function GalleryNotes({ data, all, done }: { data: GalleryData; all: GallerySlice[]; done: GallerySlice[] }) {
  return (
    <>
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

    </>
  );
}
