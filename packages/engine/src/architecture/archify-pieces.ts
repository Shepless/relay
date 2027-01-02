// Reads a source file of any size for the static scan a bounded piece at a time, so a large file is scanned, not skipped.
import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const PIECE_BYTES = 1024 * 1024;

/**
 * Calls `visit` with the file's text in order, in pieces of about `pieceBytes` cut after a line break (inside a line only
 * when one line is longer than a piece), each with the 1-based number of the line it starts on.
 */
export function forEachFilePiece(path: string, visit: (text: string, firstLine: number) => void, pieceBytes = PIECE_BYTES): void {
  let file: number;
  try {
    file = openSync(path, 'r');
  } catch {
    return; // A listed file that cannot be opened has no text to scan.
  }
  try {
    const buffer = Buffer.alloc(pieceBytes);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    let line = 1;
    const visitPiece = (text: string) => {
      visit(text, line);
      for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) line++;
    };
    for (let read = readSync(file, buffer); read > 0; read = readSync(file, buffer)) {
      const text = carry + decoder.write(buffer.subarray(0, read));
      const cut = text.lastIndexOf('\n') + 1;
      carry = text.slice(cut);
      if (cut > 0) visitPiece(text.slice(0, cut));
      if (carry.length >= pieceBytes) {
        visitPiece(carry);
        carry = '';
      }
    }
    carry += decoder.end();
    if (carry) visitPiece(carry);
  } finally {
    closeSync(file);
  }
}
