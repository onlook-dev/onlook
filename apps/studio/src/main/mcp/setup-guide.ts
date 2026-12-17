import { setupGuideUrl } from '@studio/events';

export interface SetupFacts {
  url: string;
  connectionFile: string;
}

function signInSection(url: string): string {
  return `## Connect by URL, with sign-in

Most agent apps add a server by URL and then sign in to it. Onlook has no API key to give. Signing in means the person chooses Allow in Onlook. So if your app asks whether the server needs authentication, an API key or a header, choose its OAuth sign-in. A key or header won't work.

You can run the Claude Code and Codex commands yourself. The person runs the Hermes one. Whenever the person runs a command, give them the exact one:

- Claude Code: \`claude mcp add --transport http --scope user onlook ${url}\`. It signs in the first time it uses Onlook, or when the person runs \`claude mcp login onlook\` in their own terminal. A Claude Code session that was already open, yours included, loads the server only after the person types \`/reload-plugins\` (see After adding it).
- Codex: \`codex mcp add onlook --url ${url}\`. It signs in right away.
- Hermes Agent: \`hermes mcp add onlook --url ${url} --auth oauth\`. The person runs this in their own terminal, because Hermes needs a terminal to sign in. After they choose Allow in Onlook, Hermes asks in that terminal whether to enable all the tools. They press Enter, and press it again if nothing happens. Hermes saves Onlook only after that answer, even though the browser already says connected. Tell them this before they start. \`hermes mcp list\` shows whether Onlook was saved. Without a terminal, the command stops before the sign-in and saves nothing, but still exits 0. Without \`--auth oauth\`, Hermes asks for an API key, which Onlook doesn't have.

On Windows, in Windows PowerShell 5.1, \`curl\` is another name for \`Invoke-WebRequest\`, so type \`curl.exe\` to fetch with real curl. The person's home folder is \`%USERPROFILE%\` in cmd, \`$env:USERPROFILE\` in PowerShell and \`~\` in Git Bash.

For any other app, add an HTTP (streamable HTTP) MCP server named \`onlook\` at ${url}, with OAuth sign-in. Onlook accepts an app that identifies itself with a client metadata document or registers itself. Its redirect must be on this computer (127.0.0.1 or localhost).

For Claude Code and Codex, the person can instead press Connect under Local agents in Onlook's Settings, which adds Onlook and signs the app in. If Claude Code's sign-in doesn't start within 30 seconds, Connect's row tells the person to type /reload-plugins then /mcp in Claude Code and sign in to onlook.

What the person sees when your app signs in:

1. Your app opens a browser tab on Onlook's sign-in page. Their next step is in Onlook, not in the tab, so tell them before you start.
2. Onlook comes to the front and asks whether the app may connect, naming the app and the program it runs in. An app Onlook doesn't know appears as "An app calling itself …", with its program, such as Python.
3. They choose Allow or Don’t allow. After Allow, the tab says the app is connected, and the app keeps its access until the person removes it in Onlook's Settings.

Choosing Don’t allow refuses that app's sign-ins for a minute. If the person doesn't answer within 5 minutes, the question closes as Don’t allow.
`;
}

export function setupGuide(facts: SetupFacts): string {
  const { url, connectionFile } = facts;
  return `# Connecting an agent app to Onlook

Onlook is a desktop app on this computer. A person uses it to see their running app live, in Frames on a canvas, and to watch an agent work on it, its cursor moving on the canvas. While Onlook is open, it runs an MCP server at ${url}, which answers only on this computer.

The address isn't a secret. An app gets access in one of two ways: the person allows it in Onlook, or it holds the token in Onlook's connection file.

## Before you start

Find out where you run before you decide you can't connect:

- WSL: you run in WSL if \`/proc/version\` mentions microsoft in any case or \`WSL_DISTRO_NAME\` is set. Tell the person Onlook needs WSL's mirrored networking for now if \`wslinfo --networking-mode\` prints \`nat\`. Otherwise just try the request. Mirrored networking and WSL1 both reach Onlook at 127.0.0.1.
- Onlook: Onlook is reachable if a request to ${setupGuideUrl(url)} answers.
- Your sandbox: check whether it blocks network requests or changes to your app's settings. In Codex /status shows its sandbox and approval settings.

The person may not know any of these terms. Use what you found to tell them the next step in plain words. Never name a menu or screen you haven't confirmed your app has.

This setup works only from an app running on this computer that can add an MCP server or run a command. If you fetched this guide, you can reach Onlook, so you are on this computer. If the person asks you to set up an app that runs somewhere else (a chat website, a phone, another computer), tell them it can't reach Onlook and name an app on this computer that can.

Your own sandbox may block a request to Onlook while your app's connection still works. Add the server anyway. Stop for the person only when a step you need stays blocked. Tell them plainly what was blocked and ask them to lift it. They can approve that one command outside your sandbox. They can switch your permission mode. In Codex they do that with /permissions. Or they can run the exact command themselves. Don't change your sandbox or permissions yourself. Point them to another app only when none of these works.

${signInSection(url)}
## Connect with the connection file

Onlook's connection file is ${connectionFile}. It's JSON, readable only by the person's account, and Onlook rewrites it each time it starts.

- \`stdio\` is for an app that can only start a server with a command, as Claude Desktop does. Add it under \`mcpServers\` as \`"onlook": <stdio>\`, and only if it's an object with a non-empty \`command\` string and an \`args\` array of strings. It holds no token, because the bridge it starts reads the file itself. A missing \`stdio\` means Onlook found no Node on this computer. If \`stdio\` is missing, null or anything else, stop without changing any settings and tell the person.
- \`tokenUrl\` is the address with the token in it, for an app that connects by URL but can't sign in. Anyone who has it can use Onlook's tools as the person, so treat it like a password. Never copy it into a command, a shared file or a chat message.

If the file is missing or unreadable, stop without changing any settings and ask the person to quit and reopen Onlook, then try again. Never write a null entry or make up a bridge.

## After adding it

Some apps load a new server only in a new conversation or after a restart:

- Claude Code: a new session, or after the person types \`/reload-plugins\`. A session that was open when you added the server, including the one you run in, doesn't list it in \`/mcp\` until then. Tell them to type /reload-plugins then /mcp. Then they pick onlook and sign in.
- Codex: a new thread.
- Claude Desktop: after it's quit and reopened.
- Hermes Agent: a new session, or after the person types \`/reload mcp\`.

If Onlook's tools don't show up, adding the server again won't help. Tell the person which of these their app needs.

## When it doesn't work

- Connection refused at ${url}: Onlook isn't open or this copy isn't serving agents. Your own sandbox can also cause it (see Before you start). Otherwise ask the person to open Onlook.
- 401 from ${url}: your app hasn't signed in yet, or its sign-in expired. Sign in again.
- "Onlook couldn’t start this sign-in": either Onlook couldn't confirm who your app is (its client metadata document didn't load or doesn't list the redirect), or the redirect isn't on this computer.
- "Onlook is already asking about …": Onlook already has a question open for this app. The person answers it there.
- "This sign-in has ended": start the sign-in again from your app.

## Once you're connected

The person usually set you up to watch you work in Onlook, and right after connecting they're looking at it for a sign that you're there. If this is the first time your app has connected to Onlook, your first reply from Onlook says what's in front of them. If that reply doesn't say, list_tabs lists Onlook's open tabs and marks the one in front. A call that names the Project in front puts your cursor on its first Frame, where they see it. get_onlook_guide explains how Projects, Frames and the canvas work.
`;
}
