import type { FormDate } from '../inventory-form.js';
import {
  completedTransactionCriteria,
  completedTransactionsScreen,
  type PostedTransaction,
} from '../inventory-transactions.js';
import type { StatusReporter } from '../operation-queue.js';
import { DESCRIPTION_OPERATORS, mapCompletedTransaction } from './schemas.js';

/**
 * Searches of Review Completed Transactions made while waiting for a submitted transaction's
 * postings. Fusion posts them some seconds after it answers Submit.
 */
const READ_BACK_ATTEMPTS = 3;
const READ_BACK_PAUSE_MS = 5_000;

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What each line of a submitted transaction posted, or why its postings could not be looked for. */
export interface ReadBack<M> {
  /** One entry per line, null where nothing matching was found. */
  matches: (M | null)[];
  problem: string | null;
}

/**
 * Looks for what each line of a submitted form posted, among the completed transactions of
 * its type on the day the form is dated, searching again while any line is still missing.
 * `match` pairs the lines with the transactions found, given the minute the form opened.
 */
export const readBackPostings = async <M>(
  submitted: FormDate,
  transactionType: string,
  lineCount: number,
  match: (posted: PostedTransaction[], since: string) => (M | null)[],
  report: StatusReporter,
): Promise<ReadBack<M>> => {
  let matches: (M | null)[] = Array.from({ length: lineCount }, () => null);
  if (submitted.dateTime === null) {
    return { matches, problem: `the form's date (${submitted.date}) is in a format this plugin cannot read` };
  }
  const since = submitted.dateTime;
  const day = since.slice(0, 'YYYY-MM-DD'.length);
  const criteria = completedTransactionCriteria({
    organization: submitted.organization,
    itemDescriptionOperator: DESCRIPTION_OPERATORS.starts_with,
    dateFrom: day,
    dateTo: day,
    transactionType,
  });

  for (let attempt = 1; attempt <= READ_BACK_ATTEMPTS; attempt++) {
    if (attempt > 1) await pause(READ_BACK_PAUSE_MS);
    report(`Reading the posted transactions back (${attempt} of ${READ_BACK_ATTEMPTS})`);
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
          sourceReference: transaction.source_reference,
        }),
      );
      matches = match(posted, since);
    } catch (error) {
      return { matches, problem: `Review Completed Transactions could not be searched: ${messageOf(error)}` };
    }
    if (matches.every(found => found !== null)) return { matches, problem: null };
  }
  return { matches, problem: null };
};
