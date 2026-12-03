import { expect, it } from 'bun:test';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

it('healthy telemetry flush and empty flush perform no synchronous filesystem calls after startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'telemetry-io-'));
  const savedRoot = process.env['STUDIO_STATE_ROOT'];
  const savedTelemetry = process.env['STUDIO_TELEMETRY'];
  const savedHeadless = process.env['AGENT_HEADLESS'];
  process.env['STUDIO_STATE_ROOT'] = root;
  delete process.env['STUDIO_TELEMETRY'];
  delete process.env['AGENT_HEADLESS'];
  const entrypoint = fileURLToPath(new URL('./index.ts', import.meta.url));
  const require = createRequire(import.meta.url);
  const counts: Record<string, number> = {};
  let measuring = false;
  const filesystem = Object.fromEntries(Object.entries(fs).map(([name, value]) => [name,
    typeof value === 'function' && name.endsWith('Sync')
      ? (...args: unknown[]) => {
        if (measuring) counts[name] = (counts[name] ?? 0) + 1;
        return Reflect.apply(value, fs, args);
      } : value,
  ]));
  const module = { exports: {} as typeof import('./index.js') };
  try {
    const built = await Bun.build({
      entrypoints: [entrypoint], target: 'node', format: 'cjs', packages: 'bundle', external: ['electron'],
      define: { 'import.meta.env': '{"MAIN_VITE_ONLOOK_CLOUD":"true"}' },
    });
    expect(built.success).toBe(true);
    runInNewContext(await built.outputs[0]!.text(), {
      module, exports: module.exports, process, Buffer, URL, URLSearchParams, AbortController, AbortSignal,
      setTimeout, clearTimeout, setInterval, clearInterval,
      fetch: async () => new Response('', { status: 200 }),
      require: (name: string) => name === 'node:fs' ? filesystem : name === 'electron' ? {} : require(name),
    });
    const telemetry = module.exports;
    telemetry.setAppForTesting({ getPath: () => root, getVersion: () => '1.0.0', getLocale: () => 'en-US', isPackaged: true });
    telemetry.initTelemetry();
    await telemetry.flush();
    measuring = true;
    for (let index = 0; index < 360; index += 1) {
      telemetry.capture('frame_tool_armed', {});
      await telemetry.flush();
      await telemetry.flush();
    }
    expect(counts).toEqual({});
  } finally {
    measuring = false;
    module.exports.resetTelemetryForTesting?.();
    for (const [key, value] of [
      ['STUDIO_STATE_ROOT', savedRoot],
      ['STUDIO_TELEMETRY', savedTelemetry], ['AGENT_HEADLESS', savedHeadless],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
