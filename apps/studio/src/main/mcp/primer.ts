import { MAX_PROJECT_TABS } from '@studio/events';
import { macFor, type ClientKind, type Via } from './clients.js';
import { PAGE_FILE_TYPES } from './files.js';
import { offersRunTools } from './run-tools.js';
import { insideLibrary } from './where.js';

const OTHER_SERVERS = "For any other Project it does not start or track a dev server for you: run the Project's server yourself and show it with create_frame by its url, such as http://localhost:3000.";
const OTHER_SERVERS_REPORTED = 'For any other Project, run_project_setup starts its saved setup as Start does; with none, run its server, report its port with server_running and show it with create_frame.';

const primer = (mac: string, runTools: boolean) => `Onlook is a desktop app on ${mac}. A person uses it to see their running web apps live, in Frames on a canvas, and to watch work happen on them. get_onlook_guide has the details this leaves out.

How it works:
- A Project is a folder shown on its own canvas, and its path is the \`project\` argument every canvas tool takes. list_projects lists the ones Onlook holds. To work on the folder you are in, call open_folder with its absolute path: Onlook shows it in place, and its reply names anything it changed. In a new, empty folder, call it before writing any file: Onlook starts a git repository only in an empty folder.
- In a folder you opened that has its own dev server, the person has no Start to press: do what the work needs yourself, such as running that server.
- A Frame shows a url, usually a dev server on localhost: the person's real running app. A save shows in a Frame only if that server reloads the page itself.
- With no folder of your own to work in, create_project makes a new Project in Onlook's projects folder from a first page you write: Onlook serves it and shows it in a Frame at once, and reloads the Frame on every save in its folder.
- Onlook serves only the Projects it made blank, such as create_project's, and a folder you opened with neither package.json nor server.mjs. ${runTools ? OTHER_SERVERS_REPORTED : OTHER_SERVERS}
- Before you edit a Project's files, check a Frame shows its page (list_frames). In a blank Project Onlook still serves as a plain page, or a folder you opened with neither package.json nor server.mjs, open_project puts one up when none does; in any other, run its server and call create_frame.
- read_frame reads a Frame's page and capture_frame returns a screenshot of it. Look before you say an edit worked.

How to work, because the person is watching:
- Work in small steps they can see: a rough version on screen first, then one part at a time.
- They watch your cursor on Onlook's canvas the way they would follow a collaborator in a multiplayer design file: usually their view follows it. Every canvas call that touches an object moves your cursor there. Before you change what a Frame shows with your own tools, point_at it, with a short line saying what you are doing. A moving cursor reads as working, a still one as paused, a parked one as done; park_cursor when you finish or stop to ask. get_view shows what they see.
- They glance between your chat and Onlook, so keep replies to a few short lines and let the canvas show the work.
- Something on screen before questions. When the ask is clear enough to start, start, and ask about your choices afterwards.
- Drive Onlook through these tools, never screen control (clicks on its window): that takes over the person's screen. When no tool does what is asked, say so in one line.
- Leave the person's own Frames and pages as they were unless they asked you to change them.`;

const details = (fileToolsLine: string) => `More on how Onlook works:
- Each open Project has a tab, at most ${String(MAX_PROJECT_TABS)} at once. A canvas tool opens its Project's tab when it isn't open, and says so in its reply. At the limit, open_project, open_folder and create_project open nothing and say so, listing the open tabs: ask the person which tab they're done with, and once they say, close it with close_tabs. Closing a tab leaves the Project, its folder and its canvas as they were, and open_project opens it again.
- close_tabs leaves a tab open when closing it would lose something the person can see, such as code they have not saved or a running Onlook Agent turn, and says which.
- Onlook's own agent, the Onlook Agent, works in some of these Projects through Project Chat. Your calls and its calls land on the same canvas.
- A canvas has pages. list_pages lists them; list_frames lists the objects on every page, or on one page given its page_id, and says where each sits. Frames are placed in canvas coordinates: x grows right and y grows down.
- create_image puts a picture on the canvas from a file inside the Project's folder.
- Onlook pauses a Frame that is off screen or too small to read, and it catches up on a save when it is read or looked at again. If read_frame shows the page from before your save, read it again.
- Onlook serves a Project it made blank with its own server, which needs the folder's server.mjs as Onlook wrote it; leave that file as it is. In such a Project with no Frame, open_project starts the server if it stopped and puts a Frame on the page.
${fileToolsLine}
- undo_canvas and redo_canvas step through canvas changes, the person's and yours alike.
- emote floats a short burst of emoji up the person's canvas, marked with your name: a reaction to your own work, now and then, the way someone reacts on a video call.
- Onlook changes nothing in a folder you opened on its own. If the person asks Onlook for a copy of it (Duplicate or New Project), Onlook makes a branch and a linked worktree in that repository for the copy.`;

