const guides = [
  {
    name: 'testing',
    summary: 'Choose a focused test for each change.',
    body: `Extend an existing test first. Exercise observable behaviour and keep one case per distinct risk.
Use captured output for external formats. Reserve source, style and documentation scans for one central policy test.
Share expensive read-only setup and give each test a writable copy. Control the clock instead of sleeping.
Preserve security, migration, recovery and regression checks.`,
  },
  {
    name: 'boundaries',
    summary: 'Check which module owns a decision.',
    body: `Trace callers to the module that owns the rule or data. Extend its public interface and keep the decision there.
Keep dependencies one-way. Pass in external effects so core decisions can run in isolation.
Validate untrusted inputs at entry and commit related writes together. Report failures without exposing secrets.`,
  },
  {
    name: 'performance',
    summary: 'Keep repeated work and memory use bounded.',
    body: `Identify what triggers the work and measure how often it runs. Check what grows when the data grows a hundredfold.
Fetch only what changed or will be shown. Filter and page at the source and batch repeated reads.
Limit concurrency, queues, caches and retries. Set deadlines and release resources on success, failure and cancellation.`,
  },
  {
    name: 'hygiene',
    summary: 'Find unused files, exports and temporary fixes.',
    body: `Trace the root cause and search the agreed scope for every instance. Reuse an existing helper where it fits.
After replacing behaviour, check callers and remove obsolete files, exports, flags, workarounds and documentation.
Keep unrelated changes out of the diff. Explain non-obvious constraints and run focused checks before handing over.`,
  },
];

export const GUIDE_INDEX = guides.map(({ name, summary }) => `files_read action=guide name=${name} — ${summary}`).join('\n');

export function readGuide(name: string): string {
  const guide = guides.find(entry => entry.name === name);
  if (!guide) throw new Error('Unknown practice guide');
  return guide.body;
}
