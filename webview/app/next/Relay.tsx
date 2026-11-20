import { useEffect, useState } from "react";
import type { Work } from "../../../src/shared/contracts/dashboard";
import type {
  Plan,
  PlanMilestone,
  PlanSlice,
} from "../../../src/shared/contracts/plan";
import type { Bridge } from "../bridge";
import { useLive } from "../board/BoardView";
import { stepStatus, stepsOf, usePending } from "../cockpit/Cockpit";
import { subActions } from "../cockpit/Subscriptions";
import { useQuery } from "../query";
import { SubsOverview, subsSubject } from "./SubsDrawer";
import { useHealth } from "../cockpit/Health";
import { usePlan } from "../cockpit/Plan";
import { useSetup } from "../cockpit/Setup";
import { useFeedback, Feedback } from "../feedback";
import { Icon, elapsed, useNow } from "../ui";
import {
  HomeView,
  doneRows,
  needsYouRows,
  nextRows,
  workingRows,
  type InboxActions,
} from "./Home";
import {
  PanelSection,
  SidePanel,
  Timeline,
  type PanelSubject,
} from "./SidePanel";
import { PlanBoard, SpecText } from "./PlanBoard";
import { Library } from "./Library";
import { CommandBar, type Command } from "./CommandBar";
import { nextSlices } from "../cockpit/Plan";
import {
  Mark,
  Pip,
  SLICE_STEPS,
  slicePip,
  sliceStatus,
  statusOfWork,
  type Status,
} from "./status";

type Place = "home" | "plan" | "library";

/** Relay in the side bar: Home, Plan and Library. */
export function RelayRoot({ bridge }: { bridge: Bridge; popped?: boolean }) {
  return <Relay bridge={bridge} />;
}

/**
 * Relay, rebuilt: three places. Home is an inbox (what needs you, what is working, what is next, what
 * is done); Plan is the roadmap; Library holds agents, knowledge, AI tools and past chats. Anything
 * opens in the one side panel.
 */
