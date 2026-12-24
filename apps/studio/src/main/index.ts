import { mkdirSync } from 'node:fs';
import { release, tmpdir, totalmem, uptime } from 'node:os';
import * as cloudProvider from '@onlook/cloud-provider';
import { flag } from '@onlook/cloud-provider';
import { followFirstSignedInRead, primeFlags, type FirstSignedInRead } from './flags/index.js';
import { createFlagRefresh, FLAG_REFRESH_CADENCE_MS } from './flags/refresh.js';
import { setCanonicalPathMapper } from './lib/canonical-path.js';
import { wslProject } from './env/wsl.js';
import { applyChromiumLanguage, chooseLocale } from './locale/index.js';
import { registerProjectSetup } from './project-setup/index.js';
import { disposeProjectSetup, beginProjectSetupQuit } from './project-setup/service.js';
import { join } from 'node:path';
import { app, autoUpdater, BrowserWindow, crashReporter, dialog, protocol, screen, session } from 'electron';
import { handle, off, on } from './ipc/bridge.js';
import { electronApp, is, optimizer } from '@electron-toolkit/utils';
import { IPC_EMIT, IPC_INVOKE, IPC_SEND, NO_LAUNCH_CHECK_QUEUED } from '@studio/events';
import { disposeAgentHost, noteClaudeSetupChanged, noteCodexSetupChanged, registerAgentHost } from './agent-host/index.js';
import { flushTranscripts, shutdownTranscripts, transcriptPersistenceStatus } from './agent-host/transcript.js';
import { COMMIT_SHA } from './build-info.js';
import { buildIdentity, OFFICIAL_BUILD } from './build-kind.js';
import { flushCanvas, registerCanvasHandlers } from './canvas/index.js';
import { installArtifacts } from './artifacts/index.js';
import { sampleSchemeRegistrations } from './artifacts/protocol.js';
import { installThumbnailProtocol, registerThumbnailScheme } from './canvas/thumbnail/protocol.js';
import { cancelClaudeLoginForQuit, checkClaudeSetup, recheckClaudeAfterUnauthenticated, registerClaudeHost } from './claude/index.js';
import { pinClaudeConfigDirForHost } from './claude/config-dir.js';
import { agentLaunchChecks, type LaunchChecks } from './agent-host/launch-checks.js';
import { primeUserEnv, userEnv } from './env/shell-env.js';
import { hostPlatform } from './env/platform.js';
import { hostExecutable } from './env/executable.js';
import { runCli } from './env/cli.js';
import { registerIdentityHandlers } from './identity/ipc.js';
import { registerOnlookHandlers, initializeOnlook, disposeOnlook, onAccountSessionChanged, agentRelay, refreshAccountCapabilities } from './cloud/index.js';
import { registerImageHandlers } from './images/index.js';
import { identity as providerIdentity } from '@onlook/cloud-provider';
import { capabilities } from './cloud/capabilities.js';
import { diagnosticsPort } from './diagnostics/gate.js';
import { registerDiagnosticsHandlers } from './diagnostics/index.js';
import { installPerfProbe } from './perf/probe.js';
import { electronProcesses, refreshResourceSampling, setResourceReadingRecorder, stopResourceSampling } from './perf/sampler.js';
import { crashResources, ramBucket } from './perf/resources.js';
import { registerIpcHandlers } from './ipc.js';
import { installApplicationMenu } from './menu/index.js';
import { registerLocationHandlers } from './location/index.js';
import { cancelCodexSetupForQuit, checkCodexSetup, registerCodexHost } from './codex/index.js';
import { noteLocalAgentAppsChanged, noteSetupSettled, observeStartHolds, offerLocalAgentApps } from './project-setup/start-holds.js';
import { codexAcquisitionFixture } from './codex/acquisition-fixture.js';
import { registerOnboardingHandlers } from './onboarding/index.js';
import { registerAppCommandHandlers } from './app-commands/index.js';
import { registerTaskManagerHandlers } from './task-manager/window.js';
import { registerPanelsHandlers } from './panels/index.js';
import { registerReportHandlers } from './report/index.js';
import { registerSidebarLayoutHandlers } from './sidebar-layout/index.js';
import { t } from '@studio/i18n';
import { anyUnsavedCode } from './code/dirty.js';
import { registerCodeHandlers } from './code/index.js';
import { flushComposerDrafts, registerDraftsHandlers } from './drafts/index.js';
import { registerSettingsHandlers } from './settings/index.js';
import { stampTipsBaseline } from './settings/state.js';
import { projectCount, refreshWorkspaceAvailability } from './workspace/store.js';
import { broadcastWorkspacesChanged } from './workspace/workspaces-changed.js';
import { installFramePolicies, registerFrameHandlers } from './frames/index.js';
import { gitStatusCadence, registerGitStatusCadence } from './git-status/cadence.js';
import { registerGitStatusHost } from './git-status/index.js';
import { disposeServerBook, registerServerBook } from './server/index.js';
import { disposeStarter, registerStarter } from './starter/index.js';
import { sweepBlankBuckets } from './workspace/blank.js';
import { registerBlankCreateHandlers } from './workspace/create-blank.js';
import { registerWorkspaceHandlers } from './workspace/index.js';
import { githubImportBackend, registerGithubImportHandlers } from './github-import/index.js';
import { registerGithubProjectHandlers } from './github-project/index.js';
import { initAutoUpdater, registerUpdaterHandlers } from './updater/index.js';
import { offerMoveToApplications } from './updater/location.js';
import { beginTurnSeenQuit } from './telemetry/turn-seen.js';
import { beginTelemetryQuit, capture, checkLaunchEnvironment, correlation, currentTelemetryConfig, noteAppShown, onTelemetryIdentityChanged, persistTelemetry, prepareTelemetry, receiveOpenLink, receiveWebAttribution, setCrashContextRecorder, setPreviewDiagnosticsRestorer, shutdownTelemetry } from './telemetry/index.js';
import { restoreProjectPreviewDiagnostics } from './workspace/preview-diagnostics.js';
import { registerAttributionLinks } from './telemetry/attribution-links.js';
import { checkSetupAbandoned } from './telemetry/setup-step.js';
import { installProcessHooks, setCrashResourceReader, setProcessCrashContextReader } from './errors/index.js';
import { installProcessCrashHooks } from './errors/processes.js';
import { prepareOnboardingRecovery } from './onboarding/state.js';
import { registerDevErrorHook } from './errors/dev-hook.js';
import { readRunningContext, recordRunningReading, trackRunningLaunch, updateRunningContext } from './errors/crash-marker.js';
import { reportPreviousLaunch } from './errors/crash-evidence.js';
import { pruneCrashDumps } from './errors/crash-dumps.js';
import { stateRoot } from './state/root.js';
import { flushLog, initLog, log } from './log/index.js';
import { registerLogHandlers } from './log/ipc.js';
import { flushAllDomains, reportStateFaultsTo } from './state/store.js';
import { createQuitTeardown } from './quit-teardown.js';
import { rememberWindow, restoreWindowOptions, wasMaximized } from './window/bounds.js';
import { createBootRun, type BootRun, type FilledScreenOutcome } from './window/show-gate.js';
import { watchWindowBoot, type BootStep } from './window/boot.js';
import { observeInteractiveSources, type InteractivePhase } from './window/interactive.js';
import { protectAppContents, everyRenderer, isAuxiliaryWindow, presentPrimaryWindow } from './window/host.js';
import { appViewPreferences } from './window/preferences.js';
import { registerTelemetryHandlers } from './telemetry/ipc.js';
import { broadcastToRenderers } from './tabs/broadcast.js';
import { createTabHost, tabHost, type TabHost } from './tabs/host.js';
import { openWorkspaces } from './tabs/views.js';
import { startOutsideAgentServer } from './mcp/index.js';
import { endAllAgentVisits } from './mcp/visit-telemetry.js';
import { hasLocalSignIns, onLocalSignInsChanged, registerAgentAppHandlers } from './mcp/agent-app-host.js';
import { browserSessionPath } from './state/browser.js';
import { isMac } from './env/platform.js';
import { gpuSwitch } from './env/gpu.js';
import { gpuTelemetry } from './telemetry/gpu.js';
import { devSwitches, rendererDevServerUrl } from './env/dev-switches.js';
import { headlessChromiumSwitches } from './env/headless.js';

