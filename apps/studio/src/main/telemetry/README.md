# Telemetry properties

## Performance

Typing summaries attribute Event Timing entries only to captured, non-composing keyboard interactions in the same measurement window. Pointer interactions and unmatched or retired entries do not enter the typing buckets. Slow interactions keep timing and layout measurements, without script attribution.

Resource readings run every five minutes. The first reading is sent immediately; subsequent reports summarize up to twelve readings or one hour, with a partial report on shutdown. Existing memory, CPU, process-count, tab-count and webview-count fields hold medians; their `_min` and `_max` companions hold extrema. `sample_count` counts successful readings and `window_ms` sums their measured durations. Machine-state labels describe the latest reading.

`tab_mb_max` and `tab_mb_median` are the largest and the median tab of one reading, each tab counted with its Frames, and they keep that meaning across a report; `tab_mb_max_min` and `tab_mb_max_max` bound the largest tab over the window. The tab class's own `tab_mb` therefore takes no `_min` or `_max`, because `_max` over it would name the field `tab_mb_max` already holds.

A reading always takes Electron's own processes, Frames included, from `app.getAppMetrics()` in process. macOS and Linux also read `/bin/ps` for the processes Onlook starts outside Electron. Windows reads no process list, because every list it offers runs a program per reading, which a measurement must not cost: there `claude_cli_*`, `codex_*` and `terminal_*` are `null`, never `0`, `dev_server_*` covers the supervisor Onlook starts rather than the command it runs, and `total_mb` and `total_cpu_pct` cover Electron's processes alone. A measure no reading in a report's window could take stays `null` through its median, `_min` and `_max`. Only fixed process classes reach telemetry; no command line, path or process name does.

Canceling quit leaves sampling active. Accepted quit flushes the partial report before telemetry shuts down. Turning analytics off stops sampling and discards unreported readings; turning it back on starts a fresh CPU baseline and report window.

Utility exits carry an allowlisted `utility_service`, never the raw service name. Canvas reports retain per-window p50, p95 and p99 frame intervals. Per-window percentiles do not reconstruct exact pooled percentiles across windows.

## Workspace properties

Events about a Workspace carry two properties. Neither contains a repository name, URL, path or account id.

| Property | Definition | Use |
| --- | --- | --- |
| `project_id` | First 16 lowercase hex characters of `sha256(repoIdentity)` | Groups activity by repository across installations. It identifies neither a Project nor an installation. |
| `workspace_instance_id` | First 16 lowercase hex characters of `sha256(installId + repoIdentity)` | Counts distinct Workspaces per installation. Projects in one Workspace on one installation share it; the same repository on another installation gets a different value. |

`repoIdentity` is the Workspace's canonical identity; for a git import, the normalised host, organisation and repository. `installId` is Onlook's persisted `install-id`, not the analytics distinct id, account id or session id, so signing in or out doesn't change it.

Use `workspaceTelemetryProperties(repoIdentity)` when you have the Workspace record, including before registration and after removal, and `resolveWorkspaceTelemetryProperties(workspacePath)` for a registered Project; it returns neither property for an unknown path. Send both on the same event. The renderer sends its worktree reference and main resolves the values; main never accepts either value from the renderer. Events from before `workspace_instance_id` existed are not backfilled.

## Flag properties

Every event captured after flags are resolved carries `$feature/<key>` for every key in `FLAGS` (`packages/events/src/flags.ts`), as this launch resolved it. Events captured earlier, and identity events, carry none. The values are stored with the event when it is queued, so a batch sent on a later launch keeps the launch's own answers.

## Website attribution

`onlook://web-link` and `onlook://attribution` link a website visitor to this installation without merging analytics people: neither changes Onlook's distinct id or identifies, aliases or merges the website id. Cloud sends `onlook://web-link`.

