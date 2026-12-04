# How Relay should look and feel

This is the rule book for every Relay screen. It says what the screens are made of, how they are laid out and how
they speak. The code that holds it is the kit, in `webview/app/kit/`. A test keeps the screens on it.

The other documents: [what Relay is](what-relay-is.md) and [how it works](how-relay-works.md).

## The gallery

Every piece, in every state, on one page. It is what the owner signs off, and what a new screen is checked against.

- Open it: [`docs/kit/gallery.html`](kit/gallery.html), a page with nothing to install.
- Regenerate it after changing the kit: `npm run kit:gallery`.
- Fill it with a real project's data, to judge it on real names: `node scripts/kit-gallery.mjs data.json out.html`.
  A project's data is never kept in this repository.

| Dark | Light |
| --- | --- |
| ![The kit in the dark theme](kit/gallery-dark.png) | ![The kit in the light theme](kit/gallery-light.png) |

## What it should feel like

1. **Simple before complete.** A screen shows what the owner needs to decide or know now. Detail is one click
   away, folded. If a screen feels busy, something moves out of it.
2. **One of each thing.** There is one panel, one row, one badge, one button, one heading. A screen does not style
   its own.
3. **It says what happened and what to do.** No state is shown as a bare word with a Retry. A failure says what
   failed, what was tried, and offers buttons that name what they do.
4. **The owner does not read code.** They judge what was built from its outcome, its checks and its evidence.
5. **Nothing opens a VS Code tab.** Everything opens in its place inside Relay, with Back.

## The layout

Relay always opens filling the window, with four columns. There is no setting for this, and no button on the rail to shrink it; the command bar (⌘K) still has "Collapse: put Relay beside your code".

| Column | What it holds |
| --- | --- |
| The rail | Project sections at top (**Lead**, **App Preview**, **Roadmap**, **Board**, **Knowledge**, **Git**, **Project Settings** — or **Home** in `/all`), separated from global sections at bottom (**Agents**, **Subscriptions**, **Settings**). Relay's version is at its foot. There is no Chats (the owner, 2026-11-29). |
| The list | What the section holds, as rows: Agents, Knowledge, Subscriptions. Lead, App Preview, the Roadmap and the Board have none: they take the width. |
| The middle | The one thing that is open. It starts with the page bar. |
| The right | Context for what is open: a slice's agents, tasks and timeline; a commit's files. |

### The bar at the top of each pane

The list, the middle and the right pane each start with the same bar: the same height, surface and title size. It
stays put while what is under it scrolls, so the three line up and the buttons are always in reach.

| Pane | Left of the bar | Right of the bar |
| --- | --- | --- |
| The list | The section's name | Its one "new" button: New chat, New agent, New topic, Add |
| The middle | Back (an arrow) when there is somewhere to go back to, then the name of what is open, on one line | What can be done with it |
| The right | What the pane shows: "Agents and timeline", "A commit" | Nothing |

**A page's actions live in its bar, never in its body.** A button stays in the body only when it answers something
shown right there: Approve and "Ask for changes" on a review, "Fix it with Lead" on a failure, the answers to a
question, "Add it" on a suggestion.

How the bar lays actions out is one rule, in `splitActions` (`webview/app/kit/index.tsx`), and no page decides it
for itself:

- At most two buttons have words. The main one is filled and last, at the far right.
- What is rare, and what cannot be undone, is under More.
- What cannot be undone is never beside another button.
- More is never the only thing in a bar, and never holds one harmless thing while there is room for it as a button.

| Page | In the bar | Under More |
| --- | --- | --- |
| Knowledge topic | Check it now, **Edit this topic** | Research in depth |
| Agent | Chat with it (a chat with that agent alone, kept under Earlier chats), **Edit this agent** (the team map is in the Agents list's bar, beside New agent) | |
| Editing an agent | Edit the file, **Save** | Reset to default, Delete this agent |
| Editing a knowledge topic | Quick check, **Save** | Research in depth, Delete this topic |
| Slice, planned | Review plan, **Build** (or **Build when ready**) | |
| Slice, being built | Review plan, Open its work (the chat of whoever works on it; not offered while no chat of its job holds anything to see) | |
| Slice, done or failed | Review plan, Open its work | Its receipt, Delete |
| Milestone with a slice ready | Review plan, **Build slice 04** | The other ready slices, Delete |
| Milestone to plan | Review plan, **Plan its slices** | Delete |
| Subscription | Sign in, **Read usage again** | Edit how it is started, Remove |
| Chat | | Rename, Delete |
| Lead | Nothing: the page is the conversation and where the project is | |
| A question, Git, Settings | Open its chat, or nothing | |

What is not in the bar: how the thing stands, where it belongs, a line on what it is for, and its tabs. These open
the page under the bar (the About piece, then Tabs) and scroll away with it.

A page puts its name in the bar with `PageTitle` and its buttons with `ActionBar` and `BarActions`. A list and the
right pane use `PaneBar`.

### The Lead page

One page for the project (the mock-up: `docs/design/mockups/first-use-fixes.html`, screens A). It replaced Home.

- **A slim top line:** the project's mark and name, whether it runs as a pill that opens App Preview ("Not running",
  "Running" with its address), and the one sentence on where it is.
