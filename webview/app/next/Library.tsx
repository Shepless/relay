import { useState } from "react";
import type { Dashboard } from "../../../src/shared/contracts/dashboard";
import type { Session } from "../../../src/shared/contracts/journal";
import type { KnowledgeTopic } from "../../../src/shared/contracts/knowledge";
import type { Subscription } from "../../../src/shared/contracts/subscriptions";
import type { TeamAgent } from "../../../src/shared/contracts/team";
import type { Bridge } from "../bridge";
import {
  SubscriptionCard,
  subActions,
  tightest,
} from "../cockpit/Subscriptions";
import { Feedback, useFeedback } from "../feedback";
import { useQuery } from "../query";
import { liveStates, useTeam } from "../team/TeamTab";
import { chatTitle } from "../../../src/shared/title";
import { Icon, ago } from "../ui";
import { PanelSection, SidePanel, type PanelSubject } from "./SidePanel";
import { Mark, statusOfWork, type Status } from "./status";

export const KINDS = ["Agent", "Knowledge", "AI tool", "Past chat"] as const;
export type LibraryKind = (typeof KINDS)[number];

/** One thing in the Library: an agent, a knowledge topic, an AI tool or a past chat. */
export interface LibraryItem {
  key: string;
  kind: LibraryKind;
  status: Status;
  title: string;
  meta: string;
  /** A chat's: when it last changed, for picking old ones to delete. */
  at?: number;
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The chats picked by "Older than a week": not changed for a week, and no agent at work in them. */
export function oldChats(items: LibraryItem[], now: number): string[] {
  return items
    .filter(
      (item) =>
        item.kind === "Past chat" &&
        item.status !== "work" &&
        item.at !== undefined &&
        now - item.at > WEEK,
    )
    .map((item) => item.key);
}

/** What deleting several chats did, in words. */
export function deletedSaid(result: {
  deleted: number;
  kept: string[];
  problem: string | null;
}): { text: string; bad: boolean } | undefined {
  if (result.problem) {
    return { text: result.problem, bad: true };
  }
  if (!result.deleted && !result.kept.length) {
    return undefined;
  }
  const deleted = result.deleted
    ? `Deleted ${result.deleted} chat${result.deleted === 1 ? "" : "s"}.`
    : "";
  const kept = result.kept.length
    ? ` Not deleted: ${result.kept.map((line) => line.replace(/\.?$/, ".")).join(" ")}`
    : "";
  return { text: `${deleted}${kept}`.trim(), bad: result.kept.length > 0 };
}

/** Everything the Library lists, from what Relay already knows: agents, knowledge, AI tools, past chats. */
export function libraryItems(input: {
  agents: TeamAgent[];
  topics: KnowledgeTopic[];
  subs: Subscription[];
  chats: Session[];
  dashboard?: Dashboard;
  now: number;
}): LibraryItem[] {
  const live = liveStates(input.dashboard);
  return [
    ...input.agents.map((agent): LibraryItem => ({
      key: `agent:${agent.name}`,
      kind: "Agent",
      status: live.has(agent.name)
        ? statusOfWork(live.get(agent.name) as never)
        : "idle",
      title: agent.name,
      meta: [
        agent.description,
        `${agent.runsOn}${agent.model ? ` · ${agent.model}` : ""}`,
        agent.access === "read" ? "read only" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
    ...input.topics.map((topic): LibraryItem => ({
      key: `topic:${topic.name}`,
      kind: "Knowledge",
      status:
        topic.upkeep.state === "running"
          ? "work"
          : topic.toCheck.length
            ? "needs"
            : "done",
      title: topic.title,
      meta:
        topic.upkeep.state === "running"
          ? `Being ${topic.upkeep.kind === "deep" ? "researched" : "checked"}`
          : topic.toCheck.length
            ? `Out of date: ${topic.toCheck[0].text}`
            : `Up to date${topic.verified ? ` · checked ${topic.verified}` : ""}${topic.owners.length ? ` · given to ${topic.owners.join(", ")}` : ""}`,
    })),
    ...input.subs.map((sub): LibraryItem => {
      const top = tightest(sub.limits);
      const used = Math.round(top?.usedPercent ?? 0);
      return {
        key: `tool:${sub.name}`,
        kind: "AI tool",
        status: sub.working ? "work" : used >= 85 ? "needs" : "done",
        title: sub.name,
        meta: [
          top
            ? `${used}% of ${top.label.toLowerCase()} used`
            : "Usage not known",
          sub.working ? `${sub.working} working` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    }),
    ...input.chats
      .filter((session) => !session.parentSessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 200)
      .map((session): LibraryItem => ({
        key: `chat:${session.id}`,
        kind: "Past chat",
        status: session.doneAt
          ? "done"
          : session.state === "working" || session.state === "starting"
            ? "work"
            : session.state === "needs_user"
              ? "needs"
              : "idle",
        title: chatTitle(session) || "Untitled chat",
        meta: `${session.agentName} · ${session.doneAt ? "done" : "open"} · ${ago(session.updatedAt, input.now)}`,
        at: session.updatedAt,
      })),
  ];
}

/** The items a search and a kind leave: every word of the search in its title or what it says. */
export function filterLibrary(
  items: LibraryItem[],
  query: string,
  kind: LibraryKind | "All",
): LibraryItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(
    (item) =>
      (kind === "All" || item.kind === kind) &&
      words.every((word) =>
        `${item.title} ${item.meta}`.toLowerCase().includes(word),
      ),
  );
}

/**
 * The Library: what you look up now and then, in one list: agents, knowledge, AI tools and past chats,
 * searched and filtered. Each opens in the side panel; adding one is a button at the top.
 */
export function Library({
  bridge,
  dashboard,
  now,
}: {
  bridge: Bridge;
  dashboard: Dashboard | undefined;
  now: number;
}) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<LibraryKind | "All">("All");
  const [opened, setOpened] = useState<string | undefined>();
  // Picking chats to delete: which are picked (by their Library key)
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const feedback = useFeedback();
  const team = useTeam(bridge);
  const knowledge = useQuery(
    bridge,
    async () => {
      const answer = await bridge.host("host.knowledge.get", {});
      return answer.ok ? answer.value : undefined;
    },
    { topics: ["knowledge", "team"] },
  ).value;
  const subs = useQuery(
    bridge,
    async () => {
      const answer = await bridge.host("host.subs.get", {});
      return answer.ok ? answer.value : undefined;
    },
    {
      topics: ["subs", "team"],
      tables: ["usage_limits", "sessions"],
      everyMs: 800,
    },
  ).value;
  const chats = useQuery(
    bridge,
    async () => {
      const answer = await bridge.request("sessions.list", {});
      return answer.ok ? answer.value : undefined;
    },
    { tables: ["sessions"], everyMs: 1000 },
  ).value;
  const items = libraryItems({
    agents: team?.agents ?? [],
    topics: knowledge?.topics ?? [],
    subs: subs ?? [],
    chats: chats ?? [],
    dashboard,
    now,
  });
  const shown = filterLibrary(items, query, picking ? "Past chat" : kind);
  // (a chat deleted meanwhile is no longer picked)
  const pickedNow = [...picked].filter((key) =>
    items.some((item) => item.key === key),
  );
  const pick = (keys: string[], on: boolean) =>
    setPicked(
      (current) =>
        new Set(
          on
            ? [...current, ...keys]
            : [...current].filter((key) => !keys.includes(key)),
        ),
    );
  const stopPicking = () => (setPicking(false), setPicked(new Set()));
  const deletePicked = () =>
    void bridge
      .host("host.deleteChats", {
        sessionIds: pickedNow.map((key) => key.slice("chat:".length)),
      })
      .then((answer) => {
        if (!answer.ok) {
          feedback.tell(answer);
          return;
        }
        const said = deletedSaid(answer.value);
        if (said) {
          (said.bad ? feedback.fail : feedback.done)(said.text);
        }
        if (answer.value.deleted) {
          stopPicking();
        }
      });
  const subject = opened
    ? subjectOf(opened, {
        bridge,
        agents: team?.agents ?? [],
        topics: knowledge?.topics ?? [],
        subs: subs ?? [],
        chats: chats ?? [],
        tell: feedback.tell,
      })
    : undefined;
  return (
    <div className="library-next">
      <div className="lib-add">
        <button
          type="button"
          className="btn sm"
          onClick={() => void bridge.host("host.openAgent", {})}
        >
          <Icon name="person-add" /> New agent
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() => void bridge.host("host.knowledge.create", {})}
        >
          <Icon name="new-folder" /> New knowledge topic
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() =>
            void bridge
              .host("host.subs.add", {})
              .then((answer) => feedback.tell(answer))
          }
        >
          <Icon name="add" /> Add an AI tool
        </button>
      </div>
      <label className="lib-search">
        <Icon name="search" />
        <input
          id="library-search"
          value={query}
          placeholder="Search agents, knowledge, AI tools and past chats"
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="lib-kinds" role="group" aria-label="Show">
        {(["All", ...KINDS] as const).map((option) => (
          <button
            type="button"
            key={option}
            aria-pressed={kind === option}
            onClick={() => setKind(option)}
          >
            {option === "All"
              ? "All"
              : option === "Past chat"
                ? "Past chats"
                : option === "Knowledge"
                  ? "Knowledge"
                  : `${option}s`}
          </button>
        ))}
      </div>
      {kind === "Past chat" || picking ? (
        <div className="lib-pick">
          {picking ? (
            <>
              <span className="sp-note">{pickedNow.length} picked</span>
              <button
                type="button"
                className="link"
                onClick={() =>
                  pick(
                    shown
                      .filter((item) => item.status !== "work")
                      .map((item) => item.key),
                    true,
                  )
                }
              >
                All shown
              </button>
              <button
                type="button"
                className="link"
                title="Chats not changed for a week, with no agent at work in them"
                onClick={() => pick(oldChats(items, now), true)}
              >
                Older than a week
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="btn sm danger"
                disabled={!pickedNow.length}
                onClick={deletePicked}
              >
                <Icon name="trash" /> Delete {pickedNow.length || ""}
              </button>
              <button type="button" className="btn sm" onClick={stopPicking}>
                Done
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn sm"
              onClick={() => (setPicking(true), setOpened(undefined))}
            >
              <Icon name="trash" /> Delete old chats…
            </button>
          )}
        </div>
      ) : null}
      {!opened && feedback.said ? (
        <div className="lib-said">
          <Feedback said={feedback.said} />
        </div>
      ) : null}
      <div className="lib-list">
        {shown.map((item) =>
          picking ? (
            <label
              key={item.key}
              className={`lib-row picking${item.status === "work" ? " busy" : ""}`}
              title={
                item.status === "work"
                  ? "An agent is working in this chat. Stop it first."
                  : undefined
              }
            >
              <input
                type="checkbox"
                checked={pickedNow.includes(item.key)}
                disabled={item.status === "work"}
                onChange={(event) => pick([item.key], event.target.checked)}
              />
              <Mark of={item.status} />
              <span className="lib-title">{item.title}</span>
              <span className="lib-meta">{item.meta}</span>
            </label>
          ) : (
            <button
              type="button"
              key={item.key}
              className="lib-row"
              onClick={() => setOpened(item.key)}
            >
              <Mark of={item.status} />
              <span className="lib-title">{item.title}</span>
              <span className="lib-kind">{item.kind}</span>
              <span className="lib-meta">{item.meta}</span>
            </button>
          ),
        )}
        {!shown.length ? (
          <p className="lane-empty">
            {items.length ? "Nothing matches." : "Loading…"}
          </p>
        ) : null}
      </div>
      <SidePanel
        subject={subject ? { ...subject, said: feedback.said } : undefined}
        onClose={() => (setOpened(undefined), feedback.clear())}
      />
    </div>
  );
}

/** One Library thing in the side panel, from the latest data. */
function subjectOf(
  key: string,
  data: {
    bridge: Bridge;
    agents: TeamAgent[];
    topics: KnowledgeTopic[];
    subs: Subscription[];
    chats: Session[];
    tell(answer: { ok: boolean }, done?: string): boolean;
  },
): PanelSubject | undefined {
  const [kind, ...rest] = key.split(":");
  const id = rest.join(":");
  const { bridge } = data;
  if (kind === "agent") {
    const agent = data.agents.find((candidate) => candidate.name === id);
    return agent
      ? {
          kind: "Agent",
          title: agent.name,
          status: "idle",
          actions: [
            {
              label: "Edit",
              icon: "edit",
              run: () =>
                void bridge.host("host.openAgent", { name: agent.name }),
            },
          ],
          body: (
            <>
              {agent.description ? (
                <PanelSection title="What it does">
                  {agent.description}
                </PanelSection>
              ) : null}
              <PanelSection title="Runs on">
                {[
                  agent.runsOn,
                  agent.model,
                  agent.effort,
                  agent.access === "read"
                    ? "read only"
                    : agent.access === "ask"
                      ? "asks first"
                      : "auto",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </PanelSection>
              {agent.handoffs.length ? (
                <PanelSection title="Hands work to">
                  {agent.handoffs.join(", ")}
                </PanelSection>
              ) : null}
              {agent.knowledge.length ? (
                <PanelSection title="Knows">
                  {agent.knowledge.join(", ")}
                </PanelSection>
              ) : null}
              {agent.fallbacks.length ? (
                <PanelSection title="When its allowance runs low">
                  {agent.fallbacks.join(", ")}
                </PanelSection>
              ) : null}
            </>
          ),
        }
      : undefined;
  }
  if (kind === "topic") {
    const topic = data.topics.find((candidate) => candidate.name === id);
    return topic
      ? {
          kind: `Knowledge · ${topic.scope === "project" ? "this project" : "every project"}`,
          title: topic.title,
          status:
            topic.upkeep.state === "running"
              ? "work"
              : topic.toCheck.length
                ? "needs"
                : "done",
          actions: [
            {
              label: "Open",
              icon: "book",
              run: () =>
                void bridge.host("host.openTopic", { name: topic.name }),
            },
            {
              label: "Quick check",
              icon: "check",
              run: () =>
                void bridge
                  .host("host.knowledge.refresh", {
                    name: topic.name,
                    kind: "quick",
                  })
                  .then((answer) =>
                    data.tell(answer, "A quick check has started."),
                  ),
            },
            {
              label: "Research it",
              icon: "search",
              run: () =>
                void bridge
                  .host("host.knowledge.refresh", {
                    name: topic.name,
                    kind: "deep",
                  })
                  .then((answer) =>
                    data.tell(answer, "Deep research has started."),
                  ),
            },
          ],
          body: (
            <>
              {topic.description ? (
                <PanelSection title="What it covers">
                  {topic.description}
                </PanelSection>
              ) : null}
              <PanelSection title="Where it stands">
                {topic.toCheck.length
                  ? topic.toCheck.map((issue) => issue.text).join(" ")
                  : `Up to date${topic.verified ? `, checked ${topic.verified}` : ""}.`}
              </PanelSection>
              <PanelSection title="Given to">
                {topic.everyone
                  ? "Every agent"
                  : topic.owners.length
                    ? topic.owners.join(", ")
                    : "Agents whose task touches what it covers"}
              </PanelSection>
              <PanelSection title="Used">{`${topic.given} time${topic.given === 1 ? "" : "s"}, ${topic.files} file${topic.files === 1 ? "" : "s"}`}</PanelSection>
            </>
          ),
        }
      : undefined;
  }
  if (kind === "tool") {
    const sub = data.subs.find((candidate) => candidate.name === id);
    return sub
      ? {
          kind: "AI tool",
          title: sub.name,
          status: sub.working ? "work" : "done",
          actions: [
            {
              label: "Read usage again",
              icon: "refresh",
              run: () =>
                void bridge
                  .request("usage.refresh", {})
                  .then((answer) => data.tell(answer)),
            },
          ],
          body: (
            <SubscriptionCard
              sub={sub}
              reading={false}
              open
              actions={subActions(bridge)}
            />
          ),
        }
      : undefined;
  }
  if (kind === "chat") {
    const chat = data.chats.find((candidate) => candidate.id === id);
    return chat
      ? {
          kind: "Chat",
          title: chatTitle(chat) || "Untitled chat",
          status: chat.doneAt ? "done" : "idle",
          actions: [
            {
              label: "Open",
              icon: "comment",
              run: () =>
                void bridge.host("host.openChat", { sessionId: chat.id }),
            },
            ...(chat.doneAt
              ? [
                  {
                    label: "Open it again",
                    run: () =>
                      void bridge
                        .request("session.setDone", {
                          sessionId: chat.id,
                          done: false,
                        })
                        .then((answer) =>
                          data.tell(answer, "It is open again."),
                        ),
                  },
                ]
              : []),
            {
              label: "Delete",
              icon: "trash",
              danger: true,
              run: () =>
                void bridge
                  .host("host.deleteChat", { sessionId: chat.id })
                  .then((answer) => data.tell(answer)),
            },
          ],
          body: (
            <PanelSection title="With">{`${chat.agentName}, in ${chat.cwd ?? "the project"}`}</PanelSection>
          ),
        }
      : undefined;
  }
  return undefined;
}
