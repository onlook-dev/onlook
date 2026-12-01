# GitHub import

Behind the `github-import` flag, off by default. With it off, nothing here runs: no connection requests, clones, cleanup or events.

## Credentials

A provider with the `github` capability supplies the broker in `backend.ts`: `start`, `status`, `repositories` and `credential`. The provider's service owns the OAuth grant and its refresh. Onlook holds a short-lived credential in main only while it lists branches or clones. It is never a renderer prop, SDK input, environment variable or saved setting.

Providers may also implement all three optional status reads: `identity`, `repositoryAccess(repository)` and `pullRequests(repository, branch, headOwner?)`. Their token-free results describe the connected account, repository and parent permissions, and pull requests with aggregate checks. Organization restrictions remain typed as `sso_required` or `approval_required`; every other failed read, `forbidden` included, leaves an incomplete measurement, never a permission, a denial or an empty pull-request list. Each read is bounded, and only the nine known fields of a pull-request row are copied. A connected account supplies the top-bar status without requiring `gh`. A provider without these reads, and any answer that does not establish the connection, keeps the CLI path.

Git gets the credential through the operating system's curl over a Unix socket in a directory only its owner can enter, protected by a nonce and matched to an exact HTTPS host and path; on Windows, where a path listens as a named pipe curl cannot reach, the same request goes to a loopback port. The helper configuration holds the nonce, not the token, and curl ignores user configuration and proxies. The helper does not run the app executable, so packaged security fuses can keep Node mode disabled. Git runs with credential helpers, hooks, redirects, templates and inherited Git overrides turned off.

## Cloning

A clone goes into a directory created exclusively for it. A journal and an ownership marker let the next startup remove only interrupted clones it owns, and cancelling waits for that cleanup. A finished clone continues through the normal copy-and-Project-branch flow. A repository whose remote is already registered opens its existing Workspace instead.

The service owns one import phase: idle, loading, ready, cloning, done or failed. `GithubImportState` is the snapshot sent to the renderer, derived from that phase. A newer selection replaces an older one's pending work in both processes. Clone requires the repository id to match main's current selection and asks for a fresh credential only after the press. Open project (`open`) checks only the workspace registry and never clones or asks for a credential.

One clone run lives from its press to its last line of cleanup, and only while it is still the current run does its result reach the phase. A press that arrives while the run before it is still finishing waits for that run rather than being dropped, so the import never answers a press with the state it already had. A run nobody is left to answer ends as `superseded`, which is neither a failure the person can retry nor a cancel they asked for; its scalar reason says who left — a different account signed in, nobody did, or the import was switched off. A run belongs to the account that pressed Clone and to the account session it pressed in. How that session ended is recorded on the run as soon as Onlook notices — by the account hook, or by the next command the picker sends — because a run reporting minutes later sees only who is signed in by then: a sign-out ends the run even when the same account signs back in first, and a sign-in that ended no session changes nothing.

A run superseded by an account change leaves a notice beside the phase, owed to the account that replaced the one which pressed Clone, and only while that account is still the one signed in: a later arrival never saw the clone. One record holds the phase and the notice, so every reset decides both: the one that account's own arrival performed leaves the notice standing, and every other reset drops it, the import being switched off included. A run nobody was signed in to inherit, one the import was switched off under, or one that stops while it is off, owes nothing.

The run stops long after the picker was answered, so main pushes the notice on its own channel and the picker shows it without asking again; only a press already waiting for that run goes unpushed, because the press is the answer. Studio primes the picker with `status`, `repositories` and `begin` by itself, so those leave the notice standing; the first command only a person's press produces answers it, including a press that waited through the old run's cleanup.

A failed phase carries its own way out as `recovery`: `reconnect` only for a credential the provider refuses or a token GitHub itself rejects, and `access` for a repository that is simply not shared with Onlook. A credential the provider cannot issue at all is a `network` failure with no way out but trying again, never an access one. None of them changes the account's connection, so Connections still reads connected while a single clone asks to reconnect.

## Analytics

Import events carry only bounded source, entry point, outcome, next-action and step values, plus the hashed `project_id`. Repository names, owners, URLs, branch names, paths and credentials never go in them.