- **Left, most of the width: the conversation with Lead.** The project's one permanent chat, its message box at
  its foot. Its head says who it is with and holds one quiet button, "Earlier chats". It has no name, and nothing
  to rename or delete.
- **Right, 360 px: where the project is.** Needs you (cards), Working now (stage · what is being done · how long),
  Done in the last 7 days (the latest five, then "Show all N"), Milestones. A part with nothing in it is not shown:
  the top line says once that nothing needs you and nothing is being built.
- **Not on this page:** what is next to build (Build and "Plan it" are on the Roadmap, the Board and a slice's
  page), and a New chat button.
- **Nothing is said twice.** A question from a slice's agent is a card in Needs you, never in the conversation. A
  question Lead itself asks is in the conversation only; it adds one to the count on the rail's Lead.
- **Earlier chats** opens in the side panel: the old chats, one line each (a name and when), with no state, and
  "Delete chats older than a week" at its foot. A chat opened from it takes the middle, with Back.
- **A question in Needs you is a small card of one height** (the owner, 2026-11-30, the mock-up
  `docs/design/mockups/question-cards.html`, A): "Question", who asks, where ("M1 · 02", or "Chat" for a chat that
  builds no slice) and how long ago, the slice's or chat's title, and two lines of the question. Several from one
  agent at once are one card, "3 questions", with the first one's words. No answers, no box and no buttons on it:
  anywhere on it opens the whole question in the side drawer. The same card is on Home across every project.
- **The question drawer** holds the whole question (its paragraphs and lists as written, nothing cut), its answers
  as full-width rows whose words wrap, and "Or write your own answer" with its own Send. One question is sent the
  moment an answer is picked. Several are a deck, as the chat's: "2 of 3", Back, Skip or Next, "Your answers", one
  Send at the end; what was picked is kept if the drawer is closed. Its bar has "Open the slice" or "Open the chat".
  Answered, the card is gone. A question in a chat stays exactly as it is there.

### A slice's page

Under the bar: how it stands and where it belongs, its outcome in a sentence, the row of steps, the "Now:" line, then
its tabs (the mock-up: `docs/design/mockups/slice-timeline.html`, signed off 2026-11-30).

- **The row of steps** is Plan → Build → Test → Check → Merging. The step it is in carries "·2" once it has gone
  round more than once ("Merging ·2": its second round of merging; "Build ·3": its third try), on its hover what that
  means. Each step is a button: it opens that step on the Steps tab. A slice of the old path says "Try 2 of 3" beside
  the steps instead.
