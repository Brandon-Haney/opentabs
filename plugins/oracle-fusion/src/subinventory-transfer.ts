import { ToolError } from '@opentabs-dev/plugin-sdk';
import { type AdfMessage, elementText, findRegionAround, type RichResponse, richEvent } from './adf-protocol.js';
import { type AdfWindow, openWindow, type RichEvent, WindowClosedError } from './adf-window.js';
import { clickEvent, leaveTab } from './detail-page.js';
import { parseRowKeys, parseTableState } from './flat-table.js';
import { INVENTORY_TASKS, INVENTORY_WORK_AREA_SETTING_LABEL, inventoryWorkArea } from './inventory.js';
import { createOperationQueue, type StatusReporter } from './operation-queue.js';
import { controlValues } from './row-actions.js';
import { parseDisplayDateTime } from './search-page.js';
import { isUnknownValue, refusedBy } from './search-screen.js';
import { findHomeTile, findTaskLink, openTaskLink, type TaskLink } from './work-area.js';

/**
 * Create Subinventory Transfer, in the Inventory tasks of Inventory Management: moves stock
 * between subinventories and locators of the organization the user's session has selected,
 * as one transaction for all the lines entered.
 *
 * The page takes a line only once its Type is chosen, and each field of a line opens once
 * the one before it is accepted: item, source subinventory and locator, destination
 * subinventory and locator, quantity. Add takes another line only once the last is complete.
 * Submit posts the whole page and Fusion answers with an empty form and no message, so a
 * transfer is confirmed by finding the transactions it posted.
 */

const TRANSFER_TASK = 'Create Subinventory Transfer';
const TRANSFER_TYPE = 'Subinventory Transfer';

/** The page's components, by the end of their ids, with the name each is reported by when missing. */
const PAGE_COMPONENTS = {
  typeField: { suffix: ':ap1:subInvTypeId', name: 'Type field' },
  tableId: { suffix: ':ap1:AT1:_ATp:table1', name: 'lines table' },
  addButton: { suffix: ':ap1:AT1:_ATp:create', name: 'Add button' },
  submitButton: { suffix: ':ap1:cb1', name: 'Submit button' },
  pageToolbar: { suffix: ':ap1:SPtb1', name: 'button bar' },
  cancelButton: { suffix: ':ap1:SPc', name: 'Cancel button' },
  dateField: { suffix: ':ap1:subinvTxnDate', name: 'Date field' },
} as const;

type PageComponent = keyof typeof PAGE_COMPONENTS;

