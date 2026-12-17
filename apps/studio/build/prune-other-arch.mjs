import { chmodSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const builderRequire = createRequire(createRequire(import.meta.url).resolve('electron-builder/package.json'));
const { Arch } = builderRequire('builder-util');

export default async function pruneOtherArch({ appOutDir, arch, packager, electronPlatformName }) {
  if (electronPlatformName !== 'darwin' || Arch[arch] === process.arch) return;
  const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const pty = join(app, 'Contents/Resources/app.asar.unpacked/node_modules/node-pty');
  rmSync(join(pty, 'build'), { recursive: true, force: true });
  // node-pty publishes its prebuilt spawn-helper without the executable bit (ONL-3634).
  chmodSync(join(pty, `prebuilds/darwin-${Arch[arch]}/spawn-helper`), 0o755);
}
