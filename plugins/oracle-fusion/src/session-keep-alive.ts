import { getConfig, getPageGlobal, log } from '@opentabs-dev/plugin-sdk';

/**
 * Keeping a signed-in Fusion page from timing out while it sits idle.
 *
 * ADF runs a session timer in every classic Fusion page (AdfSessionTimeoutHelper).
 * It shares the session's expiry across tabs through localStorage, warns two
 * minutes before it, and at the expiry shows "Page Expired" and loads the
 * welcome page again, which signs in afresh once the server session is gone.
 * When a click or keypress has been recorded since the last extension, the
 * timer extends the session instead: it touches the server session with a GET
 * of the page and pushes the shared expiry out by the full timeout.
 *
 * With the setting on, the adapter makes that same extension itself shortly
 * before the warning would show, so an open page stays signed in without
 * anyone clicking in it. Because the expiry is shared, the first tab to extend
 * moves it for all of them and the other tabs find no extension due.
 */

export const KEEP_SESSION_ALIVE_SETTING = 'keepSessionAlive';

/** How often each page checks whether its session is close to expiring. */
export const KEEP_ALIVE_CHECK_MS = 60_000;

/**
 * How long before the expiry the session is extended. ADF warns two minutes
 * before it; three more leave room for a check that runs late in a hidden tab,
 * where the browser can hold timers back to once a minute.
 */
export const KEEP_ALIVE_LEAD_MS = 5 * 60_000;

/** The parts of ADF's AdfSessionTimeoutHelper the keep-alive reads and calls. */
export interface SessionTimeoutHelper {
  /** The session timeout the server gave the page, in milliseconds. */
  readonly _timeout?: unknown;
  /** Milliseconds until the session's shared expiry; null or undefined when the page keeps none. */
  _getTimeLeftToSessionTimeout?: () => number | null | undefined;
  /** Touch the server session and push the shared expiry out by the timeout. */
  _extendSessionInServer?: () => void;
}

interface AdfPageWithSessionTimer {
  __getSessionTimeoutHelper?: () => SessionTimeoutHelper | null | undefined;
}

/** The page's session timer, or undefined when the page runs none (not a classic page, or not signed in). */
const pageSessionTimer = (): SessionTimeoutHelper | undefined => {
  const page = getPageGlobal('AdfPage.PAGE') as AdfPageWithSessionTimer | undefined;
  return page?.__getSessionTimeoutHelper?.() ?? undefined;
};

/** Whether the user turned the keep-alive on. */
const keepAliveEnabled = (): boolean => getConfig(KEEP_SESSION_ALIVE_SETTING) === true;

/** Milliseconds until the session's shared expiry, or null when the page keeps none. */
const timeLeftOf = (timer: SessionTimeoutHelper): number | null => {
  const timeLeft = timer._getTimeLeftToSessionTimeout?.();
  return typeof timeLeft === 'number' ? timeLeft : null;
};

/**
 * Whether the session needs extending now. The shared expiry decides when the
 * page keeps one; a page without it (localStorage unavailable) extends once
 * half the timeout has passed since this page last did.
 */
const isExtensionDue = (timer: SessionTimeoutHelper, timeLeft: number | null, sinceExtended: number): boolean => {
  if (timeLeft !== null) return timeLeft <= KEEP_ALIVE_LEAD_MS;
  const timeout = typeof timer._timeout === 'number' && timer._timeout > 0 ? timer._timeout : undefined;
  return timeout !== undefined && sinceExtended >= timeout / 2;
};

export interface KeepAliveSources {
  /** The page's session timer, read on every check because the page can replace it. */
  readonly timer: () => SessionTimeoutHelper | undefined;
  /** Whether the keep-alive is on, read on every check rather than once when the adapter starts. */
  readonly enabled: () => boolean;
}

const pageSources: KeepAliveSources = { timer: pageSessionTimer, enabled: keepAliveEnabled };

/**
 * Check the session once a minute and extend it when it is close to expiring.
 * Returns a function that stops the checks.
 */
export const startSessionKeepAlive = (sources: KeepAliveSources = pageSources): (() => void) => {
  let lastExtendedAt = Date.now();
  let reportedMissingTimer = false;

  const check = (): void => {
    if (!sources.enabled()) return;
    const timer = sources.timer();
    if (typeof timer?._extendSessionInServer !== 'function') {
      if (!reportedMissingTimer) {
        reportedMissingTimer = true;
        log.info('Session keep-alive is on, but this page runs no ADF session timer; nothing to extend here');
      }
      return;
    }
    const now = Date.now();
    const timeLeft = timeLeftOf(timer);
    if (!isExtensionDue(timer, timeLeft, now - lastExtendedAt)) return;
    timer._extendSessionInServer();
    lastExtendedAt = now;
    log.debug('Extended the Fusion session', {
      secondsLeftBefore: timeLeft === null ? null : Math.round(timeLeft / 1000),
    });
  };

  const interval = setInterval(() => {
    try {
      check();
    } catch (error) {
      log.warn('Session keep-alive check failed', error);
    }
  }, KEEP_ALIVE_CHECK_MS);
  return () => clearInterval(interval);
};
