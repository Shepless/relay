import type { Subscription } from "../../../src/shared/contracts/subscriptions";
import {
  LimitBar,
  VersionBlock,
  tightest,
  type SubscriptionActions,
} from "../cockpit/Subscriptions";
import { Icon, ago } from "../ui";
import { Mark, type Status } from "./status";
import type { PanelSubject } from "./SidePanel";

const KIND_ICON: Record<string, string> = {
  claude: "sparkle",
  antigravity: "rocket",
  codex: "terminal",
  generic: "plug",
};

/** Where one subscription stands: a limit reached is a problem, one nearly reached needs you, agents at work are working. */
export function subStatus(sub: Subscription): Status {
  if (
    sub.limits.some(
      (row) => row.status === "rejected" || row.usedPercent >= 100,
    )
  ) {
    return "prob";
  }
  if ((tightest(sub.limits)?.usedPercent ?? 0) >= 85) {
    return "needs";
  }
  return sub.working ? "work" : sub.limits.length ? "done" : "idle";
}

/** Where they all stand together: the worst of them. */
export function subsStatus(subs: Subscription[]): Status {
  const all = subs.map(subStatus);
  return (
    (["prob", "needs", "work", "done"] as const).find((status) =>
      all.includes(status),
    ) ?? "idle"
  );
}

