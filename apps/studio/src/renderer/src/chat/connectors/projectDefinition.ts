import type { ProjectConnectorDefinition } from '@studio/events';

export function quoteCommandPart(value: string): string {
  return value !== '' && !/[\s'"\\$`!#&;<>()[\]{}*?~|%]/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function projectDefinition(definition: ProjectConnectorDefinition): { kind: 'command'; command: string; environment: string[] } | { kind: 'url'; url: string; headers: string[] } {
  if (definition.kind === 'url') return definition;
  return {
    kind: 'command',
    command: [definition.command, ...definition.args].map(quoteCommandPart).join(' '),
    environment: definition.environment.map(({ name, value }) => `${name.replace(/[\\=]/g, '\\$&')}=${quoteCommandPart(value)}`),
  };
}

export type ProjectDetailsPhase = 'unreviewed-collapsed' | 'reviewing' | 'collapsed' | 'expanded';

export function projectDetailsTransition(phase: ProjectDetailsPhase, event: 'toggle' | 'approved'): ProjectDetailsPhase {
  if (event === 'approved') return 'collapsed';
  switch (phase) {
    case 'unreviewed-collapsed': return 'reviewing';
    case 'reviewing': return 'unreviewed-collapsed';
    case 'collapsed': return 'expanded';
    case 'expanded': return 'collapsed';
  }
}
