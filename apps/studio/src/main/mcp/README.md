# Connecting an agent to Onlook

While Onlook is open, it runs an MCP server that a coding agent on the same Mac can use to work on Onlook's canvas: list Onlook's Projects, open one or the folder the agent works in, make a new one from a first page, read and write the files of Projects Onlook made blank, and add, move, read and capture Frames. It runs no command the agent names, and reads no files outside a Project.

## Connect

Onlook writes the server's address and token to `mcp.json` in its data folder, `~/Library/Application Support/com.onlook.studio/mcp.json` (a build from source uses `com.onlook.studio.source`). Its `tokenUrl` carries the token in the path, so it is the one value a client needs:

```sh
jq -r .tokenUrl ~/Library/Application\ Support/com.onlook.studio/mcp.json
```

Claude Code:

```sh
claude mcp add --transport http --scope user onlook "<tokenUrl>"
```

Codex:

```sh
codex mcp add onlook --url "<tokenUrl>"
```

Antigravity: add `"onlook": { "serverUrl": "<tokenUrl>" }` under `mcpServers` in `~/.gemini/config/mcp_config.json`.

Claude Desktop starts local MCP servers only as a command (stdio) or a bundle, so it cannot use this URL. It needs a bridge that Onlook does not ship yet.

A client that can send headers can use `url` instead, with `Authorization: Bearer <token>`.

The token stays the same across launches, and a client connected before Onlook restarts keeps working once it is open again. Deleting `mcp.json` while Onlook is closed makes a new one on the next launch, and every client then needs the new value.

On a Mac other people log in to, anyone who can read a client's config can use the token, and so the tools. `mcp.json` is readable only by you; a client's config may not be (Antigravity's `~/.gemini/config/mcp_config.json`, for one), so set it to mode 600 (`chmod 600 <file>`). To revoke a token that got out, delete `mcp.json` while Onlook is closed.

## Rules

- The server listens on `127.0.0.1:47820` in a packaged build. A development build, and a packaged build started with `STUDIO_STATE_ROOT` or `AGENT_HEADLESS` (which skip the single-instance lock), listen only when `STUDIO_MCP_PORT` names a port (`0` lets the system pick one). A taken port leaves no server, and the log says so.
- The `local-mcp-server` flag turns it off remotely, from the next launch after flags refresh.
- A request with an `Origin` header gets a 403. Otherwise it needs the token and a `Host` of `127.0.0.1` or `localhost` on that port, or it gets a bare 404. Only POST is served. A body that declares more than 1 MB gets a 413 before it is read, and one that grows past 1 MB is cut off there. The log names why a request was refused, never the token, at most once every 10 seconds.
- Tools never offer project setup or any other command the agent names: an outside agent's client may sandbox its own shell, and Onlook's would not be. The only programs they start are Onlook's own static server and the git commands that make a Project or, for `open_folder`, give a folder its `git init` and first commit.
- `server_running` is not offered. For a Project Onlook does not serve itself, an outside agent runs its own dev server and shows it with `create_frame` by url; Onlook does not track that server.
- `create_image` reads only files inside the Project.
- `open_folder` shows a folder in place, recorded with `placement: 'in-place'`. It refuses the disk, the home folder and above, anything holding or inside Onlook's data, a folder with files that is not a repository, a checkout whose git folder lives elsewhere, a bare repository, a repository git won't open for its owner, and a repository with no commits that has a remote or other refs or is not on a branch. An empty folder gets `git init` and one empty commit by Onlook, a repository with no commits gets that commit, built from the empty tree so nothing staged goes in, and the reply names both. Project Chat works there too, Remove leaves the folder, and closing its tab stops only Onlook's own server and agent session for it, never a process the Onlook Agent started there. Onlook changes nothing else in the folder on its own; a Duplicate or New Project the person asks for makes a branch and a linked worktree in its repository, fetched like any import's.
- A folder shown in place with neither `package.json` nor `server.mjs` is served by Onlook's static server from its data folder, with a waiting page until `index.html` exists; any other folder runs its own dev server.
- `open_folder` shows any git repository or empty folder a client with the token names, outside the refusals above, and while Onlook serves a folder, any program on this Mac can read its files through that port on `127.0.0.1`.
- `list_project_files`, `read_project_file`, `write_project_file` and `edit_project_file` reach only Projects Onlook made blank (`workspaceHeldOrigin` is `blank`) on the plain-page starter (`servesStatically`): never a copy of the person's own work, which can hold the environment files Onlook copies into it, and never a blank Project on the React starter, whose server runs the folder's files as code. Inside one they refuse a path that leads out, by name, by absolute path or through a link; any path with a name starting with a dot, which covers `.git` (whose hooks would run on Onlook's next git command), environment files, and the settings folders where coding agents and editors keep commands they run, such as `.codex/` and `.claude/`; and writes to `server.mjs`, whose exact bytes are what lets Onlook start the folder's server unattended, to `node_modules`, and to the React starter's marker files, which would switch the folder to the React starter. Names are compared as the Mac's filesystem compares them, case and Unicode folded, so `Server.mjs` is `server.mjs`. Writes are atomic, so a write replaces a link instead of following it. None deletes, renames or runs anything.
- `open_project`, `write_project_file` and `edit_project_file` start Onlook's server for a blank Project whose server stopped, and add a Frame on its page when none shows it. Calls for one Project take turns, so calls at once start one server and add one Frame.
- `create_project` makes a blank Project the way the Projects screen does, in a tab of its own, with the agent's files in place of the starter page. It refuses before anything touches the disk when Onlook is not set up yet (the projects folder can still change then) or every Project tab is in use.
- Logs and telemetry carry the tool's name and outcome and the kind of client, never a path or an argument.
- The guidance an outside agent gets (`primer.ts`) describes only the tools this server offers. It is separate from the Onlook Agent's instructions.
