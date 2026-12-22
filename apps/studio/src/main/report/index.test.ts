import { beforeEach, describe, expect, it } from 'bun:test';
import { REPORT_MESSAGE_MAX, type ReportSubmitRequest } from '@studio/events';
import type { DurableOutcome } from '../telemetry/index.js';
import type { AgentReportFacts, ReportProviderRequest } from '@studio/events';
import {
  MIN_REPORT_INTERVAL_MS,
  REPORTS_PER_LAUNCH,
  resetReportBoundsForTesting,
  submitAgentReport,
  submitReport,
  type ReportDeps,
} from './index.js';
import type { ReportProperties } from './payload.js';

const INSTALL_ID = '11111111-2222-3333-4444-555555555555';

function harness(outcome: DurableOutcome = 'queued'): {
  deps: ReportDeps;
  captured: ReportProperties[];
  advance: (ms: number) => void;
} {
  const captured: ReportProperties[] = [];
  let clock = 1_000_000;
  return {
    captured,
    advance: (ms) => {
      clock += ms;
    },
    deps: {
      capture: async (properties) => {
        captured.push(properties);
        return outcome;
      },
      installId: () => INSTALL_ID,
      identity: () => null,
      now: () => clock,
    },
  };
}

function request(over: Partial<ReportSubmitRequest> = {}): ReportSubmitRequest {
  return { lane: 'bug', entryPoint: 'menu', message: 'the canvas froze', ...over };
}

beforeEach(resetReportBoundsForTesting);

describe('the submit channel behind the form', () => {
  it('refuses a message past the bound the form would have clamped, and captures nothing', async () => {
    const { deps, captured } = harness();

    const outcome = await submitReport(request({ message: 'x'.repeat(REPORT_MESSAGE_MAX + 1) }), deps);

    expect(outcome).toEqual({ kind: 'refused', reason: 'too-long' });
    expect(captured).toEqual([]);
  });

  it('refuses an empty message before it reaches the capture', async () => {
    const { deps, captured } = harness();

    expect(await submitReport(request({ message: '   ' }), deps)).toEqual({
      kind: 'refused',
      reason: 'empty',
    });
    expect(captured).toEqual([]);
  });

  it('refuses a second report inside the minimum interval and takes one after it', async () => {
    const { deps, captured, advance } = harness();

    expect(await submitReport(request(), deps)).toEqual({ kind: 'queued' });
    expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'too-many' });

    advance(MIN_REPORT_INTERVAL_MS);

    expect(await submitReport(request(), deps)).toEqual({ kind: 'queued' });
    expect(captured).toHaveLength(2);
  });

  it('refuses past the per-launch bound and captures nothing more', async () => {
    const { deps, captured, advance } = harness();

    for (let i = 0; i < REPORTS_PER_LAUNCH; i += 1) {
      expect(await submitReport(request(), deps)).toEqual({ kind: 'queued' });
      advance(MIN_REPORT_INTERVAL_MS);
    }

    expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'too-many' });
    expect(captured).toHaveLength(REPORTS_PER_LAUNCH);
  });

  it('answers a thank-you for a durable queue and for an already-sent report', async () => {
    for (const [durable, kind] of [
      ['queued', 'queued'],
      ['sent', 'sent'],
    ] as const) {
      resetReportBoundsForTesting();
      const { deps } = harness(durable);
      expect(await submitReport(request(), deps)).toEqual({ kind });
    }
  });

  it('distinguishes a build that cannot send from a report that was lost', async () => {
    resetReportBoundsForTesting();
    expect(await submitReport(request(), harness('disabled').deps)).toEqual({
      kind: 'refused',
      reason: 'disabled',
    });

    resetReportBoundsForTesting();
    expect(await submitReport(request(), harness('lost').deps)).toEqual({
      kind: 'refused',
      reason: 'lost',
    });
  });

  it('spends no slot on a report the capture would not take, so a keyless build never blames volume', async () => {
    const { deps, captured } = harness('disabled');

    for (let i = 0; i < REPORTS_PER_LAUNCH + 2; i += 1) {
      expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'disabled' });
    }

    expect(captured).toHaveLength(REPORTS_PER_LAUNCH + 2);
  });

  it('arms the interval only once a report was taken', async () => {
    const { deps } = harness('lost');

    expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'lost' });
    expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'lost' });
  });

  it('refuses before telemetry has an install id rather than sending an id-less report', async () => {
    const { deps, captured } = harness();

    const outcome = await submitReport(request(), { ...deps, installId: () => undefined });

    expect(outcome).toEqual({ kind: 'refused', reason: 'disabled' });
    expect(captured).toEqual([]);
  });
});

const FACTS: AgentReportFacts = { kind: 'outside-agent', client: 'codex', os: 'macOS', osVersion: '26.2', arch: 'arm64' };

