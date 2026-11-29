# What Relay is

Relay is a VS Code extension that runs a team of AI coding agents for you. You say what you want built. Relay
plans it with you, builds it in small pieces, tests and reviews each piece, and merges the finished work into
your project.

This page says what Relay is for and how the work flows, in the words Relay itself uses on screen. How it is
built is in [how-relay-works.md](how-relay-works.md).

## Who it is for

Relay is for an owner who directs the work and judges the result, and who does not have to read or write code.
The owner decides what should be built, looks at each slice once it is in, and gives the go for each release. Agents do the
building, and other agents review the code.

Relay runs on the AI tools the owner already pays for (for example Claude Code or Antigravity). It has no
service of its own, uses no API keys of its own, and sends nothing anywhere. Chats and records stay on the
owner's computer. Plans, reports and knowledge are plain files in the project's `.relay` folder.

## The goals

Relay has nine product goals. They are the test for any change to it.

1. Speed and efficiency: work is not held up waiting, and agents are sent only what they need.
2. Ready-made agents that can be changed: Relay comes with a team, and each agent is a file the owner can edit.
3. Agents that work together: one agent can hand work to others and hear back.
4. Planning a roadmap and its slices, and building them.
5. Knowledge that keeps itself up to date.
6. Knowledge given to an agent when its task needs it, and not otherwise.
7. Seeing what agents do, and why.
8. Seeing clearly who handed what to whom.
9. Solid foundations: nothing lost, stuck or doubled, including when the window is closed mid-work.

## The words

- **Roadmap**: the whole plan for a project. It is a list of milestones.
- **Milestone**: one stage of the roadmap, made of one or more slices. For a calculator, a milestone might be
  "Basic arithmetic".
- **Slice**: one small piece of work with one outcome, for example "Add and subtract two numbers".
- **Plan** (of a slice): a file that says the outcome in one sentence, the checks that say what done means, and
  the tasks in order. It is written before any code.
- **Check**: one sentence that can be shown to be true or not, such as "2 + 3 shows 5". Each check says what kind
  of proof it needs: tests, in the product, or by hand.
- **Agent**: one member of the team, with a role. Relay comes with Lead, Architect, Coder, Reviewer,
  UIDesigner, Researcher, Writer and Security (no Tester: the Coder writes the tests and Relay runs them).
  **Lead** is the agent in charge: it plans the work and decides who does what.
- **Builder** and **reviewers**: the agent that builds a slice, and the agents that read its code afterwards.
- **Branch** and **worktree**: git's words. A branch is a separate line of work. A worktree is a separate copy
  of the project's folder for one branch, so work on it cannot disturb the owner's own folder.

## The workflow

1. **A roadmap is planned.** The owner plans it with Lead. Lead writes the milestones.
2. **A milestone is broken into slices.** Each slice gets a plan: its outcome, its checks and its tasks.
3. **The owner starts each build**, from the Roadmap, the Board or the slice's page (or asks Lead to). Nothing is
   agreed first: a plan with its checks written is ready to build.
4. **The slice is built on its own branch**, in its own worktree, cut from its milestone's branch. Slices that
   do not depend on each other can be built at the same time.
5. **It is tested.** Relay runs the project's tests itself, on exactly what the builder left.
6. **Its code is reviewed.** The reviewers read the code and rule on each check. If the tests fail or a reviewer
   asks for changes, the slice goes back to its builder for another try (three tries unless the agent's file
   says otherwise).
7. **It is merged** into the project, by Relay. Merged is what "done" means, and nothing else. The owner reviews
   it from Done (see "Merge first, review after" below), and the knowledge that covers what it changed is checked
   and corrected by itself.
8. **The milestone is released** when every one of its slices is merged: Relay prepares the release, and the
   owner's go is the final approval.

The same steps repeat for the next slice and the next milestone.

### What the owner asked for

The workflow is the owner's own definition, and the test any change to it is held to:

1. Plan a full roadmap.
2. Break the roadmap into milestones.
3. Break a milestone into one or more slices of work.
4. Work on slices, in parallel where possible. Each slice has its own git worktree. When it is approved it is
   merged by itself, with clashes settled by itself. When it is merged, it is done.
5. Keep going in the same workflow.
6. A clear screen through the whole process, with what is known about a slice in one place.
7. A clear, simple result in the chat: did the slice succeed or fail, and why.
8. Clear, simple receipts.

