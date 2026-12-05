import * as fs from "node:fs";
import * as path from "node:path";
import type { GitRunner } from "../git/Git";
import { removeTree } from "./clone";
import { gitSaid, hookless } from "./folder";
import { mergeCopyPath } from "./merge";

/**
 * A chat that only looks at the project works in a copy of its own, not in the project folder (the owner, 2026-12-05):
 * one clone of the project, kept beside the project's `merge`, `spare` and `baseline` copies, whose tracked files are set
 * to what is merged before each reply. What the agent makes there (untracked or ignored files) is left where it is; what
 * it commits, stashes or sets in git there stays in the copy. The clone shares the project's objects (`--shared`), so a
 * commit made in the project after the clone is there to be checked out with no fetch, and it has no remote to push to.
 */

/** Where a chat's copy is: a `look/<sessionId>` folder beside the project's other copies, which removing the project clears. */
export function lookCopyPath(
  home: string,
  project: string,
  sessionId: string,
): string {
  return path.join(
    path.dirname(mergeCopyPath(home, project)),
    "look",
    sessionId,
  );
}

/** Makes the copy, with nothing checked out yet. Says what went wrong, or nothing. */
export async function makeLookCopy(
  git: GitRunner,
  project: string,
  copy: string,
): Promise<string | undefined> {
  await fs.promises.mkdir(path.dirname(copy), { recursive: true });
  const given = hookless(git);
  const cloned = await given.run(project, [
    "clone",
    "-q",
    "--shared",
    "--no-checkout",
    project,
    copy,
  ]);
  if (cloned.code !== 0) {
    await removeTree(copy);
    return `a copy of the project could not be made: ${gitSaid(cloned)}`;
  }
  // (no way back to the project from the copy)
  await given.run(copy, ["remote", "remove", "origin"]);
  return undefined;
}

/** Sets the copy's tracked files to the commit, on a branch of its own. Says what went wrong, or nothing. */
export async function refreshLookCopy(
  git: GitRunner,
  copy: string,
  branch: string,
  commit: string,
): Promise<string | undefined> {
  const done = await hookless(git).run(copy, [
    "checkout",
    "-q",
    "--force",
    "-B",
    branch,
    commit,
  ]);
  return done.code === 0
    ? undefined
    : `the copy of the project could not be set to what is merged: ${gitSaid(done)}`;
}

/** Where a copy's scratch files live: beside it, removed with it. */
export function lookScratchPath(copy: string): string {
  return `${copy}.scratch`;
}

/** The environment that points a look-only agent's temporary files at its scratch folder. */
export function scratchEnv(copy: string): Record<string, string> {
  const scratch = lookScratchPath(copy);
  return { TMPDIR: scratch, TMP: scratch, TEMP: scratch };
}

/** Removes the scratch folders under a `look/` folder that have no copy beside them, or whose chat is gone (never `keep`). */
export async function sweepLookScratch(look: string, keep: string, exists?: (id: string) => boolean): Promise<void> {
  const names = await fs.promises.readdir(look).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.scratch')) {
      continue;
    }
    const id = name.slice(0, -'.scratch'.length);
    if (id !== keep && (!fs.existsSync(path.join(look, id)) || (exists && !exists(id)))) {
      await removeTree(path.join(look, name));
    }
  }
}

export async function removeLookCopy(copy: string): Promise<void> {
  await removeTree(copy);
}

export interface LookCopies {
  /** The folder a chat's tool opens in (made if it is not there), or nothing for a chat that has no copy. */
  ready(session: {
    id: string;
    cwd?: string | null;
  }): Promise<string | undefined>;
  /** Sets the chat's copy to what is merged. False when the copy had to be made again: its tool is to be started again. */
  refresh(session: { id: string; cwd?: string | null }): Promise<boolean>;
  remove(session: { id: string; cwd?: string | null }): Promise<void>;
}