// Read before anything async, so `startup_ms` is what a user waits for.
const processStartedAt = performance.timeOrigin;
// The leaves take what they need from above here, lowest first, before anything below runs.
reportStateFaultsTo(log('state'));
const bootLog = log('boot');

function announceFlags({ flags, turnedOn, failed }: FirstSignedInRead, source: 'first-sign-in' | 'refresh'): void {
  for (const { key, error } of failed) log('flags').warn('a flag stays off: a step waiting on it failed', { flag: key, error: error instanceof Error ? error.message : 'unknown' });
  if (turnedOn.length === 0) return;
  log('flags').info('flags turned on', { source, flags: turnedOn.join(',') });
  if (source === 'first-sign-in') capture('flags_turned_on_after_sign_in', { flags: [...turnedOn] });
  if (turnedOn.includes('teams') || turnedOn.includes('samples-publish')) refreshAccountCapabilities();
  broadcastToRenderers(IPC_EMIT.flagsChanged, flags);
}

let flagRefresh: ReturnType<typeof createFlagRefresh>;
let stopFlagRefresh: (() => void) | undefined;

const launchBoot = createBootRun();
let bootMaintenance: { owner: BootRun; phase: 'waiting-for-content' | 'ready' | 'quitting' } = { owner: launchBoot, phase: 'waiting-for-content' };

