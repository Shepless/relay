/**
 * Memory macOS can hand out now, from `vm_stat` output: its free pages plus its inactive (reclaimable) pages, the
 * figure psutil reports as available. `os.freemem()` on macOS counts free pages alone, so an idle Mac whose memory sits
 * in file cache would read as nearly full. Null when the output does not name a page size and both counts.
 */
export function vmStatAvailableBytes(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const pages = (label: string) => new RegExp(`^Pages ${label}:\\s+(\\d+)\\.$`, 'm').exec(output)?.[1];
  const free = pages('free');
  const inactive = pages('inactive');
  if (pageSize === undefined || free === undefined || inactive === undefined) return null;
  return (Number(free) + Number(inactive)) * Number(pageSize);
}
