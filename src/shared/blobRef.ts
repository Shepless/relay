/**
 * A piece of an item moved out of its row into a file of the project's own (`src/runtime/store/Blobs.ts`): what the
 * row keeps in its place. Here, apart from the files, for what reads rows as they are and never a file (a list).
 */
export const BLOB_KEY = '$relayBlob';

export interface BlobRef {
  [BLOB_KEY]: string;
  /** The file's size in bytes. */
  size: number;
  /** `image`: the file holds the picture's bytes, read back as base64; `text`: the text, UTF-8. */
  kind: 'image' | 'text';
  /** The start of a text (never of a picture). */
  preview?: string;
}

export function isBlobRef(value: unknown): value is BlobRef {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>)[BLOB_KEY] === 'string';
}

/** A step's own output (`rawOutput`) kept once: made again from what the chat shows of it (`outputFrom` in Blobs.ts). */
export const SAME_KEY = '$relaySame';
export interface SameOutput {
  [SAME_KEY]: 'text' | 'texts';
  /** (`text`: what the tool put round the output in the chat's copy, a fence) */
  before?: string;
  after?: string;
}
export function isSameOutput(value: unknown): value is SameOutput {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>)[SAME_KEY] === 'string';
}

/** Whether a payload holds a piece kept in a file (read whole by `session.item`). */
export function hasMoved(value: unknown): boolean {
  if (isBlobRef(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(hasMoved);
  }
  return typeof value === 'object' && value !== null && Object.values(value).some(hasMoved);
}

/** What a list shows of a value that may have been moved: the value, or the start of a moved text. Never reads a file. */
export function previewOf(value: unknown): unknown {
  return isBlobRef(value) ? (value.preview ?? '') : value;
}
