export function gpuSwitch(platform: NodeJS.Platform, arch: string, underArmTranslation = false): string | undefined {
  return platform === 'darwin' && arch === 'x64' && !underArmTranslation ? 'force_high_performance_gpu' : undefined;
}
