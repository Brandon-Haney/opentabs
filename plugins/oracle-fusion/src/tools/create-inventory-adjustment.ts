import { defineTool, ToolError } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import { type AdjustmentLine, adjustInventory, matchPostedAdjustments } from '../inventory-adjustment.js';
import type { PostedTransaction } from '../inventory-transactions.js';
import type { StatusReporter } from '../operation-queue.js';
import { readBackPostings } from './posted-transactions.js';
import { unsubmittedLine } from './schemas.js';

/** Lines one call may adjust; each takes about five round trips before Submit. */
const MAX_LINES = 10;

/** Most characters Fusion keeps of a free-text source. */
const MAX_SOURCE_LENGTH = 80;

const placeKey = (line: AdjustmentLine): string =>
  JSON.stringify([line.item, line.subinventory, line.locator].map(part => part.toUpperCase()));

export const createInventoryAdjustment = defineTool({
  name: 'create_inventory_adjustment',
  displayName: 'Create Inventory Adjustment',
  description:
    'Put stock into locators of one inventory organization or take it out, as Inventory Adjustment does in ' +
    'Inventory Management: one transaction of the type given for all the lines given. Call ' +
    'get_inventory_adjustment_options first: each organization defines its own transaction types and account ' +
    'aliases, and the type decides what else the adjustment takes (an account alias as its source, or a ' +
    'free-text source and a general ledger account) and which way the stock moves. Quantities are always ' +
    'positive. Each line is checked as Fusion takes it, and a line taking out more than is available is ' +
    'refused, so nothing is submitted unless every line passes. Items needing serial or lot numbers are ' +
    'refused. The organization must be the one Fusion has selected for the work area. Fusion answers Submit ' +
    'without a message, so the adjustment is read back from Review Completed Transactions and each line ' +
    'returns the transaction it posted. Runs in a background session.',
  summary: 'Add stock to or remove it from locators',
  icon: 'scale',
  group: 'Inventory',
  input: z.object({
    organization: z
      .string()
      .min(1)
      .describe('Inventory organization code (e.g., "GA0081"); must be the one Fusion has selected'),
    transaction_type: z
      .string()
      .min(1)
      .describe(
        'Transaction type, exactly as get_inventory_adjustment_options lists it (e.g., "Positive On Hand Adjustment")',
      ),
    source: z
      .string()
      .min(1)
      .max(MAX_SOURCE_LENGTH)
      .optional()
      .describe(
        'The source, as the type takes it: one of the account aliases get_inventory_adjustment_options lists ' +
          '(required for a type whose source is account_alias), or a free-text note for a type whose source is ' +
          'text. Leave it out for a type whose source is none.',
      ),
    account: z
      .string()
      .min(1)
      .optional()
      .describe(
        'General ledger account, for a type that takes one: every segment, in the order ' +
          'get_inventory_adjustment_options lists them, joined as Fusion shows accounts ' +
          '(e.g., "10100-140000-101978-0000-00000-00000-000-000000-00000-000000-00000")',
      ),
    lines: z
      .array(
        z.object({
          item: z.string().min(1).describe('Exact item number'),
          subinventory: z
            .string()
            .min(1)
            .describe('Subinventory the stock goes into or comes out of (e.g., "SALESFLOOR")'),
          locator: z
            .string()
            .min(1)
            .optional()
            .describe(
              'Locator within the subinventory (e.g., "P03.02"); leave it out only for a subinventory that keeps no locators',
            ),
          quantity: z
            .number()
            .positive()
            .describe(
              'Quantity to adjust, in the item’s primary unit of measure; the transaction type gives the direction',
            ),
        }),
      )
      .min(1)
      .max(MAX_LINES)
      .describe(
        `Lines to adjust, at most ${MAX_LINES}, each item and locator once; all are submitted together or none is`,
      ),
  }),
  output: z.object({
    organization: z.string().describe('Organization the adjustment was entered in'),
    transaction_type: z.string().describe('Transaction type the adjustment was entered with'),
    source: z.string().nullable().describe('Source the adjustment was entered with; null when none'),
    transaction_date: z
      .string()
      .nullable()
      .describe('Date and time the adjustment carries, as Fusion shows it: when its form opened'),
    submitted: z.boolean().describe('Whether the adjustment was submitted; false when a line was refused'),
    verified: z.boolean().describe('Whether every line’s transaction was found in Review Completed Transactions'),
    message: z
      .string()
      .nullable()
      .describe('What Fusion answered Submit with, or why the adjustment could not be read back; null otherwise'),
    lines: z
      .array(
        z.object({
          line: z.number().int().describe('Line number, in the order given'),
          item: z.string(),
          subinventory: z.string(),
          locator: z.string().describe('Empty for a subinventory that keeps no locators'),
          quantity: z.number(),
          uom: z.string().nullable().describe('Unit of measure Fusion entered the quantity in; null when not reached'),
          available_before: z
            .number()
            .nullable()
            .describe('Quantity available where the line adjusts, before the adjustment; null when not shown'),
          on_hand_before: z
            .number()
            .nullable()
            .describe('Quantity on hand where the line adjusts, before the adjustment; null when not shown'),
          outcome: z
            .enum(['adjusted', 'refused', 'not_submitted', 'failed', 'unverified'])
            .describe(
              'adjusted: its transaction was found. refused: the line failed a check, so nothing was submitted. ' +
                'not_submitted: another line was refused. failed: Fusion refused the Submit. unverified: ' +
                'submitted, but its transaction was not found yet',
            ),
          detail: z.string().describe('Why a line was refused, failed or is unverified; empty when adjusted'),
          transaction: z.string().nullable().describe('Transaction the line posted'),
          posted_quantity: z
            .number()
            .nullable()
            .describe('Quantity the transaction posted: positive into stock, negative out of it'),
        }),
      )
      .describe('One entry per line given, in the order given'),
  }),
  handle: async (params, context) => {
    const report: StatusReporter = message => context?.reportProgress({ message });
    const lines: AdjustmentLine[] = params.lines.map(line => ({
      item: line.item.trim(),
      subinventory: line.subinventory.trim(),
      locator: line.locator?.trim() ?? '',
      quantity: line.quantity,
    }));
    const keys = lines.map(placeKey);
    const repeated = keys.findIndex((key, index) => keys.indexOf(key) !== index);
    if (repeated >= 0) {
      throw ToolError.validation(
        `Lines ${keys.indexOf(keys[repeated] ?? '') + 1} and ${repeated + 1} adjust the same item at the same ` +
          'locator; give it as one line.',
      );
    }
    const header = {
      type: params.transaction_type.trim(),
      source: params.source?.trim() || null,
      account: params.account?.trim() || null,
    };

    const attempt = await adjustInventory(params.organization.trim(), header, lines, report);
    const alias = attempt.typeFields.source === 'account_alias' ? header.source : null;
    const refusedLine = attempt.lines.findIndex(entry => entry.status === 'refused');
    const { matches, problem } = attempt.answer
      ? await readBackPostings<PostedTransaction>(
          attempt,
          header.type,
          lines.length,
          (posted, since) => matchPostedAdjustments(lines, posted, since, alias),
          report,
        )
      : { matches: lines.map(() => null), problem: null };

    const results = lines.map((line, index) => {
      const entry = attempt.lines[index] ?? { status: 'not_entered' as const };
      const posted = matches[index] ?? null;
      const outcome = (() => {
        if (!attempt.answer) return unsubmittedLine(entry, refusedLine >= 0 ? refusedLine + 1 : null);
        if (posted) return { outcome: 'adjusted' as const, detail: '' };
        if (!attempt.answer.accepted) return { outcome: 'failed' as const, detail: attempt.answer.text };
        return {
          outcome: 'unverified' as const,
          detail:
            `Submitted, but its transaction was not found in Review Completed Transactions${problem ? ` (${problem})` : ''}. ` +
            'Check search_completed_transactions and search_pending_transactions before entering it again.',
        };
      })();
      return {
        line: index + 1,
        item: line.item,
        subinventory: line.subinventory,
        locator: line.locator,
        quantity: line.quantity,
        uom: entry.status === 'entered' ? entry.uom : null,
        available_before: entry.status === 'entered' ? (entry.availability?.available ?? null) : null,
        on_hand_before: entry.status === 'entered' ? (entry.availability?.onHand ?? null) : null,
        ...outcome,
        transaction: posted?.id ?? null,
        posted_quantity: posted?.quantity ?? null,
      };
    });

    return {
      organization: attempt.organization,
      transaction_type: header.type,
      source: header.source,
      transaction_date: attempt.answer ? attempt.date : null,
      submitted: attempt.answer !== null,
      verified: results.every(result => result.outcome === 'adjusted'),
      message: attempt.answer && !attempt.answer.accepted ? attempt.answer.text : problem,
      lines: results,
    };
  },
});
