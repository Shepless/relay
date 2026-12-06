import { findSlice } from '../roadmap/Roadmap';
import { recordsInProject } from '../runtime/records';
import { recordsShown, type PlanHost } from './planTypes';

/**
 * Chats with the agent in charge (`ask`, a slice's build `start`) and which of them are planning what; and the
 * plan service's methods that open one to plan (Review plan, Plan a milestone, Make the roadmap).
 */
export function planAsk(host: PlanHost) {
  const { env, runtime } = host;
  // Which chat is planning what ('' is the roadmap itself). Kept until that chat stops working.
  const PLANNING = 'relay.plan.planning';
  let planning = env.state.get<Record<string, string>>(PLANNING) ?? {};
  const planningNow = (key: string): string | null => {
    const sessionId = planning[key.toLowerCase()];
    const session = sessionId ? runtime.journal.getSession(sessionId) : undefined;
    // Still planning while it works, or while it waits for the user to answer something it asked
    const asking = !!session && (session.state === 'needs_user' || runtime.journal.openQuestions(session.id).length > 0);
    if (sessionId && !asking && !runtime.chatBusy(sessionId)) {
      planning = Object.fromEntries(Object.entries(planning).filter(([, id]) => id !== sessionId));
      env.state.set(PLANNING, planning);
      return null;
    }
    return sessionId ?? null;
  };

  /** Starts a chat with the agent in charge and gives it its first message. */
  /** The chat the last `ask` opened. */
  let asked: string | undefined;
  const ask = async (text: string, title: string, what?: string, /** Said in the project's own chat, where the owner already talks to the agent in charge, not in a chat of its own. */ here = false): Promise<string | null> => {
    asked = undefined;
    const root = host.rootOf();
    const agent = host.lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to give this to. Add one on the Agents page.';
    }
    const opened = here ? await runtime.request('project.chat', { cwd: root, agentName: agent }) : await runtime.request('session.open', { agentName: agent, cwd: root });
    if (!opened.ok) {
      return opened.error.issues[0] || 'The agent could not be started.';
    }
    // (in the app the records are outside the project: the agent is told where they really are)
    const sent = await runtime.request('session.send', { sessionId: opened.value.id, text: recordsInProject(root) ? text : text.replace(/(^|[\s`("'])\.relay\//g, `$1${recordsShown(root)}/`) });
    if (here && !sent.ok) {
      // (the project's chat failed or was cut off, and is the owner's to resume: nothing was handed over)
      return 'Lead\'s chat is not running. Open Project, resume it, and try this again.';
    }
    asked = opened.value.id;
    // (named for what it is for, so it can be told apart on the Dashboard and in History; the project's chat has no name)
    if (!here) {
      await runtime.request('session.setTitle', { sessionId: opened.value.id, title });
    }
    if (what !== undefined) {
      planning = { ...planning, [what.toLowerCase()]: opened.value.id };
      env.state.set(PLANNING, planning);
      host.changed();
    }
    host.openChat(opened.value.id);
    return null;
  };

  const start = async (specPath: string, title: string): Promise<string | null> => {
    const root = host.rootOf();
    const agent = host.lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to build it. Add one on the Agents page.';
    }
    const answer = await runtime.request('slice.start', { specPath, cwd: root, agentName: agent });
    if (!answer.ok) {
      return answer.error.issues[0] || 'The slice could not be started.';
    }
    // The chat is named after the slice it builds, not after the instruction Relay gave it
    // (the slice is on Relay's Slices list from here on, with its chat one click away: no tab is opened for it)
    await runtime.request('session.setTitle', { sessionId: answer.value.sessionId, title: `Build: ${title}` });
    return null;
  };
  return {
    planningNow,
    ask,
    start,
    /** The chat the last `ask` opened. */
    asked: (): string | undefined => asked,
    acts: {
      /** "Review plan" on a slice: a chat with the agent in charge about its plan. The owner talks it through, or says what to change and the agent edits the file. */
      refine(specPath: string): Promise<string | null> {
        const root = host.rootOf();
        const title = (root && findSlice(host.load(root).roadmap, specPath)?.slice.title) || specPath;
        // (a plan in Relay's store is changed with the tools: its page is written by Relay, and a change made there is not read)
        const how = root && host.store.moved(root) ? `save the whole plan again with slice_save (milestone, slice "${specPath}", plan), never by editing the file, and keep its form:` : 'make it in that file and keep its form:';
        return ask(
          [
            `I want to go over the plan of the slice "${title}", at ${specPath}. Read it first.`,
            `Then ask me, in one short question, what I want to look at or change. If I ask a question about it, answer from the plan and the code. If I ask for a change, ${how} an Outcome in one sentence, its Acceptance checks (each one something that can be shown to be met, keeping the ids of the ones that stay), and its Tasks. Leave the task and check boxes as they are: they are ticked by the agents that do the work.`,
            'Do not build anything, and do not start a build. If the plan changed, tell me in a sentence or two what is different. I build it from Relay myself.',
          ].join('\n\n'),
          `Plan: ${title}`,
        );
      },
      /** "Review plan" on a milestone: a chat with the agent in charge about the milestone, its slices and their plans. */
      reviewMilestone(id: string): Promise<string | null> {
        const root = host.rootOf();
        const milestone = root ? host.load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
        if (!milestone) {
          return Promise.resolve('That milestone is no longer in the plan.');
        }
        return ask(
          [
            root && host.store.moved(root)
              ? `I want to go over the milestone "${milestone.title}" (${id}). Read it with roadmap_item (milestone "${id}"), and each of its slices' plans with roadmap_item too: where each stands is what those and roadmap_status say, and nothing else.`
              : `I want to go over the milestone "${milestone.title}" (${id}). Read .relay/milestones/${id}/roadmap.md and the plans of its slices beside it. Where each slice stands is what roadmap_status and roadmap_item say, never what those files say.`,
            `Then ask me, in one short question, what I want to look at or change. If I ask about it, answer from its plans and the code. If I ask for a change (a slice added, split, reordered or reworded), ${root && host.store.moved(root) ? 'make it with slice_save and milestone_save (and slice_remove), never by editing those files: they are written by Relay from its store, and a change made in them is not read. Keep the form of the slices already there' : 'make it in those files, in the same form as the slices already there'}, and leave slices that are built or being built as they are unless I say otherwise.`,
            'Do not build anything, and do not start a build. If anything changed, tell me in a few lines what is different. New and changed slices appear on my Roadmap by themselves; I build them there.',
          ].join('\n\n'),
          `Plan: ${milestone.title || id}`,
        );
      },
      /** Has a milestone broken into slices: a roadmap for it, and a spec per slice with what "done" means. */
      planMilestone(id: string, title: string): Promise<string | null> {
        const root = host.rootOf();
        // A project whose plan is in Relay's store is planned with the tools: nothing is written under .relay/ by hand
        if (root && host.store.moved(root)) {
          return ask(
            [
              `Plan the milestone "${title}" (${id}) of this project's roadmap.`,
              `Have the Architect break it into slices that can each be built and checked on their own. Save each slice with slice_save, in the order they are built: milestone "${id}", its title, its plan, "depends" (the slices it needs first, by the file names slice_save gave them; leave it out when there are none) and "lanes" (the files or folders it changes). Relay builds slices side by side when their lanes do not meet, so two slices that change the same file must depend one on the other, and every slice must list its lanes. Each plan says what to build and where, and has these three sections. "## Outcome": one sentence, in the user's words, on what they will be able to do or see when it is done. "## Acceptance": the checks that say what done means, written before any code, one per line as "- [ ] A sentence that can be checked (proof: tests | id: short-name)". "proof" is how it is shown to be met: "tests" (a test covers it), "in the product" (it is seen in the running product) or "by hand"; "id" is a short name that stays the same when the sentence is reworded. "## Tasks": the work in order, as "- [ ] ..." lines, three to seven of them; its builder ticks them as it goes.`,
              'Read roadmap_status first. If the milestone is not on the roadmap yet, add it with milestone_save as part of this. This project\'s plan is kept in Relay\'s store: change it only with those tools, never by writing files under .relay/ (those pages are written by Relay, and a change made in them is not read). Do not build anything, and do not ask me whether to go ahead: what you save appears on my Roadmap by itself, and I build each slice from there. A choice I have to make about one slice belongs in that slice\'s plan, as a check or a note. End by telling me the slices in a short list.',
            ].join('\n\n'),
            `Plan: ${title || id}`,
            id,
          );
        }
        return ask(
          [
            `Plan the milestone "${title}" (${id}) of this project's roadmap in .relay/roadmap.md.`,
            `Have the Architect break it into slices that can each be built and checked on their own. Write the milestone's roadmap to .relay/milestones/${id}/roadmap.md as a checklist of its slices in order, and one spec per slice in that same folder. Write each line of the checklist exactly like this: "- [ ] \`02-name.md\` Title (depends: \`01-other.md\` | lanes: src/parser/**, test/parser.test.js)". "depends" names the slices it needs first (leave it out when there are none). "lanes" names the files or folders it changes. Relay builds slices side by side when their lanes do not meet, so two slices that change the same file must depend one on the other, and every slice must list its lanes. Write each spec before, or straight after, the line that lists it. Each spec says what to build and where, and has these three sections. "## Outcome": one sentence, in the user\'s words, on what they will be able to do or see when it is done. "## Acceptance": the checks that say what done means, written before any code, one per line as "- [ ] A sentence that can be checked (proof: tests | id: short-name)". "proof" is how it is shown to be met: "tests" (a test covers it), "in the product" (it is seen in the running product) or "by hand"; "id" is a short name that stays the same when the sentence is reworded. "## Tasks": the work in order, as "- [ ] ..." lines, three to seven of them; its builder ticks them as it goes.`,
            'Read roadmap_status first. If the milestone is not in .relay/roadmap.md yet, add it there as part of this. Do not build anything, and do not ask me whether to go ahead: what you write under .relay/ appears on my Roadmap by itself, and I build each slice from there. A choice I have to make about one slice belongs in that slice\'s plan, as a check or a note. End by telling me the slices in a short list.',
          ].join('\n\n'),
          `Plan: ${title || id}`,
          id,
        );
      },
      /** Starts a roadmap from a plan the project already keeps outside Relay (an implementation plan, say). */
      planRoadmapFrom: (file: string) =>
        ((root) => !!root && host.store.moved(root))(host.rootOf())
          ? ask(
              [
                `This project keeps its plan in ${file}. Turn it into a Relay roadmap.`,
                `Read ${file} first. Add each milestone with milestone_save: a title, a status and one line on what it is for (its purpose), following the plan's own order and grouping. Work the plan says is finished is a milestone with status shipped. The status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Do not change ${file} itself, and write nothing under .relay/: this project's plan is kept in Relay's store, and its pages are written by Relay.`,
                'Do not plan the milestones into slices and do not build anything. When they are saved, list the milestones for me, so I can check them on the Roadmap in Relay and plan the first one from there.',
              ].join('\n\n'),
              'Make the roadmap',
              '',
            )
          : ask(
          [
            `This project keeps its plan in ${file}. Turn it into a Relay roadmap.`,
            `Read ${file} first. Write .relay/roadmap.md: a title and its milestones, each with an id, a title, a status and one line on what it is for, following the plan's own order and grouping. Work the plan says is finished is a milestone with status shipped. Write each milestone exactly like this:\n\n## short-id: Title\n\n- status: active\n- One line on what it is for.\n\nThe status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Do not change ${file} itself.`,
            'Do not plan the milestones into slices and do not build anything. When it is written, list the milestones for me, so I can check them on the Roadmap in Relay and plan the first one from there.',
          ].join('\n\n'),
          'Make the roadmap',
          '',
        ),
      /** Starts a roadmap from nothing: the agent in charge asks what the project is for, then writes it. */
      planRoadmap: () =>
        ((root) => !!root && host.store.moved(root))(host.rootOf())
          ? ask(
              [
                'This project has no roadmap yet. Help me write one.',
                'First ask me, with ask_user, what I want this project to do next (two or three questions at most). Then add a short list of milestones with milestone_save, each with a title, a status and one line on what it is for (its purpose). Keep it to what we talked about. The status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Write nothing under .relay/: this project\'s plan is kept in Relay\'s store, and its pages are written by Relay.',
                'Do not build anything. What you save appears on my Roadmap by itself: tell me the milestones in a short list, and do not ask whether to go ahead.',
              ].join('\n\n'),
              'Plan the roadmap',
              '',
            )
          : ask(
          [
            'This project has no roadmap yet. Help me write one.',
            'First ask me, with ask_user, what I want this project to do next (two or three questions at most). Then write .relay/roadmap.md: a title and a short list of milestones, each with an id, a title, a status and one line on what it is for. Keep it to what we talked about. Write each milestone exactly like this:\n\n## short-id: Title\n\n- status: active\n- One line on what it is for.\n\nThe status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done).',
            'Do not build anything. When it is written it appears on my Roadmap by itself: tell me the milestones in a short list, and do not ask whether to go ahead.',
          ].join('\n\n'),
          'Plan the roadmap',
          '',
        ),
    },
  };
}
