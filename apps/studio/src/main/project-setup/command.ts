export function substitutePort(command: string, port: number): string {
  return command.replaceAll('{{port}}', String(port));
}