/** The copies of the chats `wanted` picks, for a Relay home; `mainOf` names the project's main branch. */
export function lookCopies(deps: {
  home: string;
  git: GitRunner;
  wanted(session: { id: string; cwd?: string | null }): boolean;
  mainOf(project: string): Promise<string | undefined>;
  /** Whether a chat still exists; without it a scratch folder goes only when its copy is gone. */
  exists?(id: string): boolean;
}): LookCopies {
  const swept = new Set<string>();
  const where = (session: {
    id: string;
    cwd?: string | null;
  }): string | undefined =>
    session.cwd && deps.wanted(session)
      ? lookCopyPath(deps.home, session.cwd, session.id)
      : undefined;
  const set = async (project: string, copy: string): Promise<void> => {
    const main = await deps.mainOf(project);
    const commit = main
      ? (
          await deps.git.run(project, [
            "rev-parse",
            "-q",
            "--verify",
            `refs/heads/${main}^{commit}`,
          ])
        ).stdout.trim()
      : "";
    if (!main || !commit) {
      throw new Error("the project has no main branch Relay can find");
    }
    const problem = await refreshLookCopy(deps.git, copy, main, commit);
    if (problem) {
      throw new Error(problem);
    }
  };
  // (a folder that is not a git repository has nothing to copy: its chat starts there, as before; a plain check, so its start waits for nothing)
  const copyable = async (project: string): Promise<boolean> =>
    fs.existsSync(path.join(project, ".git"));
  const make = async (project: string, copy: string): Promise<void> => {
    const problem = await makeLookCopy(deps.git, project, copy);
    if (problem) {
      throw new Error(problem);
    }
    // (a copy with a clone but no checkout would be handed out empty by the next `ready`: it goes if it cannot be set)
    await set(project, copy).catch(async (error) => {
      await removeTree(copy);
      throw error;
    });
  };
  return {
    async ready(session) {
      const copy = where(session);
      if (copy && !(await copyable(session.cwd as string))) {
        return undefined;
      }
      if (copy && !swept.has(path.dirname(copy))) {
        swept.add(path.dirname(copy));
        await sweepLookScratch(path.dirname(copy), session.id, deps.exists).catch(() => undefined);
      }
      if (copy && !fs.existsSync(path.join(copy, ".git"))) {
        await removeTree(copy);
        await make(session.cwd as string, copy);
      }
      if (copy) {
        await fs.promises.mkdir(lookScratchPath(copy), { recursive: true });
      }
      return copy;
    },
    async refresh(session) {
      const copy = where(session);
      if (!copy || !(await copyable(session.cwd as string))) {
        return true;
      }
      if (!fs.existsSync(path.join(copy, ".git"))) {
        await removeTree(copy);
        await make(session.cwd as string, copy);
        return false;
      }
      await set(session.cwd as string, copy);
      return true;
    },
    async remove(session) {
      if (session.cwd) {
        const copy = lookCopyPath(deps.home, session.cwd, session.id);
        await removeLookCopy(copy);
        await removeTree(lookScratchPath(copy));
      }
    },
  };
}

/** The chats that get a copy: not Relay's own, not one that may change the project, and in a project on the new core. */
export function lookCopiesOf(deps: {
  home: string;
  git: GitRunner;
  /** Asked when a chat is looked at, as the journal and the new core are made after this is. */
  parts(): {
    journal: {
      getSession(
        id: string,
      ):
        | {
            id: string;
            cwd?: string | null;
            worktreeId?: string | null;
            runner?: { mayChange?: boolean } | null;
          }
        | undefined;
      isInternal(id: string): boolean;
    };
    newCore: {
      looksOnly(session: {
        cwd?: string | null;
        worktreeId?: string | null;
      }): boolean;
      mainOf(project: string): Promise<string | undefined>;
    };
  };
}): LookCopies {
  const wanted = (chat: { id: string }): boolean => {
    const { journal, newCore } = deps.parts();
    const session = journal.getSession(chat.id);
    return (
      !!session &&
      !journal.isInternal(session.id) &&
      !session.runner?.mayChange &&
      newCore.looksOnly(session)
    );
  };
  return lookCopies({
    home: deps.home,
    git: deps.git,
    wanted,
    mainOf: (project) => deps.parts().newCore.mainOf(project),
    exists: (id) => !!deps.parts().journal.getSession(id),
  });
}
