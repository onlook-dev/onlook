import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { holdStartForProof, installLandingProofHook, type LandingProofGlobal } from './landing-proof.js';

const savedFlag = process.env['STUDIO_LANDING_PROOF'];

function settled(promise: Promise<void>): Promise<boolean> {
  return Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20))]);
}

afterEach(() => {
  (globalThis as LandingProofGlobal).__studioLandingProof?.release();
  delete (globalThis as LandingProofGlobal).__studioLandingProof;
});

afterAll(() => {
  if (savedFlag === undefined) delete process.env['STUDIO_LANDING_PROOF'];
  else process.env['STUDIO_LANDING_PROOF'] = savedFlag;
});

describe('the landing proof hook', () => {
  it('is absent without the flag, and a start never parks', async () => {
    delete process.env['STUDIO_LANDING_PROOF'];
    installLandingProofHook();
    expect((globalThis as LandingProofGlobal).__studioLandingProof).toBeUndefined();
    expect(await settled(holdStartForProof('/w/one', 'planned'))).toBe(true);
  });

  it('passes a start through until armed', async () => {
    process.env['STUDIO_LANDING_PROOF'] = '1';
    installLandingProofHook();
    const hook = (globalThis as LandingProofGlobal).__studioLandingProof!;
    expect(await settled(holdStartForProof('/w/one', 'planned'))).toBe(true);
    expect(hook.parked()).toEqual([]);
  });

  it('parks every start while armed, and release lets them all continue and disarms', async () => {
    process.env['STUDIO_LANDING_PROOF'] = '1';
    installLandingProofHook();
    const hook = (globalThis as LandingProofGlobal).__studioLandingProof!;
    hook.arm();
    const first = holdStartForProof('/w/one', 'planned');
    const second = holdStartForProof('/w/two', 'planned');
    expect(await settled(first)).toBe(false);
    expect(hook.parked()).toEqual(['/w/one', '/w/two']);

    hook.release();
    expect(await settled(first)).toBe(true);
    expect(await settled(second)).toBe(true);
    expect(hook.parked()).toEqual([]);
    expect(await settled(holdStartForProof('/w/three', 'planned'))).toBe(true);
  });

  it('parks only at the checkpoint it is armed at, the planned one by default', async () => {
    process.env['STUDIO_LANDING_PROOF'] = '1';
    installLandingProofHook();
    const hook = (globalThis as LandingProofGlobal).__studioLandingProof!;

    hook.arm();
    expect(await settled(holdStartForProof('/w/one', 'restored'))).toBe(true);
    expect(hook.parked()).toEqual([]);

    hook.arm('restored');
    expect(await settled(holdStartForProof('/w/one', 'planned'))).toBe(true);
    const parked = holdStartForProof('/w/one', 'restored');
    expect(await settled(parked)).toBe(false);
    expect(hook.parked()).toEqual(['/w/one']);

    hook.release();
    expect(await settled(parked)).toBe(true);
  });
});
