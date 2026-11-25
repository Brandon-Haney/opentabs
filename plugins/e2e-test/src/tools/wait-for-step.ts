import { defineTool, sleep } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';

/** Page attribute where the tool records why the platform aborted it, for the test to read. */
const ABORT_ATTRIBUTE = 'data-e2e-aborted';

export const waitForStep = defineTool({
  name: 'wait_for_step',
  displayName: 'Wait For Step',
  description:
    'Reports one progress step, optionally declaring its timeout, then waits. Records on the page element ' +
    `<html ${ABORT_ATTRIBUTE}> why the platform aborted the call, if it did. Used for E2E testing of step ` +
    'timeouts, cancellation and page reloads.',
  summary: 'Report one step and wait',
  icon: 'timer',
  input: z.object({
    waitMs: z.number().int().min(0).describe('How long to wait after reporting the step, in milliseconds'),
    stepTimeoutMs: z.number().int().min(1).optional().describe('The step timeout to declare with the report'),
  }),
  output: z.object({
    waitedMs: z.number().describe('How long the tool waited'),
  }),
  handle: async (params, context) => {
    document.documentElement.removeAttribute(ABORT_ATTRIBUTE);
    context?.signal?.addEventListener('abort', () => {
      const reason = context.signal?.reason;
      document.documentElement.setAttribute(ABORT_ATTRIBUTE, reason instanceof Error ? reason.message : 'aborted');
    });
    context?.reportProgress({ message: 'Waiting', stepTimeoutMs: params.stepTimeoutMs });
    await sleep(params.waitMs);
    return { waitedMs: params.waitMs };
  },
});
