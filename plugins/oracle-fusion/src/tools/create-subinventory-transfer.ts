import { defineTool, ToolError } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import { completedTransactionCriteria, completedTransactionsScreen } from '../inventory-transactions.js';
import type { StatusReporter } from '../operation-queue.js';
import {
  type LineEntry,
  matchPostedPairs,
  type PostedPair,
  type PostedTransaction,
  type TransferAttempt,
  type TransferLine,
  transferStock,
} from '../subinventory-transfer.js';
import { DESCRIPTION_OPERATORS, mapCompletedTransaction } from './schemas.js';

/** Lines one call may transfer; each takes about eight round trips before Submit. */
const MAX_LINES = 10;

/** Transaction type the transfer's transactions are filed under in Review Completed Transactions. */
const SUBINVENTORY_TRANSFER = 'Subinventory Transfer';

/**
 * Searches of Review Completed Transactions made while waiting for the transfer's
 * transactions. Fusion posts them some seconds after it answers Submit.
 */
const READ_BACK_ATTEMPTS = 3;
const READ_BACK_PAUSE_MS = 5_000;

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The transfer's transactions found in Review Completed Transactions, or why they could not be looked for. */
interface ReadBack {
  pairs: (PostedPair | null)[];
  problem: string | null;
}

/**
 * Looks for the transactions each line posted, among the subinventory transfers of the day
 * the transfer is dated, searching again while any line's pair is still missing.
 */
const readBack = async (attempt: TransferAttempt, lines: TransferLine[], report: StatusReporter): Promise<ReadBack> => {
  if (attempt.dateTime === null) {
    return {
      pairs: lines.map(() => null),
      problem: `the transfer's date (${attempt.date}) is in a format this plugin cannot read`,
    };
  }
  const day = attempt.dateTime.slice(0, 'YYYY-MM-DD'.length);
  const criteria = completedTransactionCriteria({
    organization: attempt.organization,
    itemDescriptionOperator: DESCRIPTION_OPERATORS.starts_with,
    dateFrom: day,
    dateTo: day,
    transactionType: SUBINVENTORY_TRANSFER,
  });

  let pairs: (PostedPair | null)[] = lines.map(() => null);
  for (let attemptNumber = 1; attemptNumber <= READ_BACK_ATTEMPTS; attemptNumber++) {
    if (attemptNumber > 1) await pause(READ_BACK_PAUSE_MS);
    report(`Reading the transfer back (${attemptNumber} of ${READ_BACK_ATTEMPTS})`);
    try {
      const found = await completedTransactionsScreen.search(criteria, report, {});
      const posted = found.rows.map(mapCompletedTransaction).map(
        (transaction): PostedTransaction => ({
          id: transaction.transaction_id,
          date: transaction.transaction_date,
          item: transaction.item,
          subinventory: transaction.subinventory,
          locator: transaction.locator,
          quantity: transaction.transaction_quantity,
        }),
      );
      pairs = matchPostedPairs(lines, posted, attempt.dateTime);
    } catch (error) {
      return { pairs, problem: `Review Completed Transactions could not be searched: ${messageOf(error)}` };
    }
    if (pairs.every(pair => pair !== null)) return { pairs, problem: null };
  }
  return { pairs, problem: null };
};

/** What one line's result says before Submit: why it was refused, or that it was not submitted. */
const unsubmitted = (entry: LineEntry, refusedLine: number | null) =>
  entry.status === 'refused'
    ? { outcome: 'refused' as const, detail: entry.reason }
    : {
        outcome: 'not_submitted' as const,
        detail: `Not submitted: line ${refusedLine ?? '?'} was refused, so nothing was submitted.`,
      };

