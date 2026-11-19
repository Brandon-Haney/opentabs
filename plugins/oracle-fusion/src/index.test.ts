import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import plugin from './index.js';

describe('the Oracle Fusion plugin lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('stops the session keep-alive on deactivate, after the platform has frozen the plugin', () => {
    plugin.onActivate();
    expect(vi.getTimerCount()).toBe(1);

    // The adapter build freezes the plugin object once the adapter has loaded,
    // so onActivate runs before the freeze and onDeactivate after it.
    Object.freeze(plugin);

    expect(() => plugin.onDeactivate()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});
