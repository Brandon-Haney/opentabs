import { ToolError } from '@opentabs-dev/plugin-sdk';
import { opensPopup } from './adf-protocol.js';
import { opensFlexfieldSearch } from './flexfield.js';
import {
  createFormTask,
  describeMessages,
  type EnteredForm,
  enter,
  enterAndSubmit,
  enterItemEvent,
  type FormComponents,
  type FormDate,
  type FormSession,
  fieldChangeEvent,
  formDate,
  ITEM_FIELD,
  type InventoryForm,
  type LineEntry,
  lineAnswers,
  linesPopupId,
  refusalOf,
  sameText,
  unexpectedLineControls,
} from './inventory-form.js';
import type { PostedTransaction } from './inventory-transactions.js';
import type { StatusReporter } from './operation-queue.js';
import { refusedBy } from './search-screen.js';

/**
 * Create Subinventory Transfer, in the Inventory tasks of Inventory Management: moves stock
 * between subinventories and locators of the organization the user's session has selected.
 *
 * The page takes a line only once its Type is chosen. A line's fields open in this order:
 * item, source subinventory and locator, destination subinventory and locator, quantity,
 * passing over the locator of a subinventory that keeps none. The page answers a quantity
 * over what is available with a warning rather than an error, so the source's availability
 * is checked here.
 */

export const TRANSFER_TASK = 'Create Subinventory Transfer';
const TRANSFER_TYPE = 'Subinventory Transfer';

/** The page's components, by the end of their ids, with the name each is reported by when missing. */
export const TRANSFER_COMPONENTS: FormComponents = {
  typeField: { suffix: ':ap1:subInvTypeId', name: 'Type field' },
  tableId: { suffix: ':ap1:AT1:_ATp:table1', name: 'lines table' },
  addButton: { suffix: ':ap1:AT1:_ATp:create', name: 'Add button' },
  submitButton: { suffix: ':ap1:cb1', name: 'Submit button' },
  pageToolbar: { suffix: ':ap1:SPtb1', name: 'button bar' },
  cancelButton: { suffix: ':ap1:SPc', name: 'Cancel button' },
  dateField: { suffix: ':ap1:subinvTxnDate', name: 'Date field' },
};

/** Fields of a line, by their ids within the line's row of the lines table. */
const LINE_FIELDS = {
  item: ITEM_FIELD,
  fromSubinventory: 'subinventoryCodeId',
  fromLocator: 'kf1CS',
  toSubinventory: 'transferSubinventoryId',
  toLocator: 'kf2CS',
  uom: 'transactionUnitOfMeasureId',
  quantity: 'txnQty',
} as const;

type LineField = keyof typeof LINE_FIELDS;

/** Client id of one field of a line, the line named by its row's key. */
export const lineFieldId = (form: InventoryForm, row: string, field: LineField): string =>
  `${form.tableId}:${row}:${LINE_FIELDS[field]}`;

/** The warning Fusion opens for a line that moves more stock than is available, within the lines region. */
const QUANTITY_WARNING = 'QtyWarnSubinvDef';

/** One line of a transfer, as the caller gives it. */
export interface TransferLine {
  item: string;
  fromSubinventory: string;
  /** Empty for a subinventory that keeps no locators. */
  fromLocator: string;
  toSubinventory: string;
  /** Empty for a subinventory that keeps no locators. */
  toLocator: string;
  quantity: number;
}

/** The two places of a line, by the fields that name each and the field that opens once it is taken. */
const PLACES = {
  source: { subinventory: 'fromSubinventory', locator: 'fromLocator', next: 'toSubinventory' },
  destination: { subinventory: 'toSubinventory', locator: 'toLocator', next: 'quantity' },
} as const satisfies Record<string, { subinventory: LineField; locator: LineField; next: LineField }>;

type Place = keyof typeof PLACES;

/** A subinventory and locator as messages name them: the subinventory alone when it keeps no locators. */
const placeName = (subinventory: string, locator: string): string =>
  locator ? `${subinventory} ${locator}` : subinventory;

/** The two transactions a transfer line posts: stock leaving the source and arriving at the destination. */
export interface PostedPair {
  from: PostedTransaction;
  to: PostedTransaction;
}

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

/** A transfer as far as it went. */
export type TransferAttempt = FormDate & EnteredForm;

/** Key a line's source is tallied under, so lines drawing on the same stock are checked together. */
const sourceKey = (line: TransferLine): string =>
  JSON.stringify([line.item, line.fromSubinventory, line.fromLocator].map(part => part.trim().toUpperCase()));