export function Relay({ bridge }: { bridge: Bridge }) {
  const [place, setPlace] = useState<Place>("home");
  const [commanding, setCommanding] = useState(false);
  // (⌘K or Ctrl+K anywhere in Relay's side bar opens the command bar)
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommanding(true);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const dashboard = useLive(
    bridge,
    async () => {
      const answer = await bridge.request("dashboard.get", {});
      return answer.ok ? answer.value : undefined;
    },
    400,
  );
  const proposals =
    useLive(
      bridge,
      async () => {
        const answer = await bridge.request("proposals.list", {});
        return answer.ok ? answer.value : undefined;
      },
      1500,
    ) ?? [];
  const pending = usePending(bridge, dashboard);
  const plan = usePlan(bridge);
  const setup = useSetup(bridge);
  const health = useHealth(bridge);
  // What the side panel shows: which thing, not a copy of it, so it is drawn from the latest data and follows the work
  const [opened, setOpened] = useState<
    | { kind: "slice"; specPath: string }
    | { kind: "job"; sessionId: string }
    | { kind: "subs" }
    | undefined
  >();
  // (the subscriptions: their overview in the footer, their detail in the drawer it opens)
  const [reading, setReading] = useState(false);
  const subs = useQuery(
    bridge,
    async () => {
      const answer = await bridge.host("host.subs.get", {});
      return answer.ok ? answer.value : undefined;
    },
    {
      topics: ["subs", "team"],
      tables: ["usage_limits", "sessions"],
      everyMs: 1000,
    },
  ).value;
  const toggleSubs = () =>
    setOpened(opened?.kind === "subs" ? undefined : { kind: "subs" });
  const readUsage = (kind?: string) => {
    setReading(true);
    void bridge
      .request("usage.refresh", kind ? { runnerKind: kind } : {})
      .finally(() => setReading(false));
  };
  const feedback = useFeedback();
  const now = useNow(!!dashboard?.now.length);
  const minute = useNow(true, 60_000);
  // (asked for by "Set up this project": Home, where its steps are)
  useEffect(() => {
    if (setup.setup?.open) {
      setPlace("home");
    }
  }, [setup.setup?.openedAt]);

  const told = (answer: Parameters<typeof feedback.tell>[0], done?: string) => (
    feedback.tell(answer, done),
    pending.refresh()
  );
  const act: InboxActions = {
    openChat: (sessionId) => void bridge.host("host.openChat", { sessionId }),
    answer: (need, optionId) =>
      void bridge
        .request("session.answer", {
          sessionId: need.sessionId,
          questionId: need.questionId as string,
          answer: { optionId },
        })
        .then((answer) => told(answer)),
    decide: (need, option) =>
      void bridge
        .request("gate.resolve", {
          gateId: need.gateId as string,
          resolution: option,
        })
        .then((answer) => told(answer)),
    carryOn: (need) =>
      void bridge
        .request("session.resume", { sessionId: need.sessionId })
        .then((answer) => told(answer)),
    markDone: (sessionId) =>
      void bridge
        .request("session.setDone", { sessionId, done: true })
        .then((answer) => told(answer)),
    keepAll: (sessionId) =>
      void bridge
        .request("session.keep", { sessionId })
        .then((answer) => told(answer, "Kept.")),
    // (a job's work goes in the one safe way: combined with the project as it is now, tested, then added)
    addCopy: (worktree) => {
      feedback.done(
        "Adding it: combined with your project as it is now, and tested first…",
      );
      void (
        worktree.runId
          ? bridge.request("run.land", { runId: worktree.runId })
          : bridge.request("worktree.merge", {
              worktreeId: worktree.id,
              message: "Add a Relay job's changes",
            })
      ).then((answer) => {
        // (what adding did, not only that the request was answered: a clash, failing tests or files in the way are said)
        const result = answer.ok
          ? (answer.value as {
              state?: string;
              text?: string;
              files?: string[];
            })
          : undefined;
        if (
          result?.state &&
          result.state !== "added" &&
          result.state !== "nothing" &&
          result.state !== undefined &&
          "text" in result
        ) {
          feedback.fail(addedNot(result));
          pending.refresh();
          return;
        }
        told(
          answer,
          result?.state === "nothing"
            ? "There was nothing to add."
            : "Added to your project.",
        );
      });
    },
    discardCopy: (worktree) =>
      void bridge
        .request("worktree.remove", { worktreeId: worktree.id, discard: true })
        .then((answer) => told(answer, "Thrown away.")),
    agree: (specPath) => plan.actions.agree(specPath),
    openSpec: (specPath) => plan.actions.open(specPath),
    build: (specPath) => plan.actions.build(specPath, false),
    land: (specPath) => plan.actions.land?.(specPath),
    fixLanding: (specPath) => plan.actions.fixLanding?.(specPath),
    setupFix: (id) => setup.fix(id),
    setupLater: () => setup.hide(),
    copyHealth: health.copy,
    dismissHealth: health.clear,
    resolveProposal: (id, accept) =>
      void bridge
        .request("proposals.resolve", { id, accept })
        .then((answer) => told(answer)),
    stop: (sessionId) =>
      void bridge
        .request("session.stop", { sessionId })
        .then((answer) => told(answer)),
    openJob: (work) => setOpened({ kind: "job", sessionId: work.sessionId }),
    openSlice: (specPath) => setOpened({ kind: "slice", specPath }),
  };
  const works = [
    ...(dashboard?.now ?? []),
    ...(dashboard?.yourTurn ?? []),
    ...(dashboard?.recent ?? []),
  ];
  const openSlice =
    opened?.kind === "slice"
      ? findSlice(plan.plan, opened.specPath)
      : undefined;
  const openWork =
    opened?.kind === "job"
      ? works.find((work) => work.sessionId === opened.sessionId)
      : undefined;
  const subject =
    opened?.kind === "subs"
      ? {
          ...subsSubject({
            subs,
            now: Math.max(now, minute),
            reading,
            actions: subActions(bridge, readUsage),
            add: () =>
              void bridge
                .host("host.subs.add", {})
                .then((answer) => feedback.tell(answer)),
            readAll: () => readUsage(),
          }),
          said: feedback.said,
        }
      : openSlice
        ? sliceSubject(openSlice.slice, openSlice.milestone, act, bridge)
        : openWork
          ? jobSubject(openWork, now, bridge)
          : undefined;
  const closePanel = () => setOpened(undefined);
  const needs = needsYouRows(
    {
      dashboard,
      plan: plan.plan,
      setup: setup.setup,
      health: health.report,
      chats: pending.chats,
      copies: pending.copies,
      proposals,
    },
    act,
  );
  return (
    <div className="relay-next">
      <header className="rn-head">
        <span className="rn-brand">Relay</span>
        <span className="spacer" />
        <button
          type="button"
          className="rn-cmd"
          title="Do anything in Relay (⌘K)"
          onClick={() => setCommanding(true)}
        >
          <Icon name="search" /> ⌘K
        </button>
        <button
          type="button"
          className="icon-btn"
          title="New chat"
          aria-label="New chat"
          onClick={() => void bridge.host("host.newChat", {})}
        >
          <Icon name="add" />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Settings"
          aria-label="Settings"
          onClick={() => void bridge.host("host.openSettings", {})}
        >
          <Icon name="gear" />
        </button>
      </header>
      <nav className="rn-places" role="tablist">
        {(["home", "plan", "library"] as Place[]).map((id) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={place === id}
            onClick={() => (setPlace(id), closePanel())}
          >
            <Icon
              name={{ home: "home", plan: "milestone", library: "library" }[id]}
            />
            {{ home: "Home", plan: "Plan", library: "Library" }[id]}
            {id === "home" && needs.length ? (
              <span className="rn-badge">{needs.length}</span>
            ) : null}
          </button>
        ))}
      </nav>
      <div className="rn-body">
        {place === "home" ? (
          <HomeView
            needs={needs}
            working={workingRows(dashboard, now, act)}
            next={nextRows(plan.plan, act)}
            done={doneRows(plan.plan, dashboard, Math.max(now, minute), act)}
            onNewChat={() => void bridge.host("host.newChat", {})}
          />
        ) : null}
        {plan.asking ? (
          <div className="pb-ask" role="alert">
            <Mark of="needs" />
            <span>
              {plan.asking.why === "drifted"
                ? "This spec changed after it was agreed. Agents build exactly what an agreed spec says."
                : "This spec is not agreed yet. Agents build exactly what an agreed spec says."}
            </span>
            <button
              type="button"
              className="btn sm primary"
              onClick={() =>
                plan.actions.build(
                  (plan.asking as { specPath: string }).specPath,
                  true,
                )
              }
            >
              Agree it and build
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => plan.actions.cancel?.()}
            >
              Not now
            </button>
          </div>
        ) : null}
        {place === "plan" ? (
          plan.plan ? (
            <PlanBoard
              plan={plan.plan}
              actions={plan.actions}
              onSlice={(slice) =>
                setOpened({ kind: "slice", specPath: slice.specPath })
              }
            />
          ) : (
            <p className="empty">Loading…</p>
          )
        ) : null}
        {place === "library" ? (
          <Library
            bridge={bridge}
            dashboard={dashboard}
            now={Math.max(now, minute)}
          />
        ) : null}
      </div>
      {(feedback.said ?? plan.said) ? (
        <div className="rn-said">
          <Feedback said={feedback.said ?? plan.said} />
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            title="Close"
            onClick={feedback.clear}
          >
            <Icon name="close" />
          </button>
        </div>
      ) : null}
      <footer className="rn-foot">
        <SubsOverview
          subs={subs}
          open={opened?.kind === "subs"}
          onOpen={toggleSubs}
        />
      </footer>
      <SidePanel subject={subject} onClose={closePanel} />
      <CommandBar
        open={commanding}
        onClose={() => setCommanding(false)}
        commands={commandsOf({
          plan: plan.plan,
          works,
          act,
          go: (to) => (setPlace(to), closePanel()),
          bridge,
          subs: () => setOpened({ kind: "subs" }),
        })}
      />
    </div>
  );
}

