import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ContentBlock, PromptCapabilities } from '@agentclientprotocol/sdk';

import { asBinaryReference } from './proposed';

/**
 * Attachments of a chat prompt (pasted screenshots, `#file`, `#selection`, dropped files)
 * as ACP content blocks, plus a short note naming each one by path so the agent, and any
 * agent it hands work to, can find them on disk. Contents never go into the note or the
 * logs: only paths, kinds and sizes.
 */

export interface PromptAttachments {
  blocks: ContentBlock[];
  /** One line per attachment ("- image: /tmp/paste-….png (image/png)"), paths only. */
  note?: string;
}

export interface ResolvedAttachments {
  blocks: ContentBlock[];
  textNote: string;
  /** Files written to `tempDir` (pasted data with no file of its own). */
  savedTempFiles: string[];
}

export interface AttachmentOptions {
  /** Where pasted data with no file of its own is saved (made on first use, mode 0700). */
  tempDir: string;
  maxImageBytes?: number;
  maxTextBytes?: number;
}

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_TEXT_BYTES = 128 * 1024;
/** Larger files are not read to look for a selection's lines. */
const MAX_SELECTION_FILE_BYTES = 2 * 1024 * 1024;
/** How much of a file is looked at to tell text from binary. */
const SNIFF_BYTES = 8 * 1024;

/**
 * Image types sent as image blocks. Others (bmp, svg, tiff) are refused by the models'
 * APIs and would fail the whole turn, so they go as files instead.
 */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
const SENDABLE_IMAGE = new Set(Object.values(IMAGE_MIME));

const TEXT_MIME: Record<string, string> = {
  '.md': 'text/markdown', '.json': 'application/json', '.html': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/x-typescript', '.tsx': 'text/x-typescript',
  '.py': 'text/x-python', '.svg': 'image/svg+xml', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
};

const KNOWLEDGE_REF = 'relay.knowledge:';

function isText(bytes: Uint8Array): boolean {
  return !bytes.subarray(0, SNIFF_BYTES).includes(0);
}

function isSendableImage(mimeType: string): boolean {
  return SENDABLE_IMAGE.has(mimeType.toLowerCase());
}

function extensionFor(mimeType: string): string {
  const sub = mimeType.toLowerCase().split('/')[1]?.split(/[;+]/)[0] ?? '';
  if (sub === 'jpeg') { return 'jpg'; }
  return /^[a-z0-9.-]{1,16}$/.test(sub) ? sub : 'bin';
}