- **The "Now:" line** (`NowLine`, under the row): one line of 20 px that never wraps. "Now:", the step and what is
  happening in it, and how long that part has been going ("Now: Merging · main moved on (07 and 13 merged) · Coder is
  settling a clash in test_worker_runtime.py · 2 min"). Too long, its words are cut with "…" before the time, never
  the time. Files are named by the last part of their path; the whole line, with whole paths, is its hover. Something
  gone wrong being put right ("the merged result failed its tests (backend) · Coder is fixing it") is the same line.
  Once merged, the row and the line give way to one boxed line: "Merged · Plan to merged in 1 h 23 min · merging took
  13 min: a clash and one failed test run".

| Tab | What it shows |
| --- | --- |
| Overview | First (the owner, 2026-11-30). What waits on the owner, or how it stands. What sent it back, while it is being worked on. Then its plan: the whole plan file in one row first, then (a slice of the new core) its checks, each with how it stands and "N of M checked", then its tasks, each ticked by the one rule (`tasksDone`), with "N of M done", also once it is merged. A plan is changed by talking to the agent in charge ("Review plan", in the bar), never by hand here. Its task and check marks are signs, not controls. |
| Steps | Second; a slice's card in a chat opens its drawer here. What happened to it, grouped by its steps: Plan · its checks; Build · how long · its tries; Test · how long · its runs, and how many failed; Check · how long · its rounds and who approved; Merging · how long · what made it long. Each step is one line; the step it is in is open, the others folded, and a click opens or folds one. Under a step, a head for each go at it ("TRY 2 · 16:37 · 11 min · sent back by Check, round 1"), then one line for each thing that happened, with its agents' initials, how long it took and when. A test run unfolds its output in place, the failing tests by name first; a verdict unfolds its plain sentence and findings; a build its files. What is under way turns and counts its time ("2 min so far"); what comes after it is said quietly ("then: added to main"). "Show every step" adds the files read and the commands run. It took the place of the Activity tab: the same events, shown once. |
| Evidence | A slice of the old path only (`hasEvidenceTab`): each check the plan lists, how it stands and what shows it. A slice of the new core has no Evidence tab: its proof is its reviewers' verdict and Relay's runs of the tests, both on its Steps (decided for the owner 2026-11-30). |
| Changes | What it changed, line by line. |
| Git | Every part is a panel: where it merges, its own copy, its work (commits and files, with lines added and removed), how it goes into the project, and what Relay did with git. Whether its tests passed is not repeated here: that is its Steps. |
| Knowledge | Which topics each of its agents was given. |

A slice's card in a chat (`ChatCard`) has the same "Now:" line under its strip, and opens the drawer on Steps. Home's
Working row says the same words on its one line ("Merging · main moved on (07 and 13 merged) · …"), with how long the
slice has been going at its end.

### A milestone's short tag

A milestone is shown by a short tag wherever a slice or a milestone is named in a row, a card or a list: "M5", and
"M5 · 04" for its fourth slice. Side Requests is "Side" and has no number. Never its id, which in a real project is
long ("a-pose-character-pipeline-rest-angle-rigging-migration"). A tag is given once and kept: it does not change
when milestones are put in another order, added or removed. A milestone whose id is already "M1" keeps that.
Screens read it with `tagOf` from the plan; none works one out.

### The Roadmap

The canvas is read at 100% (the mock-up: `docs/design/mockups/first-use-fixes.html`, screens C).

- It opens at 100% on the milestone under way, with what is above it in view when that fits. It is never opened
  fitted to the whole plan.
- A finished milestone is one line: an arrow, its tag, its title, "Done · 6 slices". The arrow unfolds it and folds
  it again; its name opens its panel. A milestone under way has no arrow.
- A milestone with no slices planned yet is one line too: "Not planned yet". Never an empty box.
- "Milestone", beside the zoom, goes to one ("M5 · title"); a finished one unfolds.
- Fit shows the whole plan and leaves what is folded folded.
- What the owner unfolded is remembered for the project while the window is open.
- **An arrow goes around the boxes, never over one** (the owner, 2026-11-30): out of a slice at its right edge,
  through the gaps between columns and rows, in at the left edge of the slice that needs it. Arrows that share a gap
  run a little apart. Where they go is one rule, `mapRoutes`.

### The Board

- Four columns, To do, In progress, Failed and Done, that share the whole width of the page.
- **A card has a fixed shape:** its milestone's tag, its number, its title and how it stands (a failed one, why, in
  two lines at most). What its agent is doing this minute is never on the card: it is on the slice's own page. A
  card has no "Now:" line: live lines made the cards jump about (the owner, 2026-11-30). The line is the card's hover,
  and a click opens the drawer.
- **"Start all"**, a small button at the top of To do, builds every planned slice the column shows, in the order
  they can be built; one that needs another first waits its turn. It is there only while it would start something.
  Nothing is confirmed: Stop exists.

### App Preview

- **Its state is the page's name**, said once, with its address beside it. One that is up though Relay did not start
  it reads "Running · started outside Relay", with Open in browser, Restart and Stop, never Start.
- Then Services, Your data and How it runs, a short part each. What was added lately is not listed here.
- **A service that did its job and ended (exit code 0) is "Finished"**, quietly. Red is for one that went wrong.
- **While it starts** (`docs/design/mockups/run-starting.html`, signed off 2026-11-30): the title is "Starting" with a
  clock and "last start took 46 s"; one sentence says what it is doing now; then the steps of the start in a box, each
  with a tick, a spinner or an open ring, its time, and its latest line; the services sit under the step that starts
  them, one row each: dot, name, port, word, latest line, every one of them listed (never folded into "5 of 7 up").
  A healthy service just says "Running"; only an unhealthy one gets a word of its own. It says "Running" only once its
  address answers. Past the usual time, one amber-edged line above the steps says what it still waits for.
- **A start that failed** is the failure box first (what failed and where, what Lead found, the last lines, and
  buttons that say what they do), then the steps with the one that failed in red and the rest "not reached". Stop
  stays at the top while the start left services running. A port taken by another program names it, with its process.
- **How it runs** is edited in place: Edit, then fields for Start, Stop and Address (Backup and Restore when it has
  them), Save and Cancel. A refusal is one red line under its field.

### Adding a project

The owner, 2026-11-30, `docs/design/mockups/add-project.html`. "Add a project…" in the project menu, then macOS's
folder picker; a folder new to Relay opens on the adding screen in place of the Lead page (a folder already in
Relay is shown, and said to be; one removed with its data kept comes back with "Add it again").

