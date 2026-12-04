import { describe, expect, it } from 'bun:test';
import { createSizeWatch } from './guest-watch.js';

function rig() {
  const observed = new Set<object>();
  const watch = createSizeWatch<object>({ observe: (element) => void observed.add(element), unobserve: (element) => void observed.delete(element) });
  return { watch, observed };
}

const element = (): object => ({});

describe("the outlines' shared size watch", () => {
  it("the agent's outline moving off the person's selected element leaves the selection tracking its size", () => {
    const { watch, observed } = rig();
    const button = element();
    watch.watch(button);
    watch.swap(null, button);
    watch.swap(button, null);
    expect(observed.has(button)).toBe(true);
  });

  it("the person dropping a selection the agent still outlines leaves the agent's outline tracking", () => {
    const { watch, observed } = rig();
    const button = element();
    watch.swap(null, button);
    watch.watch(button);
    watch.unwatch(button);
    expect(observed.has(button)).toBe(true);
  });

  it('an element nobody outlines any more stops being observed, and an extra release changes nothing', () => {
    const { watch, observed } = rig();
    const button = element();
    watch.watch(button);
    watch.swap(null, button);
    watch.unwatch(button);
    watch.swap(button, null);
    watch.unwatch(button);
    expect(observed.size).toBe(0);
  });
});