`attribution.ts` validates the query and sets the limits. Each scheme accepts only its own key names: `onlook://web-link` names each value after the person property it sets (`ph_id`, `first_utm_source`, …, `first_landing_page`), while `onlook://attribution` and the sign-in callback use `ph_id`, `utm_*`, `initial_referrer`, `initial_referring_domain` and `landing_page`. Unknown or duplicate keys and malformed values are rejected, and URLs are reduced to origin and path. A sign-in callback carrying a `first_*` key is refused as a whole, and invalid attribution never fails sign-in.

With the `web-attribution-link` flag off, Onlook sends `web_attribution_candidate` with person processing off. With it on, Onlook sets `website_person_id` and the first-touch values once (`$set_once`), then sends `web_attribution_linked`. The first valid website id is kept per installation, and a link bound to a verified account can't be used by another. The receipt is written before the events are queued, so an unwritable state file means no link rather than one per launch.

## Onboarding

`onboarding_screen_shown` and `onboarding_screen_passed` name the screen (`ONBOARDING_SCREENS` in `packages/events/src/onboarding.ts`). A screen counts as shown only while the sign-in prompt isn't covering it. `visit` above 1 means the person came back with Back. `is_first_launch` is the same reading as on `app_opened`.

`onboarding_survey_answered` carries the question key and an option key from `FOUND_US_OPTIONS`; any other answer sends nothing here. Text typed for "other" goes to the provider with the answer and is never sent as usage data; only `has_detail` records that it exists. The person property `found_us` keeps the first answer. The survey screen appears only when the provider declares the `survey` capability, and answers are recorded only for a signed-in account.

## Outside agents

`outside_agent_connected` is one `initialize` from an agent app, so an app that starts its servers with every session, as Claude Code does, sends one per session, and an app sent back to initialize after an update changed Onlook's tools sends another: count installs, not connections. Onlook's own check of Claude Code connects too, and is left out: the CLI Onlook runs names itself in its User-Agent (`isOnlookSetup`). `outside_agent_tool_called` is one tool call with its name and whether it worked; `via` is `cloud` for a call an agent made through Onlook's hosted MCP server, which sends no `outside_agent_connected`, and `local` for one to the server on this computer. `client_kind` on both is read from the name the app connects with; on kind `other`, `client_app` names one of a closed list of apps (`appOf`) when the name is theirs. For any other name, events and the log carry `other`. `auth` on a connection is `sign_in` when the person allowed the app, and `connection_file` when it brought the token from `mcp.json`, as the bridge and an agent's own scripts do. `mcp_session_id` is the random part of the session's id, on a connection and on every local call made through it, so a session with no call is a connection nobody used. `duration_ms` on a call runs from the call reaching Onlook to its answer, time spent opening a tab included. `is_first_on_mac` is true on the connection Onlook first records for that app on this computer (`mcp-connected-apps.json`), false on any later one, and absent on an app's first recorded connection when the record began after apps could already connect. `outside_agent_setup_step` is a step of setting an app up in Onlook, from onboarding, the Projects screen or settings; its `client_kind` is the app the person picked, which can differ from what that app reports. Its `opened` and `closed` bound the time setup is on screen; from settings that is the whole time Settings is open on the general page, whatever the person came for, so `settings_opened` says which door they used. A step that lands after setup has gone from the screen, such as `config_written`, `sign_in_failed` or `connected`, carries the `entry_point` the setup started from, for up to an hour and until the app connects; after the prompt for any app is copied, only an app that was not set up counts. `outside_agent_setup_apps_shown` is sent once per opening, when the apps' own checks have answered, the person presses a row or setup goes, whichever is first: how each app Onlook lists stood then, before any change made there. `connected` there means the app's own check, the account or the app itself said so; an app still being checked is `unknown`, and `has_local_server` is absent when the list could not be read. A folder an outside agent opens sends `project_imported` with `entry_point: 'outside-agent'`, and also `project_created` when Onlook held no record of it (`completed_by: 'git'`); a Project an outside agent makes sends `project_created`. `outside_agent_access_revoked` is the person signing an agent app out of their Onlook account from Settings, which ends that app's access on every computer; its `client_kind` is the cloud's kind for the grant, and `outcome` is `error` when the app kept its access.
