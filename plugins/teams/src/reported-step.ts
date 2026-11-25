import type { ProgressOptions, ToolHandlerContext } from '@opentabs-dev/plugin-sdk';
import {
  expiredGraphTokenError,
  GRAPH_TOKEN_WAIT_MS,
  graphTokenMayArrive,
  hasGraphToken,
  waitForGraphToken,
} from './teams-api.js';

/**
 * How much longer than a step's own timeout the platform is asked to wait, so
 * the step's own error, naming what timed out, reaches the caller first.
 */
const STEP_TIMEOUT_MARGIN_MS = 5_000;

/**
 * Run one step of a tool, reporting it once as it starts with the longest the
 * step can take. The platform ends a tool that reports nothing for 25 seconds
 * unless a report declares a longer step, and uploading a large file, sharing
 * it with a large chat, or waiting for Teams to mint a token takes longer than
 * that. One report with the step's bound replaces a report repeated on a timer,
 * which Chrome runs as rarely as once a minute in a background tab.
 */
export const runReportedStep = async <T>(
  context: ToolHandlerContext | undefined,
  progress: Omit<ProgressOptions, 'stepTimeoutMs'>,
  stepTimeoutMs: number,
  step: () => Promise<T>,
): Promise<T> => {
  context?.reportProgress({ ...progress, stepTimeoutMs: stepTimeoutMs + STEP_TIMEOUT_MARGIN_MS });
  return step();
};

/**
 * Resolve once a Microsoft Graph token is captured. Teams mints it about a
 * minute after the page loads, so a call made right after a reload waits for
 * it, reporting progress meanwhile. An older page that holds no live token
 * will not get one until it reloads, so the call fails at once.
 */
export const ensureGraphToken = async (context: ToolHandlerContext | undefined): Promise<void> => {
  if (hasGraphToken()) return;
  if (!graphTokenMayArrive()) throw expiredGraphTokenError();
  await runReportedStep(
    context,
    { message: 'Waiting for Teams to renew its Microsoft Graph sign-in' },
    GRAPH_TOKEN_WAIT_MS,
    waitForGraphToken,
  );
};