function bootStep(step: BootStep, run: BootRun = launchBoot): void {
  const elapsedMs = Date.now() - processStartedAt;
  run.steps[step] = elapsedMs;
}
let runningLaunch: ReturnType<typeof trackRunningLaunch>;
let launchAgentChecks: LaunchChecks | undefined;
/** Asked again whenever the account session or the agent choice changes (ONL-3438). */
let noteLaunchChecks: () => void = () => undefined;
const identity = buildIdentity(OFFICIAL_BUILD);
app.setName(OFFICIAL_BUILD ? (app.isPackaged ? identity.appId : 'Onlook Development') : identity.productName);

// Before `ready`; after that the switch is never read. An env var because electron-vite spawns Electron itself.
const cdpPort = diagnosticsPort();
if (cdpPort) app.commandLine.appendSwitch('remote-debugging-port', cdpPort);
applyChromiumLanguage();
const requestedGpuSwitch = gpuSwitch(process.platform, process.arch, app.runningUnderARM64Translation);
if (requestedGpuSwitch !== undefined) app.commandLine.appendSwitch(requestedGpuSwitch);

// Chromium throttles a never-shown window's renderers until `executeJavaScript` stops answering and a frame capture never settles; Playwright's launcher passes these, a hand-run one does not (ONL-2374, ONL-2311).
for (const name of headlessChromiumSwitches(devSwitches.agentHeadless, devSwitches.backgrounding)) app.commandLine.appendSwitch(name);

// State stays under 'Onlook Studio' though the app presents as 'Onlook': the derived path is one v1 may own (ONL-2132). `scripts/reset-identity.ts` mirrors this pin.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const pinnedUserData = join(app.getPath('appData'), identity.dataFolder);
  mkdirSync(pinnedUserData, { recursive: true });
  app.setPath('userData', pinnedUserData);
  const sessionData = browserSessionPath(pinnedUserData, app.isPackaged);
  mkdirSync(sessionData, { recursive: true });
  app.setPath('sessionData', sessionData);
}

// `STUDIO_STATE_ROOT` and `AGENT_HEADLESS` bypass the lock (ONL-1913); a drive setting neither writes the real user-data directory.
const hasSingleInstanceLock =
  devSwitches.stateRoot !== undefined ||
  devSwitches.agentHeadless !== undefined ||
  app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  if (capabilities().links) registerAttributionLinks(app, receiveWebAttribution, receiveOpenLink, process.argv, () => {
    app.focus({ steal: true });
    presentPrimaryWindow();
  });
  app.on('second-instance', () => {
    presentPrimaryWindow();
  });
}

// Module scope: `registerSchemesAsPrivileged` is process-wide and is no longer read once the app is ready (ONL-2471).
// One call carries every scheme: it can be called only once (ONL-2568).
registerThumbnailScheme((schemes) =>
  protocol.registerSchemesAsPrivileged([...schemes, ...sampleSchemeRegistrations()]),
);

// A backstop, not a budget: 3000 put the flash back on slower hardware (ONL-1948).
const SHOW_WITHOUT_REPORT_MS = 4_000;

