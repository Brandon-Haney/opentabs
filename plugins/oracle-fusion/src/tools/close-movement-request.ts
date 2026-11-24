import { defineTool, ToolError } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import {
  CLOSED,
  closingScreen,
  isFinished,
  type ReadBack,
  type RequestLine,
  readRequestBack,
  requestCriteria,
  settleClose,
} from '../movement-requests.js';
import type { StatusReporter } from '../search-screen.js';
import { mapLineStatuses, requestLineStatusSchema } from './schemas.js';

/** Lines the Close was for that do not read Closed afterwards: those open before it. */
const stillOpen = (before: RequestLine[], readBack: ReadBack) => {
  if ('problem' in readBack) return readBack;
  return {
    stillOpen: before
      .filter(line => !isFinished(line.status))
      .flatMap(line => {
        const status = readBack.lines.find(read => read.line === line.line)?.status ?? 'nothing';
        return status === CLOSED ? [] : [`line ${line.line} reads ${status}`];
      }),
  };
};

export const closeMovementRequest = defineTool({
  name: 'close_movement_request',
  displayName: 'Close Movement Request',
  description:
    'Close a whole movement request, every line of it, as Actions → Close Movement Request does on Manage ' +
    'Movement Requests. Fusion then allows nothing further on the request but viewing it, and it cannot be ' +
    'reopened. To close only some of its lines, use close_movement_request_lines instead. Nothing is sent when ' +
    'every line is already closed or canceled. Otherwise Fusion’s question is answered Yes, then the request ' +
    'is searched again and each line’s status before and after is returned. Runs in a background session.',
  summary: 'Close a whole movement request',
  icon: 'file-x',
  group: 'Inventory',
  input: z.object({
    movement_request: z.string().min(1).describe('Exact movement request number (e.g., "ATL081-598743")'),
  }),
  output: z.object({
    movement_request: z.string().describe('Movement request number'),
    outcome: z
      .enum(['closed', 'skipped', 'failed'])
      .describe(
        'closed: every line that was open reads Closed. skipped: nothing was sent, because no line was open ' +
          'or Fusion offered no Close. failed: Fusion refused, or a line still reads open afterwards',
      ),
    detail: z.string().describe('Fusion’s answer, or why nothing was sent'),
    verified: z
      .boolean()
      .describe('Whether the request was read back after the close. When false, closed rests on Fusion’s answer'),
    lines: z.array(requestLineStatusSchema).describe('Every line of the request, in the order Fusion lists them'),
  }),
  handle: async (params, context) => {
    const report: StatusReporter = message => context?.reportProgress({ message });
    const request = params.movement_request.trim();

    report(`Closing ${request}`);
    const { lines, attempt } = await closingScreen.search(requestCriteria(request), report, {
      request,
      close: { scope: 'request' },
    });
    if (!attempt) throw ToolError.internal(`The close of ${request} was not attempted.`);
    if (attempt.status === 'skipped' || attempt.status === 'unavailable') {
      return {
        movement_request: request,
        outcome: 'skipped' as const,
        detail: attempt.reason,
        verified: false,
        lines: mapLineStatuses(lines, lines),
      };
    }

    report(`Reading ${request} back`);
    const readBack = await readRequestBack(request, report);
    const { closed, detail } = settleClose(attempt, stillOpen(lines, readBack), request);
    return {
      movement_request: request,
      outcome: closed ? ('closed' as const) : ('failed' as const),
      detail,
      verified: 'lines' in readBack,
      lines: mapLineStatuses(lines, 'lines' in readBack ? readBack.lines : null),
    };
  },
});
