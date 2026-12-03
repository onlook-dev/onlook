# Connecting an agent to Onlook

While Onlook is open, it runs an MCP server that a coding agent on the same Mac can use to work on Onlook's canvas: list Onlook's Projects, open one or the folder the agent works in, make a new one from a first page, read and write the files of blank Projects Onlook still serves as a plain page, and add, move, read and capture Frames. It runs no command the agent names, and reads no files outside a Project.

## Connect

Onlook writes the server's address and token to `mcp.json` in its data folder, `~/Library/Application Support/Onlook Studio/mcp.json` (a build from source uses `Onlook Studio Source`, and a launch with `STUDIO_STATE_ROOT` uses that folder). Its `tokenUrl` carries the token in the path, so it is the one value a client needs:

```sh
jq -r .tokenUrl ~/Library/Application\ Support/Onlook\ Studio/mcp.json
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

Claude Desktop starts local MCP servers only as a command, so Onlook writes a small bridge beside `mcp.json`, `mcp-bridge.mjs`, that runs on Node 18 or later and passes Claude's messages to the server. `mcp.json`'s `stdio` field is the entry that starts it, with the full path of the `node` your login shell finds. When that `node` is a version manager's shim or per-shell link, the entry names the binary behind it, so it works whatever folder Claude starts it from:

```sh
jq .stdio ~/Library/Application\ Support/Onlook\ Studio/mcp.json
```

Add it as `"onlook": <stdio>` under `mcpServers` in `~/Library/Application Support/Claude/claude_desktop_config.json`, then quit and reopen Claude. These steps are for macOS. The entry holds no token: the bridge reads `mcp.json` on every request. When `mcp.json` has no `stdio` field, Onlook found no `node` it could name: check that Node is installed ([nodejs.org](https://nodejs.org)), then reopen Onlook. With a version manager that has no global version set (asdf, mise), set one, then reopen Onlook. If Node moves later, as it does when a version manager removes the version the entry names, copy the entry again.

A client that can send headers can use `url` instead, with `Authorization: Bearer <token>`.

The token stays the same across launches, and a client connected before Onlook restarts keeps working once it is open again. Deleting `mcp.json` while Onlook is closed makes a new one on the next launch, and every client except Claude Desktop then needs the new value.

On a Mac other people log in to, anyone who can read a client's config can use the token, and so the tools. `mcp.json` is readable only by you; a client's config may not be (Antigravity's `~/.gemini/config/mcp_config.json`, for one), so set it to mode 600 (`chmod 600 <file>`). To revoke a token that got out, delete `mcp.json` while Onlook is closed. While Onlook is closed, the Claude Desktop bridge sends the token only for Claude's own calls, as the other clients do; its background check waits until `mcp.json` shows Onlook running again, so another account listening on the port in the meantime gets the token only if a process of yours has since taken the pid Onlook last had.

## Rules

- The server listens on `127.0.0.1:47820` in a packaged build. A development build, and a packaged build started with `STUDIO_STATE_ROOT` or `AGENT_HEADLESS` (which skip the single-instance lock), listen only when `STUDIO_MCP_PORT` names a port (`0` lets the system pick one). A taken port leaves no server, and the log says so.
- The `local-mcp-server` flag turns it off remotely, from the next launch after flags refresh.
- A request with an `Origin` header gets a 403. Otherwise it needs the token and a `Host` of `127.0.0.1` or `localhost` on that port, or it gets a bare 404. Only POST is served. A body that declares more than 1 MB gets a 413 before it is read, and one that grows past 1 MB is cut off there. The log names why a request was refused, never the token, at most once every 10 seconds.
- Tools never offer project setup or any other command the agent names: an outside agent's client may sandbox its own shell, and Onlook's would not be. The only programs they start are Onlook's own static server and the git commands that make a Project or, for `open_folder`, give a folder its `git init` and first commit.
- `server_running` is not offered. For a Project Onlook does not serve itself, an outside agent runs its own dev server and shows it with `create_frame` by url; Onlook does not track that server.
- `create_image` reads only files inside the Project.
- `resize_frame` is `move_frame` with only a width and a height, offered under its own name because a client that defers tools finds them by name, and an agent searching for a resize missed `move_frame`. The Onlook Agent has only `move_frame`.
- `open_folder` shows a folder in place, recorded with `placement: 'in-place'`. It refuses the disk, the home folder and above, anything holding or inside Onlook's data, a folder with files that is not a repository, a checkout whose git folder lives elsewhere, a bare repository, a repository git won't open for its owner, and a repository with no commits that has a remote or other refs or is not on a branch. An empty folder gets `git init` and one empty commit by Onlook, a repository with no commits gets that commit, built from the empty tree so nothing staged goes in, and the reply names both. Project Chat works there too, Remove leaves the folder, and closing its tab stops only Onlook's own server and agent session for it, never a process the Onlook Agent started there. Onlook changes nothing else in the folder on its own; a Duplicate or New Project the person asks for makes a branch and a linked worktree in its repository, fetched like any import's.
- A folder shown in place with neither `package.json` nor `server.mjs` is served by Onlook's static server from its data folder, with a waiting page until `index.html` exists; any other folder runs its own dev server.
- `open_folder` shows any git repository or empty folder a client with the token names, outside the refusals above, and while Onlook serves a folder, any program on this Mac can read its files through that port on `127.0.0.1`.
- `list_project_files`, `read_project_file`, `write_project_file`, `edit_project_file` and `delete_project_file` reach only a blank Project Onlook still serves as a plain page, the same test that decides whether reopening it restarts Onlook's static server: Onlook made it blank, its `server.mjs` is Onlook's static server, that server was never retired for a dev server of the folder's own, it has no saved setup, and it has no `package.json`. Anything else, a copy of the person's own work or a folder shown in place included, is refused, and a save never starts a server for it. Inside one, every name in a path is ASCII letters, digits, `-` and `_`, never starts with `-`, and is not `node_modules` or a Windows device name; a folder's name has no dot, and a file's name has dots only between its parts and ends in `html`, `css`, `js`, `svg`, `png`, `jpg`, `jpeg`, `gif`, `webp`, `ico` or `txt`, and is not a tool's `*.config.*`. So the tools never run anything, and never write a file that a tool or an agent loads on its own: a config (`package.json`, `vite.config.js`, or a folder named like one), an instruction file (`CLAUDE.md`, `AGENTS.md`), anything under `.git` or another dot folder, `server.mjs`, or a marker that changes how Onlook classifies the Project. They don't stop a page's own `.js` from becoming code if the person later adopts a toolchain that runs it. A path that leads out, by absolute path or through a link, is refused. Writes are atomic, so a write replaces a link instead of following it. `delete_project_file` deletes one regular file under those names, never a folder or a link, and none renames anything.
- `open_project`, `write_project_file` and `edit_project_file` start Onlook's server for a blank Project whose server stopped, and add a Frame on its page when none shows it; `open_project` does the same for a folder shown in place that Onlook serves, as `open_folder` does. Calls for one Project take turns, so calls at once start one server and add one Frame; a call waits at most 30 seconds for the one before it.
- `create_project` makes a blank Project the way the Projects screen does, in a tab of its own, with the agent's files in place of the starter page. It refuses before anything touches the disk when Onlook is not set up yet (the projects folder can still change then) or every Project tab is in use.
- `create_project`, `open_project` and `open_folder` take `hide_panels`. With `true`, main closes the Project tab's Sidebar and chat panel (`TabHost.setRails`). The order reaches the tab on the same message the top bar's buttons send, but carries `hidden`, so the tab sets the rails (in Design and Preview alike) instead of flipping them. The order waits, up to 10 seconds, for the tab to finish landing the Project, since the landing resets the rails; it goes before any Frame, and the reply says so only once it was sent. Left out, the panels stay as they are. Nothing reopens them but the person.
- `emote` plays a burst of emoji over the Project's canvas, tagged with the agent's name, at most one every 3 s per Project. It never opens a tab, plays in a tab behind another while saying so, and reports a burst shown only once the Project's canvas answers that it plays it. The name comes from the client's `initialize` name, kept in the session id beside the kind (`packages/events/src/outside-agent-names.ts`), so it survives a restart; an id from before the name was kept falls back to the kind.
- Onlook rewrites `mcp-bridge.mjs` and the `stdio` field each time the server starts, so an update reaches the bridge on the next launch. A bridge already running keeps the copy it started with, so it stays a pipe that passes each message through unchanged and knows nothing of the tools. With Onlook closed it answers `initialize` itself with no tools and each tool call with one line saying to open Onlook. Every few seconds it checks whether `mcp.json` was rewritten since its last failure or names a live process of the same user (`pid`), and only then connects; once Onlook answers it sends `notifications/tools/list_changed`. When Onlook answers its session with a 404, it initializes again with the client's own `initialize`, retries the request once and sends `notifications/tools/list_changed`. A tool call Onlook doesn't answer within 55 seconds, counting the time to connect, under an MCP client's usual 60, or any other request within 30 seconds, ends with one line saying the action may still have happened. The bridge counts as connected only after an `initialize` that gave it a session id, so Onlook always knows which client is calling. Keep it to syntax Node 18 runs.
- The session id `initialize` issues names the kind of client and a fingerprint of what that kind is shown: the instructions and the tool list. A request whose session was issued for anything else, such as a build with other tools or the id an older build issued, gets a 404 with `Session not found`, so the client initializes again and reads the current tools and instructions. A request with no session id is served.
- Logs and telemetry carry the tool's name and outcome and the kind of client, never a path or an argument.
- The guidance an outside agent gets (`primer.ts`) describes only the tools this server offers. It carries a section for the kind of client, read from the name the client connects with, on what that client's own tools can reach. It is separate from the Onlook Agent's instructions.
