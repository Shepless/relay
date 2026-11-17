# Notes

Learnings kept from the team's work (each approved by the user).

- 2026-11-17: VS Code folds every response part before a turn's last non-markdown part (a ChatResponseMultiDiffPart included) into "Completed N steps", so anything drawn after the agent's reply must be markdown only. Since aab3778, end-of-turn diff cards are markdown with Keep/Undo/Open diff links (`reportEdits(..., afterReply)` in src/chat/RelayChatParticipant.ts, TurnState.ending). Cards drawn during the turn are still ChatResponseMultiDiffPart. Read 2026-11-17. _(Chat-Surface, Relay Self-Hosting Adoption And Bug Fixes Summary)_
