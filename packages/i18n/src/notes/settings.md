# settings

- From `settings.nav`: The row that opens settings, under Recent Projects.
- From `settings.title`: The settings pane, in the projects view. Section labels follow the General page; agent names reuse `agent.name.*`.
- From `settings.area.project`: The navigation sits under the "Settings" title, so it names the area alone; the heading carries the full name.
- From `settings.agentApps.noServer`: Replaces the Agent apps description when this copy of Onlook has no Onlook MCP, so nothing in the list can be connected. One sentence, a plain fact with a full stop, like the description it replaces. Same words as the first sentence of `onboarding.agentApps.noServerNote`; don't blame the person or suggest an update.
- From `settings.agentApps.approved.title`: A Settings section listing agent apps the person allowed, in Onlook's alert, to use Onlook MCP on this computer, beside the separate "Signed-in apps" section for the Onlook account. Use the same verb as the alert's Allow button. Each row's line is `approved.line`, or `approved.selfNamed` when the app named itself and Onlook can't confirm the name; Remove takes its access away, and `approved.removing` replaces the line while that runs.