/** A slice and its milestone, by spec path. */
export function findSlice(
  plan: Plan | undefined,
  specPath: string,
): { slice: PlanSlice; milestone: PlanMilestone } | undefined {
  for (const milestone of plan?.milestones ?? []) {
    const slice = milestone.slices.find(
      (candidate) => candidate.specPath === specPath,
    );
    if (slice) {
      return { slice, milestone };
    }
  }
  return undefined;
}

/** A job in the side panel: where it stands, its steps in order, and the chat and the job to open. */
export function jobSubject(
  work: Work,
  now: number,
  bridge: Pick<Bridge, "host" | "request">,
): PanelSubject {
  const steps = stepsOf(work);
  const status: Status = work.active ? "work" : statusOfWork(work.root.state);
  return {
    kind: "Job",
    title: work.title,
    status,
    actions: [
      {
        label: "Open the chat",
        icon: "comment",
        run: () =>
          void bridge.host("host.openChat", { sessionId: work.sessionId }),
      },
      ...(work.runId
        ? [
            {
              label: "Open the job",
              icon: "graph",
              run: () =>
                void bridge.host("host.openRun", {
                  runId: work.runId as string,
                }),
            },
          ]
        : []),
      ...(work.active
        ? [
            {
              label: "Stop",
              icon: "debug-stop",
              danger: true,
              run: () =>
                void bridge.request("session.stop", {
                  sessionId: work.sessionId,
                }),
            },
          ]
        : []),
    ],
    body: (
      <>
        <PanelSection title="Where it is">
          <Pip
            steps={steps
              .slice(-6)
              .map(
                (part) =>
                  (
                    ({
                      working: "work",
                      waiting: "needs",
                      failed: "prob",
                      done: "done",
                    }) as Record<string, Status>
                  )[stepStatus(part).tone] ?? "",
              )}
          />{" "}
          <span className="sp-note">
            {elapsed(work.startedAt, work.endedAt ?? now)}
          </span>
        </PanelSection>
        <PanelSection title="What happened">
          <Timeline
            entries={steps.map((part) => {
              const status = stepStatus(part);
              const node = part.nodes[0];
              return {
                status:
                  (
                    {
                      working: "work",
                      waiting: "needs",
                      failed: "prob",
                      done: "done",
                    } as Record<string, Status>
                  )[status.tone] ?? "idle",
                text: (
                  <>
                    {part.story ? (
                      <b>{part.story.title}</b>
                    ) : (
                      <b>{node?.agent}</b>
                    )}{" "}
                    · {status.word}
                  </>
                ),
                when: node?.startedAt
                  ? elapsed(node.startedAt, node.endedAt ?? now)
                  : undefined,
              };
            })}
          />
        </PanelSection>
      </>
    ),
  };
}

