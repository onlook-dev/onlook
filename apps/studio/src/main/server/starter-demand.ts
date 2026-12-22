/** `prompt` is the only answer that reaches the agent: a starter Onlook serves is Onlook's to run (ONL-3283). */
export type StarterDemandAnswer =
  | { phase: 'unserved' | 'elsewhere' | 'retired' | 'absent'; act: 'prompt' }
  | { phase: 'running'; act: 'announce' | 'verify'; port: number }
  | { phase: 'down'; act: 'spawn'; port: number };

export interface StarterDemandFacts {
  served: boolean;
  /** False where a Start names other servers only: answering for the starter would swallow their press (ONL-3283). */
  namesStarter: boolean;
  /** The port the book still claims for Onlook's starter; `undefined` once an app of its own replaced it. */
  entryPort: number | undefined;
  /** The port main's own starter child answers on; `undefined` while none runs. */
  runningPort: number | undefined;
  /** The book measured `runningPort` live, so the book needs re-announcing rather than re-measuring. */
  portMeasuredLive: boolean;
  /** Read only where a spawn would need it: it stats the disk, and the running phases never reach it. */
  templatePresent: () => boolean;
}

export function resolveStarterDemand(facts: StarterDemandFacts): StarterDemandAnswer {
  if (!facts.served) return { phase: 'unserved', act: 'prompt' };
  if (!facts.namesStarter) return { phase: 'elsewhere', act: 'prompt' };
  if (facts.entryPort === undefined) return { phase: 'retired', act: 'prompt' };
  if (facts.runningPort !== undefined) {
    return { phase: 'running', act: facts.portMeasuredLive ? 'announce' : 'verify', port: facts.runningPort };
  }
  if (!facts.templatePresent()) return { phase: 'absent', act: 'prompt' };
  return { phase: 'down', act: 'spawn', port: facts.entryPort };
}
