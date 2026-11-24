import { ToolError } from '@opentabs-dev/plugin-sdk';
import { type AdfMessage, elementText, escapeRegExp, type RichResponse, viewportDeltas } from './adf-protocol.js';
import type { AdfWindow } from './adf-window.js';
import { findTableId, parseFlatTable, parseRowKeys, recordsOf } from './flat-table.js';
import { INVENTORY_TASKS, INVENTORY_WORK_AREA_SETTING_LABEL, inventoryWorkArea } from './inventory.js';
import {
  dialogButtonEvent,
  findDialog,
  findDialogButton,
  findMenuItem,
  menuItemEvent,
  selectRowEvent,
} from './row-actions.js';
import type { Criterion } from './search-page.js';
import { createSearchScreen, type ResultsReader } from './search-screen.js';

/**
 * The Manage Movement Requests page of the Inventory tasks. Its results table lists one row
 * per movement request line, and its Actions menu closes the request of the selected line,
 * or that line alone. Each Close asks a Yes/No question before it acts.
 */

export const MANAGE_MOVEMENT_REQUESTS = 'Manage Movement Requests';

/** The page's results table: the one in its table toolbar. */
export const MOVEMENT_REQUEST_LINES_TABLE = /:_ATp:[^:]+$/;

/** Column heading of each field on the Manage Movement Requests page. */
export const MOVEMENT_REQUEST_COLUMNS = {
  movement_request: 'Movement Request',
  line_number: 'Line Number',
  movement_request_type: 'Movement Request Type',
  transaction_type: 'Transaction Type',
  item: 'Item',
  item_description: 'Item Description',
  requested_quantity: 'Requested Quantity',
  delivered_quantity: 'Delivered Quantity',
  uom: 'UOM Name',
  line_status: 'Line Status',
  required_date: 'Required Date',
  source_subinventory: 'Source Subinventory',
  source_locator: 'Source Locator',
  destination_subinventory: 'Destination Subinventory',
  destination_locator: 'Destination Locator',
  reason: 'Reason',
  requester: 'Requester',
  store_invoice: 'Store # - Invoice #',
  created_by: 'Created By',
} as const;

/** Status of a closed line. */
export const CLOSED = 'Closed';

/** Statuses of a line nothing further can be done with: Fusion offers no Close for it. */
const FINISHED_STATUSES = new Set([CLOSED, 'Canceled', 'Canceled by source']);

export const isFinished = (status: string): boolean => FINISHED_STATUSES.has(status);

/** Criteria that find every line of one movement request. */
export const requestCriteria = (request: string): Criterion[] => [
  { label: 'From Movement Request', text: request },
  { label: 'To Movement Request', text: request },
];

/** One line of a movement request as the results table shows it, with the key of its row. */
export interface RequestLine {
  rowKey: string;
  request: string;
  line: number;
  item: string;
  status: string;
}

/** Reads every line the results table rendered, refusing a table that rendered only some of its rows. */
export const parseRequestLines = (response: RichResponse, tableId: string): RequestLine[] => {
  const table = parseFlatTable(response, tableId);
  if (table.rowCount !== null && table.rows.length !== table.rowCount) {
    throw ToolError.internal(
      `Oracle Fusion holds ${table.rowCount} movement request lines but rendered ${table.rows.length} of them.`,
    );
  }
  const keys = parseRowKeys(response, tableId);
  const column = MOVEMENT_REQUEST_COLUMNS;
  return recordsOf(table).map((record, index) => ({
    rowKey: keys[index] ?? '',
    request: record[column.movement_request] ?? '',
    line: Number(record[column.line_number]),
    item: record[column.item] ?? '',
    status: record[column.line_status] ?? '',
  }));
};

/** What to close: the whole request, through any of its open lines, or one line named by number and item. */
export type CloseTarget = { scope: 'request' } | { scope: 'line'; line: number; item: string };

/** Each Close command: the Actions menu item, and the popup holding the question it asks. */
const CLOSE_COMMANDS = {
  request: { menuItem: 'Close Movement Request', popup: 'closePp' },
  line: { menuItem: 'Close Movement Request Line', popup: 'closeLinePp' },
} as const;