// Every source, not the first: showing on whichever painted first is the half-filled window (ONL-2206).
function showWhenFilled(sources: readonly Electron.WebContents[], window: Electron.BaseWindow, show: () => void, activeSource: () => Electron.WebContents | undefined): void {
  const lifetime = new AbortController();
  window.once('closed', () => lifetime.abort());
  const paintSource = window instanceof BrowserWindow ? window : undefined;
  const windowSources = sources.filter((source) => source !== activeSource());
  const ownsSource = (source: Electron.WebContents): boolean => {
    if (window instanceof BrowserWindow) return source === window.webContents;
    const host = tabHost();
    return host?.window === window && host.everyRenderer().includes(source);
  };
  void watchWindowBoot(launchBoot, {
    sources,
    activeSource,
    startedAt: processStartedAt,
    timeoutMs: SHOW_WITHOUT_REPORT_MS,
    signal: lifetime.signal,
    step: bootStep,
    show: (outcome) => finishBoot(outcome, show),
    afterShow: () => {
      void initializeOnlook();
      if (devSwitches.agentHeadless === undefined) void providerIdentity.refreshSession();
    },
    afterReady: (run) => {
      bootLog.info('launch shown', { boot_id: run.id, phase: run.phase, ...run.steps });
      finishBootBackground(run);
    },
    completed: (timing) => capture('app_boot_completed', timing),
    ...(paintSource === undefined ? {} : {
      onPaint: (listener: () => void) => {
        paintSource.once('ready-to-show', listener);
        return () => { paintSource.removeListener('ready-to-show', listener); };
      },
    }),
    onReport: (listener) => {
      const handler = (event: Electron.IpcMainEvent): void => {
        listener(event.sender);
      };
      on(IPC_SEND.uiReady, handler);
      return () => off(IPC_SEND.uiReady, handler);
    },
    onInteractive: (listener) => {
      return observeInteractiveSources<Electron.WebContents>({
        onInteractive: (report) => {
          const handler = (event: Electron.IpcMainEvent, phase: InteractivePhase): void => {
            if (ownsSource(event.sender) && (phase === 'loading' || phase === 'ready')) report(event.sender, phase);
          };
          on(IPC_SEND.uiInteractive, handler);
          return () => off(IPC_SEND.uiInteractive, handler);
        },
        onPresented: (report) => {
          const handler = (event: Electron.IpcMainEvent): void => {
            if (ownsSource(event.sender)) report(event.sender);
          };
          on(IPC_SEND.tabPresented, handler);
          return () => off(IPC_SEND.tabPresented, handler);
        },
      }, listener);
    },
    onRendererGone: (listener) => {
      const handler = (_event: Electron.Event, source: Electron.WebContents): void => {
        if (source !== activeSource() && !windowSources.includes(source)) return;
        if (tabHost()?.defersStartupCrash(source.id) === true) return;
        listener();
      };
      app.on('render-process-gone', handler);
      return () => { app.removeListener('render-process-gone', handler); };
    },
  });
}

// No session refresh under an agent run: the token read's Keychain prompt would hang it. Headless is decided here because no launcher can suppress `show()` from outside.
function finishBoot(bootOutcome: FilledScreenOutcome, show: () => void): void {
  const headless = devSwitches.agentHeadless !== undefined;
  if (!headless) show();
  noteAppShown({ startupMs: Date.now() - processStartedAt, bootOutcome });
}

function finishBootBackground(run: BootRun): void {
  if (quitTeardown.hasRun) return;
  bootMaintenance = { owner: run, phase: 'ready' };
  refreshResourceSampling();
  if (run === launchBoot) {
    measureLaunchEnvironment();
  }
}

function stopBootBackground(): void {
  bootMaintenance = { owner: bootMaintenance.owner, phase: 'quitting' };
  stopResourceSampling();
}

function measureGpu(): void {
  gpuTelemetry.refresh(
    () => app.getGPUInfo('basic'),
    app.commandLine.hasSwitch('force_high_performance_gpu'),
    (properties) => capture('gpu_measured', properties),
  );
}

function measureLaunchEnvironment(): void {
  void checkLaunchEnvironment({
    platform: hostPlatform(), release: release(), arch: process.arch,
    env: userEnv,
    resolves: (bin, env) => hostExecutable(bin, tmpdir(), env) !== undefined,
    run: (bin, args, env, signal) => runCli(bin, tmpdir(), args, { env, signal, timeoutMs: 5_000, maxBuffer: 16_384 }),
  }).catch((error: unknown) => bootLog.warn('environment checks failed', { error }));
}

