import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { KeepAliveSources, SessionTimeoutHelper } from './session-keep-alive.js';
import { KEEP_ALIVE_CHECK_MS, KEEP_ALIVE_LEAD_MS, startSessionKeepAlive } from './session-keep-alive.js';

const MINUTE = 60_000;
const TIMEOUT = 30 * MINUTE;

/**
 * A page session timer like ADF's: a shared expiry that extending pushes out
 * by the timeout, as `_extendSessionInServer` does through localStorage.
 */
const sessionTimer = (minutesLeft: number | null) => {
  let expiry = minutesLeft === null ? null : Date.now() + minutesLeft * MINUTE;
  const extend = vi.fn(() => {
    if (expiry !== null) expiry = Date.now() + TIMEOUT;
  });
  const timer: SessionTimeoutHelper = {
    _timeout: TIMEOUT,
    _getTimeLeftToSessionTimeout: () => (expiry === null ? null : expiry - Date.now()),
    _extendSessionInServer: extend,
  };
  return { timer, extend };
};

const sources = (timer: SessionTimeoutHelper | undefined, enabled = true): KeepAliveSources => ({
  timer: () => timer,
  enabled: () => enabled,
});

describe('startSessionKeepAlive', () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  test('extends the session once it is within the lead of expiring, and not before', () => {
    const { timer, extend } = sessionTimer(20);
    stop = startSessionKeepAlive(sources(timer));

    vi.advanceTimersByTime(20 * MINUTE - KEEP_ALIVE_LEAD_MS - KEEP_ALIVE_CHECK_MS);
    expect(extend).not.toHaveBeenCalled();

    vi.advanceTimersByTime(KEEP_ALIVE_CHECK_MS);
    expect(extend).toHaveBeenCalledTimes(1);
  });

  test('keeps an idle session alive, extending about once per timeout', () => {
    const { timer, extend } = sessionTimer(30);
    stop = startSessionKeepAlive(sources(timer));

    vi.advanceTimersByTime(4 * 60 * MINUTE);

    expect(extend).toHaveBeenCalledTimes(9);
    expect(timer._getTimeLeftToSessionTimeout?.()).toBeGreaterThan(KEEP_ALIVE_LEAD_MS - KEEP_ALIVE_CHECK_MS);
  });

  test('leaves a session that another tab or a click keeps extending alone', () => {
    const { timer, extend } = sessionTimer(30);
    let expiry = Date.now() + TIMEOUT;
    timer._getTimeLeftToSessionTimeout = () => expiry - Date.now();
    stop = startSessionKeepAlive(sources(timer));

    for (let minute = 0; minute < 120; minute += 10) {
      vi.advanceTimersByTime(10 * MINUTE);
      expiry = Date.now() + TIMEOUT;
    }

    expect(extend).not.toHaveBeenCalled();
  });

  test('without a shared expiry, extends every half timeout', () => {
    const { timer, extend } = sessionTimer(null);
    stop = startSessionKeepAlive(sources(timer));

    vi.advanceTimersByTime(TIMEOUT / 2 - KEEP_ALIVE_CHECK_MS);
    expect(extend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(KEEP_ALIVE_CHECK_MS);
    expect(extend).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TIMEOUT / 2);
    expect(extend).toHaveBeenCalledTimes(2);
  });

  test('does nothing while the setting is off, and starts at the first check that finds it on', () => {
    const { timer, extend } = sessionTimer(1);
    let enabled = false;
    stop = startSessionKeepAlive({ timer: () => timer, enabled: () => enabled });

    vi.advanceTimersByTime(10 * KEEP_ALIVE_CHECK_MS);
    expect(extend).not.toHaveBeenCalled();

    enabled = true;
    vi.advanceTimersByTime(KEEP_ALIVE_CHECK_MS);
    expect(extend).toHaveBeenCalledTimes(1);
  });

  test('does nothing on a page that runs no session timer', () => {
    stop = startSessionKeepAlive(sources(undefined));

    expect(() => vi.advanceTimersByTime(10 * KEEP_ALIVE_CHECK_MS)).not.toThrow();
  });

  test('keeps checking after a check throws', () => {
    const { timer, extend } = sessionTimer(1);
    extend.mockImplementationOnce(() => {
      throw new Error('the page is unloading');
    });
    stop = startSessionKeepAlive(sources(timer));

    vi.advanceTimersByTime(2 * KEEP_ALIVE_CHECK_MS);

    expect(extend).toHaveBeenCalledTimes(2);
  });

  test('stops checking once stopped', () => {
    const { timer, extend } = sessionTimer(1);
    startSessionKeepAlive(sources(timer))();

    vi.advanceTimersByTime(10 * KEEP_ALIVE_CHECK_MS);

    expect(extend).not.toHaveBeenCalled();
  });
});
