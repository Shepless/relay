---
name: Research
description: Investigate a question with the experts and the web; a write-up with sources and a recommendation, no code
command: research
---
## Question
agent: Lead
gate: you
Restate the question precisely: what we need to know, why, and what a good answer looks like.
List the sub-questions and which experts (hand-offs) or sources you will use. Change no files.

## Research
agent: Researcher
Research it: read the project's own files and knowledge areas, and search the web from primary sources.
Keep a list of every source with its URL. Mark anything uncertain or disputed. Change no files.

## Write-up
agent: Writer
gate: you
Write the findings as a report (write_report, kind research): the answer, the evidence, the options with their trade-offs,
your recommendation, and the sources, with a diagram where it helps.
If an expert should remember something from this, propose it as a note (propose_note).