const PAGE_FILE_TOOLS_LINE = `- list_project_files, read_project_file, write_project_file, edit_project_file and delete_project_file work in blank Projects Onlook still serves as a plain page, for when your own file tools can't reach the folder. They take names of ASCII letters, digits, - and _ (none starting with a dot or -, and no dot in a folder's name), and files of the types a static page is made of (${PAGE_FILE_TYPES.join(', ')}), never a tool's config, package.json or an agent's instruction file. delete_project_file deletes one such file; none of them renames or runs anything.`;

const PROJECT_FILE_TOOLS_LINE =
  "- list_project_files, read_project_file, write_project_file, edit_project_file and delete_project_file reach the files of any Project Onlook holds, except its git repository and, in a blank Project, Onlook's server.mjs. Use them when your own file tools can't reach the Project's folder, such as in the Claude desktop app's Code tab with no folder picked, or with a Project inside ~/Library, which the Code tab can't open. delete_project_file deletes one file, and none of them renames or runs anything.";

const NOT_OFFERED = '- Project setup, Artifacts and renaming a Project are not offered to outside agents.';

const COPIES = (projectsFolder: string) =>
  `- Onlook's projects folder is ${projectsFolder}. It holds the Projects Onlook made: blank ones, and copies of a person's repository, each a linked git worktree with a branch of its own (a folder that is not a repository is copied as files). ` +
  "A copy's files are in its own folder, never in the folder it was copied from: list_projects gives each Project's kind and, for a copy, the folder it was copied from (copyOf). A Project of kind worktree is a git worktree outside that folder, and worktreeOf names its repository. A folder opened with open_folder is shown where it is and never copied.";

const COPY_PERMISSION =
  "- A copy is outside the folder you started in. When you write there with your own tools, your client may ask the person for permission in a prompt that may not show which folder. That is expected, so tell them the copy's full path first, and that the copy is where Onlook shows the work.";

const RUN_DETAILS =
  "- In a Project in Onlook's projects folder, Onlook can run the app as its own Start does. get_project_setup reads its saved setup, the install and server commands kept outside the repository; save_project_setup saves a new one; run_project_setup starts, stops or restarts it as Onlook's own processes, which outlive your session and stop when the Project's last tab closes. " +
  "The person's Start and Stop drive the same setup, and a server they stopped stays stopped until they press Start. server_running tells Onlook about a server you started yourself, so it tracks it and retires its starter page.\n" +
  "- Changing how a Project installs or runs, such as a different command or package or a flag such as --ignore-scripts, is the person's call: ask them in your chat before you save it.\n" +
  '- A folder shown in place has no setup: run its server yourself, tell Onlook its port with server_running, and show it with create_frame.\n' +
  '- Artifacts and renaming a Project are not offered to outside agents.';

const whereYouAre = (mac: string): Record<ClientKind, string> => ({
  'claude-code':
    "You are Claude Code, in a terminal, an editor or the Claude desktop app's Code tab, started in one folder or none. You reach folders outside it by absolute path. Before you work in one, tell the person its full path. A terminal or editor may ask them before each write there. " +
    "The Code tab asks them to pick the folder in a picker that doesn't say which, and can't open one inside ~/Library. For a Project Onlook already holds, Onlook's file tools reach its files, so use them when you have no folder, or in the Code tab for a Project inside ~/Library.",
  codex:
    "You are Codex. If your working directory is under ~/Documents/Codex/, you are in the ChatGPT app: that folder belongs to this chat, every write to another folder asks the person, and your question tool shows them options to tap, so use it whenever you offer directions. " +
    'Otherwise you are the Codex CLI, whose sandbox writes only inside the folder it started in unless the person approves.',
  gemini:
    "You are Antigravity, as the agy CLI started in one folder or the desktop app, where reading a file outside the conversation's folder asks the person; or the Gemini CLI, started in one folder. " +
    "Antigravity asks the person before each Onlook call unless they allowed Onlook's tools in its settings. If the questions get in their way, tell them that; never change those settings yourself.",
  'claude-desktop':
    `You are Claude Desktop, in a chat with no folder of your own. Your shell is a Linux VM that can't reach ${mac}, so nothing you start or install there reaches Onlook. Use Onlook's file tools on the files of any Project Onlook holds, and create_project to make a new Project. ` +
    "In a Project Onlook doesn't serve as a plain page, such as a copy of the person's repository or a folder shown in place, a write shows in a Frame only while the Project's own server runs, and you can't start that server. " +
    'After a write, look with capture_frame or read_frame, and if no Frame shows the Project, ask the person to start it in Onlook.',
  'claude-desktop-folder':
    `You are Claude Desktop, working in a folder on ${mac}. Show it with open_folder and write its files with your own tools. Onlook's file tools reach the files of any other Project Onlook holds.`,
  other: 'Your client was not recognised: before you choose between your own file tools and Onlook\'s, check which folders you can write to.',
});