/**
 * What came of one Close. `skipped`: the line failed a check, nothing was sent. `unavailable`:
 * Fusion asked no question, as for a line it offers no Close for; nothing was sent. `answered`:
 * Yes was sent, with Fusion's messages and whether one refused it. `unanswered`: Yes was sent
 * but no answer could be read, so only reading the request back tells what happened.
 */
export type CloseAttempt =
  | { status: 'skipped'; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'answered'; messages: string; refused: boolean }
  | { status: 'unanswered'; problem: string };

/** An attempt that sent Yes. */
type SentAttempt = Extract<CloseAttempt, { status: 'answered' | 'unanswered' }>;

/** Whether an attempt sent Yes. */
export const sentYes = (attempt: CloseAttempt): attempt is SentAttempt =>
  attempt.status === 'answered' || attempt.status === 'unanswered';

const messageText = (messages: AdfMessage[]): string => messages.map(message => message.text).join(' ');

/** Picks the row to run the Close on, or says why there is none. */
const rowToClose = (lines: RequestLine[], request: string, target: CloseTarget): RequestLine | string => {
  if (target.scope === 'request') {
    const open = lines.find(line => !isFinished(line.status));
    return open ?? `Every line of ${request} is already ${[...new Set(lines.map(line => line.status))].join(' or ')}.`;
  }
  const found = lines.find(line => line.line === target.line);
  if (!found) return `Movement request ${request} has no line ${target.line}.`;
  if (found.item !== target.item) return `Line ${target.line} is item ${found.item}, not ${target.item}.`;
  if (isFinished(found.status)) return `Line ${target.line} is already ${found.status}.`;
  return found;
};

/**
 * Whether a Close question is about the request: Fusion asks "If you close movement request
 * <number>, you can do nothing further with it…", for a line as for the whole request.
 */
const asksAbout = (question: string, request: string): boolean =>
  new RegExp(`\\bmovement request ${escapeRegExp(request)}(?![\\w-])`, 'i').test(question);

/**
 * Runs one Close on the request's lines as the search found them: selects the row, clicks
 * the command, checks the question names the request, and answers Yes. Nothing after Yes
 * throws: an error there would make the screen rerun the search, and the Close with it.
 */
export const attemptClose = async (
  adfWindow: AdfWindow,
  page: { taskPage: RichResponse; tableId: string; fields: Record<string, string> },
  lines: RequestLine[],
  request: string,
  target: CloseTarget,
): Promise<CloseAttempt> => {
  const row = rowToClose(lines, request, target);
  if (typeof row === 'string') return { status: 'skipped', reason: row };

  const command = CLOSE_COMMANDS[target.scope];
  const menuItem = findMenuItem(page.taskPage, command.menuItem);
  if (!menuItem) throw ToolError.internal(`The Manage Movement Requests page has no ${command.menuItem} command.`);

  await adfWindow.submit(selectRowEvent(page.tableId, row.rowKey, page.fields));
  const asked = await adfWindow.submit(menuItemEvent(menuItem, page.fields));
  const dialog = findDialog(asked);
  if (!dialog) {
    return {
      status: 'unavailable',
      reason:
        messageText(asked.messages) ||
        `Oracle Fusion offers no ${command.menuItem} for line ${row.line}, which is ${row.status}.`,
    };
  }

  const dialogElement = asked.document.getElementById(dialog.dialogId);
  const question = dialogElement ? elementText(dialogElement) : '';
  if (!dialog.popupId.endsWith(`:${command.popup}`) || !asksAbout(question, request)) {
    throw ToolError.internal(`Oracle Fusion answered ${command.menuItem} with an unexpected dialog: "${question}".`);
  }
  const yes = findDialogButton(asked, dialog, 'Yes');
  if (!yes) throw ToolError.internal(`The ${command.menuItem} question has no Yes button.`);

  try {
    const answered = await adfWindow.submit(dialogButtonEvent(dialog, yes, page.fields));
    const refused = answered.messages.some(
      message => message.severity !== 'info' && message.severity !== 'confirmation',
    );
    return { status: 'answered', messages: messageText(answered.messages), refused };
  } catch (error) {
    return { status: 'unanswered', problem: error instanceof Error ? error.message : String(error) };
  }
};

