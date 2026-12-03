# Connecting an agent to Onlook

While Onlook is open, it runs an MCP server that a coding agent on the same Mac can use to work on Onlook's canvas: list Onlook's Projects, open one, and add, move, read and capture its Frames. It reaches only Projects Onlook already has, runs no commands, and reads no files outside a Project.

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
- Tools never offer project setup or anything else that runs a command on the Mac: an outside agent's client may sandbox its own shell, and Onlook's would not be.
- `server_running` is not offered. An outside agent runs its own dev server and shows it with `create_frame` by url; Onlook does not track that server.
- `create_image` reads only files inside the Project.
- Logs and telemetry carry the tool's name and outcome and the kind of client, never a path or an argument.
- The guidance an outside agent gets (`primer.ts`) describes only the tools this server offers. It is separate from the Onlook Agent's instructions.