## The phases of a slice

A slice is always in exactly one phase. These are the only words Relay uses for where a slice is.

| Phase | What it means |
| --- | --- |
| Plan | Its outcome and checks are written. Nothing is built yet. |
| Build | Its builder is working on it, on the slice's own branch. |
| Test | Relay is running the project's tests on what was built. |
| Check | One independent check, sized to the change (Small, Normal, UI or Risky): does each check have a test that really proves it, and did it pass? |
| Merged | Relay adds it to the project ("Merging" while that happens). Done means merged. |

Nothing in a slice's way is the owner's: a slice that passes its tests and its check is merged, and they look at it
once it is in. Its milestone's release is the last step (below).

A slice that stops is **Failed**, always with one reason. A failed slice says what went wrong, what was already
tried, and what the owner can do about it.

## Needs you

"Needs you" is the short list of things only the owner can settle. Relay keeps it short on purpose. It holds:

- a question an agent has asked (several asked at once are answered together, as one);
- a milestone that is ready to release: the owner's go is the final approval;
- a usage limit that has stopped work: which AI tool is out, who stopped, and when it starts again;
- a slice or a release that failed and that Relay could not settle after its own tries.

There is no plan to agree, no review or approval before a merge, no merge to start and no commit to make first.

Each is answered where it is listed. What Relay itself suggests about setting the project up (how its builds are
tested, what a build's copy needs) is not in this list: it is a quiet note in the conversation with Lead, with its
buttons and "Not now". A question Lead itself asks in that conversation is answered there too.

Everything else carries on by itself. In particular, what agents write under `.relay/` (a roadmap, slice plans,
knowledge) is added to the project without asking; the owner deletes what they do not want.

## Merge first, review after; release is yours

A slice that passes its tests and its check is merged. The owner reviews it from Done: what was asked, what it does
now, its proof, and by running the product. **Request changes** makes a new slice that follows it; **Revert** makes
one that takes it back out. They are never asked to read code.

When a milestone's last slice is merged, Relay prepares its release: the notes (a line for each slice, from what it
does now), the version it would be, and what the project's own way of releasing will run. The owner's go is the
final approval: **Release**, or **Not yet**. Two settings, each a project's own and off by default (Settings ›
Approvals): **Release by itself** (Relay releases without the card, and says so afterwards) and **Open pull
requests instead of merging** (each slice is put up as a pull request, so the project's own checks decide the merge).

Knowledge keeps itself up to date: after a slice is merged, the topics that cover what it changed are checked and
corrected by an agent, with nothing for the owner to answer. There are no workflows besides this one.

## What agents may do

How far an agent may go is one setting per agent, with three levels.

| Level | What it means |
| --- | --- |
| Auto (the default) | The agent changes files without asking. |
| Read only | The agent looks, runs commands and reports back. It may not change files. |
| Asks | Each thing the agent wants to do is a card for the owner to answer. |

Across the whole of Relay, `relay.permissions` is `auto` by default: agents get on with the work and the owner is
not asked to allow each step. Set to `ask`, each permission an agent asks for is a card.

## The screens

Relay always opens filling its window. A rail on the left picks a section: Project, Run, Roadmap, Board,
Knowledge, Git, Agents and Subscriptions, with Settings at the bottom.

- **Project** is one page: the project's one conversation with Lead, and beside it where the project is (what
  needs you, what is being worked on, what was done this week, its milestones). The conversation is permanent:
  each project has exactly one, and it is never renamed or deleted. Older chats, and chats with one agent alone,
  open from "Earlier chats" at its head; there is no list of chats on the rail.
- **Run** is where the project's own product is started, stopped and looked at.
- **Roadmap** and **Board** are the plan: this is where a slice is built and a milestone planned.

A long conversation does not wear out. Beside the message box Relay shows how full Lead's memory is, and "Start
fresh" starts Lead again with a summary of the conversation and the project as it stands; Relay does this by
itself when the memory is nearly full. Nothing leaves the thread, and Lead can read earlier messages back.

How the screens look and how they speak is in [how Relay should look and feel](look-and-feel.md).

## What Relay does not do

- It does not push to a remote, and it does not commit the owner's own uncommitted work unless the owner presses
  "commit first" and gives the message.
- It does not ask the owner to read code.
- It does not record screenshots of the running product as evidence. That stage of the design is parked; a
  check "in the product" is judged by the owner looking at the running product.
