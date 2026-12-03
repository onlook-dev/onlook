import { MAX_PROJECT_TABS } from '@studio/events';

export const PRIMER = `Onlook is a desktop app on this Mac. A person uses it to see their running web apps live, in Frames on a canvas, and to watch work happen on them. get_onlook_guide has the details this leaves out.

How it works:
- A Project is a folder shown on its own canvas, and its path is the \`project\` argument every canvas tool takes. list_projects lists the ones Onlook holds. To work on the folder you are in, call open_folder with its absolute path: Onlook shows it in place, and its reply names anything it changed. In a new, empty folder, call it before writing any file: Onlook starts a git repository only in an empty folder.
- In a folder you opened, the person has no Start to press: do what the work needs yourself, such as running the dev server.
- A Frame shows a url, usually a dev server on localhost: the person's real running app. A save shows in a Frame only if that server reloads the page itself.
- With no folder of your own to work in, create_project makes a new Project in Onlook's projects folder from a first page you write: Onlook serves it and shows it in a Frame at once, and reloads the Frame on every save in its folder.
- Onlook serves only the Projects it made blank, such as create_project's, and a folder you opened that has no package.json. For any other Project it does not start or track a dev server for you: run the Project's server yourself and show it with create_frame by its url, such as http://localhost:3000.
- read_frame reads a Frame's page and capture_frame returns a screenshot of it. Look before you say an edit worked.

How to work, because the person is watching:
- Work in small steps they can see: a rough version on screen first, then one part at a time.
- They glance between your chat and Onlook, so keep replies to a few short lines and let the canvas show the work.
- Something on screen before questions. When the ask is clear enough to start, start, and ask about your choices afterwards.
- Drive Onlook through these tools, never screen control (clicks on its window): that takes over the person's screen. When no tool does what is asked, say so in one line.
- Leave the person's own Frames and pages as they were unless they asked you to change them.`;

const DETAILS = `More on how Onlook works:
- Each open Project has a tab, at most ${String(MAX_PROJECT_TABS)} at once. A canvas tool opens its Project's tab when it isn't open, and says so in its reply. At the limit it refuses and lists the open tabs; close_tabs closes tabs, leaving the Project, its folder and its canvas as they were, and open_project opens one again.
- close_tabs leaves a tab open when closing it would lose something the person can see, such as code they have not saved or a running Onlook Agent turn, and says which.
- Onlook's own agent, the Onlook Agent, works in some of these Projects through Project Chat. Your calls and its calls land on the same canvas.
- A canvas has pages. list_pages lists them; list_frames lists the objects on every page, or on one page given its page_id, and says where each sits. Frames are placed in canvas coordinates: x grows right and y grows down.
- create_image puts a picture on the canvas from a file inside the Project's folder.
- Onlook serves a Project it made blank with its own server, which needs the folder's server.mjs as Onlook wrote it; leave that file as it is. In such a Project with no Frame, open_project starts the server if it stopped and puts a Frame on the page.
- list_project_files, read_project_file, write_project_file and edit_project_file work in Projects Onlook made blank, for when your own file tools can't reach the folder. They leave files and folders whose names start with a dot (.git, .env, .codex and the like) and node_modules alone, and can't delete, rename or run anything.
- undo_canvas and redo_canvas step through canvas changes, the person's and yours alike.
- Onlook changes nothing in a folder you opened on its own. If the person asks Onlook for a copy of it (Duplicate or New Project), Onlook makes a branch and a linked worktree in that repository for the copy.
- Project setup, Artifacts and renaming a Project are not offered to outside agents.`;

export function guideText(): string {
  return `${PRIMER}\n\n${DETAILS}`;
}
