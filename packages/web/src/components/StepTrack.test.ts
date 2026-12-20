import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stepCellPosition } from './StepTrack';

const WEB_SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const COMPONENTS_DIR = dirname(fileURLToPath(import.meta.url));
const STEP_TRACK_FILE = join(COMPONENTS_DIR, 'StepTrack.tsx');
const TRACK_TAG = /<(S1StepTrack|SliceStepTrack|SliceTrack|RailSliceTrack)\b/g;
const SHRINK_CLASS = /\b(?:w-fit|self-center|mx-auto|max-w-[\w[\]-]+)/;

const NODE_DIAMETER = 16;
const NODE_RADIUS = NODE_DIAMETER / 2;
const CONNECTOR_GAP = 4;

/** Parses the Tailwind sizing/alignment tokens emitted by `stepCellPosition` directly so class drift fails geometry assertions. */
function parseCellGeometry(cell: ReturnType<typeof stepCellPosition>) {
  const basisMatch = /\bbasis-(0|2)\b/.exec(cell.cellClass);
  const growMatch = /\bflex-([12])\b/.exec(cell.cellClass);
  if (!basisMatch || !growMatch) throw new Error(`Unexpected flex tokens in cellClass: "${cell.cellClass}"`);
  return {
    basisPx: basisMatch[1] === '2' ? 8 : 0,
    grow: Number(growMatch[1]),
  };
}

function parseConnectorSpan(connector: string, width: number, nodeCenter: number) {
  if (connector === 'left-5 right-0') return { start: 20, end: width };
  if (connector === 'left-0 right-5') return { start: 0, end: width - 20 };
  if (connector === 'left-0 right-[calc(50%+12px)]') return { start: 0, end: nodeCenter - (NODE_RADIUS + CONNECTOR_GAP) };
  if (connector === 'left-[calc(50%+12px)] right-0') return { start: nodeCenter + (NODE_RADIUS + CONNECTOR_GAP), end: width };
  throw new Error(`Unexpected connector offset class: "${connector}"`);
}

function layoutTrack(total: number, trackWidth: number) {
  const cells = Array.from({ length: total }, (_, index) => stepCellPosition(index, total));
  const specs = cells.map(parseCellGeometry);
  const totalBasis = specs.reduce((sum, spec) => sum + spec.basisPx, 0);
  const totalGrow = specs.reduce((sum, spec) => sum + spec.grow, 0);
  const free = trackWidth - totalBasis;

  let cursor = 0;
  return cells.map((cell, index) => {
    const spec = specs[index]!;
    const width = spec.basisPx + (free * spec.grow) / totalGrow;
    const cellLeft = cursor;
    cursor += width;

    const localCenter = cell.align === 'start'
      ? NODE_RADIUS
      : cell.align === 'end'
        ? width - NODE_RADIUS
        : width / 2;
    const center = cellLeft + localCenter;
    const leftSpan = cell.leftConnector ? parseConnectorSpan(cell.leftConnector, width, localCenter) : undefined;
    const rightSpan = cell.rightConnector ? parseConnectorSpan(cell.rightConnector, width, localCenter) : undefined;

    return {
      cell,
      cellLeft,
      cellRight: cursor,
      nodeLeft: center - NODE_RADIUS,
      nodeRight: center + NODE_RADIUS,
      center,
      leftConnector: leftSpan ? { start: cellLeft + leftSpan.start, end: cellLeft + leftSpan.end } : undefined,
      rightConnector: rightSpan ? { start: cellLeft + rightSpan.start, end: cellLeft + rightSpan.end } : undefined,
    };
  });
}

function listTsxFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listTsxFiles(full);
    return entry.name.endsWith('.tsx') ? [full] : [];
  });
}

