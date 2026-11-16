import * as vscode from 'vscode';
import { createHash } from 'node:crypto';

let _outputChannel: vscode.OutputChannel | undefined;
let _trafficChannel: vscode.OutputChannel | undefined;

export function getOutputChannel(): vscode.OutputChannel {
  if (!_outputChannel) {
    _outputChannel = vscode.window.createOutputChannel('Relay');
  }
  return _outputChannel;
}

export function getTrafficChannel(): vscode.OutputChannel {
  if (!_trafficChannel) {
    _trafficChannel = vscode.window.createOutputChannel('Relay Traffic');
  }
  return _trafficChannel;
}

/**
 * Recent output of both channels, kept for the debug report (output channels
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
const recentTraffic = new RecentLines(24 * 1024 * 1024);

function appendLog(line: string): void {
  recentLog.push(line);
  getOutputChannel().appendLine(line);
}

/** What the Relay channel showed recently. */
export function recentLogText(): string {
  return recentLog.text();
}

/** What the Relay Traffic channel showed recently. */
export function recentTrafficText(): string {
  return recentTraffic.text();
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

/** `relay.logTraffic`, read once and kept up to date (not per message). */
let trafficOn: boolean | undefined;
function trafficLogging(): boolean {
  if (trafficOn === undefined) {
    trafficOn = vscode.workspace.getConfiguration('relay').get<boolean>('logTraffic', false);
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('relay.logTraffic')) { trafficOn = vscode.workspace.getConfiguration('relay').get<boolean>('logTraffic', false); }
    });
  }
  return trafficOn;
}

/** Long strings (file contents, diffs, tool output) as their length and a short hash. */
function compact(_key: string, value: unknown): unknown {
  return typeof value === 'string' && value.length > 300 ? `«${fingerprint(value)}»` : value;
}

export function logTraffic(direction: 'send' | 'recv', data: unknown): void {
  if (!trafficLogging()) {
    return;
  }
  const arrow = direction === 'send' ? '>>> CLIENT → AGENT' : '<<< AGENT → CLIENT';
  const timestamp = new Date().toISOString();

  // Classify message type
  const msg = data as Record<string, unknown> | null;
  let label = '';
  if (msg && typeof msg === 'object') {
    if ('method' in msg && 'id' in msg) {
      label = ` [REQUEST] ${msg.method}`;
    } else if ('method' in msg && !('id' in msg)) {
      label = ` [NOTIFICATION] ${msg.method}`;
    } else if ('result' in msg || 'error' in msg) {
      label = ` [RESPONSE] id=${msg.id}`;
    }
  }

  const entry = `[${timestamp}] ${arrow}${label} ${JSON.stringify(data, compact)}`;
  recentTraffic.push(entry);
  getTrafficChannel().appendLine(entry);
}

export function disposeChannels(): void {
  _outputChannel?.dispose();
  _trafficChannel?.dispose();
  _outputChannel = undefined;
  _trafficChannel = undefined;
}
