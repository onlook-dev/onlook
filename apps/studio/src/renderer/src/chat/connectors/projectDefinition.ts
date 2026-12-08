export function quoteCommandPart(value: string): string {
  return value !== '' && !/[\s'"\\$`!#&;<>()[\]{}*?~|%]/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

type Definition = { kind: 'command'; command: string; environment: string[] } | { kind: 'url'; url: string; headers: string[] } | { kind: 'unknown'; text: string };

export function projectDefinition(definition: string): Definition {
  const [transport, target = '', ...extra] = definition.split('\n');
  if (transport === 'HTTP' || transport === 'SSE') return { kind: 'url', url: target, headers: extra.map((name) => name.replace(/: …$/, '')) };
  if (transport === 'STDIO') {
    try {
      const parts = [...target.matchAll(/"(?:[^"\\]|\\.)*"/g)].map(([part]) => JSON.parse(part) as string);
      if (parts.length === 0 || parts.map((part) => JSON.stringify(part)).join(' ') !== target) return { kind: 'unknown', text: definition };
      const environment = extra.map((entry) => {
        const match = /^("(?:[^"\\]|\\.)*")=("(?:[^"\\]|\\.)*")$/.exec(entry);
        if (!match) throw new Error('Invalid display definition');
        const name = (JSON.parse(match[1]!) as string).replace(/[\\=]/g, '\\$&');
        return `${name}=${quoteCommandPart(JSON.parse(match[2]!) as string)}`;
      });
      return { kind: 'command', command: parts.map(quoteCommandPart).join(' '), environment };
    } catch { return { kind: 'unknown', text: definition }; }
  }
  return { kind: 'unknown', text: definition };
}

export type ProjectDetailsPhase = 'review' | 'collapsed' | 'expanded';

export function projectDetailsTransition(phase: ProjectDetailsPhase, event: 'toggle' | 'approved'): ProjectDetailsPhase {
  return event === 'approved' || phase !== 'collapsed' ? 'collapsed' : 'expanded';
}