function filing(): { deps: ReportDeps; sent: ReportProviderRequest[]; captured: ReportProperties[]; advance: (ms: number) => void } {
  const base = harness();
  const sent: ReportProviderRequest[] = [];
  return {
    sent,
    captured: base.captured,
    advance: base.advance,
    deps: {
      ...base.deps,
      provider: async () => async (request) => {
        sent.push(request);
        return { identifier: 'ONL-1', url: 'https://example.invalid/report-1' };
      },
      context: () => ({ installId: INSTALL_ID, launchId: 'launch', sessionId: 'session', appVersion: '2.3.0', releaseChannel: 'latest', platform: 'desktop' }),
    },
  };
}

describe('a report an agent sends (ONL-3737)', () => {
  it('reaches the cloud as an agent report carrying the facts main filled in', async () => {
    const { deps, sent, captured } = filing();

    expect(await submitAgentReport({ lane: 'bug', message: ' write_project_file left the file unchanged ' }, FACTS, deps)).toEqual({ kind: 'filed' });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ lane: 'bug', entryPoint: 'agent', message: 'write_project_file left the file unchanged', agent: FACTS });
    expect(captured[0]).toMatchObject({ entry_point: 'agent', author: 'outside-agent', filed_by: 'cloud' });
  });

  it('files every note the person agreed to, sent together or one right after another', async () => {
    const { deps, sent } = filing();

    const together = await Promise.all([
      submitAgentReport({ lane: 'bug', message: 'create_frame left the canvas empty.' }, FACTS, deps),
      submitAgentReport({ lane: 'feature', message: 'No way to group Frames.' }, FACTS, deps),
    ]);
    const after = await submitAgentReport({ lane: 'bug', message: 'set_text did nothing.' }, FACTS, deps);

    expect([...together, after]).toEqual([{ kind: 'filed' }, { kind: 'filed' }, { kind: 'filed' }]);
    expect(sent).toHaveLength(3);
  });

  it("leaves the form's own guard against a double submit as it was", async () => {
    const { deps } = filing();

    await submitAgentReport({ lane: 'bug', message: 'It broke.' }, FACTS, deps);
    expect(await submitReport(request(), deps)).toEqual({ kind: 'filed' });
    expect(await submitReport(request(), deps)).toEqual({ kind: 'refused', reason: 'too-many' });
  });

  it('cannot be claimed through the form channel', async () => {
    const { deps, sent } = filing();

    expect(await submitReport({ lane: 'bug', entryPoint: 'agent', message: 'forged', agent: FACTS }, deps)).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(sent).toEqual([]);
  });

  it('carries its words on the analytics event as the form does', async () => {
    const { deps, captured } = filing();

    await submitAgentReport({ lane: 'bug', message: 'write_project_file left the file unchanged' }, FACTS, deps);

    expect(captured[0]).toMatchObject({ message: 'write_project_file left the file unchanged', author: 'outside-agent' });
  });

  it('goes to the analytics event alone without the cloud, as the form does', async () => {
    const { deps, captured } = harness();

    expect(await submitAgentReport({ lane: 'bug', message: 'It broke.' }, FACTS, deps)).toEqual({ kind: 'queued' });
    expect(captured[0]).toMatchObject({ entry_point: 'agent', author: 'outside-agent', message: 'It broke.' });
  });
});

describe("a report from onboarding's Not working link", () => {
  it('refuses setup logs on a build that files no further than analytics, so no empty report reaches it', async () => {
    const { deps, captured } = harness();
    const logs = ['09:12:01.004 warn [claude] sign-in did not finish'];

    expect(await submitReport({ lane: 'bug', entryPoint: 'onboarding', message: '', logs }, deps)).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(await submitReport({ lane: 'bug', entryPoint: 'onboarding', message: 'stuck', logs }, deps)).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(captured).toEqual([]);
  });

  it('files the setup logs with the report and keeps them off the analytics event', async () => {
    const { deps, sent, captured } = filing();
    const logs = ['09:12:01.004 warn [claude] sign-in did not finish'];

    expect(await submitReport({ lane: 'bug', entryPoint: 'onboarding', message: 'Claude never signs in', logs }, deps)).toEqual({ kind: 'filed' });

    expect(sent[0]).toMatchObject({ entryPoint: 'onboarding', logs });
    expect(captured[0]).toMatchObject({ entry_point: 'onboarding' });
    expect(Object.keys(captured[0] ?? {})).not.toContain('logs');
  });

  it('files the setup logs with no words, where a report with neither is refused', async () => {
    const { deps, sent } = filing();
    const logs = ['09:12:01.004 warn [claude] sign-in did not finish'];

    expect(await submitReport({ lane: 'bug', entryPoint: 'onboarding', message: '  ' }, deps)).toEqual({ kind: 'refused', reason: 'empty' });
    expect(await submitReport({ lane: 'bug', entryPoint: 'onboarding', message: '', logs }, deps)).toEqual({ kind: 'filed' });
    expect(sent[0]).toMatchObject({ message: '', logs });
  });
});