- **Looking** (step 2): "Adding tiktok" with a clock, "looking · reads only", and Cancel. One row a part of the look
  (how it runs, how it's tested, its git state, CI, its docs and plans, the AI tools on this Mac): done with its time
  and one line of what it found, the one under way with the file it reads, the rest ahead. Nothing is asked.
- **Here's what I found** (step 3): one list, one word each, **Found**, **Guessed** or **Needs you**, in a plain
  sentence; why, under a guess, in the waiting colour. A control only where one is needed: "Looks right" and
  "Change" on how it runs (Change opens Start, Stop and Address in the row, checked as App Preview's recipe edit
  is), "Bring it in" / "Leave it out" on its plan. The bar holds Cancel and "Add tiktok"; the counts are beside the
  name ("6 found, 1 guessed, nothing needs you"). A guess does not stop it being added: its first Run proves it.
- **Proving it** (step 4): "Checking tiktok can be built" with its clock. The four steps of the baseline as rows
  (a fresh copy of main, what it is given, Install with its command, its tests with their command), each with its own
  time and its latest line; "Also under way": its knowledge, N of M topics, and the plan brought in. The owner can
  leave: the check carries on, and the Lead page's top line says how far along it is.
- **Done** (step 5): the Lead page, with Relay's note "What Relay did" in the conversation: a tick for each thing
  done (added, can be built and how long, the plan brought in), a spinner for its knowledge until every topic is
  built, and one button, the next step: "Start the first slice" when the first milestone has slices, else "Plan with
  Lead".
- **Its tests fail** (step 6): "Can't be built yet". The failure box: Failed at which step, what is missing, **What
  Lead found** (it read the output first), the output folded, and three buttons: "Let Lead fix it as a first slice",
  "Add it anyway, without tests", "Open the output". Then the steps, the one that failed in red.
- The step rows are App Preview's own: one component in the kit for both pages (`StepRows`, `StepRow`, `StepSub`,
  `StepClock` in `webview/app/kit/Steps.tsx`; App Preview's `StartStep` puts its services inside its step). The
  page's clock and step times count up each second while something is under way: the only page that reads the time
  that often.

### Removing a project

The owner, 2026-11-30, `docs/design/mockups/question-cards.html`, B. Two quiet ways in: each project's "…" in the
project menu (it sits where the project's shortcut is, shown while the pointer or the keyboard is on that row; its one
item is "Remove from Relay…" for that project), and the last row of Settings › General. Both open the same drawer.
There is no "Remove" at the foot of the project menu: the owner turned that down.

- **Never touched:** the folder, and that nothing in its files changes; what is already merged stays ("19 slices, on
  main"); Relay removes its own build branches from the project's git.
- **Stopped first:** each unfinished slice by its tag, with how it stands, then three choices: Keep it for later (the
  default, and only while Relay's data is kept), Merge what is finished first (only when a slice passed its check and
  is not merged; the rest go back to Planned; a merge that fails removes nothing and says why), Discard it (back to
  Planned). Nothing unfinished is said in one dashed line.
- **Removed either way:** the build copies, with their size.
- **Relay's own data**, with its size, item by item; Keep (the default) or Delete too. Deleting asks for the
  project's name to be typed, takes Keep it for later away, and turns the button into the red outline "Remove and
  delete Relay's data".
- **Its foot:** where the data is kept, or how much is deleted; Cancel; Remove from Relay.
- **Afterwards:** the project leaves the rail, one line says what was done and where the kept data is, and the
  project menu lists it under "Removed · data kept" with "Add it again", which brings everything back as it was.

### A knowledge topic

- **Its files are a narrow list at the left**, one row each: the file's label (its first heading, else a name from
  its file name) and about how many tokens it is. The list scrolls by itself; the open file is at its right, under
  its path and Open. Never a row of tabs. A topic of one file has no list.
- **A link in a file works:** another file of the topic is shown in its place, a file of the project opens in
  Relay's viewer to read, a web address opens in the browser. A link to a file that is not there is its words with a
  small "missing" mark.

### A chat

- **What is said to the agent is on the right, in a panel.** The owner's own messages are tinted in Relay's indigo.
  What Relay or another agent sends is the same panel in a quieter blue, so it reads as neither the owner's
  message nor a card in a reply.
- **What the agent does is a timeline on the left**, with no panel round it: its steps folded to one line, what it
  said, then any cards, down one rail.
- **Long machine text is folded**, the same way everywhere: "The full message", the steps, "The summary as written".
- **An agent's closing summary** is a box headed "What you asked for, and where it stands", each point with a
  status mark.
- **A job** is one card: its mark, its name, who and how long, and how it went as a chip.
- **Its top is the page bar:** the chat's name with how it stands and its agent beside it, then More (Rename),
  Outline and "Mark as done".
- **A question the agent asks is shown once:** as the last thing in its reply, after its summary, with its
  answers. It is not repeated above the message box. Under its answers is a box for the owner's own words
  ("Something else…") with Send; an answer may carry a quiet second line on what choosing it means.
- **Several questions asked at once are one deck** (screens B of the mock-up): "1 of 3", one question at a time,
  each answer kept; Back; one button that is Skip until there is an answer and then Next (Enter in the box does
  the same; a picked answer moves on by itself); then "Your answers", each to change with a click, a skipped one
  as a "Skipped" chip; and one Send. Sent, they are one message of the owner's, a line per answer.
- **A note from Relay** is a quiet box with Relay's accent down its left: "Relay" and the time, what it says, its
  small buttons and "Not now". At rest its buttons give way to one line: "You chose X" and what Relay did, or "No
  longer needed". Only in the project's chat.
- **The agent's memory** is in the message box's own row, after who answers: a small bar and "Lead's memory: 62%
  used", then a quiet "Start fresh". Plain to 75%, amber from 75%, red from 90%, as the usage bars. An AI tool that
  reports nothing shows neither.
- **What Relay says of the new core is a note too**, never a card: that the project cannot be built yet (what is
  missing, "Ask Lead to fix it", "Check again", "Not now"; it closes by itself once it can), and, with no buttons,
  what Relay did in the folder by itself ("2 files were changed outside Relay and committed as b194f10: …").
- **Where the agent was started fresh** is one quiet line of Relay's across the thread, a rule either side; what
  came before stays above it.
- **A chat opens at its end**, on the newest message.
- **The helpers pill** (the owner, 2026-11-30): in the conversation's head, before "Earlier chats", a small pill
  with a dot and "2 working · 6 new": the helpers this chat's agent started in it that are working (the dot the
  working blue) and the finished ones not opened yet (the dot quiet when none works). A part is left out when its
  count is 0; hidden when both are. Never what they are doing now. It opens a slim pop of the "Sent to N helpers"
  card's own rows (agent, title cut with "…", state word): the working ones first, then the new ones folded into one
  line, "N done · new ›", which unfolds in place; at most 6 rows, then "+N more in Earlier chats"; "Mark all seen"
  at the bottom counts every finished one opened. A finished helper once opened leaves the list (it stays in
  Earlier chats). A row opens that helper's chat as the card's do. A helper's chat opened is remembered in the
  window, over a reload. One rule decides it: `helpersPill` (webview/app/chat/HelpersPill.tsx).