export const createSubinventoryTransfer = defineTool({
  name: 'create_subinventory_transfer',
  displayName: 'Create Subinventory Transfer',
  description:
    'Move stock between subinventories and locators of one inventory organization, as Create Subinventory ' +
    'Transfer does in Inventory Management: one transaction for all the lines given. Each line is checked as ' +
    'Fusion takes it — the item, both subinventories and locators, and that the source locator has the ' +
    'quantity available, counting earlier lines from the same locator — and nothing is submitted unless ' +
    'every line passes. Items needing serial or lot numbers are refused. The organization must be the one ' +
    'Fusion has selected for the work area. Fusion answers Submit without a message, so the transfer is read ' +
    'back from Review Completed Transactions and each line returns its two transactions. Runs in a ' +
    'background session.',
  summary: 'Move stock between subinventories and locators',
  icon: 'move',
  group: 'Inventory',
  input: z.object({
    organization: z
      .string()
      .min(1)
      .describe('Inventory organization code (e.g., "GA0081"); must be the one Fusion has selected'),
    lines: z
      .array(
        z.object({
          item: z.string().min(1).describe('Exact item number'),
          from_subinventory: z.string().min(1).describe('Subinventory the stock leaves (e.g., "SALESFLOOR")'),
          from_locator: z.string().min(1).describe('Locator the stock leaves (e.g., "P03.02")'),
          to_subinventory: z.string().min(1).describe('Subinventory the stock goes to'),
          to_locator: z.string().min(1).describe('Locator the stock goes to'),
          quantity: z.number().positive().describe('Quantity to move, in the item’s primary unit of measure'),
        }),
      )
      .min(1)
      .max(MAX_LINES)
      .describe(`Lines to transfer, at most ${MAX_LINES}; all are submitted together or none is`),
  }),
  output: z.object({
    organization: z.string().describe('Organization the transfer was entered in'),
    transaction_date: z
      .string()
      .nullable()
      .describe('Date and time the transfer carries, as Fusion shows it: when its form opened'),
    submitted: z.boolean().describe('Whether the transfer was submitted; false when a line was refused'),
    verified: z.boolean().describe('Whether every line’s two transactions were found in Review Completed Transactions'),
    message: z
      .string()
      .nullable()
      .describe('What Fusion answered Submit with, or why the transfer could not be read back; null otherwise'),
    lines: z
      .array(
        z.object({
          line: z.number().int().describe('Line number, in the order given'),
          item: z.string(),
          from_subinventory: z.string(),
          from_locator: z.string(),
          to_subinventory: z.string(),
          to_locator: z.string(),
          quantity: z.number(),
          uom: z.string().nullable().describe('Unit of measure Fusion entered the quantity in; null when not reached'),
          available_before: z
            .number()
            .nullable()
            .describe('Quantity available at the source locator before the transfer; null when not reached'),
          on_hand_before: z
            .number()
            .nullable()
            .describe('Quantity on hand at the source locator before the transfer; null when not reached'),
          outcome: z
            .enum(['transferred', 'refused', 'not_submitted', 'failed', 'unverified'])
            .describe(
              'transferred: both transactions were found. refused: the line failed a check, so nothing was ' +
                'submitted. not_submitted: another line was refused. failed: Fusion refused the Submit. ' +
                'unverified: submitted, but its transactions were not found yet',
            ),
          detail: z.string().describe('Why a line was refused, failed or is unverified; empty when transferred'),
          from_transaction: z.string().nullable().describe('Transaction that took the stock out of the source'),
          to_transaction: z.string().nullable().describe('Transaction that put the stock into the destination'),
        }),
      )
      .describe('One entry per line given, in the order given'),
  }),
  handle: async (params, context) => {
    const report: StatusReporter = message => context?.reportProgress({ message });
    const lines: TransferLine[] = params.lines.map(line => ({
      item: line.item.trim(),
      fromSubinventory: line.from_subinventory.trim(),
      fromLocator: line.from_locator.trim(),
      toSubinventory: line.to_subinventory.trim(),
      toLocator: line.to_locator.trim(),
      quantity: line.quantity,
    }));
    const unmoved = lines.findIndex(
      line =>
        line.fromSubinventory.toUpperCase() === line.toSubinventory.toUpperCase() &&
        line.fromLocator.toUpperCase() === line.toLocator.toUpperCase(),
    );
    if (unmoved >= 0) {
      throw ToolError.validation(`Line ${unmoved + 1} moves stock to the locator it is already in.`);
    }

    const attempt = await transferStock(params.organization.trim(), lines, report);
    const refusedLine = attempt.lines.findIndex(entry => entry.status === 'refused');
    const { pairs, problem } = attempt.answer
      ? await readBack(attempt, lines, report)
      : { pairs: lines.map(() => null), problem: null };

    const results = lines.map((line, index) => {
      const entry = attempt.lines[index] ?? { status: 'not_entered' as const };
      const pair = pairs[index] ?? null;
      const outcome = (() => {
        if (!attempt.answer) return unsubmitted(entry, refusedLine >= 0 ? refusedLine + 1 : null);
        if (pair) return { outcome: 'transferred' as const, detail: '' };
        if (!attempt.answer.accepted) return { outcome: 'failed' as const, detail: attempt.answer.text };
        return {
          outcome: 'unverified' as const,
          detail:
            `Submitted, but its transactions were not found in Review Completed Transactions${problem ? ` (${problem})` : ''}. ` +
            'Check search_completed_transactions and search_pending_transactions before entering it again.',
        };
      })();
      return {
        line: index + 1,
        item: line.item,
        from_subinventory: line.fromSubinventory,
        from_locator: line.fromLocator,
        to_subinventory: line.toSubinventory,
        to_locator: line.toLocator,
        quantity: line.quantity,
        uom: entry.status === 'entered' ? entry.uom : null,
        available_before: entry.status === 'entered' ? entry.availability.available : null,
        on_hand_before: entry.status === 'entered' ? entry.availability.onHand : null,
        ...outcome,
        from_transaction: pair?.from.id ?? null,
        to_transaction: pair?.to.id ?? null,
      };
    });

    return {
      organization: attempt.organization,
      transaction_date: attempt.answer ? attempt.date : null,
      submitted: attempt.answer !== null,
      verified: results.every(result => result.outcome === 'transferred'),
      message: attempt.answer && !attempt.answer.accepted ? attempt.answer.text : problem,
      lines: results,
    };
  },
});