/** What one search for a request did: the lines it found, and the Close it ran on them, if any. */
interface RequestSearch {
  lines: RequestLine[];
  attempt: CloseAttempt | null;
}

/** What one search for a request is for: reading its lines, or also running one Close on them. */
interface RequestSearchOptions {
  request: string;
  close: CloseTarget | null;
}

/**
 * Reads the lines of the one request the search was for and, when asked, runs a Close on
 * them. The search runs afresh for each Close, so each acts on the request as Fusion shows it
 * then, through row keys the same response handed out.
 */
const requestLines: ResultsReader<RequestSearch, RequestSearchOptions> = {
  searchDeltas: taskPage => {
    const tableId = findTableId(taskPage, MOVEMENT_REQUEST_LINES_TABLE);
    return tableId ? viewportDeltas(tableId) : undefined;
  },

  read: async ({ adfWindow, taskPage, response, panel }, { request, close }) => {
    const tableId = findTableId(taskPage, MOVEMENT_REQUEST_LINES_TABLE);
    if (!tableId) throw ToolError.internal('The Manage Movement Requests page has no results table.');
    const lines = parseRequestLines(response, tableId);
    if (lines.length === 0) {
      throw ToolError.validation(
        `Oracle Fusion has no movement request ${request} in the inventory organization selected for the ` +
          'Inventory Management work area.',
      );
    }
    const stray = lines.find(line => line.request !== request);
    if (stray) {
      throw ToolError.internal(`The search for ${request} returned a line of movement request ${stray.request}.`);
    }
    if (!close) return { lines, attempt: null };
    const page = { taskPage, tableId, fields: panel.values };
    return { lines, attempt: await attemptClose(adfWindow, page, lines, request, close) };
  },
};

/** The Manage Movement Requests page, kept in a window of its own for closing requests and lines. */
export const closingScreen = createSearchScreen({
  workArea: inventoryWorkArea,
  workAreaSetting: INVENTORY_WORK_AREA_SETTING_LABEL,
  category: INVENTORY_TASKS,
  task: MANAGE_MOVEMENT_REQUESTS,
  results: requestLines,
});

/** The request's lines read again after a Close, or why they could not be read. */
export type ReadBack = { lines: RequestLine[] } | { problem: string };

/** Searches the request again for its lines. Never throws: a Close was sent before it. */
export const readRequestBack = async (request: string, report: (status: string) => void): Promise<ReadBack> => {
  try {
    return { lines: (await closingScreen.search(requestCriteria(request), report, { request, close: null })).lines };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * Settles a Close that sent Yes: closed when the lines it was for read Closed afterwards.
 * `stillOpen` describes each of those lines that does not; without a read-back, Fusion's
 * answer decides. `subject` names what was closed, such as "line 2".
 */
export const settleClose = (
  attempt: SentAttempt,
  readBack: { stillOpen: string[] } | { problem: string },
  subject: string,
): { closed: boolean; detail: string } => {
  const answer =
    attempt.status === 'answered'
      ? attempt.messages || `Oracle Fusion accepted the close of ${subject}.`
      : `Oracle Fusion's answer to Yes could not be read (${attempt.problem}).`;
  if ('problem' in readBack) {
    if (attempt.status === 'answered') {
      return {
        closed: !attempt.refused,
        detail: `${answer} The request could not be read back afterwards (${readBack.problem}).`,
      };
    }
    return {
      closed: false,
      detail: `${answer} Nor could the request be read back afterwards (${readBack.problem}); check ${subject} in Fusion.`,
    };
  }
  if (readBack.stillOpen.length === 0) return { closed: true, detail: answer };
  if (attempt.status === 'answered' && attempt.refused) return { closed: false, detail: answer };
  return { closed: false, detail: `${answer} Yet ${readBack.stillOpen.join(', ')} afterwards.` };
};
