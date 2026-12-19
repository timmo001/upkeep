# Models: one profile per role

The approved role table, which Infra seeds into `Profiles.roles` in the baseline (S1) and which coordinators start every worker from. No agent picks a model: a session's `role` names its profile, and a coordinator override in `Profiles.coordinators` is the only exception.

## Profile strings

A profile is written `<provider>/<id>#<variant>`, such as `github-copilot/claude-opus-5.5#high`. The variant is optional. `Profile` in `packages/api/src/sessions/Schema.ts` checks the shape; the worker splits it into OpenCode's provider, model and variant when it starts a session.

## The table

Six roles, the `Role` literals in `packages/api/src/sessions/Schema.ts`. There is no `writer` role: writing (docs, reports, wiki proposals) is a builder's job from a full brief.

| Role           | Profile                                 | Runner-up                                                     | Used for                                             |
| -------------- | --------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| `coordinator`  | `github-copilot/claude-opus-5.5#high`   | `github-copilot/gemini-4-neon#high`                           | Each coordinator's own long-lived session            |
| `researcher`   | `github-copilot/gemini-4-neon#high`     | `github-copilot/claude-opus-5.5#high`                         | Research stages, catch-up, sorting sources           |
| `investigator` | `github-copilot/claude-opus-5.5#high`   | `github-copilot/gemini-4-neon#high`                           | Bugs, failures, root causes and security             |
| `builder`      | `github-copilot/claude-sonnet-5.5#high` | `github-copilot/claude-haiku-5.5#high` (one-place parts only) | Build stages and agent steps, from a full spec       |
| `reviewer`     | `github-copilot/gemini-4-neon#medium`   | `github-copilot/claude-opus-5.5#high`                         | The review after every change, and the `review` step |
| `quick`        | `github-copilot/claude-sonnet-5.5#high` | `github-copilot/claude-haiku-5.5#high`                        | Mechanical edits with no decisions                   |

## Rules that go with it

- Every role runs on `github-copilot`; none runs on a subscription with a weekly limit, since a review runs after every change.
- The reviewer is from a different lab than the builder, so a change is checked by another family of model.
- A builder that fails twice on the same part goes up to the investigator's profile. That's the coordinator's move, recorded on the work; the builder never switches itself.
- Runner-ups are for when a profile's model is unavailable. The model check step (`model-check`) holds a decision when a profile's model disappears from what OpenCode serves; it never switches on its own.
- Changing the table is his decision. The models review (18 December 2026) that chose it is on the wiki's model-choices page, which this file follows.
