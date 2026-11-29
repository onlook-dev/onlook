# PROTOTYPE.md

`prototype` is a design environment that runs ahead of `main`. Designers explore on it; engineers lift finished work off it in small PRs. Read this with `AGENTS.md`, which still applies except where this file says otherwise.

## The branch

- `prototype` is never merged into `main`, and no PR targets `main` from `prototype`. Work reaches `main` only as the extracted PRs described under Implementing.
- `prototype` is rebased onto `main`, never merged from it. Its own commits replay on top of `main`'s tip, so `git log main..prototype` is always exactly the prototype work.
- Rebase by hand whenever `main` moves:
  `git fetch origin && git switch prototype && git rebase origin/main`, resolve, run `bun run typecheck`, then `git push --force-with-lease origin prototype`.
- After a rebase, a commit whose change already landed on `main` drops out. Commits that only half landed are resolved toward `main`'s version.
- Push to `prototype` only with `--force-with-lease`, and pull it with `git pull --rebase`: its history is rewritten every day.
- Prototype commits use `type(scope): ...` like `main`, with the scope naming the area explored. A commit that is only scaffolding for exploration (a shim, a mock, fixture data) uses the type `spike`, so extraction can leave it behind.

## Exploring

The designer explores new features and concepts freely. The Onlook Agent and coding agents make that possible by standing up whatever the feature would need, without the real backend existing yet.

- **Mock behind the real seam.** A mock replaces something at the boundary the real code would cross: an IPC channel row in `packages/events/src/channels.ts` and its handler in main, a `window.studio` bridge method, a network client, an SDK event stream. Components above the seam stay the code that would ship. Never mock by editing a component to skip its data.
- **Match the real shape, quirks included.** Mock data uses the existing types (`StudioEvent`, `ProjectSummary`, `CanvasDoc`, the channel's declared types) and copies how the real thing actually behaves: optional fields that are often missing, ids in the real format, pagination, ordering, latency, partial results, refusals through `ignoreRefusal()`-style paths, error owners, and the streaming order of `emit` channels. Read the real producer before writing its mock, and build fixtures through `@studio/fixtures` where they exist. A prototype that only works on tidy data will not survive contact with `main`.
- **Keep shims separate.** Mocks and shims live under a `prototype/` directory beside the module they stand in for (for example `main/agent-host/prototype/`), are selected in one place by `STUDIO_PROTOTYPE=1`, and are imported by nothing outside that switch. Removing every `prototype/` directory and the switch leaves code that builds.
- **New surface still follows the rules.** New strings go in the catalog with `t()`, new requests go through the bridge, new UI respects the renderer layers and component sheets. Exploration may skip translations into other languages, changesets and analytics; extraction adds them.
- **Stay runnable.** `bun dev` works on `prototype` at all times. `bun run verify` may fail on prototype-only scaffolding, but typecheck must pass.
- Mark open questions for engineering in the code with `@prototype` and one line, so extraction can find them.

## Implementing

When an exploration is ready, engineers extract it into PRs against `main`. A coding agent asked to "implement" or "extract" a prototype does this:

1. **Map the diff.** Read `git diff origin/main...prototype` for the area and group it into changes that each stand alone: a type or channel, a main-side handler, a component, a string set, a refactor the feature needed. Leave behind everything under `prototype/`, `STUDIO_PROTOTYPE` and `spike` commits.
2. **Order by dependency, ship without one.** Each PR branches from `main` (never from `prototype` or another open PR), builds and passes `bun run verify` on its own, and leaves `main` working if it is the only one that lands. When B needs A, A lands first and B is cut from `main` after it. A piece that only makes sense with its caller ships behind a flag or with its caller.
3. **Rewrite, don't copy.** Port the code onto `main` as a reviewer expects it: real data in place of mocks, `@prototype` notes resolved, comments per `WRITING.md`, tests beside the module, translations, a changeset, and analytics per `CODING.md`.
4. **Keep each PR small and focused.** One reason to exist, a title in the commit format, a description of what changed for the user and why, how it was tried, and the ticket. No PR mentions the prototype as its justification; it argues for itself.
5. **Close the loop.** When the PRs land, the next rebase drops their prototype commits. Delete leftover mocks for the extracted area from `prototype`.