/** A slice in the side panel: its four steps, what it needs and unlocks, and the one thing to do next. */
export function sliceSubject(
  slice: PlanSlice,
  milestone: PlanMilestone,
  act: Pick<
    InboxActions,
    "agree" | "build" | "openSpec" | "fixLanding" | "land" | "openChat"
  >,
  bridge?: Bridge,
): PanelSubject {
  const status = sliceStatus(slice);
  const pip = slicePip(slice);
  const landing = slice.landing;
  const actions: PanelSubject["actions"] = [];
  if (landing && landing.state !== "waiting" && landing.state !== "adding") {
    actions.push(
      { label: "Have it fixed", run: () => act.fixLanding(slice.specPath) },
      { label: "Try adding again", run: () => act.land(slice.specPath) },
    );
  } else if (slice.status === "draft" || slice.status === "drifted") {
    actions.push({
      label: "Agree",
      icon: "check",
      run: () => act.agree(slice.specPath),
    });
  } else if (slice.status === "agreed" && !slice.blockedOn.length) {
    actions.push({
      label: "Build",
      icon: "play",
      run: () => act.build(slice.specPath),
    });
  }
  if (slice.hasSpec) {
    actions.push({
      label: "Read the spec",
      icon: "book",
      run: () => act.openSpec(slice.specPath),
    });
  }
  if (slice.report) {
    actions.push({
      label: "Report",
      icon: "output",
      run: () => act.openSpec(slice.report?.path as string),
    });
  }
  if (slice.sessionId) {
    actions.push({
      label: "Build chat",
      icon: "comment",
      run: () => act.openChat(slice.sessionId as string),
    });
  }
  return {
    kind: `Slice · ${milestone.title}`,
    title: slice.title,
    status,
    actions,
    body: (
      <>
        <PanelSection title="Where it is">
          <Pip steps={pip} />{" "}
          <span className="sp-note">
            {SLICE_STEPS.map(
              (step, index) => `${step}${pip[index] === "done" ? " ✓" : ""}`,
            ).join(" · ")}
          </span>
        </PanelSection>
        {landing && landing.state !== "waiting" ? (
          <PanelSection title="Adding it to the project">
            {landing.state === "adding"
              ? "Being added now."
              : landing.state === "clash"
                ? `It clashes with newer work in ${landing.files.join(", ")}. Nothing in your project was touched.`
                : landing.text || "It was not added."}
          </PanelSection>
        ) : null}
        {slice.blockedOn.length ? (
          <PanelSection title="Waits for">
            {slice.blockedOn.join(", ")}
          </PanelSection>
        ) : null}
        <PanelSection title="Done means">
          {slice.acceptance.total
            ? `${slice.acceptance.total} acceptance item${slice.acceptance.total === 1 ? "" : "s"}${slice.acceptance.met !== null ? `, ${slice.acceptance.met} met in its last report` : ""}`
            : "Its spec lists no acceptance items yet."}
        </PanelSection>
        {bridge && slice.hasSpec ? (
          <PanelSection
            title={
              slice.status === "draft" || slice.status === "drifted"
                ? "The spec, to read before agreeing"
                : "The spec"
            }
          >
            <SpecText bridge={bridge} specPath={slice.specPath} />
          </PanelSection>
        ) : null}
      </>
    ),
  };
}

