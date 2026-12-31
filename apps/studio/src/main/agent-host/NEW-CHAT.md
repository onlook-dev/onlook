# Starting a new chat

`newChat` decides whether to proceed; `startSession` acts. `newChat` refuses, before anything is queued, when a turn is running, when no live session exists, or when the chat holds nothing the user said. Only the archive-and-restart sequence goes through the lifecycle queue, so nothing runs between the archive and the fresh start.

```
archive the rows -> forget both stored records and the always-allow grants -> stop the old session -> start a fresh one
```

The order matters. `startSession` clears the transcript before it makes the new session, so the archive is written first. A write that throws leaves the old session live and resumable, with its grants intact.

Forgetting is what makes the chat new. Without it, `planSession` returns the stored Claude record and `storedAppServerThread` hands Codex a thread id, so the agent remembers a chat the user was told is gone. Both Harnesses' records are forgotten, since a Project that switches Harness later would otherwise resume the other one. Always-allow grants outlive the CLI process that took them, and this is the only control that clears them; the confirm dialog says so (ONL-2933).

A late row from the replaced session is dropped, never written into the fresh chat. An ordinary close still writes its own last rows (ONL-2254).

## Switching agent

`session.switchHarness` is a new chat on the other Harness, for this Project only (ONL-2903):

```
archive the rows -> forget both stored records and the always-allow grants -> stop -> write the Project's agent -> start
```

It refuses mid-turn, when the requested Harness is already running, and under a `STUDIO_HARNESS` pin, which outranks the Project's own choice. Each refusal comes before the archive. A chat with nothing the user said is not archived but still switches. The Harness being left names where it saved the chat (`AgentBackend.transcriptPath`), and the next user prompt carries that path once, in context only the model sees.

## When the agent can't resume a chat

`startSession` clears a saved chat when Claude no longer has its session, or when no Codex thread is recorded for the Project. It archives the chat first, unless New chat or a switch already did, and then starts empty. Claude Code deletes its own sessions after 30 days by default, so this happens to anyone who comes back to a Project later than that. A chat that can't be read, archived or cleared is held (ONL-3812).

Start new chat on a held chat keeps it before anything else changes:

```
archive every chat that reads -> forget both stored records and the always-allow grants -> start
```

If a chat can't be read, or that start can't clear it, the Project's file is renamed and the start runs again without reading it. The rename comes after the records are forgotten, so quitting partway shows the notice again. A chat still in the old shared `transcripts.json` gets a copy under the same name before a clear takes it out of there. Once a Project is open, rows still in that file stay there, because the next save would write over them. Both chats number their turns from `t1`, so once the new one has a turn, later launches leave the old rows in that file too: on disk, but not on screen.

Codex refusing a thread it was asked to resume is not this case: those rows stay on screen and on disk.

## What counts as a conversation

A row the user didn't write doesn't count: not `session.welcome`, and not a `message.user` with `origin: 'studio'`, which Onlook sends on the user's behalf. `isUserSpoken` in `@studio/events` is the one test for this, and `isUserSpokenItem` answers it for a projected row.

The archive keeps `MAX_ARCHIVED_CHATS` and drops the oldest, and it holds a chat's only copy, so archiving an empty chat would cost a real one.

`chat-history.ts` migrates an archive from an older version entry by entry instead of quarantining it, because a migration that returned empty state would be written back over the only copy.

## Telemetry

`chat_new_started` and `chat_agent_switched` are captured after the fresh session starts, so a refused or cancelled step records nothing. Only the renderer knows where the user chose, so the command carries it as `entry` (ONL-2612).
