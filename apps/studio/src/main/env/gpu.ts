import { isMac } from './platform.js';

export function gpuSwitch(platform: NodeJS.Platform, arch: string, underArmTranslation = false): string | undefined {
  return isMac(platform) && arch === 'x64' && !underArmTranslation ? 'force_high_performance_gpu' : undefined;
}
