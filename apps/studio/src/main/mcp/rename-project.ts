export interface RenameProjectPorts {
  resolveProject(asked: string): string | undefined;
  rename(cwd: string, name: string): void;
}

export function renameProject(asked: string, requested: string, ports: RenameProjectPorts): { text: string; isError: boolean } {
  const cwd = ports.resolveProject(asked);
  if (cwd === undefined) return { text: `Onlook has no Project at ${asked}. list_projects lists the Projects it has.`, isError: true };
  const name = requested.trim().split(/\s+/).join(' ');
  if (name === '') return { text: 'Give the Project a name that is not only spaces.', isError: true };
  ports.rename(cwd, name);
  return {
    text: `Renamed Project ${cwd} to "${name}". Onlook shows the new name on its tab and in its Projects list; its folder and git branch keep their names.`,
    isError: false,
  };
}
