import type * as vscodeTypes from 'vscode';
import { createHash } from 'node:crypto';

/** Where lines are written: VS Code's "Relay" output channel in the extension; elsewhere (the app's engine, tests), standard error. */
interface Channel {
  appendLine(line: string): void;
  dispose(): void;
}

let _outputChannel: Channel | undefined;

function vscodeApi(): typeof vscodeTypes | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('vscode') as typeof vscodeTypes;
  } catch {
    return undefined;
  }
}

export function getOutputChannel(): Channel {
  if (!_outputChannel) {
    const vscode = vscodeApi();
    _outputChannel = vscode ? vscode.window.createOutputChannel('Relay') : { appendLine: (line) => process.stderr.write(`${line}\n`), dispose: () => undefined };
  }
  return _outputChannel;
}

/**
 * Recent output of the Relay channel, kept for the debug report (output channels
 * cannot be read back). Bounded by characters, oldest entries dropped first.
 */
class RecentLines {
  private lines: string[] = [];
  /** Index of the oldest kept line (dropped lines are cut off in batches, not one by one). */
  private start = 0;
  private size = 0;
  constructor(private readonly maxChars: number) {}
  push(line: string): void {
    this.lines.push(line);
    this.size += line.length + 1;
    while (this.size > this.maxChars && this.start < this.lines.length - 1) { this.size -= this.lines[this.start++].length + 1; }
    if (this.start > 4096 && this.start * 2 > this.lines.length) {
      this.lines = this.lines.slice(this.start);
      this.start = 0;
    }
  }
  text(): string {
    return this.lines.slice(this.start).join('\n');
  }
}

const recentLog = new RecentLines(8 * 1024 * 1024);

function appendLog(line: string): void {
  recentLog.push(line);
  getOutputChannel().appendLine(line);
}

/** What the Relay channel showed recently. */
export function recentLogText(): string {
  return recentLog.text();
}

/**
 * Identifies file content in logs without revealing it: length and a short
 * hash, so two log lines show whether the content was the same.
 */
export function fingerprint(text: string | null | undefined): string {
  if (text === null) { return 'missing'; }
  if (text === undefined) { return 'unknown'; }
  return `${text.length}c#${createHash('sha1').update(text).digest('hex').slice(0, 8)}`;
}

export function log(message: string, ...args: unknown[]): void {
  const timestamp = new Date().toISOString();
  const formatted = args.length > 0
    ? `[${timestamp}] ${message} ${args.map(a => JSON.stringify(a)).join(' ')}`
    : `[${timestamp}] ${message}`;
  appendLog(formatted);
}

export function logError(message: string, error?: unknown): void {
  const timestamp = new Date().toISOString();
  const errMsg = error instanceof Error ? error.message : String(error ?? '');
  appendLog(`[${timestamp}] ERROR: ${message} ${errMsg}`);
  if (error instanceof Error && error.stack) {
    appendLog(error.stack);
  }
}

export function disposeChannels(): void {
  _outputChannel?.dispose();
  _outputChannel = undefined;
}
