import type { ProductService, ProductStart, ProductStep, StartFailure } from './contracts/product';

/**
 * What the Run page says of a start of Relay's own (docs/design/mockups/run-starting.html): its clock, the step it is
 * on, whether it is slow and what it still waits for, and what failed. The one place these words are decided
 * (docs/how-relay-works.md, the Run page's rows); the engine and the page both read them from here.
 */

/** A time under way, as a clock: "0:42", "12:05". */
export const clockOf = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** How long something took: "46 s", "1 min 5 s". */
export const tookOf = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
};

/** The address without its scheme: "localhost:5175". */
export const hostOf = (url: string | null | undefined): string => (url ?? '').replace(/^\w+:\/\//, '').replace(/\/$/, '');

/** The names of the steps Relay adds around the start command's own. */
export const stepNames = {
  free: (host: string) => `Check ${host} is free`,
  leftovers: 'Stop its own containers left from an earlier start',
  answer: (host: string) => `Wait for ${host} to answer`,
};

/** A step's name as what is being done: "Update the database" → "updating the database". */
export function doingOf(name: string): string {
  const [first, ...rest] = name.split(' ');
  const word = first.toLowerCase();
  const doubled = /^(stop|run|set|get|put|plan|begin)$/.test(word);
  const ing = doubled ? `${word}${word.at(-1)}ing` : /[^e]e$/.test(word) ? `${word.slice(0, -1)}ing` : `${word}ing`;
  return [ing, ...rest].join(' ');
}

/** The step a start is on: the one under way, else the first still to come. */
export const stepNow = (steps: ProductStep[]): ProductStep | undefined => steps.find((step) => step.state === 'now') ?? steps.find((step) => step.state === 'ahead');

/** The sentence under the title while it starts: what it is doing now, and when it will be said to run. */
export function startIntro(project: string, start: ProductStart): { lead: string; now: string | null; after: string | null } {
  const now = stepNow(start.steps);
  const answer = start.steps.find((step) => step.address);
  return {
    lead: `Relay is starting ${project} from your project folder.`,
    now: now ? doingOf(now.name.charAt(0).toUpperCase() + now.name.slice(1)) : null,
    after: answer && now !== answer ? `It is running once ${answer.name.replace(/^Wait for (.+) to answer$/, '$1')} answers.` : null,
  };
}

/** When a start is slower than the last good one: half as long again, and at least 20 s more. Two minutes when none is known. */
export const slowAfter = (lastGoodMs: number | null): number => (lastGoodMs ? Math.max(lastGoodMs * 1.5, lastGoodMs + 20_000) : 120_000);

/**
 * Past the usual time, what it still waits for, in one line: the step under way, and the service it waits on, with
 * how long it has printed nothing: while it waits for its address, the service that serves it ("frontend serves it");
 * else, of those still starting (else of all at work), the one silent the longest. Undefined while it is not slow.
 */
export function slowOf(start: ProductStart, services: ProductService[], now: number, url: string | null): { waitsFor: string; address: boolean; service: string | null; serves: boolean; silentS: number } | undefined {
  if (start.failure || start.tookMs !== null || now - start.beganAt <= slowAfter(start.lastGoodMs)) {
    return undefined;
  }
  const step = stepNow(start.steps);
  if (!step) {
    return undefined;
  }
  const port = Number(/:(\d+)/.exec(hostOf(url))?.[1] ?? '') || null;
  const atWork = services.filter((service) => service.state === 'running' || service.state === 'starting');
  const silent = (service: ProductService) => now - (service.lineAt ?? start.beganAt);
  // (the one it waits on: while it waits for its address, the service that serves it; else one still starting; else any)
  const longest = (list: ProductService[]) => [...list].sort((a, b) => silent(b) - silent(a))[0];
  const quiet = (step.address && port ? atWork.find((service) => service.port === port) : undefined) ?? longest(atWork.filter((service) => service.state === 'starting')) ?? longest(atWork);
  return {
    waitsFor: step.address ? hostOf(url) : step.name.charAt(0).toLowerCase() + step.name.slice(1),
    address: !!step.address,
    service: quiet?.name ?? null,
    serves: !!quiet && !!port && quiet.port === port,
    silentS: quiet ? Math.round(silent(quiet) / 1000) : 0,
  };
}

/** The slow line's words, after "Still waiting for <b>…</b>". */
export function slowRest(slow: NonNullable<ReturnType<typeof slowOf>>): string {
  const told = slow.service ? `${slow.service}${slow.serves ? ' serves it, and' : ''} has printed nothing for ${slow.silentS} s` : '';
  return `${slow.address ? ' to answer' : ' to finish'}${told ? `: ${told}` : ''}.`;
}

/** What failed, in a sentence: the failure box's heading, and the run's `reason` every other place shows. */
export function failureWhat(input: { kind: StartFailure['kind']; step: ProductStep | undefined; service?: ProductService; waiting: string[]; holder?: { port: number } | null; host: string; lastLine?: string; waitS?: number }): string {
  const { kind, step, service, waiting, host } = input;
  if (kind === 'port') {
    return `Port ${input.holder?.port ?? '?'} is already in use by another program.`;
  }
  if (kind === 'timeout') {
    return 'It did not start within ten minutes.';
  }
  if (kind === 'address') {
    return `${host} did not answer within ${tookOf((input.waitS ?? 180) * 1000)} of its start ending.`;
  }
  const also = waiting.length ? `, so ${waiting.length > 1 ? `${waiting.slice(0, -1).join(', ')} and ${waiting.at(-1)}` : waiting[0]} did not start` : '';
  if (kind === 'service' && service) {
    return service.state === 'exited' ? `${service.name} stopped with exit code ${service.exitCode ?? 'none'}${also}.` : `${service.name} never became healthy${also}.`;
  }
  return `${step ? `${step.name} failed` : 'Its start command failed'}${input.lastLine ? `: ${input.lastLine.replace(/\.$/, '')}` : ''}.`;
}

/** The hint beside the failure box's chip: where it failed. */
export function failureWhere(start: ProductStart): string {
  const failure = start.failure;
  if (!failure || failure.kind === 'port') {
    return 'before anything started';
  }
  return failure.step !== null && failure.step < start.steps.length ? `at step ${failure.step + 1} of ${start.steps.length}` : 'while it started';
}

/** A time of day as the Run page says it: "20:56". */
export const hourOf = (at: number): string => {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

/** Where and when a start failed, as its failure box says it: "at step 2 of 4 · at 20:56". THE rule for the box's time. */
export function failedWhen(start: ProductStart): string {
  return start.failure ? `${failureWhere(start)} · at ${hourOf(start.failure.at)}` : failureWhere(start);
}

/** Under a failed start's box when a merge since changed nothing it involved: "From before 09 merged at 21:24; nothing in that change touches this." */
export const staleSaid = (before: { after: string; at: number }): string => `From before ${before.after} merged at ${hourOf(before.at)}; nothing in that change touches this.`;

/** What Relay found holding the port, in a sentence. */
export const portFound = (holder: { port: number; pid: string; command: string }): string => `The program on port ${holder.port} is ${holder.command}, process ${holder.pid}.`;

/** What Relay did by itself when the project's own containers, left from an earlier start, held its port. */
export const leftoversNote = (project: string, port: number): string => `Relay stopped ${project}'s own containers left from an earlier start: they held port ${port}. Then it started ${project} again.`;

/** Said in the failure box when a start with a newly saved command failed, and the one before was put back. */
export const recipeBackNote = 'The new start command did not start it, so Relay put the one before back. Start it again to run it as it was.';

/** What a service row says when it has printed nothing to show. */
export function serviceQuiet(service: ProductService, starting: boolean): string {
  if (service.state === 'waiting') {
    return service.waits ? `Not started: waits for ${service.waits.on}${service.waits.healthy ? ' to be healthy' : ''}` : 'Not started yet';
  }
  return starting && service.state !== 'exited' ? 'Printed nothing yet' : 'Printed nothing';
}

/** The words of a step's time: how long it took once done, its clock while under way or where it failed; "not reached" after a failure. */
export function stepTime(step: ProductStep, now: number): string {
  if (step.state === 'skipped') {
    return 'not reached';
  }
  if (step.state === 'done' && step.startedAt !== null && step.endedAt !== null) {
    return tookOf(step.endedAt - step.startedAt);
  }
  if ((step.state === 'now' || step.state === 'failed') && step.startedAt !== null) {
    return clockOf((step.endedAt ?? now) - step.startedAt);
  }
  return '';
}