/** The Create Subinventory Transfer page as it opened. */
export interface TransferForm extends Record<PageComponent, string> {
  /** Region of the page's controls; every control it submits is named under it. */
  region: string;
  /** Inventory organization the session has selected, which the transfer is made in. */
  organization: string;
  /** Date and time the transfer carries, as the page shows it: when the form opened. */
  date: string;
  /** Display pattern of that date. */
  datePattern: string;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const componentIds = (response: RichResponse): string[] =>
  [...response.scripts.matchAll(/new AdfRich\w+\('([^']+)'/g)].map(match => match[1] ?? '');

/** Organization the page's header shows beside "Inventory Organization". */
const shownOrganization = (page: RichResponse): string | null => {
  const label = [...page.document.querySelectorAll('label')].find(
    candidate => elementText(candidate) === 'Inventory Organization',
  );
  const value = label?.closest('table')?.querySelector('a');
  return value ? elementText(value) : null;
};

/** Reads the page the task opens. A page missing a part the transfer is entered with is an error. */
export const readTransferForm = (page: RichResponse): TransferForm => {
  const ids = componentIds(page);
  const found = Object.fromEntries(
    Object.entries(PAGE_COMPONENTS).map(([key, { suffix }]) => [key, ids.find(id => id.endsWith(suffix)) ?? '']),
  ) as Record<PageComponent, string>;
  const missing = (Object.keys(PAGE_COMPONENTS) as PageComponent[]).filter(key => found[key] === '');
  if (missing.length > 0) {
    throw ToolError.internal(
      `The Oracle Fusion ${TRANSFER_TASK} page has no ${missing.map(key => PAGE_COMPONENTS[key].name).join(', ')}.`,
    );
  }

  const region = findRegionAround(page, found.typeField);
  const organization = shownOrganization(page);
  const dateText = page.document.getElementById(`${found.dateField}::content`);
  const datePattern = page.scripts.match(
    new RegExp(`new AdfRichInputDate\\('${escapeRegExp(found.dateField)}',\\{[^}]*?TrDateTimeConverter\\('([^']+)'`),
  )?.[1];
  if (!(region && organization && dateText && datePattern)) {
    throw ToolError.internal(`The Oracle Fusion ${TRANSFER_TASK} page shows no organization or date.`);
  }
  return { ...found, region, organization, date: elementText(dateText), datePattern };
};

/** Controls of the page a response rendered, with the values a browser submits for them. */
const formFields = (response: RichResponse, form: TransferForm): Record<string, string> =>
  Object.fromEntries(
    Object.entries(controlValues(response.document.documentElement)).filter(([name]) =>
      name.startsWith(`${form.region}:`),
    ),
  );

/** Fields of a line, by their ids within the line's row of the lines table. */
const LINE_FIELDS = {
  item: 'ip1:lovTxtId',
  fromSubinventory: 'subinventoryCodeId',
  fromLocator: 'kf1CS',
  toSubinventory: 'transferSubinventoryId',
  toLocator: 'kf2CS',
  uom: 'transactionUnitOfMeasureId',
  quantity: 'txnQty',
} as const;

type LineField = keyof typeof LINE_FIELDS;

/** Prefix of the item field's own search, whose controls sit in the line's row too. */
const ITEM_SEARCH = 'ip1:';

/** Client id of one field of a line, the line named by its row's key. */
export const lineFieldId = (form: TransferForm, row: string, field: LineField): string =>
  `${form.tableId}:${row}:${LINE_FIELDS[field]}`;

const autoSubmitChange = (field: string, fields: Record<string, string>): RichEvent => ({
  source: field,
  payload: richEvent('valueChange', { autoSubmit: true, suppressMessageShow: 'true' }),
  fields,
});

/** Event that chooses the Subinventory Transfer type, after which the lines table takes lines. */
export const chooseTypeEvent = (form: TransferForm, fields: Record<string, string>): RichEvent =>
  autoSubmitChange(form.typeField, { ...fields, [form.typeField]: TRANSFER_TYPE });

/** Event that adds a line, processed under the lines table's toolbar. */
export const addLineEvent = (form: TransferForm, fields: Record<string, string>): RichEvent => ({
  ...clickEvent(form.addButton, fields),
  process: form.addButton.slice(0, form.addButton.lastIndexOf(':')),
});

/**
 * Event that enters an item. The item field is a search field of its own: leaving it fires a
 * custom event carrying the text typed, and the server looks the item up.
 */
export const enterItemEvent = (field: string, item: string, fields: Record<string, string>): RichEvent => ({
  source: field,
  payload: richEvent('lovInternalTab', { _custom: true, filterString: item, immediate: true }),
  fields,
});

/** Event that enters a value in one of a line's other fields, which submit themselves when changed. */
export const lineChangeEvent = autoSubmitChange;

/**
 * Event that re-renders the page's button bar by selecting a line, so the bar shows whether
 * Submit is enabled now that the lines are entered.
 */
export const showButtonsEvent = (form: TransferForm, row: string, fields: Record<string, string>): RichEvent => ({
  source: form.tableId,
  payload: richEvent('selection'),
  fields,
  render: form.pageToolbar,
  deltas: `{${form.tableId}={selectedRowKeys=${row}}}`,
});

/** Event that submits the transfer. Submit posts the whole page. */
export const submitTransferEvent = (form: TransferForm, fields: Record<string, string>): RichEvent =>
  clickEvent(form.submitButton, fields);

/** Whether a response set a component up disabled; null when it did not set the component up. */
export const isDisabled = (response: RichResponse, componentId: string): boolean | null => {
  const match = response.scripts.match(
    new RegExp(`new AdfRich\\w+\\('${escapeRegExp(componentId)}'(?:,\\{([^}]*)\\})?`),
  );
  return match ? /'disabled':true/.test(match[1] ?? '') : null;
};

/**
 * Whether a response opened the search of a locator field. Fusion does that, with no message,
 * instead of taking a locator it does not know, and keeps the locator it had.
 */
export const opensLocatorSearch = (response: RichResponse, locatorField: string): boolean => {
  const search = `${locatorField.slice(0, -'CS'.length)}SPOP`;
  return new RegExp(`findComponent\\('${escapeRegExp(search)}'\\)[\\s\\S]{0,120}?\\.bind\\(`).test(response.scripts);
};

/** Quantities the page shows for the line being entered, in the line's unit of measure. */
export interface Availability {
  available: number;
  onHand: number;
  uom: string;
}

const labelledQuantity = (response: RichResponse, label: string): { quantity: number; uom: string } | null => {
  const labelElement = [...response.document.querySelectorAll('label')].find(
    candidate => elementText(candidate) === label,
  );
  const [amount, uom] = [...(labelElement?.closest('tr')?.querySelectorAll(':scope table td') ?? [])].map(elementText);
  const quantity = Number((amount ?? '').replace(/,/g, ''));
  return amount && Number.isFinite(quantity) ? { quantity, uom: uom ?? '' } : null;
};

/**
 * Reads the availability a response showed for the line being entered: at the most specific
 * level entered so far, down to the source locator. Null when it showed none.
 */
export const readAvailability = (response: RichResponse): Availability | null => {
  const available = labelledQuantity(response, 'Available Quantity');
  const onHand = labelledQuantity(response, 'On-Hand Quantity');
  return available && onHand ? { available: available.quantity, onHand: onHand.quantity, uom: available.uom } : null;
};

/**
 * Key of the row Add created: the one row a response shows that was not there before, which
 * the page selects. Null when Add created none.
 */
export const addedLineRow = (response: RichResponse, form: TransferForm, known: string[]): string | null => {
  const fresh = parseRowKeys(response, form.tableId).filter(key => !known.includes(key));
  const [selected] = parseTableState(response, form.tableId).selectedRowKeys;
  return fresh.length === 1 && fresh[0] === selected ? (fresh[0] ?? null) : null;
};

/**
 * Controls a line shows beyond the fields this plugin fills, such as the serial or lot
 * numbers some items need, by their ids within the row.
 */
export const unexpectedLineControls = (fields: Record<string, string>, form: TransferForm, row: string): string[] => {
  const prefix = `${form.tableId}:${row}:`;
  const known = new Set<string>(Object.values(LINE_FIELDS));
  return Object.keys(fields)
    .filter(name => name.startsWith(prefix))
    .map(name => name.slice(prefix.length))
    .filter(id => !known.has(id) && !id.startsWith(ITEM_SEARCH));
};

const describeMessages = (messages: AdfMessage[]): string =>
  messages.map(message => (message.field ? `${message.field}: ${message.text}` : message.text)).join(' ');

/** How Fusion answered Submit. */
export type SubmitAnswer = { accepted: true } | { accepted: false; text: string };

/**
 * Judges Fusion's answer to Submit. A transfer it takes is answered with an empty form and no
 * message; a message, a dialog, or a form still holding lines is an answer that did not.
 */
export const judgeSubmitAnswer = (answer: RichResponse, form: TransferForm): SubmitAnswer => {
  const problems = answer.messages.filter(
    message => message.severity !== 'info' && message.severity !== 'confirmation',
  );
  if (problems.length > 0) return { accepted: false, text: describeMessages(problems) };
  if (/findComponent\('[^']+'\)\.show\(\)/.test(answer.scripts)) {
    return { accepted: false, text: 'Oracle Fusion answered Submit with a dialog.' };
  }
  if (!answer.document.getElementById(`${form.tableId}::db`) || parseRowKeys(answer, form.tableId).length > 0) {
    return { accepted: false, text: 'Oracle Fusion did not return an empty transfer form after Submit.' };
  }
  return { accepted: true };
};

/** One line of a transfer, as the caller gives it. */
export interface TransferLine {
  item: string;
  fromSubinventory: string;
  fromLocator: string;
  toSubinventory: string;
  toLocator: string;
  quantity: number;
}

/** A completed transaction, as matching a transfer needs it. */
export interface PostedTransaction {
  id: string;
  /** `YYYY-MM-DD HH:mm:ss`. */
  date: string;
  item: string;
  subinventory: string;
  locator: string;
  /** In the transaction's unit of measure; negative where stock left. */
  quantity: number;
}

/** The two transactions a transfer line posts: stock leaving the source and arriving at the destination. */
export interface PostedPair {
  from: PostedTransaction;
  to: PostedTransaction;
}

const sameText = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * Finds the transactions each line posted: one taking its quantity out of the source and one
 * putting it into the destination, at the same transaction date, no earlier than `since`
 * (`YYYY-MM-DD HH:mm`, the minute the form opened). Each transaction answers one line at most;
 * a line with no such pair gets null.
 */
export const matchPostedPairs = (
  lines: TransferLine[],
  posted: PostedTransaction[],
  since: string,
): (PostedPair | null)[] => {
  const used = new Set<string>();
  const at = (
    transaction: PostedTransaction,
    line: TransferLine,
    subinventory: string,
    locator: string,
    quantity: number,
  ) =>
    !used.has(transaction.id) &&
    transaction.date.slice(0, since.length) >= since &&
    sameText(transaction.item, line.item) &&
    sameText(transaction.subinventory, subinventory) &&
    sameText(transaction.locator, locator) &&
    transaction.quantity === quantity;

  return lines.map(line => {
    for (const from of posted.filter(transaction =>
      at(transaction, line, line.fromSubinventory, line.fromLocator, -line.quantity),
    )) {
      const to = posted.find(
        transaction =>
          transaction.date === from.date && at(transaction, line, line.toSubinventory, line.toLocator, line.quantity),
      );
      if (to) {
        used.add(from.id);
        used.add(to.id);
        return { from, to };
      }
    }
    return null;
  });
};

/** What became of one line before Submit. */
export type LineEntry =
  | { status: 'entered'; uom: string; availability: Availability }
  | { status: 'refused'; reason: string }
  | { status: 'not_entered' };

/** A transfer as far as it went. */
export interface TransferAttempt {
  organization: string;
  /** Date and time the transfer carries, as the form showed it. */
  date: string;
  /** That date as `YYYY-MM-DD HH:mm`; null when its pattern could not be read. */
  dateTime: string | null;
  lines: LineEntry[];
  /** Fusion's answer to Submit; null when Submit was not sent. */
  answer: SubmitAnswer | null;
}

/** The form being filled in a window, with every control's value as the next request submits it. */
export interface FormSession {
  adfWindow: AdfWindow;
  form: TransferForm;
  fields: Record<string, string>;
}

/** Fires an event in the form, taking up the controls the answer renders. */
const send = async (session: FormSession, event: RichEvent): Promise<RichResponse> => {
  const response = await session.adfWindow.submit(event);
  Object.assign(session.fields, formFields(response, session.form));
  return response;
};

/** Sets a field and fires the event entering it, the value travelling with every later request too. */
const enter = (
  session: FormSession,
  field: string,
  value: string,
  event: (field: string, fields: Record<string, string>) => RichEvent,
): Promise<RichResponse> => {
  session.fields[field] = value;
  return send(session, event(field, session.fields));
};

/** Why Fusion refused a value, in the words of its message, naming the value when Fusion did not know it. */
const refusalOf = (response: RichResponse, what: string, value: string, organization: string): string | null => {
  const refused = refusedBy(response);
  if (refused.length === 0) return null;
  if (refused.every(isUnknownValue)) return `Oracle Fusion has no ${what} ${value} in ${organization}.`;
  return describeMessages(refused);
};

/** Key a line's source is tallied under, so lines drawing on the same stock are checked together. */
const sourceKey = (line: TransferLine): string =>
  JSON.stringify([line.item, line.fromSubinventory, line.fromLocator].map(part => part.trim().toUpperCase()));

/**
 * Enters one line on the row Add created, checking each value as Fusion takes it, and the
 * quantity against what the source can give once the lines before it have drawn on it.
 */
export const enterLine = async (
  session: FormSession,
  row: string,
  line: TransferLine,
  drawn: Map<string, number>,
): Promise<LineEntry> => {
  const { form } = session;
  const organization = form.organization;
  const field = (name: LineField) => lineFieldId(form, row, name);
  const refused = (reason: string): LineEntry => ({ status: 'refused', reason });
  /** A field that stays locked means Fusion did not take the value entered before it. */
  const locked = (response: RichResponse, next: LineField) => isDisabled(response, field(next)) !== false;

  let shown = await enter(session, field('item'), line.item, (itemField, fields) =>
    enterItemEvent(itemField, line.item, fields),
  );
  const itemRefusal = refusalOf(shown, 'item', line.item, organization);
  if (itemRefusal) return refused(itemRefusal);
  if (locked(shown, 'fromSubinventory')) return refused(`Oracle Fusion has no item ${line.item} in ${organization}.`);
  const extra = unexpectedLineControls(session.fields, form, row);
  if (extra.length > 0) {
    return refused(
      `Item ${line.item} needs more than a quantity to move (${extra.join(', ')}), such as serial or lot ` +
        'numbers, which this tool does not enter.',
    );
  }

  shown = await enter(session, field('fromSubinventory'), line.fromSubinventory, lineChangeEvent);
  const fromSubinventoryRefusal = refusalOf(shown, 'subinventory', line.fromSubinventory, organization);
  if (fromSubinventoryRefusal) return refused(fromSubinventoryRefusal);
  if (locked(shown, 'fromLocator')) return refused(`Oracle Fusion did not take subinventory ${line.fromSubinventory}.`);

  shown = await enter(session, field('fromLocator'), line.fromLocator, lineChangeEvent);
  if (opensLocatorSearch(shown, field('fromLocator'))) {
    return refused(`Oracle Fusion has no locator ${line.fromLocator} in subinventory ${line.fromSubinventory}.`);
  }
  const fromLocatorRefusal = refusalOf(shown, 'locator', line.fromLocator, organization);
  if (fromLocatorRefusal) return refused(fromLocatorRefusal);
  if (locked(shown, 'toSubinventory')) return refused(`Oracle Fusion did not take locator ${line.fromLocator}.`);
  const availability = readAvailability(shown);
  if (!availability) throw ToolError.internal(`The Oracle Fusion ${TRANSFER_TASK} page showed no availability.`);
  const earlier = drawn.get(sourceKey(line)) ?? 0;
  if (earlier + line.quantity > availability.available) {
    return refused(
      `${availability.available} ${availability.uom} of ${line.item} is available at ${line.fromSubinventory} ` +
        `${line.fromLocator} (${availability.onHand} on hand); this line asks for ${line.quantity}` +
        `${earlier > 0 ? ` after earlier lines took ${earlier}` : ''}.`,
    );
  }

  shown = await enter(session, field('toSubinventory'), line.toSubinventory, lineChangeEvent);
  const toSubinventoryRefusal = refusalOf(shown, 'subinventory', line.toSubinventory, organization);
  if (toSubinventoryRefusal) return refused(toSubinventoryRefusal);
  if (locked(shown, 'toLocator')) return refused(`Oracle Fusion did not take subinventory ${line.toSubinventory}.`);

  shown = await enter(session, field('toLocator'), line.toLocator, lineChangeEvent);
  if (opensLocatorSearch(shown, field('toLocator'))) {
    return refused(`Oracle Fusion has no locator ${line.toLocator} in subinventory ${line.toSubinventory}.`);
  }
  const toLocatorRefusal = refusalOf(shown, 'locator', line.toLocator, organization);
  if (toLocatorRefusal) return refused(toLocatorRefusal);
  if (locked(shown, 'quantity')) return refused(`Oracle Fusion did not take locator ${line.toLocator}.`);

  shown = await enter(session, field('quantity'), String(line.quantity), lineChangeEvent);
  const quantityRefusal = refusalOf(shown, 'quantity', String(line.quantity), organization);
  if (quantityRefusal) return refused(quantityRefusal);

  drawn.set(sourceKey(line), earlier + line.quantity);
  return { status: 'entered', uom: session.fields[field('uom')] ?? availability.uom, availability };
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A background window kept between transfers, with the task link that opens a form in it. */
interface TransferWindow {
  adfWindow: AdfWindow;
  task: TaskLink;
}

let kept: TransferWindow | null = null;
const enqueue = createOperationQueue('Waiting for the previous transfer');

/**
 * Opens a fresh form, in the kept window when there is one. The form carries the time it
 * opens as the transfer's date, so every transfer starts on a form of its own.
 */
const openForm = async (report: StatusReporter): Promise<{ adfWindow: AdfWindow; page: RichResponse }> => {
  if (!kept) {
    report(`Opening ${TRANSFER_TASK}`);
    const adfWindow = await openWindow();
    const tile = findHomeTile(adfWindow.homeHtml, inventoryWorkArea(), INVENTORY_WORK_AREA_SETTING_LABEL);
    kept = { adfWindow, task: await findTaskLink(adfWindow, tile, INVENTORY_TASKS, TRANSFER_TASK) };
  }
  return { adfWindow: kept.adfWindow, page: await openTaskLink(kept.adfWindow, kept.task) };
};

/**
 * Enters every line and, when Fusion took them all, submits the transfer. Leaves the form
 * afterwards with Cancel, discarding whatever was not submitted, so the window waits on the
 * work area. Nothing after Submit throws: a failure there is recorded as the answer.
 */
const attemptTransfer = async (
  organization: string,
  lines: TransferLine[],
  report: StatusReporter,
): Promise<TransferAttempt> => {
  const { adfWindow, page } = await openForm(report);
  const form = readTransferForm(page);
  const session: FormSession = { adfWindow, form, fields: formFields(page, form) };
  try {
    if (!sameText(form.organization, organization)) {
      throw ToolError.validation(
        `Oracle Fusion has organization ${form.organization} selected, not ${organization}. Transfers are made in ` +
          'the organization selected for the work area; change it in Fusion first.',
      );
    }

    const typed = await enter(session, form.typeField, TRANSFER_TYPE, (_typeField, fields) =>
      chooseTypeEvent(form, fields),
    );
    const typeRefused = refusedBy(typed);
    if (typeRefused.length > 0) {
      throw ToolError.internal(`Oracle Fusion refused the ${TRANSFER_TYPE} type: ${describeMessages(typeRefused)}`);
    }

    const entries: LineEntry[] = lines.map(() => ({ status: 'not_entered' }));
    const rows: string[] = [];
    const drawn = new Map<string, number>();
    for (const [index, line] of lines.entries()) {
      report(`Entering line ${index + 1} of ${lines.length}: ${line.item}`);
      const row = addedLineRow(await send(session, addLineEvent(form, session.fields)), form, rows);
      if (row === null) throw ToolError.internal(`Oracle Fusion did not add line ${index + 1} to the transfer.`);
      rows.push(row);
      const entry = await enterLine(session, row, line, drawn);
      entries[index] = entry;
      if (entry.status === 'refused') break;
    }

    const attempt = {
      organization: form.organization,
      date: form.date,
      dateTime: parseDisplayDateTime(form.date, form.datePattern),
      lines: entries,
    };
    const lastRow = rows.at(-1);
    if (entries.some(entry => entry.status !== 'entered') || lastRow === undefined) {
      return { ...attempt, answer: null };
    }

    const buttons = await send(session, showButtonsEvent(form, lastRow, session.fields));
    if (isDisabled(buttons, form.submitButton) !== false) {
      throw ToolError.internal('Oracle Fusion did not enable Submit for the transfer.');
    }

    report('Submitting the transfer');
    let answer: SubmitAnswer;
    try {
      const answered = await adfWindow.submitPage(submitTransferEvent(form, session.fields));
      session.fields = formFields(answered, form);
      answer = judgeSubmitAnswer(answered, form);
    } catch (error) {
      answer = { accepted: false, text: `No readable answer from Oracle Fusion after Submit: ${messageOf(error)}` };
    }
    return { ...attempt, answer };
  } finally {
    await leaveTab(adfWindow, clickEvent(form.cancelButton, session.fields)).catch(() => {
      // The window's page is in an unknown state; the next transfer opens a new one.
      kept = null;
    });
  }
};

/**
 * Makes a subinventory transfer in the organization the session has selected, one line per
 * entry. Transfers run one at a time in a background window kept between them. When the
 * window has closed on the server before Submit, the transfer is entered again in a new one.
 */
export const transferStock = (
  organization: string,
  lines: TransferLine[],
  report: StatusReporter,
): Promise<TransferAttempt> =>
  enqueue(async stage => {
    try {
      return await attemptTransfer(organization, lines, stage);
    } catch (error) {
      kept = null;
      if (!(error instanceof WindowClosedError)) throw error;
    }
    try {
      return await attemptTransfer(organization, lines, stage);
    } catch (error) {
      kept = null;
      if (error instanceof WindowClosedError) {
        throw ToolError.internal('Oracle Fusion closed the background window twice in a row — reload the Fusion tab.');
      }
      throw error;
    }
  }, report);
