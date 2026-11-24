import { defineTool, ToolError } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import {
  CLOSED,
  type CloseAttempt,
  closingScreen,
  type ReadBack,
  type RequestLine,
  readRequestBack,
  requestCriteria,
  sentYes,
  settleClose,
} from '../movement-requests.js';
import type { StatusReporter } from '../search-screen.js';
import { mapLineStatuses, requestLineStatusSchema } from './schemas.js';

/** Lines one call may close. */
const MAX_LINES = 25;

/**
 * Time after the call starts beyond which no further line is started. A tool call is cut off
 * after five minutes; what remains is enough to read the request back.
 */
const CLOSING_BUDGET_MS = 200_000;

type Outcome = 'closed' | 'skipped' | 'failed' | 'not_attempted';

/** One line asked for, as the call goes: what was tried on it, and why it stopped there. */
interface LineProgress {
  line: number;
  item: string;
  outcome: Outcome;
  detail: string;
  /** The Close run on the line, once it was attempted. */
  attempt: CloseAttempt | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What a line's read-back says of it: nothing when it reads Closed, otherwise its status. */
const stillOpen = (line: number, readBack: ReadBack) => {
  if ('problem' in readBack) return readBack;
  const status = readBack.lines.find(read => read.line === line)?.status ?? 'nothing';
  return { stillOpen: status === CLOSED ? [] : [`the line reads ${status}`] };
};

/** Settles each line from what was tried on it and the request as read back. */
const settle = (progress: LineProgress[], readBack: ReadBack) =>
  progress.map(({ attempt, ...line }) => {
    if (!attempt) return line;
    if (!sentYes(attempt)) return { ...line, outcome: 'skipped' as const, detail: attempt.reason };
    const { closed, detail } = settleClose(attempt, stillOpen(line.line, readBack), `line ${line.line}`);
    return { ...line, outcome: closed ? ('closed' as const) : ('failed' as const), detail };
  });

export const closeMovementRequestLines = defineTool({
  name: 'close_movement_request_lines',
  displayName: 'Close Movement Request Lines',
  description:
    'Close some lines of one movement request, as Actions → Close Movement Request Line does on Manage ' +
    'Movement Requests, one line at a time; the request’s other lines stay as they are. To close the whole ' +
    'request, use close_movement_request instead. A line is closed only when its number and item match and it ' +
    'is not already closed or canceled; any other line is skipped with the reason. Fusion’s question names the ' +
    'whole request even for one line, and it is answered Yes. A closed line cannot be reopened. The call stops ' +
    'at the first line Fusion refuses or answers unexpectedly, then searches the request again and returns ' +
    `each line’s status before and after, the other lines included. At most ${MAX_LINES} lines per call. Runs ` +
    'in a background session.',
  summary: 'Close some lines of a movement request',
  icon: 'list-x',
  group: 'Inventory',
  input: z.object({
    movement_request: z.string().min(1).describe('Exact movement request number (e.g., "ATL081-597450")'),
    lines: z
      .array(
        z.object({
          line: z.number().int().positive().describe('Line number'),
          item: z.string().min(1).describe('Item number of the line; the line is skipped when it is another item'),
        }),
      )
      .min(1)
      .max(MAX_LINES)
      .describe(`Lines to close, each named by number and item (at most ${MAX_LINES})`),
  }),
  output: z.object({
    movement_request: z.string().describe('Movement request number'),
    verified: z
      .boolean()
      .describe(
        'Whether the request was read back after a close was sent. When false after a close, each closed ' +
          'line rests on Fusion’s answer alone',
      ),
    lines: z
      .array(
        requestLineStatusSchema.extend({
          item: z.string().describe('Item number given for the line'),
          outcome: z
            .enum(['closed', 'skipped', 'failed', 'not_attempted'])
            .describe(
              'closed: the line now reads Closed. skipped: nothing was sent, because the line did not pass the ' +
                'checks or Fusion offered no Close for it. failed: Fusion refused, or the line still reads open ' +
                'afterwards. not_attempted: the call stopped before this line',
            ),
          detail: z.string().describe('Fusion’s answer, or why the line was skipped or not attempted'),
          status_before: z
            .string()
            .nullable()
            .describe('Line status before the call; null when the request has no such line'),
        }),
      )
      .describe('One entry per line asked for, in the order given'),
    other_lines: z
      .array(requestLineStatusSchema)
      .describe('Every other line of the request, to show it was left as it was'),
  }),
  handle: async (params, context) => {
    const report: StatusReporter = message => context?.reportProgress({ message });
    const deadline = Date.now() + CLOSING_BUDGET_MS;
    const request = params.movement_request.trim();

    const numbers = params.lines.map(line => line.line);
    const repeated = numbers.filter((line, index) => numbers.indexOf(line) !== index);
    if (repeated.length > 0) throw ToolError.validation(`Line ${repeated[0]} is listed more than once.`);

    const progress: LineProgress[] = params.lines.map(({ line, item }) => ({
      line,
      item,
      outcome: 'not_attempted',
      detail: '',
      attempt: null,
    }));

    /** The request's lines as the first search found them, before anything was closed. */
    let before: RequestLine[] | null = null;
    let stopped: string | null = null;
    for (const [index, line] of progress.entries()) {
      if (!stopped && Date.now() > deadline) {
        stopped = 'Not started: the call ran out of time. Call again for the lines not attempted.';
      }
      if (stopped) {
        line.detail = stopped;
        continue;
      }

      report(`Closing line ${line.line} (${index + 1} of ${progress.length})`);
      try {
        const found = await closingScreen.search(requestCriteria(request), report, {
          request,
          close: { scope: 'line', line: line.line, item: line.item },
        });
        before ??= found.lines;
        line.attempt = found.attempt;
        if (found.attempt?.status === 'answered' && found.attempt.refused) {
          stopped = `Not started: Oracle Fusion refused line ${line.line}.`;
        } else if (found.attempt?.status === 'unanswered') {
          stopped = `Not started: Oracle Fusion's answer for line ${line.line} could not be read.`;
        }
      } catch (error) {
        // Nothing was sent yet, so a request that cannot be searched fails the whole call.
        if (!before) throw error;
        line.outcome = 'failed';
        line.detail = messageOf(error);
        stopped = `Not started: line ${line.line} failed.`;
      }
    }
    if (!before) throw ToolError.internal(`No line of ${request} was attempted.`);

    const sent = progress.some(line => line.attempt !== null && sentYes(line.attempt));
    if (sent) report(`Reading ${request} back`);
    const readBack: ReadBack = sent ? await readRequestBack(request, report) : { lines: before };
    const after = 'lines' in readBack ? readBack.lines : null;

    const statuses = mapLineStatuses(before, after);
    const statusOf = (line: number) => statuses.find(status => status.line === line);
    const asked = new Set(numbers);
    return {
      movement_request: request,
      verified: sent && after !== null,
      lines: settle(progress, readBack).map(({ line, item, outcome, detail }) => ({
        line,
        item,
        outcome,
        detail,
        status_before: statusOf(line)?.status_before ?? null,
        status_after: statusOf(line)?.status_after ?? null,
      })),
      other_lines: statuses.filter(status => !asked.has(status.line)),
    };
  },
});
