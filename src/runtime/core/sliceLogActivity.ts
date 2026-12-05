import type { ActivityEntry, ActivityKind, ActivityPart } from '../../shared/contracts/slices';
import { CHECK_WORD } from '../../shared/contracts/slices';
import { numberOf } from '../../shared/sliceTag';
import { goOf, heldOf, isWait, of, openSteps, plainSentence, reviewOf } from './sliceLogFacts';
import { WORKING, failedPart, listSaid, lowerFirst, mergeFixerOf, mergeSaid } from './sliceLogSaid';
import { copyLine, plainWhy } from './sliceLogSteps';
import { failedRun } from './sliceLogTimes';
import type { StepKey } from './sliceLogTimes';
import type { CoreState, LogData, LogEvent } from './sliceLogTypes';

// ---- The Activity ---------------------------------------------------------------------------------

const RELAY = { name: 'Relay', sessionId: null };
const YOU = { name: 'You', sessionId: null };
const words = (text: string): ActivityPart => ({ words: text });
const name = (text: string): ActivityPart => ({ name: text });
const code = (text: string): ActivityPart => ({ code: text });
const plainOf = (parts: ActivityPart[]) => parts.map((part) => ('words' in part ? part.words : 'name' in part ? part.name : 'code' in part ? part.code : 'commit' in part ? part.commit : `+${part.added} −${part.removed}`)).join('');
const filesWord = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
/** A slice's number, from its plan's file name ("09"). */
const tagFrom = (specPath: string | undefined) => (specPath ? numberOf({ specFile: specPath.split('/').pop() ?? '', specPath }, 0) : '');

