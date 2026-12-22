import { describe, expect, it } from 'bun:test';
import { resolveStarterDemand, type StarterDemandFacts } from './starter-demand.js';

function facts(over: Partial<StarterDemandFacts> = {}, onTemplateRead = (): void => undefined): StarterDemandFacts {
  return {
    served: true,
    namesStarter: true,
    entryPort: 4700,
    runningPort: undefined,
    portMeasuredLive: false,
    templatePresent: () => { onTemplateRead(); return true; },
    ...over,
  };
}

describe("what Onlook's own starter owes a Start (ONL-3283)", () => {
  it('announces the starter already serving the project, rather than asking the agent for a second one', () => {
    expect(resolveStarterDemand(facts({ runningPort: 4700, portMeasuredLive: true })))
      .toEqual({ phase: 'running', act: 'announce', port: 4700 });
  });

  it('re-measures a running starter the book has not measured live, which is the stale book a Start arrives on', () => {
    expect(resolveStarterDemand(facts({ runningPort: 4700 })))
      .toEqual({ phase: 'running', act: 'verify', port: 4700 });
  });

  it('answers for the port the starter runs on, not the port the book last claimed', () => {
    expect(resolveStarterDemand(facts({ runningPort: 4701 })))
      .toEqual({ phase: 'running', act: 'verify', port: 4701 });
  });

  it('re-spawns a starter that is down, on the port its entry last claimed', () => {
    expect(resolveStarterDemand(facts())).toEqual({ phase: 'down', act: 'spawn', port: 4700 });
  });

  it('asks the agent for a project the starter does not serve, running or not', () => {
    expect(resolveStarterDemand(facts({ served: false }))).toEqual({ phase: 'unserved', act: 'prompt' });
    expect(resolveStarterDemand(facts({ served: false, runningPort: 4700, portMeasuredLive: true })))
      .toEqual({ phase: 'unserved', act: 'prompt' });
  });

  it('asks the agent once the book holds no starter port, the app having one of its own', () => {
    expect(resolveStarterDemand(facts({ entryPort: undefined }))).toEqual({ phase: 'retired', act: 'prompt' });
  });

  it('leaves a Start that names other servers to the agent, whatever the starter is doing', () => {
    for (const starterState of [
      { runningPort: 4700, portMeasuredLive: true },
      { runningPort: 4700 },
      {},
    ]) {
      expect(resolveStarterDemand(facts({ namesStarter: false, ...starterState })))
        .toEqual({ phase: 'elsewhere', act: 'prompt' });
    }
  });

  it('asks the agent when the starter is down and its template is gone', () => {
    expect(resolveStarterDemand({ ...facts(), templatePresent: () => false }))
      .toEqual({ phase: 'absent', act: 'prompt' });
  });

  it('reads the template from disk only where a spawn would need it', () => {
    let reads = 0;
    const count = (): void => { reads += 1; };
    resolveStarterDemand(facts({ served: false }, count));
    resolveStarterDemand(facts({ entryPort: undefined }, count));
    resolveStarterDemand(facts({ runningPort: 4700, portMeasuredLive: true }, count));
    resolveStarterDemand(facts({ runningPort: 4700 }, count));
    expect(reads).toBe(0);

    resolveStarterDemand(facts({}, count));
    expect(reads).toBe(1);
  });
});
