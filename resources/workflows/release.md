---
name: Release
description: Check, deploy to your server (on your yes), verify it there, then a release report
command: release
---
## Check
agent: Reviewer
gate: verdict
max-rounds: 1
Make sure what is about to be released is ready: the build and the tests pass locally, and nothing uncommitted is left out.
Say exactly which commit or version is being released.

## Deploy
agent: Coder
gate: confirm
Deploy the checked version to the server the way this project deploys (its house rules and knowledge say how).
Run each step with remote_run (or the project's deploy script), watch for errors, and report every command and its result.

## Verify
agent: Reviewer
gate: verdict
on-fail: Deploy
max-rounds: 1
Verify the release on the server with remote_run, using commands that only look: the services are up (docker compose ps,
systemctl status), the logs since the deploy show no new errors, the health checks answer, and a quick smoke test of the
main feature works. Report each check and its result; anything wrong, with the log lines that show it.

## Report
agent: Writer
Write the release report (write_report, kind release): what was released, how it was deployed, what was verified and how,
anything still to watch. Keep it short; a diagram only if the deploy has several moving parts.
