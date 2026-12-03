# topbar

- From `topbar.folder`: The bar along the top of the window. These are accessible names and tooltips; keep each one different from every other control on screen.
- From `topbar.rail.left.hide`: The panel toggles name the action, not the state: a control labelled with what it currently is reads as a status and gets pressed by mistake.
- From `topbar.update.checking`: The update indicator in the top bar. Only these states show anything; when nothing is happening it shows nothing.
- From `topbar.agent.yourAgent`: A pill in the top bar naming a coding agent from outside Onlook (Claude Code, Codex) while it works on the person's Projects. This is its name when Onlook can't tell which agent it is; it is not Onlook's own built-in agent.
- From `topbar.agent.working`: The pill's accessible name while that agent is working. `{name}` is the agent's product name, never translated. Pressing the pill shows the Project it works in and follows its cursor, so the word after the dot is the action.