// `is.dev` is `!app.isPackaged`, so a shipped build cannot produce these hashes. `STUDIO_DIAGNOSTICS` is not gated on it: the node-pty check only fails packaged.
function instrumentHash(): string | undefined {
  const chatFixture = is.dev ? devSwitches.chatFixture : undefined;
  const onboarding = is.dev ? devSwitches.onboarding : undefined;
  const showroom = is.dev ? devSwitches.showroom : undefined;
  const projects = is.dev ? devSwitches.projects : undefined;
  return chatFixture
    ? `chat-fixture:${chatFixture}`
    : onboarding
      ? `onboarding:${onboarding}`
      : projects
        ? projects === '1' ? 'projects' : `projects:${projects}`
        : showroom
          ? `showroom:${showroom}`
          : devSwitches.diagnostics === '1'
            ? 'diagnostics'
            : undefined;
}

function createTabbedWindow(): TabHost {
  const host = createTabHost();
  const refresh = flagRefresh;
  if (refresh !== undefined) host.window.on('focus', () => { void refresh.request(); });
  host.open();
  // After home, so `order[0]` is home and the restored chips follow it (ONL-2208).
  host.restoreSaved();

  // No `ready-to-show` here: a `BaseWindow` has no page and never emits it, so a show hung on it never happens.
  showWhenFilled(host.firstPaintSources(), host.window, () => {
    host.show();
    // Only once the window is up: a mint during boot competes with the surface the user is waiting for (ONL-2318).
    host.armSpare();
  }, () => host.activeContents());

  return host;
}

function createWindow(): BrowserWindow {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  const window = new BrowserWindow({
    ...restoreWindowOptions(displays),
    minWidth: 960,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: isMac() ? 'hiddenInset' : 'default',
    backgroundColor: '#0a0a0a',
    webPreferences: appViewPreferences(join(import.meta.dirname, '../preload/index.cjs'), {
      webviewTag: true,
    }),
  });
  showWhenFilled([window.webContents], window, () => {
      // Before `show()`, or the window appears at its restored rectangle and snaps.
      if (wasMaximized()) window.maximize();
      window.show();
  }, () => window.webContents);

  // `getBounds()` reports the screen while maximized; persisting it makes un-maximizing restore fullscreen-sized forever.
  const remember = (): void => {
    if (window.isDestroyed()) return;
    rememberWindow({ bounds: window.getNormalBounds(), isMaximized: window.isMaximized() });
  };
  // `resized`/`moved` are macOS-only and fire only after a user drag; `setBounds()` persisted nothing through them.
  window.on('resize', remember);
  window.on('move', remember);
  window.on('maximize', remember);
  window.on('unmaximize', remember);

  protectAppContents(window.webContents, { allowGuests: true });

  const hash = instrumentHash();

  const devServerUrl = rendererDevServerUrl();
  if (is.dev && devServerUrl) {
    void window.loadURL(hash ? `${devServerUrl}#${hash}` : devServerUrl);
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'), { hash });
  }

  return window;
}

