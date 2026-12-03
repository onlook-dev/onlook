import { expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('./index.ts', import.meta.url));

for (const [windows, quitDuringLoad] of [[true, false], [false, false], [true, true], [false, true]] as const) {
  it(`${quitDuringLoad ? 'quits during updater loading without creating a session' : 'initializes the updater once and installs the signature verifier'} on ${windows ? 'Windows' : 'other platforms'}`, async () => {
    const original = async () => 'original';
    const verifier = async () => null;
    const updater = { verifyUpdateCodeSignature: original };
    let verifierCreations = 0;
    let sessionCreations = 0;
    let disposals = 0;
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => '1.0.0' });
    const powerMonitor = new EventEmitter();
    const periodicChecks: (() => void)[] = [];
    const callbacks: unknown[] = [];
    const session = {
      check: async () => { callbacks.push(updater.verifyUpdateCodeSignature); },
      dispose: () => { disposals++; },
    };
    const module: { exports: { initAutoUpdater?: () => void; checkForUpdatesNow?: () => Promise<void> } } = { exports: {} };
    const modules: Record<string, unknown> = {
      'node:module': {},
      'node:fs': { readFileSync: () => 'provider: generic\nurl: https://updates.example.test\n' },
      'node:path': { join: (...parts: string[]) => parts.join('/') },
      electron: { app, powerMonitor, net: { isOnline: () => true } },
      '../ipc/bridge.js': {},
      '@studio/events': {},
      '../tabs/broadcast.js': {},
      './check.js': {},
      './session.js': { createUpdateSession: () => { sessionCreations++; return session; } },
      './proof.js': { installUpdateProof: () => undefined },
      './machine.js': { UpdateMachine: class { startPeriodicChecks(check: () => void) { periodicChecks.push(check); } current() { return {}; } refusedCheck() {} } },
      '../log/index.js': { log: () => ({ info() {}, warn() {} }) },
      '../cloud/capabilities.js': { capabilities: () => ({ updates: true }) },
      '../env/platform.js': { isMac: () => false, isWindows: () => windows },
      '../env/dev-switches.js': { devSwitches: {} },
      '../telemetry/index.js': { capture() {} },
      './recovery.js': { createUpdateRecovery: () => ({}) },
      './signature.js': { createWindowsSignatureVerifier: () => { verifierCreations++; return verifier; } },
    };
    const built = await Bun.build({
      entrypoints: [entrypoint], target: 'node', format: 'cjs',
      plugins: [{ name: 'updater-fixture', setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === entrypoint) return;
          return args.path === 'electron-updater'
            ? { path: 'updater', namespace: 'fixture' }
            : { path: args.path, external: true };
        });
        build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const autoUpdater = globalThis.updater;', loader: 'js' }));
      } }],
    });
    expect(built.success).toBe(true);
    runInNewContext(await built.outputs[0]!.text(), {
      module, exports: module.exports, updater,
      process: { resourcesPath: '/resources' }, AbortController,
      require: (name: string) => {
        if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
        return modules[name];
      },
    });
    module.exports.initAutoUpdater!();
    module.exports.initAutoUpdater!();
    if (quitDuringLoad) {
      expect(sessionCreations).toBe(0);
      expect(callbacks).toEqual([]);
      expect(app.listenerCount('will-quit')).toBe(1);
      app.emit('will-quit');
    }
    await new Promise((resolve) => setImmediate(resolve));
    if (quitDuringLoad) {
      await module.exports.checkForUpdatesNow!();
      module.exports.initAutoUpdater!();
      powerMonitor.emit('resume');
      expect(sessionCreations).toBe(0);
      expect(callbacks).toEqual([]);
      expect(periodicChecks).toEqual([]);
      expect(powerMonitor.listenerCount('resume')).toBe(0);
      expect(disposals).toBe(0);
      return;
    }
    expect(sessionCreations).toBe(1);
    expect(periodicChecks).toHaveLength(1);
    expect(powerMonitor.listenerCount('resume')).toBe(1);
    expect(callbacks).toEqual([windows ? verifier : original]);
    await module.exports.checkForUpdatesNow!();
    expect(callbacks).toEqual([windows ? verifier : original, windows ? verifier : original]);
    expect(verifierCreations).toBe(windows ? 1 : 0);
    powerMonitor.emit('resume');
    expect(callbacks).toEqual(Array(3).fill(windows ? verifier : original));
    periodicChecks[0]!();
    expect(callbacks).toEqual(Array(4).fill(windows ? verifier : original));
    module.exports.initAutoUpdater!();
    expect(periodicChecks).toHaveLength(1);
    expect(powerMonitor.listenerCount('resume')).toBe(1);
    expect(disposals).toBe(0);
    app.emit('will-quit');
    expect(powerMonitor.listenerCount('resume')).toBe(0);
    expect(disposals).toBe(1);
    powerMonitor.emit('resume');
    await module.exports.checkForUpdatesNow!();
    module.exports.initAutoUpdater!();
    expect(callbacks).toEqual(Array(4).fill(windows ? verifier : original));
    expect(sessionCreations).toBe(1);
    expect(periodicChecks).toHaveLength(1);
  });
}
