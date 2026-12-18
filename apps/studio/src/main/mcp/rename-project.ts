import { refusal, text, type ToolResult, type WhyNot } from './blank-projects.js';

export interface RenameProjectPorts {
  resolveProject(asked: string): string | undefined;
  whyNoProject(asked: string): WhyNot;
  /** False when Onlook's record of the Project didn't take the name. */
  rename(cwd: string, name: string): boolean;
}

export function renameProject(asked: string, requested: string, ports: RenameProjectPorts): ToolResult {
  const cwd = ports.resolveProject(asked);
  if (cwd === undefined) {
    const { reason, errorReason } = ports.whyNoProject(asked);
    return refusal(reason, errorReason);
  }
  const name = requested.trim().split(/\s+/).join(' ');
  if (name === '') return refusal('Give the Project a name that is not only spaces.', 'invalid_input');
  if (!ports.rename(cwd, name)) return refusal(`Onlook couldn't save a new name in its record of Project ${cwd}, so its name is unchanged.`, 'onlook_failed');
  return text(`Renamed Project ${cwd} to "${name}". Onlook shows the new name on its tab and in its Projects list; its folder and git branch keep their names.`);
}