void app.whenReady().then(() => {
  bootStep('ready');
  // The second instance already called `app.quit()`; opening a window on the way out races the teardown.
  if (!hasSingleInstanceLock) return;

  electronApp.setAppUserModelId(identity.appId);

  // macOS renders `applicationVersion` as the Version line and `version` as the build beside it.
  app.setAboutPanelOptions({
    applicationName: t('app.name'),
    applicationVersion: app.getVersion(),
    version: COMMIT_SHA,
  });

  app.on('browser-window-created', (_event, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  // First and not awaited: the shell probe pays while the window comes up, and `userEnv()` keeps any spawn behind it (ONL-1871).
  primeUserEnv();

  if (is.dev && isMac()) {
    app.dock?.setIcon(join(import.meta.dirname, '../../build/icon.png'));
  }

  // First: the launch and install ids exist before any window, so the logger, the crash marker and every early error carry them (ONL-2343, ONL-2352).
  initLog({ mirror: !app.isPackaged });
  // Flags before telemetry: activation reads `web-attribution-link` to decide a retained handoff, and an unprimed read answers from the baked default whatever Cloud targets (ONL-3080).
  primeFlags(flag);
  followFirstSignedInRead(cloudProvider, (change) => announceFlags(change, 'first-sign-in'));
  if (instrumentHash() === undefined && devSwitches.agentHeadless === undefined) {
    const refresh = createFlagRefresh(cloudProvider, (change) => announceFlags(change, 'refresh'));
    flagRefresh = refresh;
    if (refresh !== undefined) {
      const unsubscribe = onAccountSessionChanged(refresh.accountChanged);
      const timer = setInterval(() => {
        if (tabHost()?.window.isFocused()) void refresh.request();
      }, FLAG_REFRESH_CADENCE_MS);
      timer.unref();
      stopFlagRefresh = () => {
        clearInterval(timer);
        refresh.stop();
        unsubscribe();
      };
    }
  }
  setCanonicalPathMapper((path) => wslProject(path)?.hostPath);
  chooseLocale();
  setPreviewDiagnosticsRestorer(restoreProjectPreviewDiagnostics);
  setCrashContextRecorder(updateRunningContext);
  prepareTelemetry();
  bootStep('identity');
  app.on('gpu-info-update', measureGpu);
  measureGpu();
  app.once('will-quit', () => {
    app.removeListener('gpu-info-update', measureGpu);
    gpuTelemetry.stop();
  });
  registerLogHandlers((receive) => on(IPC_SEND.logLine, (_event, payload) => receive(payload)));
  installProcessHooks();
  setProcessCrashContextReader(readRunningContext);
  setCrashResourceReader(() => crashResources(electronProcesses(), process.uptime()));
  setResourceReadingRecorder(recordRunningReading);
  installProcessCrashHooks();
  // Dumps stay local and 0700 like the log file; nothing uploads them.
  const crashDumps = join(stateRoot(), 'crashes');
  mkdirSync(crashDumps, { recursive: true, mode: 0o700 });
  app.setPath('crashDumps', crashDumps);
  crashReporter.start({ uploadToServer: false });
  setImmediate(() => pruneCrashDumps(crashDumps));
  // Only a launch that owns the state root it writes may claim the marker.
  runningLaunch = trackRunningLaunch({ appVersion: app.getVersion(), packaged: app.isPackaged }, correlation()?.launchId);
  const previous = runningLaunch?.previous;
  prepareOnboardingRecovery(runningLaunch === undefined ? undefined : previous !== undefined);
  const report = runningLaunch === undefined ? undefined : reportPreviousLaunch(runningLaunch.evidence, {
    now: Date.now(),
    osUptimeSeconds: uptime(),
    appVersion: app.getVersion(),
    ramBucket: ramBucket(totalmem()),
  });
  if (report !== undefined) {
    bootLog.warn('the previous launch did not quit cleanly', { previous_launch_evidence: report.previous_launch_evidence, ...(report.previous_launch_id === undefined ? {} : { previous_launch_id: report.previous_launch_id }) });
    capture('crash_detected', { ...report, process_class: 'browser', process_type: 'main', ...previous?.context });
  }
  // Before any host or window: a move quits this copy, and nothing it started should outlive it (ONL-2641).
  if (offerMoveToApplications()) return;
  bootStep('recovery');
  registerIpcHandlers();
  registerDiagnosticsHandlers();
  installPerfProbe();
  // Before the agent host, which consults the workspace registry on every `session.start` (ONL-1829).
  registerWorkspaceHandlers({
    focusOpen: (viewId, workspacePath) => tabHost()?.focusProjectOpen(viewId, workspacePath) ?? false,
    reserveOpen: (viewId, workspacePath) => tabHost()?.reserveProjectOpen(viewId, workspacePath) ?? false,
    releaseOpen: (viewId, workspacePath) => tabHost()?.releaseProjectOpen(viewId, workspacePath),
  });
  registerGithubImportHandlers();
  registerGithubProjectHandlers();
  // The handlers the renderer asks at mount register before the window: a later registration races a fast load.
  registerOnboardingHandlers({ onCompleted: () => noteLaunchChecks() });
  registerAgentAppHandlers(agentRelay);
  registerIdentityHandlers();
  registerOnlookHandlers();
  registerLocationHandlers();
  registerAppCommandHandlers();
  registerTaskManagerHandlers();
  registerPanelsHandlers();
  registerSidebarLayoutHandlers();
  registerCodeHandlers();
  stampTipsBaseline(projectCount);
  registerSettingsHandlers();
  registerReportHandlers();
  // Before the agent host, whose tools write through the canvas host (ONL-1993).
  registerCanvasHandlers();
  // The default session, named here: the handler is per-session, and canvas guests live in the frames partition (ONL-2471).
  installThumbnailProtocol(session.defaultSession.protocol);
  // Its own session, so the frames partition keeps having no artifact handler (ONL-2568).
  installArtifacts();
  // Before the agent host: a report into no book returns success to the model and drops silently. The starter is handed in, or every starter runs as `agent-started` (ONL-2152).
  // After `app` is ready, which `utilityProcess.fork` requires.
  registerProjectSetup();
  registerServerBook({ starter: registerStarter(), recoveryChanged: worktreePath => tabHost()?.refreshPreviewRecovery(worktreePath) });
  observeStartHolds(() => {
    for (const worktreePath of openWorkspaces()) tabHost()?.refreshPreviewRecovery(worktreePath);
  });
  offerLocalAgentApps(hasLocalSignIns);
  onLocalSignInsChanged(noteLocalAgentAppsChanged);
  registerBlankCreateHandlers({
    begin: () => tabHost()?.beginDraftCreation() ?? false,
    finish: () => tabHost()?.setDraftCreating(false),
    open: (workspace) => tabHost()?.revealWorkspace(workspace.workspacePath) ?? false,
  });
  registerUpdaterHandlers();
  const codexAcquire = codexAcquisitionFixture();
  registerCodexHost({
    onState: (state) => {
      noteCodexSetupChanged(state.status);
      noteSetupSettled('codex', state.status);
    },
    ...(codexAcquire === undefined ? {} : { acquire: codexAcquire }),
  });
  pinClaudeConfigDirForHost();
  registerClaudeHost({
    onState: (state, meta) => {
      noteClaudeSetupChanged(state, meta);
      noteSetupSettled('claude', state.status);
    },
  });
  registerTelemetryHandlers();
  registerDevErrorHook();
  // Before the agent host, which writes captures into the image store (ONL-1881).
  registerImageHandlers();
  // Before the agent host: a seam holding `undefined` drops the measurement silently (ONL-2173).
  const gitStatus = registerGitStatusHost({
    backend: githubImportBackend,
    emit: (change) => broadcastToRenderers(IPC_EMIT.gitStatusChanged, change),
    onApplied: (worktreePath, row) => gitStatusCadence()?.applied(worktreePath, row),
  });
  onAccountSessionChanged(() => {
    void gitStatus.refreshForConnection().catch((error: unknown) => log('git-status').error('account refresh failed', { error }));
  });
  registerGitStatusCadence({ check: (worktreePath, opts) => gitStatus.check(worktreePath, opts) });
  // Two sources: the window events stop once the app is views in a `BaseWindow`, and the app-level pair is macOS-only (ONL-2206, ONL-2222).
  app.on('browser-window-focus', (_event, window) => {
    if (!isAuxiliaryWindow(window)) {
      gitStatusCadence()?.focused();
      void refreshWorkspaceAvailability().then((changed) => { if (changed) broadcastWorkspacesChanged(); });
    }
  });
  app.on('browser-window-blur', (_event, window) => {
    if (!isAuxiliaryWindow(window)) gitStatusCadence()?.blurred();
  });
  app.on('did-become-active', () => {
    gitStatusCadence()?.focused();
    void refreshWorkspaceAvailability().then((changed) => { if (changed) broadcastWorkspacesChanged(); });
  });
  app.on('did-resign-active', () => gitStatusCadence()?.blurred());
  const agentHost = registerAgentHost({ isDev: is.dev, onClaudeUnauthenticated: recheckClaudeAfterUnauthenticated });
  registerDraftsHandlers((cwd) => agentHost.prepareSession(cwd));
  // The launch's own checks, and nothing agent-related before the person is signed in with an agent chosen (ONL-3438).
  launchAgentChecks = agentLaunchChecks({
    probe: () => agentHost.probe(),
    checkClaude: () => checkClaudeSetup({ fresh: true, cause: 'boot' }),
    checkCodex: () => checkCodexSetup(),
  }, { onQueued: (queue) => broadcastToRenderers(IPC_EMIT.launchChecksState, queue) });
  handle(IPC_INVOKE.launchChecksStatus, () => launchAgentChecks?.queued() ?? NO_LAUNCH_CHECK_QUEUED);
  noteLaunchChecks = (): void => {
    void launchAgentChecks?.note();
  };
  onAccountSessionChanged(noteLaunchChecks);
  noteLaunchChecks();
  installFramePolicies();
  registerFrameHandlers();
  void startOutsideAgentServer().catch((error: unknown) => bootLog.error('mcp server did not start', { error: error instanceof Error ? error.message : 'unknown' }));
  // Before the menu, which reads its state synchronously; the other order leaves Check for Updates enabled and doing nothing.
  initAutoUpdater();
  // Before the window: replacing Electron's stock menu is what restores ⌘C/⌘V (`menu/index.ts`).
  installApplicationMenu();
  bootStep('handlers');
  if (instrumentHash() !== undefined) createWindow();
  else createTabbedWindow();
  // After the window: a marked bucket is never in the registry, so nothing can open it first (ONL-2152, ONL-2177).
  setImmediate(() => {
    const swept = sweepBlankBuckets();
    if (swept.length > 0) bootLog.warn('swept unfinished project buckets', { count: swept.length });
  });

  app.on('activate', () => {
    const host = tabHost();
    if (host !== undefined) {
      if (host.window.isMinimized()) host.window.restore();
      host.window.show();
      host.window.focus();
      host.activeContents()?.focus();
      return;
    }
    if (everyRenderer().length > 0) return;
    if (instrumentHash() !== undefined) createWindow();
    else createTabbedWindow();
  });
});

// Subscribing at all is what keeps the app alive with no windows open; an unsubscribed `window-all-closed` quits.
app.on('window-all-closed', () => {
  if (!isMac()) app.quit();
});

autoUpdater.on('before-quit-for-update', () => tabHost()?.beginQuit());

// `before-quit`, not `will-quit`: a held `canUseTool` promise wedges the SDK session permanently and needs the async close to settle it.
const quitTeardown = createQuitTeardown({
  // Cadence before the hosts: a timer firing mid-teardown measures against hosts being torn down.
  // The marker clears here, not in the drain chain: the chain sits behind the cap, and a marker left behind is a false crash next launch.
  // The spare goes first and is never waited on: it holds no session, so quit must not pay for it (ONL-2318, ONL-2254).
  synchronous: [() => stopFlagRefresh?.(), stopBootBackground, beginTelemetryQuit, beginTurnSeenQuit, () => checkSetupAbandoned(), beginProjectSetupQuit, () => tabHost()?.beginQuit(), () => gitStatusCadence()?.dispose(), () => runningLaunch?.clear(), disposeServerBook, disposeStarter, () => providerIdentity.dispose(), () => launchAgentChecks?.stop(), cancelClaudeLoginForQuit, cancelCodexSetupForQuit],
  // Canvas first: behind the agent host's close the cap starves it (ONL-1993). Telemetry after the agent host, whose close queues each session's final capture.
  // The second domain flush writes rows sessions push while closing (ONL-2254).
  // Setup's own stop goes behind every write that can lose work and ahead of the domain flush it feeds: `beginProjectSetupQuit` already killed its handles, so what is left is a per-handle port probe that outlasts this cap (ONL-2499).
  persistence: [flushCanvas, async () => { await flushComposerDrafts(); await flushAllDomains(); }],
  drainChain: [() => Promise.all([disposeOnlook(), disposeAgentHost(), endAllAgentVisits()]), flushTranscripts, disposeProjectSetup, flushAllDomains, () => Promise.all([shutdownTelemetry(), flushLog()])],
  capMs: 800,
  beforeExit: () => Promise.all([flushAllDomains(), shutdownTranscripts().catch((error: unknown) => {
      log('transcripts').error('transcript quit drain failed', {
        error: error instanceof Error ? error.message : 'transcript shutdown failed',
        pendingProjects: transcriptPersistenceStatus().pendingProjects,
      });
    })]),
  onDone: () => {
    persistTelemetry();
    app.quit();
  },
});

onTelemetryIdentityChanged(() => {
  if (!currentTelemetryConfig().enabled) {
    stopResourceSampling();
    return;
  }
  const maintenance = bootMaintenance;
  if (quitTeardown.hasRun || maintenance.phase !== 'ready') return;
  setImmediate(() => {
    if (!quitTeardown.hasRun && bootMaintenance === maintenance && maintenance.phase === 'ready') refreshResourceSampling();
  });
});

app.on('before-quit', (event) => {
  // The re-entrant `app.quit()` from `onDone` must not be held again.
  if (quitTeardown.canExit) return;
  event.preventDefault();
  if (quitTeardown.hasRun) return;
  if (anyUnsavedCode()) {
    const chosen = dialog.showMessageBoxSync({
      title: t('app.name'),
      type: 'question',
      message: t('quit.unsaved.message'),
      detail: t('quit.unsaved.detail'),
      buttons: [t('quit.unsaved.quit'), t('quit.unsaved.stay')],
      defaultId: 1,
      cancelId: 1,
    });
    if (chosen !== 0) return;
  }
  quitTeardown.run();
});
