// global.db 006: `verdict` now carries the summary, findings and check rulings, so the built-in agents' closing paragraph
// that said its only argument is the verdict is swapped for the new one on hosts seeded before. An owner's own agents, and
// a built-in whose text no longer holds the old paragraph, are left alone. Forward-only: never edited.
export default `
UPDATE agents SET instructions = replace(instructions,
'End the way your task says. A check Relay gave you ends with one call of verdict, whose only argument is the verdict:
"approve", "approve_with_fixes", "changes_needed" or "needs_decision". Each point, with its file and line, goes in your
reply, not in verdict.',
'End the way your task says. A check Relay gave you ends with one call of verdict: the verdict ("approve",
"approve_with_fixes", "changes_needed" or "needs_decision"), a short summary, each finding (text, file, line, severity)
and your ruling on each acceptance check (checkId, met, reason).')
WHERE custom = 0;
`;
