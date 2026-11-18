---
name: Feature
description: Plan, build in a review loop, test, then the PR
command: feature
---

## Plan

agent: Lead
gate: you
Write a short plan for the request: what changes, which files, the steps in order, and the risks.
Do not change any files. Ask the user (ask_user) about anything that is theirs to decide.

## Build

agent: Coder
loop: review
check: auto
critic: Reviewer
max-rounds: 3
Implement the approved plan. Keep the change small and focused; follow the house rules.
Report what you changed, file by file, and anything you could not do.
The project check runs after each round, then the Reviewer checks the change against the plan and the house rules:
bugs, missed cases, risky code, files that grew too big (file, line, what is wrong, what to do instead).

## Test

agent: Tester
gate: verdict
on-fail: Build
max-rounds: 3
Run the project's tests and checks (and add a test for the new behaviour if there is none).
Report exactly what you ran and what passed or failed.

## Ship

agent: Coder
Commit the work on its own branch with a Conventional Commit message, push it and open the pull request.
Reply with the PR link and a one-paragraph summary.
