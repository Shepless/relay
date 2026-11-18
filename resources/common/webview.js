// Helpers shared by every Relay webview page (loaded before the page's own script):
// window.RelayUI = { esc, icon, MARK, syncMarks, elapsed, askUntil, getApi, pane }.
// @ts-check
(function () {
  /** Text made safe for innerHTML. @param {unknown} s */
  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c] || c,
    );

  /** A codicon. @param {string} name */
  const icon = (name) =>
    `<i class="codicon codicon-${esc(name)}" aria-hidden="true"></i>`;

  /** The Relay mark, animated while an agent works (styles in common/base.css). */
  const MARK =
    '<span class="relay-mark" aria-hidden="true"><svg viewBox="0 0 16 16"><path class="a1" d="M11.02 3.52A5.4 5.4 0 0 1 13.39 7.62"/><path class="a2" d="M10.37 12.85A5.4 5.4 0 0 1 5.63 12.85"/><path class="a3" d="M2.61 7.62A5.4 5.4 0 0 1 4.98 3.52"/></svg></span>';

  /**
   * Keep the Relay marks turning smoothly: a redraw makes new marks, whose animation would
   * restart at zero. Each one starts where a never-redrawn mark would be (page time).
   * @param {ParentNode} el
   */
  function syncMarks(el) {
    const now = performance.now();
    el.querySelectorAll(".relay-mark svg").forEach((s) => {
      /** @type {SVGElement} */ (s).style.animationDelay = `-${now % 1600}ms`;
    });
    el.querySelectorAll(".relay-mark path").forEach((p) => {
      const offset = p.classList.contains("a2")
        ? 800
        : p.classList.contains("a3")
          ? 400
          : 0;
      /** @type {SVGElement} */ (p).style.animationDelay =
        `-${(now + offset) % 1200}ms`;
    });
  }

  /** "8s", "1m 05s", "1h 02m". @param {number} ms */
  function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) {
      return `${s}s`;
    }
    const m = Math.floor(s / 60);
    if (m < 60) {
      return `${m}m ${String(s % 60).padStart(2, "0")}s`;
    }
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  }

  /**
   * Tell the extension the page is ready, and ask again every second until `hasState()`
   * (a page rebuilt while the extension was busy can miss the first answer).
   * @param {{ postMessage(m: unknown): void }} vscode @param {() => boolean} hasState
   */
  function askUntil(vscode, hasState) {
    vscode.postMessage({ type: "ready" });
    const again = setInterval(() => {
      if (hasState()) {
        clearInterval(again);
      } else {
        vscode.postMessage({ type: "ready" });
      }
    }, 1000);
  }

  /** @type {any} */ let api;
  /**
   * The page's VS Code API. `acquireVsCodeApi()` throws when called twice in one document, and
   * the Cockpit loads several page scripts into one: every script gets it from here.
   */
  function getApi() {
    // @ts-ignore acquireVsCodeApi is provided by VS Code
    if (!api) {
      api = acquireVsCodeApi();
    }
    return api;
  }

  /**
   * One page script's share of the document. Standalone (a page of its own) it is the plain
   * VS Code API and `#root`. In the Cockpit (`<body data-cockpit>`) every script shares one
   * document and one message channel, so a pane draws into `#<name>-root`, tags what it posts
   * with `pane: <name>`, hears only messages tagged with its name, and keeps its own slice of
   * the page state.
   * @param {string} name
   */
  function pane(name) {
    const vscode = getApi();
    const shared = document.body.hasAttribute("data-cockpit");
    const root = /** @type {HTMLElement} */ (
      document.getElementById(`${name}-root`) ?? document.getElementById("root")
    );
    return {
      root,
      /** @param {any} m */
      postMessage: (m) => vscode.postMessage(shared ? { ...m, pane: name } : m),
      getState: () =>
        shared
          ? ((vscode.getState() ?? {}).panes ?? {})[name]
          : vscode.getState(),
      /** @param {any} s */
      setState: (s) => {
        if (!shared) {
          vscode.setState(s);
          return;
        }
        const all = vscode.getState() ?? {};
        vscode.setState({ ...all, panes: { ...(all.panes ?? {}), [name]: s } });
      },
      /** Messages for this pane, as `{ data }` like a message event. @param {(e: { data: any }) => void} fn */
      onMessage: (fn) =>
        window.addEventListener("message", (e) => {
          if (!shared || e.data?.pane === name) {
            fn({ data: e.data });
          }
        }),
    };
  }

  /**
   * Report a page script error to the extension (logged there), so a blank page says why. Only
   * the error's own text (cut short), the script's file name and the line: never page content.
   * @param {unknown} message @param {unknown} [source] @param {unknown} [line]
   */
  function reportError(message, source, line) {
    try {
      getApi().postMessage({
        type: "pageError",
        message: String(message ?? "").slice(0, 200),
        source:
          String(source ?? "")
            .split("/")
            .pop()
            ?.slice(0, 80) ?? "",
        line: Number(line) || 0,
      });
    } catch {
      /* (no VS Code API: nothing to report to) */
    }
  }
  window.addEventListener("error", (e) =>
    reportError(e.message, e.filename, e.lineno),
  );
  window.addEventListener("unhandledrejection", (e) =>
    reportError(
      e.reason instanceof Error ? e.reason.message : e.reason,
      "promise",
    ),
  );

  /** @type {any} */ (window).RelayUI = {
    esc,
    icon,
    MARK,
    syncMarks,
    elapsed,
    askUntil,
    getApi,
    pane,
  };
})();