/**
 * Enters one line on the row Add created, checking each value as Fusion takes it, and the
 * quantity against what the source can give once the lines before it have drawn on it.
 *
 * A subinventory that keeps no locators leaves its locator locked and opens the field after
 * it. Fusion counts what the source has available for the move once the destination is
 * entered, so the quantity is checked against the availability shown then; a quantity
 * Fusion still warns is more than is available is refused rather than confirmed.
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
  const answers = lineAnswers(session);
  const isOpen = (name: LineField): boolean => answers.isOpen(field(name));

  /** Enters the subinventory and locator of one place; why Fusion did not take them, or null. */
  const enterPlace = async (place: Place): Promise<string | null> => {
    const fields = PLACES[place];
    const subinventory = line[fields.subinventory];
    const locator = line[fields.locator];
    const subinventoryAnswer = await answers.enter(field(fields.subinventory), subinventory);
    const subinventoryRefusal = refusalOf(subinventoryAnswer, 'subinventory', subinventory, organization);
    if (subinventoryRefusal) return subinventoryRefusal;

    if (!isOpen(fields.locator)) {
      if (!isOpen(fields.next)) return `Oracle Fusion did not take subinventory ${subinventory}.`;
      return locator
        ? `Subinventory ${subinventory} keeps no locators in ${organization}; leave the ${place} locator out.`
        : null;
    }
    if (!locator) return `Subinventory ${subinventory} keeps its stock by locator; give the line's ${place} locator.`;
    const locatorAnswer = await answers.enter(field(fields.locator), locator);
    if (opensFlexfieldSearch(locatorAnswer, field(fields.locator))) {
      return `Oracle Fusion has no locator ${locator} in subinventory ${subinventory}.`;
    }
    const locatorRefusal = refusalOf(locatorAnswer, 'locator', locator, organization);
    if (locatorRefusal) return locatorRefusal;
    return isOpen(fields.next) ? null : `Oracle Fusion did not take locator ${locator}.`;
  };

  let shown = await answers.enter(field('item'), line.item, (itemField, fields) =>
    enterItemEvent(itemField, line.item, fields),
  );
  const itemRefusal = refusalOf(shown, 'item', line.item, organization);
  if (itemRefusal) return refused(itemRefusal);
  if (!isOpen('fromSubinventory')) return refused(`Oracle Fusion has no item ${line.item} in ${organization}.`);
  const extra = unexpectedLineControls(session.fields, form, row, Object.values(LINE_FIELDS));
  if (extra.length > 0) {
    return refused(
      `Item ${line.item} needs more than a quantity to move (${extra.join(', ')}), such as serial or lot ` +
        'numbers, which this tool does not enter.',
    );
  }

  for (const place of ['source', 'destination'] as const) {
    const placeRefusal = await enterPlace(place);
    if (placeRefusal) return refused(placeRefusal);
  }

  const availability = answers.availability();
  if (!availability) throw ToolError.internal(`The Oracle Fusion ${form.task} page showed no availability.`);
  const move = `at ${placeName(line.fromSubinventory, line.fromLocator)} for a move to ${placeName(line.toSubinventory, line.toLocator)}`;
  const earlier = drawn.get(sourceKey(line)) ?? 0;
  if (earlier + line.quantity > availability.available) {
    return refused(
      `${availability.available} ${availability.uom} of ${line.item} is available ${move} ` +
        `(${availability.onHand} on hand); this line asks for ${line.quantity}` +
        `${earlier > 0 ? ` after earlier lines took ${earlier}` : ''}.`,
    );
  }

  shown = await answers.enter(field('quantity'), String(line.quantity));
  if (opensPopup(shown, linesPopupId(form, QUANTITY_WARNING))) {
    return refused(
      `Oracle Fusion warned that ${line.quantity} ${availability.uom} of ${line.item} is more than is available ${move}.`,
    );
  }
  const quantityRefusal = refusalOf(shown, 'quantity', String(line.quantity), organization);
  if (quantityRefusal) return refused(quantityRefusal);

  drawn.set(sourceKey(line), earlier + line.quantity);
  return { status: 'entered', uom: session.fields[field('uom')] ?? availability.uom, availability };
};

const transferForms = createFormTask(TRANSFER_TASK, TRANSFER_COMPONENTS);

/**
 * Chooses the transfer type, then enters every line and, when Fusion took them all, submits
 * the transfer.
 */
export const fillTransfer = async (
  session: FormSession,
  lines: TransferLine[],
  report: StatusReporter,
): Promise<TransferAttempt> => {
  const { form } = session;
  const typed = await enter(session, form.typeField, TRANSFER_TYPE, fieldChangeEvent);
  const typeRefused = refusedBy(typed);
  if (typeRefused.length > 0) {
    throw ToolError.internal(`Oracle Fusion refused the ${TRANSFER_TYPE} type: ${describeMessages(typeRefused)}`);
  }

  const drawn = new Map<string, number>();
  const entered = await enterAndSubmit(
    session,
    lines,
    line => line.item,
    (lineSession, row, line) => enterLine(lineSession, row, line, drawn),
    report,
  );
  return { ...formDate(form), ...entered };
};

/**
 * Makes a subinventory transfer in the organization the session has selected, one line per
 * entry, as one transaction. Transfers run one at a time in a background window kept
 * between them.
 */
export const transferStock = (
  organization: string,
  lines: TransferLine[],
  report: StatusReporter,
): Promise<TransferAttempt> =>
  transferForms.run(organization, (session, stage) => fillTransfer(session, lines, stage), report);
