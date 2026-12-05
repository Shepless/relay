import * as http from 'node:http';
import * as https from 'node:https';

/** Whether something answers at an address: any HTTP or HTTPS answer at all, within 2 s. */
export function httpAnswers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const client = parsed.protocol === 'https:' ? https : http;
      const options = parsed.protocol === 'https:' ? { timeout: 2000, rejectUnauthorized: false } : { timeout: 2000 };
      const request = client.get(parsed, options, (response) => {
        response.resume();
        resolve(true);
      });
      request.on('timeout', () => (request.destroy(), resolve(false)));
      request.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/**
 * Why a run recipe as typed cannot be saved, in a sentence, and which field it is about; null when it can: a start and
 * a stop, each one line; an address, when there is one, on http or https. THE check for what is typed (adding a
 * project's "Change", `runRecipeProblem`; and `saveRecipe`, the Run page's How it runs and Lead's `run_recipe_save`).
 */
export function recipeProblem(input: { start?: string; stop?: string; url?: string }): { problem: string; field: 'start' | 'stop' | 'url' } | null {
  const start = input.start?.trim() ?? '';
  const stop = input.stop?.trim() ?? '';
  const url = input.url?.trim() ?? '';
  if (!start) {
    return { problem: 'Say how it is started.', field: 'start' };
  }
  if (!stop) {
    return { problem: 'Say how it is stopped.', field: 'stop' };
  }
  for (const field of ['start', 'stop'] as const) {
    const command = field === 'start' ? start : stop;
    if (/[\r\n]/.test(command)) {
      return { problem: 'A start or a stop is one line: join commands with &&.', field };
    }
    if (command.length > 500) {
      return { problem: 'A start or a stop is at most 500 characters.', field };
    }
  }
  if (url && !/^https?:\/\/[^\s/:]+(:\d{2,5})?(\/\S*)?$/.test(url)) {
    return { problem: 'The address must be a web address, like http://localhost:3000.', field: 'url' };
  }
  return null;
}

/** `recipeProblem`'s sentence alone. */
export const runRecipeProblem = (input: { start?: string; stop?: string; url?: string }): string | null => recipeProblem(input)?.problem ?? null;