/** What a run of the tests said: "· 12 passed", "· 3 failed, 205 passed (exit code 2)", "· failed (exit code 2): the backend's tests". */
function ranSaid(test: LogData['test']): string {
  const { exit, passed, failed, failures } = test;
  if (exit === 0) {
    return typeof passed === 'number' ? ` · ${passed} passed` : ' · passed';
  }
  const n = failures?.length || (typeof failed === 'number' && failed > 0 ? failed : 0);
  const part = failedPart(test);
  return ` · ${n ? `${n} failed${typeof passed === 'number' && passed ? `, ${passed} passed` : ''}` : 'failed'} (exit code ${exit ?? 'none'})${part ? `: the ${part}’s tests` : ''}`;
}
/** What unfolds from a failed run: the failing tests by name first (or that none could be named), then what the run left. */
function failedDetail(test: LogData['test']): string {
  const names = test.failures ?? [];
  const head = names.length ? `What failed:\n${names.slice(0, 20).map((one) => `- \`${one}\``).join('\n')}${names.length > 20 ? `\n- and ${names.length - 20} more` : ''}` : 'The failing test could not be named.';
  return `${head}${test.tail ? `\n\n\`\`\`\n${test.tail.slice(0, 2000)}\n\`\`\`` : ''}`;
}

/**
 * A slice's Activity, read from its event list alone: each thing that happened, under the step it happened in, in
 * order, with how long it took where that was measured. What is under way now ends it, its time counted from when it
 * began (`live`), and in a merge what comes after it (`ahead`). The same after a restart and after its chats are
 * deleted. `sessionOf` says which chat an agent's step was in, while that chat is kept. Each entry carries the step of
 * its timeline (`stage`) and its go at that step (`go`): `stepsOf` groups them.
 */
export function activityOfLog(events: readonly LogEvent[], sessionOf: (taskId: string) => string | null = () => null): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  let builds = 0;
  let tier = '';
  let round = 1;
  let state: CoreState = 'planned';
  let mergeRound = 1;
  let testingAt: number | null = null;
  let mergeTesting: LogEvent<'merge'> | null = null;
  let settling: ActivityEntry | null = null;
  let begun: LogEvent<'begun'> | undefined;
  const startedAt = new Map<string, number>();
  const checkStep = () => `Check${(CHECK_WORD as Record<string, string>)[tier] ? `: ${(CHECK_WORD as Record<string, string>)[tier]}` : ''}${round > 1 ? ` · round ${round}` : ''}`;
  let approved = false;
  const stepNow = () => (approved || state === 'merged' ? 'Merged' : state === 'testing' ? 'Test' : state === 'checking' ? checkStep() : 'Build');
  const stageNow = (): StepKey => (approved || state === 'merged' || state === 'released' ? 'merge' : state === 'testing' ? 'test' : state === 'checking' ? 'check' : 'build');
  const goAt = (stage: StepKey) => (stage === 'build' ? Math.max(1, builds) : stage === 'check' ? round : stage === 'merge' ? mergeRound : 1);
  type More = Partial<Pick<ActivityEntry, 'stage' | 'go' | 'took' | 'live' | 'ahead'>>;
  const add = (at: number, step: string, kind: ActivityKind, actors: ActivityEntry['actors'], parts: ActivityPart[], detail: ActivityEntry['detail'] = null, links: ActivityEntry['links'] = {}, more: More = {}): ActivityEntry => {
    const stage = more.stage ?? stageNow();
    const entry: ActivityEntry = { at, step, try: Math.max(1, builds), kind, actors, parts, text: plainOf(parts), detail, links, stage, go: more.go ?? goAt(stage), ...(more.took !== undefined ? { took: more.took } : {}), ...(more.live ? { live: true } : {}), ...(more.ahead ? { ahead: true } : {}) };
    out.push(entry);
    return entry;
  };
  const reword = (entry: ActivityEntry, parts: ActivityPart[]) => Object.assign(entry, { parts, text: plainOf(parts) });
  for (const event of events) {
    const at = event.at;
    switch (event.kind) {
      case 'begun':
        approved = false;
        mergeRound = 1;
        begun = event;
        break;
      case 'state':
        if (event.data.to === 'planned') {
          // (`why` names who put it back: you, or an agent such as Lead)
          add(at, stepNow(), 'note', [!event.data.why || event.data.why === 'You' ? YOU : { name: event.data.why, sessionId: null }], [words('put it back to Planned; its copy was removed')]);
        }
        state = event.data.to;
        approved = false;
        testingAt = state === 'testing' ? at : testingAt;
        break;
      case 'agent_started': {
        const { role, agent, reason, brief, taskId } = event.data;
        startedAt.set(taskId, at);
        const detail = brief ? { text: brief } : null;
        if (role === 'build') {
          builds++;
          const said =
            reason === 'tests' ? [words('sent it back to '), name(agent), words(' with the end of the tests\' output')] : reason === 'review' ? [words('sent it back to '), name(agent), words(' with what the check found')] : reason === 'small' ? [words('gave the small fixes to '), name(agent)] : reason === 'nochange' ? [words('asked '), name(agent), words(' again: nothing was changed')] : reason === 'replanned' ? [words('handed the new plan to '), name(agent)] : reason === 'clash' ? [words('asked '), name(agent), words(' to settle a clash')] : [words('handed the build to '), name(agent)];
          add(at, reason === 'tests' ? 'Test' : reason === 'review' || reason === 'small' ? checkStep() : 'Build', reason && reason !== 'build' && reason !== 'replanned' ? 'sentback' : 'handover', [RELAY], said, detail, {}, { stage: 'build' });
        } else if (role === 'review') {
          round = event.data.round ?? round;
          const ask = event.data.ask;
          add(at, checkStep(), 'handover', [RELAY], ask === 'verdict' ? [words('asked '), name(agent), words(' once more, for just its verdict')] : ask === 'fallback' ? [words('gave the check to '), name(agent), words(' instead: no verdict was given')] : round > 1 ? [words('asked '), name(agent), words(' to look again at its own findings')] : [words('handed the check to '), name(agent)], detail, {}, { stage: 'check' });
        } else if (role === 'does_now') {
          add(at, checkStep(), 'note', [RELAY], [words('asked '), name(agent), words(' what it does now, in one sentence')], null, {}, { stage: 'merge' });
        }
        // (an agent at work on the merge is said when its go ends, and while it is under way as the timeline's last line)
        break;
      }
      case 'agent_ended': {
        // (a builder that did not build it on purpose, or reported a failure, says so in a note of its own, with its words)
        if (event.data.why === 'declined' || event.data.why === 'reported_failed') {
          break;
        }
        const took = startedAt.has(event.data.taskId) ? at - (startedAt.get(event.data.taskId) as number) : null;
        const agent = { name: event.data.agent, sessionId: sessionOf(event.data.taskId) };
        if (event.data.role === 'merge' && event.data.ok) {
          const repair = event.data.step.startsWith('repair#');
          const entry = add(at, 'Merged', 'built', [agent], repair ? [words(`fixed it in its own copy${event.data.said ? `: ${event.data.said}` : ''}`)] : [words('worked on the clash in its own copy')], null, {}, { stage: 'merge', took });
          settling = repair ? null : entry;
        } else if (!event.data.ok && event.data.why !== 'no_verdict') {
          add(at, event.data.role === 'review' ? checkStep() : stepNow(), 'note', [RELAY], [name(event.data.agent), words(` did not finish (${plainWhy(event.data.why)}); Relay carries on`)], null, {}, event.data.role === 'merge' ? { stage: 'merge', took } : {});
        } else if (!event.data.ok) {
          add(at, checkStep(), 'note', [agent], [words('ended without a verdict')], null, {}, { stage: 'check' });
        }
        break;
      }
      case 'diff': {
        const builder = events.filter((one): one is LogEvent<'agent_ended'> => one.kind === 'agent_ended' && one.data.role === 'build' && one.seq < event.seq).at(-1);
        const actor = { name: builder?.data.agent ?? 'Its builder', sessionId: builder ? sessionOf(builder.data.taskId) : null };
        const given = events.filter((one): one is LogEvent<'agent_started'> => one.kind === 'agent_started' && one.data.role === 'build' && one.seq < event.seq).at(-1);
        const { reason, files, added, removed } = event.data;
        const did = files === 0 ? 'changed nothing' : reason === 'tests' ? 'fixed the failing tests' : reason === 'review' ? 'made the changes the check asked for' : reason === 'small' ? 'made the small fixes' : reason === 'clash' ? 'settled the clash' : 'built it';
        add(at, reason === 'small' || reason === 'review' ? checkStep() : 'Build', files === 0 ? 'note' : 'built', [actor], [words(did), ...(files ? [words(` · ${filesWord(files)} `), { added, removed }] : [])], files ? { files: event.data.paths.map((path) => ({ path, added: 0, removed: 0, why: null })) } : null, {}, { stage: 'build', took: given ? at - given.at : null });
        break;
      }
      case 'test': {
        const { command, exit, cannotStart, none, tail, merged } = event.data;
        const step = approved || merged ? 'Merged' : 'Test';
        const where = merged ? ' on the merged result' : '';
        const stage: StepKey = merged || approved ? 'merge' : 'test';
        const began = merged ? (mergeTesting?.at ?? null) : testingAt;
        const more: More = { stage, took: began !== null ? at - began : null };
        if (none) {
          add(at, step, 'note', [RELAY], [words('ran no tests: this project has none')], null, {}, more);
        } else if (cannotStart) {
          add(at, step, 'failed', [RELAY], [words('could not run '), code(command), words(`${where}: that is the project's set-up, not this slice`)], tail ? { text: `\`\`\`\n${tail.slice(-1500)}\n\`\`\`` } : null, {}, more);
        } else {
          // (what failed comes first in it: the failing tests by name, or that none could be named, then what the run left)
          add(at, step, exit === 0 ? 'passed' : 'failed', [RELAY], [words('ran '), code(command), words(`${where}${ranSaid(event.data)}`)], exit !== 0 ? { text: failedDetail(event.data) } : null, {}, more);
        }
        if (merged) {
          mergeTesting = null;
          mergeRound += failedRun(event) ? 1 : 0;
        }
        break;
      }
      case 'check':
        tier = event.data.tier;
        round = event.data.round;
        break;
      case 'verdict': {
        round = event.data.round;
        const { verdict, findings, agent, assumed, key, plain } = event.data;
        const musts = findings.filter((finding) => finding.severity === 'must').length;
        const smalls = findings.length - musts;
        const actor = { name: agent, sessionId: null };
        const asked = events.filter((one): one is LogEvent<'agent_started'> => one.kind === 'agent_started' && one.data.role === 'review' && one.data.key === key && (one.data.round ?? 1) === round && one.seq < event.seq)[0];
        const more: More = { stage: 'check', took: asked ? at - asked.at : null };
        if (assumed) {
          add(at, checkStep(), 'note', [RELAY], [name(agent), words(' gave no verdict, asked three ways: taken as no objection')], null, {}, more);
        } else {
          // (what it found unfolds from it: its plain sentence first, when it gave one, then each finding)
          const sentence = plainSentence(plain);
          add(at, checkStep(), verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? 'withfixes' : 'asked', [actor], [words(verdict === 'approve' ? 'approved' : verdict === 'approve_with_fixes' ? `approved with ${smalls || findings.length} small fix${(smalls || findings.length) === 1 ? '' : 'es'}` : `asked for changes${findings.length ? ` · ${[musts ? `${musts} must` : '', smalls ? `${smalls} small` : ''].filter(Boolean).join(', ')}` : ''}`)], findings.length ? { ...(sentence ? { text: `${sentence}.` } : {}), findings: findings.map((finding) => ({ severity: finding.severity, where: finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : null, text: finding.text, state: 'open' as const, answer: null, ruling: null })) } : null, {}, more);
        }
        break;
      }
      case 'approved':
        approved = true;
        mergeRound = 1;
        if (event.data.why === 'not_reviewed') {
          add(at, 'Check', 'note', [RELAY], [words('nobody was there to check it: built and tested, not reviewed')], null, {}, { stage: 'check' });
        }
        break;
      case 'merge': {
        const { step, commit, files, text } = event.data;
        const wait = mergeSaid(event, 'done');
        if (step === 'started') {
          // (who passed its check, as `reviewOf` reads it)
          const before = events.filter((one) => one.seq < event.seq);
          const review = reviewOf(before);
          const r = of(before, 'round').at(-1)?.data.round;
          const again = before.some((one) => one.kind === 'merge' && one.data.step === 'started' && one.seq > (of(before, 'approved').at(-1)?.seq ?? Infinity));
          add(at, 'Merged', 'handover', [RELAY], [words(`began the merge${again ? ' again' : ''}${!again && review.stage === 'approved' && review.by.length ? `: approved by ${listSaid(review.by)}${r ? ` in round ${r}` : ''}` : ''}`)]);
        } else if (step === 'behind') {
          const slices = event.data.slices ?? [];
          const own = tagFrom(begun?.data.specPath);
          add(at, 'Merged', 'note', [RELAY], [
            words(`found main had moved on: ${own ? `${own} ` : 'it '}started from `),
            code((event.data.base ?? '').slice(0, 7)),
            ...(slices.length
              ? [words('; since then '), ...slices.flatMap((slice, index): ActivityPart[] => [words(`${index ? (index === slices.length - 1 ? ' and ' : ', ') : ''}${slice.tag}${index ? '' : ' merged'} (`), code(slice.commit.slice(0, 7)), words(')')])]
              : [words(`; ${event.data.commits ?? 0} commit${event.data.commits === 1 ? '' : 's'} since`)]),
          ]);
        } else if (step === 'clash' && !text) {
          const own = tagFrom(begun?.data.specPath);
          const shown = (files ?? []).slice(0, 3);
          const named = shown.flatMap((file, index): ActivityPart[] => [...(index ? [words(index === shown.length - 1 ? ' and ' : ', ')] : []), code(file)]);
          const more = (files?.length ?? 0) > 3 ? [words(` and ${(files?.length ?? 0) - 3} more`)] : [];
          add(at, 'Merged', 'clash', [RELAY], event.data.with?.length && own ? [words(`found a clash: ${own} and ${listSaid(event.data.with)} both changed `), ...named, ...more] : [words('found a clash with work merged before it, in '), ...named, ...more]);
        } else if (step === 'settled') {
          const parts = [words('settled the clash in its own copy')];
          const detail = files?.length ? { files: files.map((path) => ({ path, added: 0, removed: 0, why: null })) } : null;
          if (settling) {
            reword(settling, parts).detail = detail;
          } else {
            add(at, 'Merged', 'built', [RELAY], [words('the clash was settled in its copy')], detail);
          }
          settling = null;
        } else if (step === 'testing') {
          mergeTesting = event;
        } else if (wait) {
          // (a wait is said once it is over, with how long it took; while it lasts, as the last line, under way)
          if (!isWait(event) || event.data.ms !== undefined || events.at(-1) === event) {
            add(at, step === 'gave_way' ? 'Merged' : stepNow(), 'note', [RELAY], [words(wait)], step === 'gave_way' && event.data.why === 'tests' && text ? { text: `\`\`\`
${text.slice(-1500)}
\`\`\`` } : null);
          }
        } else if (step === 'merged') {
          add(at, 'Merged', 'added', [RELAY], commit ? [words('added it to the project as '), { commit: commit.slice(0, 7) }, ...(files?.length ? [words(` · ${filesWord(files.length)}`)] : [])] : [words('added it to the project')], null, commit ? { commit } : {});
        } else if (step === 'nothing') {
          add(at, 'Merged', 'added', [RELAY], [words('found all of it in the project already')]);
        } else if (step === 'put_up') {
          add(at, 'Merged', 'note', [RELAY], [words(`opened pull request${event.data.number ? ` #${event.data.number}` : ''} instead of merging: the project's own checks decide${event.data.url ? ` · ${event.data.url}` : ''}`)]);
        } else if (step === 'pr_closed') {
          add(at, 'Merged', 'failed', [RELAY], [words(text ?? 'its pull request was closed without being merged')]);
        } else if (step === 'blocked' && events[events.indexOf(event) + 1]?.kind === 'held') {
          // (a merge held to be tried again: said once, by its hold, with what Relay will do)
        } else {
          add(at, 'Merged', 'note', [RELAY], [words(step === 'clash' ? `a clash with work merged before it${files?.length ? `, in ${files.slice(0, 3).join(', ')}` : ''}, could not be settled` : step === 'tests_failed' ? 'the tests fail on the merged result' : (text ?? 'could not merge it yet'))], step === 'tests_failed' && text ? { text: `\`\`\`\n${text.slice(-1500)}\n\`\`\`` } : null);
        }
        break;
      }
      case 'held':
        // (stopped by the owner is theirs; everything else is Relay saying what holds it and what it will do)
        add(at, stepNow(), event.data.kind === 'owner' ? 'failed' : 'note', [event.data.kind === 'stopped' ? YOU : RELAY], [words(event.data.kind === 'stopped' ? 'stopped its build; its work is kept' : `${lowerFirst(event.data.text)}${event.data.will ? ` ${event.data.will}` : ''}`)], event.data.tried.length ? { text: `What Relay tried first:\n${event.data.tried.map((line) => `- ${line}`).join('\n')}` } : null);
        break;
      case 'released':
        add(at, stepNow(), 'note', [RELAY], [words(`carried on: ${event.data.why}`)]);
        break;
      case 'retried':
        add(at, stepNow(), 'note', [event.data.by === 'owner' ? YOU : RELAY], [words(event.data.by === 'owner' ? `said to try again${event.data.why ? `: ${event.data.why}` : ''}` : `tried it again: ${event.data.why}`)]);
        break;
      case 'replan':
        if (event.data.step === 'asked') {
          add(at, stepNow(), 'note', [RELAY], [words('asked '), name('Lead'), words(` to re-plan it: ${event.data.why}`)]);
        } else {
          add(at, stepNow(), 'note', [event.data.step === 'done' ? { name: 'Lead', sessionId: null } : RELAY], [words(event.data.step === 'done' ? (event.data.by === 'relay' ? `re-planned it by itself: ${event.data.why}` : 're-planned it') : 'could not ask Lead to re-plan it')]);
        }
        break;
      case 'note':
        add(at, stepNow(), 'note', [event.data.by ? { name: event.data.by, sessionId: null } : RELAY], [words(event.data.text)]);
        break;
      case 'copy':
        add(at, 'Build', 'note', [RELAY], [words(copyLine(event.data))], null, {}, { stage: 'build' });
        break;
      case 'backup':
        add(at, 'Merged', 'note', [RELAY], [words('backed up your data before the merge')]);
        break;
      case 'refreshed':
        add(at, 'Merged', event.data.ok ? 'note' : 'failed', [RELAY], [words(event.data.ok ? `product refreshed: ${event.data.text}` : `product not refreshed: ${lowerFirst(event.data.text)}`)], null, {}, { stage: 'merge' });
        break;
      case 'does_now':
        // (what it does now, in its builder's one sentence, or the plan's)
        add(at, 'Merged', 'note', [event.data.from === 'plan' ? RELAY : { name: begun?.data.builder ?? 'Its builder', sessionId: null }], [words(event.data.from === 'plan' ? `took what it does now from its plan: ${event.data.text}` : `said what it does now: ${event.data.text}`)], null, {}, { stage: 'merge' });
        break;
      case 'round':
      case 'merge_step':
        break;
    }
  }
  // What is under way now, as the last lines, its time counted from when it began; in a merge, what comes after it
  const held = heldOf(events);
  if (state !== 'merged' && state !== 'released' && state !== 'planned' && held?.kind !== 'owner' && held?.kind !== 'stopped') {
    const now = (at: number, actor: ActivityEntry['actors'][number], parts: ActivityPart[], stage: StepKey) => add(at, stepNow(), 'working', [actor], parts, null, {}, { stage, live: true });
    const next: string[] = [];
    // (only a step of where it is now: one left open by a restart in an earlier part is not under way; of the merge's,
    // the last one since its merge last began)
    const fixer = mergeFixerOf(events);
    const opens = openSteps(goOf(events)).filter((open) => (open.data.role === 'build' ? state === 'building' : open.data.role === 'review' ? state === 'checking' && !approved : open.data.role === 'merge' ? open === fixer || open.seq === fixer?.seq : approved));
    for (const open of opens) {
      const { role, agent, reason, round: at } = open.data;
      const actor = { name: agent, sessionId: sessionOf(open.data.taskId) };
      if (role === 'build') {
        now(open.at, actor, [words(`is ${WORKING[reason ?? 'build']}`)], 'build');
      } else if (role === 'review') {
        now(open.at, actor, [words((at ?? 1) > 1 ? 'is looking again at its own findings' : 'is checking it')], 'check');
      } else if (role === 'does_now') {
        now(open.at, actor, [words('is saying what it does now')], 'merge');
      } else if (reason === 'clash') {
        now(open.at, actor, [words('is settling the clash in its own copy')], 'merge');
        next.push('the tests on the merged result', 'added to main');
      } else {
        now(open.at, actor, [words('is fixing it, in its own copy brought up to date on main')], 'merge');
        next.push('the tests again on the merged result', 'added to main');
      }
    }
    if (state === 'testing' && testingAt !== null && !events.some((event) => event.kind === 'test' && event.at >= (testingAt as number) && !event.data.merged)) {
      now(testingAt, RELAY, [words('is running the tests')], 'test');
    }
    if (mergeTesting) {
      now(mergeTesting.at, RELAY, [words('is running '), ...(mergeTesting.data.command ? [code(mergeTesting.data.command), words(' ')] : [words('the tests ')]), words('on the merged result')], 'merge');
      next.push('added to main');
    }
    const last = out.at(-1);
    const lastMerge = events.filter((one): one is LogEvent<'merge'> => one.kind === 'merge').at(-1);
    // (waiting its turn: the wait is the line under way)
    if (!out.some((entry) => entry.live) && last?.stage === 'merge' && lastMerge && events.at(-1) === lastMerge && lastMerge.data.step.startsWith('waiting_')) {
      reword(last, [words(`is ${mergeSaid(lastMerge, 'now')}`)]).live = true;
      last.kind = 'working';
    }
    for (const then of [...new Set(next)]) {
      add(events.at(-1)?.at ?? 0, 'Merged', 'note', [RELAY], [words(`then: ${then}`)], null, {}, { stage: 'merge', ahead: true });
    }
  }
  return out;
}
