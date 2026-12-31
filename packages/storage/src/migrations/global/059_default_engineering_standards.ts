export default `
WITH original(position, do_text, dont_text) AS (VALUES
  (0, 'Keep one source for each fact.', 'Store the same fact twice.'),
  (1, 'Use public interfaces.', 'Reach into module internals.'),
  (2, 'Reuse existing helpers.', 'Copy logic between features.'),
  (3, 'Remove unused files and exports.', 'Leave dead code behind.'),
  (4, 'Page results at the source.', 'Load all rows to count them.')
), revised(position, do_text, dont_text) AS (VALUES
  (0, 'Keep one canonical owner for state, data, events, and implementations; fix root causes at the owner.', 'Bolt parallel copies, duplicate filters, or sticky plasters beside an existing owner.'),
  (1, 'Build features and integrations behind narrow plug-and-play interfaces with pure cores and I/O at the edges.', 'Reach into module internals or leak I/O, provider logic, or wall clocks into core code.'),
  (2, 'Search existing symbols first and reuse or extend shared helpers, queries, and components.', 'Copy-paste logic between features or reinvent existing primitives.'),
  (3, 'Place code in tidy, well-owned folders and delete dead files, exports, flags, and expired shims cleanly.', 'Dump cross-cutting code into misc folders or leave dead code and undated workarounds behind.'),
  (4, 'Index hot queries, push filtering and paging to storage, and bound every loop, queue, cache, and timeout.', 'Query in loops, load full tables to count, add arbitrary caps, or block the hot path.'),
  (5, 'Prefer one clean, uniform rule over special cases, extra modes, or speculative abstractions.', 'Add conditional workarounds, extra flags, or clever overrides for unrequested edge cases.'),
  (6, 'Commit related writes atomically, handle errors explicitly, and clean up timers, handles, and child processes.', 'Swallow errors silently, keep crash-critical state only in memory, or leak background resources.'),
  (7, 'Inject clocks, OS, and I/O in tests and base external parsers on real captured outputs.', 'Use real sleeps, invent fake API payloads, or write brittle tests asserting mocks or styling.')
)
INSERT OR REPLACE INTO engineering_standards (position, do_text, dont_text)
SELECT position, do_text, dont_text FROM revised
WHERE (SELECT standards_rev FROM settings WHERE id = 1) = 0
  AND (SELECT count(*) FROM engineering_standards) = 5
  AND NOT EXISTS (
    SELECT position, do_text, dont_text FROM original
    EXCEPT SELECT position, do_text, dont_text FROM engineering_standards
  );
`;