const ON_THIS_MAC =
  "Onlook keeps the Projects it makes in its projects folder: blank ones, and copies of a repository, each a git worktree on a branch of its own. A copy's files are in its own folder, not in the folder it came from; open_folder, open_project and list_projects say which folder each Project's files are in. " +
  "In a Project in Onlook's projects folder, Onlook can also run the app for you, as its Start does: get_project_setup, save_project_setup and run_project_setup, and server_running for a server you started.";

const relayedWhere = (mac: string) => `You may not run on ${mac}, so your own tools may not reach its files or its localhost. Onlook Cloud's instructions for this connection say which.`;

export function primerFor(kind: ClientKind): string {
  const mac = macFor('local');
  const here = whereYouAre(mac)[kind];
  const where = offersRunTools(kind, 'local') ? `${here}\n${ON_THIS_MAC}` : here;
  return `${primer(mac, offersRunTools(kind, 'local'))}\n\nWhere you are:\n${where}`;
}

export function guideText(kind: ClientKind, via: Via, projectsFolder: string): string {
  if (via === 'cloud') return `${primer(macFor('cloud'), false)}\n\nWhere you are:\n${relayedWhere(macFor('cloud'))}\n\n${details(PAGE_FILE_TOOLS_LINE)}\n${NOT_OFFERED}`;
  const tail = offersRunTools(kind, via) ? `${COPY_PERMISSION}\n${RUN_DETAILS}` : NOT_OFFERED;
  return `${primerFor(kind)}\n\n${details(PROJECT_FILE_TOOLS_LINE)}\n${COPIES(projectsFolder)}\n${tail}`;
}

const ONLOOK_FILE_TOOLS_REACH = "Onlook's file tools reach this folder from here.";

const REACH: Record<ClientKind, (folder: string) => string> = {
  'claude-code': (folder) =>
    insideLibrary(folder)
      ? `${folder} is inside ~/Library, which the Claude desktop app's Code tab can't open. In the Code tab, write its files with Onlook's file tools, which reach it from here. ` +
        'In a terminal or an editor, Claude Code reaches it by absolute path. Tell the person the path first, since Claude Code may ask them before each write there.'
      : `${folder} is outside the folder you started in, so your own tools reach it by absolute path. Tell the person this path before you work there. ` +
        "In a terminal or an editor, Claude Code may ask them before each write there, and the Code tab asks them to pick the folder in a picker that doesn't say which. Onlook's file tools reach it from here.",
  codex: (folder) => `${folder} is outside your working directory, so a write there with your own tools asks the person in the ChatGPT app and needs their approval in the Codex CLI. Onlook's file tools reach it from here.`,
  gemini: (folder) => `${folder} is outside the folder you started in: the agy CLI reaches it by absolute path, though it may ask the person first, and the desktop app asks them before reading a file there. Onlook's file tools reach it from here.`,
  'claude-desktop': () => ONLOOK_FILE_TOOLS_REACH,
  'claude-desktop-folder': (folder) => `${folder} is outside the folder you work in: Onlook's file tools reach it from here.`,
  other: (folder) => `${folder} may be outside the folders you can write to. Onlook's file tools reach it from here.`,
};

export function reachFor(kind: ClientKind, folder: string, via: Via = 'local'): string {
  return via === 'cloud' ? ONLOOK_FILE_TOOLS_REACH : REACH[kind](folder);
}