- **The owner's message while it waits to be sent** (queued behind a reply, or until the agent starts) is not
  filled: a 1px dashed edge in the kit's border colour, its words muted. Its foot, where the time goes, is a small
  clock and "Waiting to send · sends when Lead finishes" (`queuedSaid`), then two quiet buttons: "Edit" puts its
  words back in the message box and takes it out of the queue, "Cancel" only takes it out. Sent, it is the usual
  bubble in place, with its time; nothing moves.
- **Under a reply, one row that never wraps** (the owner, 2026-11-30, `question-cards.html`, C): the links Relay
  adds, then "Nothing changed" when the reply changed nothing, then "Copy reply" at the right end. The agent never
  writes a link: they are made from the Relay calls of that turn that went through (a refused one adds none). The
  row never repeats what the reply already shows (the owner, 2026-11-30: "lean, the right info"). One slice started,
  stopped or queued: that slice with how it stands now ("M1 · 19 · Building", then "Done") and Board, but a slice
  whose card is in the reply is not linked again, so a slice started from the chat is its card and "Board →"; several:
  Board; slices opened to be read: those, at most three, then "+N"; a milestone only when it was planned or changed
  ("M1 Safety fixes · 18 of 19 in"), never because it was read or a slice of it was started; only read (the whole
  roadmap, or a milestone): Roadmap; knowledge changed: its topic; the product started or stopped: Run. A thing that
  no longer exists is not linked; with no Relay call there is no row.
- **Lead's replies are short**, because the screens say the rest (the owner, 2026-11-30): when it acts, one or two
  sentences on what it did and why it matters now, never the slice's plan, checks, files or code restated, and no
  headings, lists or bold run-ins; when it answers, directly and in the fewest words that are complete. It names no
  file, SQL or identifier unless asked about code, and ends with no "Requested → Done" summary unless the owner's own
  rules ask for one. Said once, in `LEAD_TOOLS_NOTE` (src/plan/runtimeDeps.ts).
  A slice, a milestone, a release and a topic open their drawer over the chat (a whole section, Board or Run, is
  gone to). Every agent's chat has them.
- **A reply is written as it comes** (the owner, 2026-11-30): its words show the moment the AI tool sends them,
  under "Working", in the place the answer has when it is done, with a soft caret in the working colour at the end
  of its last line. The caret takes no room, so nothing moves when the reply ends. Its thinking grows the same way,
  folded in its step. A tool that sends its reply in one block shows that block the moment it arrives.
- **The chat never scrolls sideways.** A run of inline code, a long path or a web address breaks where it must; a
  block of code and a table each scroll inside their own box; the question a message answers is one line, cut with
  "…".