/** What the command bar offers: what can be done now (build, agree, fix, open), then where to go. */
export function commandsOf(input: {
  plan: Plan | undefined;
  works: Work[];
  act: InboxActions;
  go(place: Place): void;
  bridge: Pick<Bridge, "host">;
  subs?(): void;
}): Command[] {
  const { plan, act } = input;
  const next = plan ? nextSlices(plan, 50) : [];
  return [
    {
      label: "New chat",
      hint: "Chat",
      icon: "add",
      run: () => void input.bridge.host("host.newChat", {}),
    },
    ...next
      .filter((entry) => entry.state !== "agree")
      .map((entry) => ({
        label: `Build: ${entry.slice.title}`,
        hint: entry.milestone.title,
        icon: "play",
        run: () => act.build(entry.slice.specPath),
      })),
    ...next
      .filter((entry) => entry.state === "agree")
      .map((entry) => ({
        label: `Agree the spec: ${entry.slice.title}`,
        hint: entry.milestone.title,
        icon: "check",
        run: () => (input.go("plan"), act.openSlice(entry.slice.specPath)),
      })),
    ...input.works
      .filter((work) => work.stage !== "done")
      .map((work) => ({
        label: `Open chat: ${work.title}`,
        hint: work.stage === "working" ? "Working" : "Your turn",
        icon: "comment",
        run: () => act.openChat(work.sessionId),
      })),
    { label: "Home", hint: "Go to", icon: "home", run: () => input.go("home") },
    {
      label: "Plan",
      hint: "Go to",
      icon: "milestone",
      run: () => input.go("plan"),
    },
    {
      label: "Library: agents, knowledge, AI tools, past chats",
      hint: "Go to",
      icon: "library",
      run: () => input.go("library"),
    },
    ...(input.subs
      ? [
          {
            label: "Subscriptions: usage in detail",
            hint: "AI tools",
            icon: "plug",
            run: input.subs,
          },
        ]
      : []),
    {
      label: "New agent",
      hint: "Library",
      icon: "person-add",
      run: () => void input.bridge.host("host.openAgent", {}),
    },
    {
      label: "Settings",
      hint: "Relay",
      icon: "gear",
      run: () => void input.bridge.host("host.openSettings", {}),
    },
  ];
}

/** Why a job's work was not added, in one message that names the files concerned. */
export function addedNot(result: {
  state?: string;
  text?: string;
  files?: string[];
}): string {
  const files = (result.files ?? []).join(", ");
  if (result.state === "clash") {
    return `It was not added: it clashes with newer work in ${files || "files added since"}.`;
  }
  if (result.state === "tests_failed") {
    return "It was not added: the tests fail once it is combined with your project.";
  }
  return `It was not added${files ? ` because of ${files}` : ""}. ${result.text ?? ""}`.trim();
}
