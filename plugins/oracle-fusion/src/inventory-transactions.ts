import { INVENTORY_TASKS, INVENTORY_WORK_AREA_SETTING_LABEL, inventoryWorkArea } from './inventory.js';
import { exportedRowsWithDetails } from './results.js';
import type { Criterion } from './search-page.js';
import { createSearchScreen } from './search-screen.js';

/**
 * Review Completed Transactions, in the Inventory tasks of Inventory Management: every
 * receipt, issue, transfer and adjustment that has posted to on-hand. One background window
 * serves every tool that searches it.
 */
export const completedTransactionsScreen = createSearchScreen({
  workArea: inventoryWorkArea,
  workAreaSetting: INVENTORY_WORK_AREA_SETTING_LABEL,
  category: INVENTORY_TASKS,
  task: 'Review Completed Transactions',
  results: exportedRowsWithDetails,
});

/** A completed transaction, as matching a transaction a tool entered to what it posted needs it. */
export interface PostedTransaction {
  id: string;
  /** `YYYY-MM-DD HH:mm:ss`. */
  date: string;
  item: string;
  subinventory: string;
  locator: string;
  /** In the transaction's unit of measure; negative where stock left. */
  quantity: number;
  /** The transaction's source as its source type names it, such as an account alias. */
  sourceReference: string;
}

/** What a Review Completed Transactions search asks for; each criterion left out matches anything. */
export interface CompletedTransactionSearch {
  organization: string;
  item?: string;
  itemDescription?: string;
  /** Operator the description is compared with, as the page's operator list submits it. */
  itemDescriptionOperator: string;
  /** First and last transaction dates, `YYYY-MM-DD`. */
  dateFrom?: string;
  dateTo?: string;
  subinventory?: string;
  /** Names exactly as Fusion lists them. */
  sourceType?: string;
  transactionType?: string;
  transactionAction?: string;
}

/**
 * Criteria of one search. Every field is sent, so a value left over from an earlier search in
 * the same window is cleared. Organization and the description operator are committed first.
 * The page fills Item Description in with the description of the item searched, so with an
 * item what the panel shows there afterwards says nothing about the value sent.
 */
export const completedTransactionCriteria = (search: CompletedTransactionSearch): Criterion[] => [
  { label: 'Organization', text: search.organization, leading: true },
  { label: 'Item', text: search.item ?? '' },
  { label: 'Item Description Operator', text: search.itemDescriptionOperator, leading: true },
  { label: 'Item Description', text: search.itemDescription ?? '', filledByPage: Boolean(search.item) },
  { label: 'From Transaction Date', date: search.dateFrom ?? null },
  { label: 'To Transaction Date', date: search.dateTo ?? null },
  { label: 'Subinventory', text: search.subinventory ?? '' },
  { label: 'Source Type', text: search.sourceType ?? '' },
  { label: 'Transaction Type', text: search.transactionType ?? '' },
  { label: 'Transaction Action', text: search.transactionAction ?? '' },
];