function sizeText(n: number): string {
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`;
}

/** Text cut to at most `max` bytes of UTF-8 (never in the middle of a character). */
function cutUtf8(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= max) { return text; }
  return buf.subarray(0, max).toString('utf8').replace(/�$/, '');
}

function referenceName(ref: vscode.ChatPromptReference): string {
  return ref.id.replace(/^vscode\./, '').slice(0, 80) || 'attachment';
}

function asLocation(value: unknown): vscode.Location | undefined {
  if (value instanceof vscode.Location) { return value; }
  const v = value as { uri?: unknown; range?: unknown } | undefined;
  return v && typeof v === 'object' && v.uri instanceof vscode.Uri && v.range instanceof vscode.Range ? value as vscode.Location : undefined;
}

/**
 * Resolve a prompt's references into ACP content blocks. Relay's own `#pack`
 * references are left out (they choose knowledge, they are not attachments). A
 * reference that cannot be read or is too big gets a line in the note instead of
 * failing the turn.
 */
export async function resolvePromptAttachments(
  references: readonly vscode.ChatPromptReference[] | undefined,
  opts: AttachmentOptions,
): Promise<ResolvedAttachments> {
  const maxImage = opts.maxImageBytes ?? MAX_IMAGE_BYTES;
  const maxText = opts.maxTextBytes ?? MAX_TEXT_BYTES;
  const out: ResolvedAttachments = { blocks: [], textNote: '', savedTempFiles: [] };
  const lines: string[] = [];

  const saveTemp = async (bytes: Uint8Array, mimeType: string): Promise<string> => {
    await fs.mkdir(opts.tempDir, { recursive: true, mode: 0o700 });
    const file = nodePath.join(opts.tempDir, `paste-${Date.now()}-${randomBytes(4).toString('hex')}.${extensionFor(mimeType)}`);
    await fs.writeFile(file, bytes, { mode: 0o600 });
    out.savedTempFiles.push(file);
    return file;
  };

  for (const ref of references ?? []) {
    if (ref.id.startsWith(KNOWLEDGE_REF)) { continue; }
    const name = referenceName(ref);
    try {
      const bin = asBinaryReference(ref.value);
      if (bin) {
        // Case A: a pasted image, screenshot or other binary
        const bytes = await bin.data();
        const mimeType = bin.mimeType || 'application/octet-stream';
        if (bytes.byteLength > maxImage) {
          lines.push(`- ${name}: not attached, ${sizeText(bytes.byteLength)} is over the ${sizeText(maxImage)} limit (${mimeType})`);
          continue;
        }
        const local = bin.uri?.scheme === 'file' ? bin.uri.fsPath : undefined;
        if (mimeType.toLowerCase().startsWith('image/') && isSendableImage(mimeType)) {
          // (saved so a hand-off's agent can open the screenshot too)
          const file = local ?? await saveTemp(bytes, mimeType);
          out.blocks.push({ type: 'image', mimeType, data: Buffer.from(bytes).toString('base64'), uri: vscode.Uri.file(file).toString() });
          lines.push(`- image: ${file} (${mimeType})`);
        } else if (!mimeType.toLowerCase().startsWith('image/') && isText(bytes) && bytes.byteLength <= maxText) {
          out.blocks.push({ type: 'resource', resource: { uri: bin.uri?.toString() ?? `attachment:${encodeURIComponent(ref.id)}`, mimeType, text: Buffer.from(bytes).toString('utf8') } });
          lines.push(`- ${local ? `file: ${local}` : `text: ${name}`} (${mimeType})`);
        } else {
          const file = local ?? await saveTemp(bytes, mimeType);
          const uri = vscode.Uri.file(file).toString();
          out.blocks.push({ type: 'resource', resource: { uri, mimeType, blob: Buffer.from(bytes).toString('base64') } });
          lines.push(`- file: ${file} (${mimeType}, ${sizeText(bytes.byteLength)})`);
        }
        continue;
      }

      const location = asLocation(ref.value);
      if (location) {
        // Case B: a selection or a symbol: its lines
        const { uri, range } = location;
        const start = range.start.line;
        const end = Math.max(start, range.end.line);
        const text = await documentText(uri);
        if (text === undefined) {
          lines.push(`- selection: ${shownPath(uri)}#L${start + 1}-L${end + 1} (could not be read)`);
          continue;
        }
        const snippet = cutUtf8(text.split(/\r?\n/).slice(start, end + 1).join('\n'), maxText);
        out.blocks.push({ type: 'resource', resource: { uri: `${uri.toString()}#L${start + 1}-L${end + 1}`, mimeType: 'text/plain', text: snippet } });
        lines.push(`- selection: ${shownPath(uri)}#L${start + 1}-L${end + 1}`);
        continue;
      }

      if (ref.value instanceof vscode.Uri) {
        // Case C: a file or folder
        await addUri(ref.value, out, lines, maxImage, maxText);
        continue;
      }

      if (typeof ref.value === 'string') {
        // Case D: text a variable stands for (`#terminalSelection` and the like)
        out.blocks.push({ type: 'resource', resource: { uri: `attachment:${encodeURIComponent(ref.id || 'text')}`, mimeType: 'text/plain', text: cutUtf8(ref.value, maxText) } });
        lines.push(`- text: ${name}`);
      }
    } catch (e) {
      lines.push(`- ${name}: could not be attached (${e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : 'error'})`);
    }
  }
  out.textNote = lines.join('\n');
  return out;
}

function shownPath(uri: vscode.Uri): string {
  return uri.scheme === 'file' ? uri.fsPath : uri.toString();
}

/** A document's text: the open editor's (unsaved changes included), else a small regular file on disk. */
async function documentText(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
  if (open) { return open.getText(); }
  if (uri.scheme !== 'file') { return undefined; }
  const st = await fs.lstat(uri.fsPath);
  if (!st.isFile() || st.size > MAX_SELECTION_FILE_BYTES) { return undefined; }
  return fs.readFile(uri.fsPath, 'utf8');
}

async function addUri(uri: vscode.Uri, out: ResolvedAttachments, lines: string[], maxImage: number, maxText: number): Promise<void> {
  const base = nodePath.basename(uri.path) || uri.toString();
  if (uri.scheme !== 'file') {
    // (an untitled or virtual document: its text when it is open, else a link)
    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    if (open) {
      out.blocks.push({ type: 'resource', resource: { uri: uri.toString(), mimeType: 'text/plain', text: cutUtf8(open.getText(), maxText) } });
    } else {
      out.blocks.push({ type: 'resource_link', uri: uri.toString(), name: base });
    }
    lines.push(`- file: ${uri.toString()}`);
    return;
  }
  const file = uri.fsPath;
  // (lstat: a symbolic link is named, not followed)
  const st = await fs.lstat(file);
  if (st.isDirectory()) {
    lines.push(`- folder: ${file}`);
    return;
  }
  const ext = nodePath.extname(file).toLowerCase();
  if (st.isFile() && IMAGE_MIME[ext] && st.size <= maxImage) {
    const bytes = await fs.readFile(file);
    out.blocks.push({ type: 'image', mimeType: IMAGE_MIME[ext], data: bytes.toString('base64'), uri: uri.toString() });
    lines.push(`- image: ${file} (${IMAGE_MIME[ext]})`);
    return;
  }
  if (st.isFile() && st.size <= maxText) {
    const bytes = await fs.readFile(file);
    if (isText(bytes)) {
      out.blocks.push({ type: 'resource', resource: { uri: uri.toString(), mimeType: TEXT_MIME[ext] ?? 'text/plain', text: bytes.toString('utf8') } });
      lines.push(`- file: ${file}`);
      return;
    }
  }
  // Too big or binary: named only, for the agent to open with its own tools
  out.blocks.push({ type: 'resource_link', uri: uri.toString(), name: nodePath.basename(file), size: st.size });
  lines.push(`- file: ${file} (${st.size} bytes)`);
}

/**
 * The prompt text and content blocks to send, given what the runner says it takes
 * (`promptCapabilities`; when it says nothing, everything is sent). Images go only to a
 * runner that takes images (the note names the file otherwise); embedded text goes as
 * `<attached-context>` in the text to a runner without `embeddedContext`. Links are part
 * of every ACP runner's baseline and always go.
 */
export function promptWithAttachments(
  text: string,
  attachments: PromptAttachments | undefined,
  caps: PromptCapabilities | null | undefined,
): { text: string; blocks: ContentBlock[] } {
  const blocks: ContentBlock[] = [];
  if (!attachments) { return { text, blocks }; }
  const allowImage = caps ? !!caps.image : true;
  const allowEmbedded = caps ? !!caps.embeddedContext : true;
  const inline: string[] = [];
  for (const block of attachments.blocks) {
    if (block.type === 'image') {
      if (allowImage) { blocks.push(block); }
    } else if (block.type === 'resource') {
      if (allowEmbedded) {
        blocks.push(block);
      } else if ('text' in block.resource) {
        inline.push(`<attached-context uri="${block.resource.uri.replace(/"/g, '%22')}">\n${block.resource.text}\n</attached-context>`);
      }
    } else if (block.type === 'resource_link') {
      blocks.push(block);
    }
  }
  const note = attachments.note?.trim();
  const extra = [note ? `<attachments>\n${note}\n</attachments>` : '', ...inline].filter(Boolean);
  return { text: extra.length ? `${text}\n\n${extra.join('\n\n')}` : text, blocks };
}