- **A card in a chat is compact** (a slice, a milestone, a release, a run; the owner, 2026-11-30): one header line,
  its status, where it belongs ("Side Requests · 04") and its title cut with "…"; its live steps on the same line
  when they fit, else under it; and everything else folded into one quiet line ("4 checks · not built yet ›") that
  unfolds in place, a line per check, each shown whole on its own click. The header opens the thing in the drawer,
  where its detail is; nothing on the card is said there twice. What a card shows folded is decided in one place,
  `ChatCard` (webview/app/kit/Detail.tsx).
- **Detail opens in the one side drawer, never in a modal or a popup** (the owner, 2026-11-30): a card, a link
  under a reply, a step that opens anything. A file is the one exception: it opens in the Viewer. One call decides
  it, `openDetail` (webview/app/kit/Detail.tsx); a screen calls that, never a dialog of its own. A dialog is for
  confirming something, and a small menu or a picture shown full size is not detail.
- **"Copy reply"** is a small quiet copy sign, always there at low contrast, full on hover or focus, on every agent
  reply (never on the owner's message or a notice). It copies the whole reply as it was written, every part of the
  agent's message in the turn in order, as markdown; never its steps, its links or the line on what changed. Copied,
  it is a tick, "Copied", for two seconds. Where the clipboard refuses, the reply's text is selected instead. The
  files a reply changed stay their own box above this row.

## The pieces

All are exported from `webview/app/kit`. Their one look is in `webview/app/kit/kit.css`.

| Piece | What it is for |
| --- | --- |
| `Panel` | A group that opens and closes: Home's groups, a milestone, a group of agents. Chevron on the left. A group's title is a quiet uppercase heading; a thing's own name reads as a name, two lines at most. No count. Closed, it says what is inside in a few words. |
| `Row` | One thing in a list: what names it, its name, when it moved, one line under it, at most one button. |
| `Tile` | The square that names a thing: a slice's number, an agent's initial. |
| `Chip` | How something stands, as one coloured word. The only badge for a state. |
| `CheckBadge` | How big a slice's check is (Small, Normal, UI, Risky): outlined, never a state's colour, a bar a step up. The same on the Board's card, the Roadmap's box and the slice's page (the owner, 2026-11-29). |
| `Mark`, `Spinner` | How something stands, as a small round sign; work under way. |
| `Box` | One thing set apart: plain, waiting on the owner, or a problem. |
| `Button`, `IconButton` | One shape, the height of a tab or a field. Primary (one a page), plain, danger, quiet. A button that goes somewhere is quiet with an arrow (`to`). There are no text links. |
| `Menu` | More: what is rare or cannot be undone. |
| `Tabs` | The views of one thing. |
| `Field`, `Select`, `TextInput`, `Choices` | A setting or a choice, with its name and a line of help. |
| `Label` | The one small heading over a run of things. |
| `Fold` | Detail kept out of the way inside a page. Chevron on the left, as on a panel. |
| `Table`, `Facts` | Things with the same few facts each; a name and its value down a page. |
| `PaneBar`, `PageBar`, `BarActions`, `About` | The bar at the top of a pane; the middle pane's; a page's actions laid out by the one rule; what opens the page under the bar. |
| `Bar` | How far something is. |
| `MemoryMeter` | An agent's memory beside a chat's message box: a small bar, "Lead's memory: 62% used", and "Start fresh". Its colour is the usage bars' rule (`fullnessTone`). |
| `RelayNote` | A note from Relay in a conversation: who and when, what it says, its buttons and "Not now"; at rest, one line on what became of it. One that only says what Relay did by itself (a release) has no buttons and no line. |
| `k-acard` with `k-act-release`, `k-act-limit` | The two newer kinds of card in "Needs you", made of the same pieces as a question's and a failure's: the pill, where, the title, one plain line, and its buttons. A release's notes (or a failed one's output) are folded under the line (`k-fold`). |
| `k-proj`, `k-conv`, `k-side` | The Lead page: its slim top line, the conversation, the narrow column beside it. Classes only. |
| `k-acard-q`, `k-own`, `k-deck-*`, `k-rev`, `k-answers` | Who asks and the question's first lines; the box for the owner's own words with Send; a deck's head, its Back and Next, the answers to look over, and the answers once sent. Classes only; the rows are the chat's own `k-ask-opt`. |
| `q-card`, `q-n`, `q-title`; `q-from`, `q-ask`, `q-full`, `q-own`, `q-hint` | A question in Needs you as a card of one height (`QuestionCard`), and the whole of it in the side drawer (`QuestionDrawer`, webview/app/shell/Questions.tsx). Classes only. |
| `ChatCard`, `openDetail` | A large thing linked from a chat, compact: one header line that opens its detail, its live steps, its "Now:" line when it has one (`now`), and the rest under one fold (`k-ccard-*`). `openDetail` is the one route to a thing's detail: the drawer, or the Viewer for a file. |
| `NowLine` | Where a slice is now, in one line of 20 px that never wraps (`k-now`): "Now:", the step and what is happening (`k-now-t`, cut with "…"), and how long that part has gone (`k-now-time`, never cut); "Merged" and how long it took once in (`k-now-done`; `boxed` on its page, `k-now-total`). Its words are the engine's (`nowSaid`, `nowLine`). The count on a step of the strip is `k-stepn` ("·2"); a strip step that opens its group is `k-strip-btn`. |
| `StepGroups`, `StepGroup`, `GoHead` | A slice's Steps tab: a box with a group for each step (`k-sg`), its head one line that folds and unfolds it (name, "·2" on the one it is in, the step in a few words, when), and a head for each go at it (`k-try`: "TRY 2", then when, how long, why). Inside, the Activity's own lines (`k-tl`), with how long each took (`k-tl-took`), what is under way (`k-tl-live`) and what comes next (`k-tl-ahead`). |
| `SlideOver` with `foot` | The side drawer, with a foot under what scrolls: a line on what its button does, then its buttons (`k-slide-foot`). |
| `rm`, `rm-part`, `rm-safe`, `rm-list`, `rm-li`, `rm-choices`, `rm-type`, `rm-none`; `rm-row`, `rm-menu-sep`, `rm-gone` | Removing a project (`RemoveChoices`, webview/app/shell/Remove.tsx): what is never touched, what is stopped first, what goes either way, Relay's data kept or deleted (the name typed); and in the project menu, each project's "…" where its shortcut is, and the projects removed with their data kept, each with "Add it again". Classes only. |
| `c-foot`, `c-links`, `c-chip`, `c-copy` | The one row under a reply: the links Relay adds (the chat's result line, made small; three, then "+N") and "Copy reply" at its end. Classes only. |
| `k-fresh` | The line across a thread where its agent was started fresh. Class only. |
| `k-files`, `k-flist`, `k-fitem`, `k-fpage` | The files of one thing as a narrow list beside the one that is open (a knowledge topic). Classes only. |
| `k-missing` | The small mark after a link's words when its file is not there. Class only. |
| `Code`, `Delta`, `FileRow` | A commit or branch name; lines added and removed; one changed file. |
| `k-hrow-says`, `k-hrow-new` | The Lead page's Done row (stage 5): its line is the slice's one sentence of what it does now, up to two lines; a small dot in Relay's accent before the time while the owner has not opened it. Classes only. |
| `k-card`, `k-pop`, `k-compose` | Surfaces for a thing with parts of its own: a bordered card with no padding, what opens over the page from a button, and where a message is written. Classes only. |
| `Empty`, `Hint` | "Nothing here", in a line; small print. |
| `Line`, `Stack` | Things side by side; things one under another. |

Rules that go with them:

- **Panels are never nested.** One level only.
- **A path is never wrapped.** A file shows its name first and its folder quietly under it.
- **Lines added and removed are always green and red**, wherever they appear.
- **A closed panel that holds what is open is opened for it, and can still be closed.** It stays closed until something else in it is opened.
- **An answer is never a button cut short.** A question's answers are rows, one to a row, the full width, wrapping; side by side only what is a short verb ("Approve", "Try again").
- **"Review plan" is always in the bar of a slice and of a milestone.** It opens a chat with Lead about that plan, to talk it through or have it changed. Nothing is built from it.

## Sizes and colours

Everything is sized and coloured from one set of tokens at the top of `kit.css`.

| Kind | Tokens |
| --- | --- |
| Corners | `--k-r-sm` 6px (a control), `--k-r-md` 9px (a container), `--k-r-pill` |
| Text | `--k-t-xs` 11, `--k-t-sm` 12, `--k-t-md` 13, `--k-t-lg` 16, `--k-t-xl` 22 |
| Space | `--k-s-1` 4 to `--k-s-5` 24 |
| Surfaces | Relay's colour tokens, tinted: `--k-head`, `--k-card`, `--k-line`, `--k-sel`. |

**Colours come from Relay's tokens, `--r-*`, in `webview/app/theme.css`,** and from nothing else. No stylesheet
names a `--vscode-*` colour.

- **In VS Code** the tokens are the editor's own colours, so Relay follows its theme, light or dark.
- **In the Relay app** they come from one of four dark themes, chosen in Settings › General: Original (grey, with
  indigo; the default), Graphite (warm greys, with rose), Midnight (deep blue, with teal) and Carbon (near black,
  with lilac). Each theme sets every token and Relay's accent; its values are the approved mock-up's
  (`docs/design/relay-app.html`). The window opens in the chosen theme and follows a change at once.
- **In the app the window is layered, not flat** (owner's decision 8): the menu and the list share one darker
  base; the open page is a slightly lighter panel floating on it, with rounded corners and a soft shadow; the
  selected row and menu item lift a little; cards and buttons have a faint top highlight. A narrow window stays
  flat. The rules are at the end of `theme.css`.
- **The app has no right column** (decision 7): what it held is under the page.
- **The app's frame** (the look pass, approved 2026-11-26 from a mock-up of the real screen): a sidebar of 220px
  with the project at its top, each section as its icon and its name, Settings and the version at its foot; the
  list beside it; the page floating with 8px round it and its content in a centred column.

### Lists and pages (both VS Code and the app)

- **A group in a list is plain** (`Panel plain`): no box, a quiet heading with what it holds always said on its
  right ("1 to decide", "2 at work", "27 slices"), its rows straight on the base.
- **A row is a dot, its title and one line.** The dot is how it stands (a spinner while it is worked on); the
  line is its milestone and what is happening. The word for how it stands is the same as everywhere (`standingOf`).
- **A page about one thing starts with where it belongs and how it stands in one quiet line** (a small chip), then
  its name large, then its outcome; then a thin line of steps (Plan — Build — Test — Review — Merging — Done); then
  underlined tabs.
- **One main button a page, in its bar.** Nothing below repeats it. There is no New chat button: the project has its one conversation, and a chat with one agent starts from that agent's page.
- **A slice's Overview shows its plan as lists:** the whole plan file first, on its own row (it opens in Relay's
  viewer), then its checks (a slice of the new core), then its tasks.
- **Running the product is its own section, App Preview** (named Product until 2026-11-29, then Run), not a card on the Lead page.

### How something stands

Four colours, each with one meaning, the same on every screen.

| Colour | Means | Token |
| --- | --- | --- |
| Amber | It needs the owner | `--k-needs` |
| Blue, with a spinner | It is being worked on | `--k-work` |
| Green | It is done | `--k-done` |
| Red | It went wrong | `--k-bad` |

Grey is "still to come". Relay's indigo marks what is selected, and the one primary button.

## The words

- **A slice's steps are named exactly:** Plan, Build, Test, Check, Merged (the last says "Merging" while Relay adds it; a done slice's chip says Done). No step is the owner's. The Board's columns are To do, In progress, Failed, Done. A check's size is shown quietly as its pill (`CheckBadge`) on the Board, the Roadmap and the slice's page, and at its step in Activity ("Check: Small").
- **A slice has one status line**, the same wherever it is shown: "Build · try 2 of 3, fixing what the review asked for".
- **The word is "try"**, not "round" or "attempt".
- **Plain words, the owner's side of the screen.** "Merged into your branch", not "landed". No jargon the owner did
  not use first.