/** Collects opening JSX tags that wrap `offset` without having closed before it inside the same component source segment. */
function enclosingOpeningTags(source: string, offset: number): string[] {
  const before = source.slice(0, offset);
  const boundary = Math.max(before.lastIndexOf('\nfunction '), before.lastIndexOf('\nexport function '));
  const segment = boundary >= 0 ? before.slice(boundary) : before;
  const tagPattern = /<\/([A-Za-z][A-Za-z0-9.]*)\s*>|<([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|`[^`]*`|{[^}]*}|[^>])*)(\/?)>/g;
  const stack: { name: string; raw: string }[] = [];

  for (const match of segment.matchAll(tagPattern)) {
    const closingName = match[1];
    if (closingName) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.name === closingName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const openName = match[2]!;
    const selfClosing = match[4] === '/';
    if (!selfClosing) stack.push({ name: openName, raw: match[0] });
  }
  return stack.map((item) => item.raw);
}

describe('stepCellPosition geometry', () => {
  it.each([1, 2, 3, 4, 6])('anchors edges and spaces %i-step tracks at equal intervals', (count) => {
    const trackWidth = 480;
    const boxes = layoutTrack(count, trackWidth);

    expect(boxes[0]!.cell.align).toBe('start');
    expect(boxes[0]!.cell.triggerAlignClass).toBe('items-start text-left');
    expect(boxes[0]!.cell.leftConnector).toBeUndefined();
    expect(boxes[0]!.nodeLeft).toBeCloseTo(0, 6);
    expect(boxes[0]!.center).toBeCloseTo(NODE_RADIUS, 6);

    if (count === 1) {
      expect(boxes[0]!.cell.rightConnector).toBeUndefined();
      return;
    }

    const last = boxes[count - 1]!;
    expect(last.cell.align).toBe('end');
    expect(last.cell.triggerAlignClass).toBe('items-end text-right');
    expect(last.cell.rightConnector).toBeUndefined();
    expect(last.nodeRight).toBeCloseTo(trackWidth, 6);
    expect(last.center).toBeCloseTo(trackWidth - NODE_RADIUS, 6);

    const expectedPitch = (trackWidth - NODE_DIAMETER) / (count - 1);
    const expectedConnectorLength = expectedPitch - NODE_DIAMETER - CONNECTOR_GAP * 2;

    for (let i = 0; i < count; i += 1) {
      const box = boxes[i]!;
      expect(box.center).toBeCloseTo(NODE_RADIUS + i * expectedPitch, 6);
      if (i > 0 && i < count - 1) {
        expect(box.cell.align).toBe('center');
        expect(box.cell.triggerAlignClass).toBe('items-center text-center');
        expect(box.cell.cellClass).toContain('basis-0 flex-2 min-w-16');
      } else {
        expect(box.cell.cellClass).toContain('basis-2 flex-1 min-w-10');
      }
      if (i < count - 1) {
        const next = boxes[i + 1]!;
        expect(next.center - box.center).toBeCloseTo(expectedPitch, 6);
        expect(box.rightConnector!.start).toBeCloseTo(box.nodeRight + CONNECTOR_GAP, 6);
        expect(box.rightConnector!.end).toBeCloseTo(next.leftConnector!.start, 6);
        expect(next.leftConnector!.end).toBeCloseTo(next.nodeLeft - CONNECTOR_GAP, 6);
        expect(next.leftConnector!.end - box.rightConnector!.start).toBeCloseTo(expectedConnectorLength, 6);
      }
    }
  });
});

describe('StepTrack source and caller width guards', () => {
  it('keeps <ol aria-label="Steps"> full-width and applies explicit alignment on StepContent triggers', () => {
    const source = readFileSync(STEP_TRACK_FILE, 'utf8');
    const olTag = /<ol aria-label="Steps"[^>]*>/.exec(source)?.[0];
    expect(olTag).toBeDefined();
    expect(olTag).toContain('w-full');
    expect(source).not.toContain('[align-items:inherit]');
    expect(source).toContain('alignClass={cell.triggerAlignClass}');
  });

  it('prevents every StepTrack caller from wrapping the track in width-shrinking containers', () => {
    const callers = new Set<string>();
    const violations: string[] = [];

    for (const file of listTsxFiles(WEB_SRC)) {
      if (file === STEP_TRACK_FILE) continue;
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(TRACK_TAG)) {
        const rel = relative(WEB_SRC, file);
        callers.add(rel);
        for (const tag of enclosingOpeningTags(source, match.index ?? 0)) {
          const hit = SHRINK_CLASS.exec(tag);
          if (hit) violations.push(`${rel} <${match[1]}> wrapped by "${hit[0]}" in ${tag.slice(0, 120)}`);
        }
      }
    }

    expect(callers.size).toBeGreaterThanOrEqual(7);
    expect(violations).toEqual([]);
  });
});