/** One subscription in the drawer: folded to a line (its status and fullest limit) until opened; then who is signed in, every limit with when it starts again, who runs on it, and the rest folded again. */
export function SubDetail({
  sub,
  now,
  reading,
  actions,
}: {
  sub: Subscription;
  now: number;
  reading: boolean;
  actions: SubscriptionActions;
}) {
  const read = Math.max(0, ...sub.limits.map((row) => row.updatedAt));
  const top = tightest(sub.limits);
  const reached = sub.limits.filter(
    (row) => row.status === "rejected" || row.usedPercent >= 100,
  );
  const account = sub.account
    ? [
        sub.account.label,
        sub.account.email,
        sub.account.plan ? `${sub.account.plan} plan` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <details className="sd-sub" aria-label={sub.name}>
      <summary className="sd-head">
        <span className="sd-chev">
          <Icon name="chevron-right" />
        </span>
        <Mark of={subStatus(sub)} />
        <Icon name={KIND_ICON[sub.kind] ?? "plug"} />
        <b>{sub.name}</b>
        {sub.working ? (
          <span className="pill tone-working">{sub.working} working</span>
        ) : null}
        {sub.version.trying ? (
          <span className="pill tone-working">Updating…</span>
        ) : sub.version.kind === "fixed" && sub.version.available ? (
          <span className="pill tone-waiting">Update available</span>
        ) : null}
        <span className="spacer" />
        {top ? (
          <span
            className="sub-top"
            title={`${top.label}: ${Math.round(top.usedPercent)}% used`}
          >
            <span
              className={`bar ${top.usedPercent >= 90 ? "full" : top.usedPercent >= 70 ? "high" : ""}`}
            >
              <i
                style={{
                  width: `${Math.min(100, Math.max(0, top.usedPercent))}%`,
                }}
              />
            </span>
            <b>{Math.round(top.usedPercent)}%</b>
          </span>
        ) : (
          <span className="hint">
            {sub.usageSupported ? "not read yet" : "not reported"}
          </span>
        )}
      </summary>
      <div className="sd-body">
        {account ? <div className="sd-account">{account}</div> : null}
        {reached.length ? (
          <div className="sd-warn" role="status">
            {reached.map((row) => row.label).join(" and ")} used up. Below is
            when it starts again.
          </div>
        ) : null}
        <div className="sd-limits">
          {sub.limits.length ? (
            [...sub.limits]
              .sort((a, b) => b.usedPercent - a.usedPercent)
              .map((row) => <LimitBar key={row.label} row={row} />)
          ) : (
            <div className="sub-note">
              {sub.usageSupported
                ? reading
                  ? "Reading…"
                  : "Usage not read yet."
                : `${sub.name} does not tell Relay how much is used.`}
            </div>
          )}
        </div>
        {sub.limits.length ? (
          <div className="sd-read">
            Read {ago(read, now)}
            {sub.usageSupported ? (
              <button
                type="button"
                className="link"
                disabled={reading}
                onClick={() => actions.refresh(sub.kind)}
              >
                {reading ? "Reading…" : "Read again"}
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="sd-agents">
          <span className="sub-label">Agents on it</span>
          {sub.agents.length ? (
            <span className="tags">
              {sub.agents.map((agent) => (
                <span key={agent} className="tag">
                  {agent}
                </span>
              ))}
            </span>
          ) : (
            <span className="sub-note">None yet.</span>
          )}
        </div>
        <details className="sd-more">
          <summary>Version, models and sign-in</summary>
          <VersionBlock sub={sub} actions={actions} />
          <div className="sub-section">
            <div className="sub-label">
              Models
              <button
                type="button"
                className="icon-btn"
                title="Ask it again what models it offers. This costs nothing."
                aria-label={`Read the models of ${sub.name} again`}
                disabled={sub.modelsState === "reading"}
                onClick={() => actions.readModels(sub.name)}
              >
                <Icon name="refresh" />
              </button>
            </div>
            {sub.models.length ? (
              <div className="tags">
                {sub.models.map((model) => (
                  <span key={model.id} className="tag" title={model.id}>
                    {model.label}
                  </span>
                ))}
              </div>
            ) : (
              <div className="sub-note">
                {sub.modelsState === "reading"
                  ? "Asking it what models it offers…"
                  : sub.modelsState === "failed"
                    ? "It could not be asked. It may need signing in."
                    : "Not read yet."}
              </div>
            )}
          </div>
          <div className="sub-section">
            <div className="sub-label">Started with</div>
            <code className="command">{sub.command}</code>
          </div>
          <div className="sub-actions">
            <button
              type="button"
              className="btn sm"
              onClick={() => actions.signIn(sub.name)}
            >
              <Icon name="key" /> Sign in
            </button>
            <button type="button" className="btn sm" onClick={actions.edit}>
              <Icon name="settings-gear" /> Edit
            </button>
            <button
              type="button"
              className="btn sm danger"
              onClick={() => actions.remove(sub.name)}
            >
              <Icon name="trash" /> Remove
            </button>
          </div>
        </details>
      </div>
    </details>
  );
}

/**
 * The subscriptions drawer, opened from the usage meters at the top: every AI tool Relay runs agents on,
 * the closest to its limit first, each with all its limits, when they start again, and who runs on it.
 */
export function subsSubject(input: {
  subs: Subscription[] | undefined;
  now: number;
  reading: boolean;
  actions: SubscriptionActions;
  add(): void;
  readAll(): void;
}): PanelSubject {
  const subs = [...(input.subs ?? [])].sort(
    (a, b) =>
      (tightest(b.limits)?.usedPercent ?? -1) -
      (tightest(a.limits)?.usedPercent ?? -1),
  );
  const working = subs.reduce((sum, sub) => sum + sub.working, 0);
  return {
    kind: "Subscriptions",
    title: subs.length
      ? `${subs.length} AI tool${subs.length === 1 ? "" : "s"}${working ? ` · ${working} agent${working === 1 ? "" : "s"} at work` : ""}`
      : "No AI tools yet",
    status: subsStatus(subs),
    actions: [
      {
        label: input.reading ? "Reading…" : "Read usage again",
        icon: "refresh",
        run: input.readAll,
      },
      { label: "Add an AI tool", icon: "add", run: input.add },
    ],
    body: !input.subs ? (
      <p className="sp-note">Loading…</p>
    ) : subs.length ? (
      <div className="sd-list">
        {subs.map((sub) => (
          <SubDetail
            key={sub.name}
            sub={sub}
            now={input.now}
            reading={input.reading}
            actions={input.actions}
          />
        ))}
      </div>
    ) : (
      <p className="sp-note">
        A subscription is an AI tool, such as Claude Code, that Relay runs
        agents on. Add one to start.
      </p>
    ),
  };
}

const SHORT: Record<string, string> = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
};

/**
 * The subscriptions at a glance, in the footer: each AI tool with its status and its fullest limit
 * (amber near the limit, red when used up). A click opens the drawer with the detail.
 */
export function SubsOverview({
  subs,
  open,
  onOpen,
}: {
  subs: Subscription[] | undefined;
  open: boolean;
  onOpen(): void;
}) {
  return (
    <button
      type="button"
      className="rn-subs"
      aria-expanded={open}
      aria-label="Subscriptions: usage in detail"
      title="How much of each AI tool's allowance is used. Click for the detail."
      onClick={onOpen}
    >
      {!subs ? <span className="sp-note">Reading subscriptions…</span> : null}
      {subs && !subs.length ? (
        <span className="rn-sub">
          <Icon name="plug" /> No AI tools yet: add one
        </span>
      ) : null}
      {(subs ?? []).map((sub) => {
        const top = tightest(sub.limits);
        const used = Math.round(top?.usedPercent ?? 0);
        const status = subStatus(sub);
        return (
          <span
            key={sub.name}
            className={`rn-sub${status === "prob" ? " used" : status === "needs" ? " hot" : ""}`}
            title={top ? `${sub.name}: ${top.label} ${used}% used` : sub.name}
          >
            <Mark of={status} />
            {(subs ?? []).filter((other) => other.kind === sub.kind).length > 1
              ? sub.name
              : (SHORT[sub.kind] ?? sub.name)}
            {top ? (
              <>
                <span className="rn-bar">
                  <i style={{ width: `${Math.min(100, used)}%` }} />
                </span>
                {used}%
              </>
            ) : (
              <span className="sp-note">
                {sub.usageSupported ? "not read" : "—"}
              </span>
            )}
          </span>
        );
      })}
      <span className="spacer" />
      <Icon name={open ? "chevron-down" : "chevron-up"} />
    </button>
  );
}