- **A button says what happens:** "Release", "Not yet", "Fix it with Lead", "Try the release again", "Carry on now", "Build it again", "Drop the slice".
- **Whether a project can be built is one line**, in Settings › General under "Relay's new core": "Ready to build ·
  checked 2h ago · installs and its tests pass in 23 s", "Checking it can be built…", or "Not ready" and what is
  missing. A slice that waits for it says "Waiting until the project can be built: see Relay's note".
- **"Needs you" is short.** It holds exactly: a question (yellow), a milestone ready to release (teal, "Release"), a usage limit that stopped work (violet, "Usage limit") and a failure Relay could not settle (red). Never a
  suggestion of Relay's own: that is a note in the conversation. A "Needs you" page shows the thing to decide, never
  chat history.
- **The running state has four words:** "Running", "Starting", "Could not start", "Not running": the same on the
  Lead page's pill and on App Preview. Running is said of a product that is up, whoever started it.

## Keeping it this way

`webview/app/kit/kit.test.ts` runs with the other tests and fails the build when:

1. the kit's own styles write a corner, a text size or a colour by hand, not from a token;
2. the screens' stylesheet (`app.css`) gains a box, badge, button, tab, panel or label of its own, or a new corner
   or text size.

What `app.css` still had of its own when the kit was made is listed in `webview/app/kit/baseline.json`. Nothing
may be added to that list. When a screen is moved onto the kit, the list is shrunk with
`KIT_BASELINE=write node scripts/runtime-test.mjs --grep "The kit"`.

### Adding or changing a screen

1. Build it from the pieces above. If a piece is missing, add it to the kit and to the gallery first.
2. Put its name and buttons in the page bar. Keep to two buttons with words.
3. Run `npm run kit:gallery` if the kit changed, and look at the page in light and dark.
4. Design first: the owner sees a mock-up or the gallery before a screen they use is replaced.

## What still has a shape of its own

Every screen takes its buttons, chips, tabs, labels, boxes, corners and text sizes from the kit. `baseline.json`
lists no piece of a screen's own any more: only six corner shapes (a chat bubble's, a bar's) and five text sizes
that are relative to the text around them.

A few things are built on a kit surface but keep a layout of their own, because nothing else is shaped like them:

- A job in a chat (`k-card jc`), with its folding rows.
- The message box (`k-compose`) and the pickers that open from it (`k-pop`).
- The command bar (`k-pop`).
- The picture of the branches in Git.
