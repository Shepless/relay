/** What an agent is asked when the project's own rule refuses a commit message of Relay's. */
export function rewordAsk(message: string, refusal: string): string {
  return [
    "Relay is about to commit in this project, and the project's own rule for commit messages (its commit-msg hook) refuses the message it would use. Write a message that follows the rule and says the same thing.",
    'You may read the files that define the rule (the hook, and any script it runs). Change nothing.',
    `The message:\n${message}`,
    `What the rule said:\n${refusal}`,
    'Reply with the commit message only, as one line, and nothing else: no quotes, no explanation.',
  ].join('\n\n');
}

/** What an agent is asked when the command Relay had for a project's tests could not start on this computer. */
export function findCheckAsk(command: string, output: string, linked: string[]): string {
  return [
    `Relay runs this project's tests before it adds a job's work to it. The command it had, \`${command}\`, could not even start on this computer:`,
    `\`\`\`\n${output.trim().slice(-1500)}\n\`\`\``,
    "Find the command this project's developers run to test their changes on this computer: read its Makefile, package scripts, README, AGENTS.md or contributing notes, and its CI settings. Prefer one that tests what changed over one that tests everything, and one that only needs what this computer has (look at what is installed in the project folder, and use the project's own way of running tools it does not install, such as a container). Change nothing.",
    `Relay runs it from the top of a separate copy of the project (a git worktree made from its last commit), where files git ignores are missing. The environment variable RELAY_PROJECT is set to this folder, so the command can use a tool the project keeps here, git-ignored, through it (for example \`make test PYTHON=$RELAY_PROJECT/.venv/bin/python\`). Prefer that. Relay can also link an ignored folder into the copy (it links ${linked.length ? linked.map((entry) => `\`${entry}\``).join(', ') : 'nothing'} now), but a link can break tests that ask git about the paths inside it: name one only when the command cannot work without the folder inside the copy.`,
    'Reply with exactly two lines and nothing else:',
    'check-command: <the command>',
    'link: <ignored folders it must have inside the copy, comma separated, or none>',
    "If nothing runs this project's tests on this computer, reply with: check-command: none",
  ].join('\n\n');
}

/** The command (and the folders to link for it) in an agent's reply to `findCheckAsk`; undefined when it found none. */
export function checkFoundIn(reply: string): { command: string; link: string[] } | undefined {
  const value = (key: string) => [...reply.matchAll(new RegExp(`^\\W*${key}\\s*:\\s*(.+)$`, 'gim'))].at(-1)?.[1].trim().replace(/^[`"']+|[`"']+$/g, '').trim();
  const command = value('check-command');
  // (none, or the reply's copy of the question's own placeholder)
  if (!command || /^none\.?$/i.test(command) || /^<.*>$/.test(command)) {
    return undefined;
  }
  const link = (value('link') ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^[`"']+|[`"']+$/g, '').replace(/\/+$/, ''))
    .filter((entry) => entry && !/^none\.?$/i.test(entry) && !/^<.*>$/.test(entry));
  return { command, link };
}

/** The one line of a commit message in an agent's reply: its last line that is not empty, without quotes or code marks. */
export function commitLineOf(reply: string): string | undefined {
  const lines = reply
    .split('\n')
    .map((line) => line.trim().replace(/^```\w*$/, '').replace(/^[`"']+|[`"']+$/g, '').trim())
    .filter(Boolean);
  return lines.at(-1);
}
