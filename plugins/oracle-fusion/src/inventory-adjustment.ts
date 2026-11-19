import { ToolError } from '@opentabs-dev/plugin-sdk';
import { isDisabled, opensPopup, type RichResponse } from './adf-protocol.js';
import type { RichEvent } from './adf-window.js';
import { listFlexfieldValues, opensFlexfieldSearch, readFlexfieldSegments } from './flexfield.js';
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
  readAvailability,
  refusalOf,
  sameText,
  unexpectedLineControls,
} from './inventory-form.js';
import type { PostedTransaction } from './inventory-transactions.js';
import { listLookupValues } from './lookup.js';
import type { StatusReporter } from './operation-queue.js';
import { controlValues } from './row-actions.js';
import { refusedBy } from './search-screen.js';

/**
 * Inventory Adjustment, in the Inventory tasks of Inventory Management: Oracle's
 * miscellaneous transaction, which puts stock into locators or takes it out, as one
 * transaction for all the lines entered.
 *
 * The transaction type decides the rest of the header. A type whose source is an account
 * alias, such as an on-hand adjustment, takes the alias, and the alias decides the account;
 * a miscellaneous issue or receipt takes a free-text source and a general ledger account.
 * Every organization defines its own types and aliases, so they are read from the page.
 *
 * A quantity is always positive: the type says which way the stock moves. A type that takes
 * stock out fills in the item's location once the item is entered, and before taking more
 * than is available it opens a warning that lets the user go on anyway.
 */

export const ADJUSTMENT_TASK = 'Inventory Adjustment';

/** The page's components, by the end of their ids, with the name each is reported by when missing. */
export const ADJUSTMENT_COMPONENTS: FormComponents = {
  typeField: { suffix: ':ap1:miscTransactionTypeIdId', name: 'Type field' },
  tableId: { suffix: ':ap1:AT1:_ATp:table1', name: 'lines table' },
  addButton: { suffix: ':ap1:AT1:_ATp:create', name: 'Add button' },
  submitButton: { suffix: ':ap1:cb1', name: 'Submit button' },
  pageToolbar: { suffix: ':ap1:SPtb1', name: 'button bar' },
  cancelButton: { suffix: ':ap1:SPc', name: 'Cancel button' },
  dateField: { suffix: ':ap1:miscTxnDate', name: 'Date field' },
};

/** Header fields beside Type, by their ids within the header. */
const HEADER_FIELDS = {
  /** Use Current Item Cost, which stays Yes. */
  useItemCost: 'soc1',
  sourceText: 'miscTxnSource',
  accountAlias: 'kf4CS',
  account: 'kf3CS',
} as const;

type HeaderField = keyof typeof HEADER_FIELDS;

/** Client id of a header field. Header fields are siblings of the Type field. */
export const headerFieldId = (form: InventoryForm, field: HeaderField): string =>
  `${headerPrefix(form)}${HEADER_FIELDS[field]}`;

const headerPrefix = (form: InventoryForm): string => form.typeField.slice(0, form.typeField.lastIndexOf(':') + 1);

/** Tool that lists the transaction types and account aliases this form takes. */
const OPTIONS_TOOL = 'get_inventory_adjustment_options';

/** The Source a transaction type takes: an account alias, free text, or none. */
export type SourceKind = 'account_alias' | 'text' | 'none';

/** What a transaction type asks for beside its lines, as the form shows once the type is chosen. */
export interface TypeFields {
  source: SourceKind;
  /** Whether the type takes a general ledger account. */
  account: boolean;
  /** Other header fields the type opens, by their ids within the header; this plugin does not enter them. */
  otherFields: string[];
}

/** Whether a response rendered a control and left it visible; the header hides the fields a type does not use. */
const isShown = (response: RichResponse, name: string): boolean => {
  const control = [
    ...response.document.querySelectorAll<HTMLElement>('input[name], select[name], textarea[name]'),
  ].find(candidate => candidate.getAttribute('name') === name);
  for (let element: HTMLElement | null = control ?? null; element; element = element.parentElement) {
    if (element.style.display === 'none') return false;
  }
  return control !== undefined;
};

/** Whether a response shows a header control open for entry: set up enabled and visible. */
const isOpenControl = (response: RichResponse, name: string): boolean =>
  isDisabled(response, name) === false && isShown(response, name);

/** Reads what the type just chosen asks for, from the header the answer to choosing it rendered. */
export const readTypeFields = (answer: RichResponse, form: InventoryForm): TypeFields => {
  const open = (field: HeaderField) => isOpenControl(answer, headerFieldId(form, field));
  const prefix = headerPrefix(form);
  const linesArea = `${form.tableId.slice(0, form.tableId.indexOf(':', prefix.length))}:`;
  const known = new Set([
    form.typeField,
    ...(Object.keys(HEADER_FIELDS) as HeaderField[]).map(field => headerFieldId(form, field)),
  ]);
  const otherFields = Object.keys(controlValues(answer.document.documentElement))
    .filter(name => name.startsWith(prefix) && !name.startsWith(linesArea) && !known.has(name))
    .filter(name => isOpenControl(answer, name))
    .map(name => name.slice(prefix.length));
  const source: SourceKind = open('accountAlias') ? 'account_alias' : open('sourceText') ? 'text' : 'none';
  return { source, account: open('account'), otherFields };
};

/** What choosing a transaction type by name gave. */
type TypeChoice = { chosen: true; fields: TypeFields } | { chosen: false; reason: string };

/**
 * Chooses a transaction type by name and reads what it asks for. Fusion matches the name
 * without regard to letter case and takes the first type that matches, so a name it kept in
 * another spelling is a different type.
 */
const chooseType = async (session: FormSession, type: string): Promise<TypeChoice> => {
  const { form } = session;
  const typed = await enter(session, form.typeField, type, fieldChangeEvent);
  const refused = refusedBy(typed);
  if (refused.length > 0) return { chosen: false, reason: describeMessages(refused) };
  const kept = session.fields[form.typeField] ?? '';
  if (kept !== type) {
    return {
      chosen: false,
      reason: sameText(kept, type)
        ? `Oracle Fusion takes "${type}" as "${kept}"; it cannot choose between types whose names differ only in letter case.`
        : `Oracle Fusion did not keep "${type}" as the transaction type.`,
    };
  }
  return { chosen: true, fields: readTypeFields(typed, form) };
};

/** The header of an adjustment, as the caller gives it. */
export interface AdjustmentHeader {
  type: string;
  /** An account alias or free text, as the type's source takes; null for none. */
  source: string | null;
  /** A general ledger account, its segments joined as Fusion shows accounts; null for none. */
  account: string | null;
}

/**
 * Enters the header: the transaction type, then its source and account. A value the type
 * does not take, or one Fusion does not know, is refused before any line is entered.
 */
export const enterHeader = async (session: FormSession, header: AdjustmentHeader): Promise<TypeFields> => {
  const { form } = session;
  const organization = form.organization;
  const choice = await chooseType(session, header.type);
  if (!choice.chosen) {
    throw ToolError.validation(
      `Oracle Fusion did not take the transaction type "${header.type}" in ${organization}: ${choice.reason} ` +
        `${OPTIONS_TOOL} lists the types it has.`,
    );
  }
  const { fields } = choice;
  if (fields.otherFields.length > 0) {
    throw ToolError.validation(
      `The transaction type "${header.type}" asks for fields this tool does not enter (${fields.otherFields.join(', ')}).`,
    );
  }

  if (fields.source === 'account_alias') {
    if (header.source === null) {
      throw ToolError.validation(
        `The transaction type "${header.type}" takes an account alias as its source; give one of those ${OPTIONS_TOOL} lists.`,
      );
    }
    const field = headerFieldId(form, 'accountAlias');
    const shown = await enter(session, field, header.source, fieldChangeEvent);
    const refused = refusedBy(shown);
    if (refused.length > 0 || opensFlexfieldSearch(shown, field)) {
      throw ToolError.validation(
        `Oracle Fusion has no account alias "${header.source}" in ${organization}` +
          `${refused.length > 0 ? ` (${describeMessages(refused)})` : ''}. ${OPTIONS_TOOL} lists the aliases it has.`,
      );
    }
  } else if (header.source !== null) {
    if (fields.source === 'none') throw ToolError.validation(`The transaction type "${header.type}" takes no source.`);
    const shown = await enter(session, headerFieldId(form, 'sourceText'), header.source, fieldChangeEvent);
    const refused = refusedBy(shown);
    if (refused.length > 0) {
      throw ToolError.validation(
        `Oracle Fusion did not take the source "${header.source}": ${describeMessages(refused)}`,
      );
    }
  }

  if (header.account !== null) {
    if (!fields.account) {
      throw ToolError.validation(
        `The transaction type "${header.type}" takes no account` +
          `${fields.source === 'account_alias' ? '; its account alias decides the account' : ''}.`,
      );
    }
    const field = headerFieldId(form, 'account');
    const shown = await enter(session, field, header.account, fieldChangeEvent);
    const refused = refusedBy(shown);
    if (refused.length > 0 || opensFlexfieldSearch(shown, field)) {
      throw ToolError.validation(
        `Oracle Fusion has no account ${header.account}` +
          `${refused.length > 0 ? ` (${describeMessages(refused)})` : ''}. Give each segment, in the order ` +
          `${OPTIONS_TOOL} lists them, joined as Fusion shows accounts.`,
      );
    }
  }
  return fields;
};

/** Fields of a line, by their ids within the line's row of the lines table. */
const LINE_FIELDS = {
  item: ITEM_FIELD,
  subinventory: 'subinventoryCodeId',
  locator: 'locatoridCS',
  uom: 'transactionUnitOfMeasureId',
  quantity: 'txnQtyid',
  useItemCost: 'useItmCstId',
} as const;

type LineField = keyof typeof LINE_FIELDS;

/** Client id of one field of a line, the line named by its row's key. */
export const adjustmentLineFieldId = (form: InventoryForm, row: string, field: LineField): string =>
  `${form.tableId}:${row}:${LINE_FIELDS[field]}`;

/** The warning Fusion opens for a line that takes more stock than is available. */
export const quantityWarningId = (form: InventoryForm): string =>
  `${form.tableId.slice(0, form.tableId.lastIndexOf(':_ATp:'))}:QtyWarning`;

/** One line of an adjustment, as the caller gives it. */
export interface AdjustmentLine {
  item: string;
  subinventory: string;
  /** Empty for a subinventory that keeps no locators. */
  locator: string;
  /** Positive; the transaction type says which way the stock moves. */
  quantity: number;
}

const placeOf = (line: AdjustmentLine): string =>
  line.locator ? `${line.subinventory} ${line.locator}` : line.subinventory;

/**
 * Enters one line on the row Add created, checking each value as Fusion takes it. A field
 * Fusion already filled with the value asked for is left alone, because entering the value a
 * field holds is answered with nothing. A quantity Fusion warns is more than is available is
 * refused rather than confirmed.
 */
export const enterAdjustmentLine = async (
  session: FormSession,
  row: string,
  line: AdjustmentLine,
): Promise<LineEntry> => {
  const { form } = session;
  const organization = form.organization;
  const field = (name: LineField) => adjustmentLineFieldId(form, row, name);
  const current = (name: LineField) => session.fields[field(name)] ?? '';
  const refused = (reason: string): LineEntry => ({ status: 'refused', reason });
  const answers: RichResponse[] = [];
  const enterField = async (
    name: LineField,
    value: string,
    event: (id: string, fields: Record<string, string>) => RichEvent = fieldChangeEvent,
  ): Promise<RichResponse> => {
    const shown = await enter(session, field(name), value, event);
    answers.push(shown);
    return shown;
  };
  /** Whether a field is open for entry, as the newest answer that set it up left it. */
  const isOpen = (name: LineField): boolean => {
    for (const shown of [...answers].reverse()) {
      const disabled = isDisabled(shown, field(name));
      if (disabled !== null) return !disabled;
    }
    return false;
  };

  let shown = await enterField('item', line.item, (itemField, fields) => enterItemEvent(itemField, line.item, fields));
  const itemRefusal = refusalOf(shown, 'item', line.item, organization);
  if (itemRefusal) return refused(itemRefusal);
  if (!isOpen('subinventory')) return refused(`Oracle Fusion has no item ${line.item} in ${organization}.`);
  const extra = unexpectedLineControls(session.fields, form, row, Object.values(LINE_FIELDS));
  if (extra.length > 0) {
    return refused(
      `Item ${line.item} needs more than a quantity to adjust (${extra.join(', ')}), such as serial or lot ` +
        'numbers, which this tool does not enter.',
    );
  }

  if (!sameText(current('subinventory'), line.subinventory)) {
    shown = await enterField('subinventory', line.subinventory);
    const refusal = refusalOf(shown, 'subinventory', line.subinventory, organization);
    if (refusal) return refused(refusal);
  }
  if (line.locator) {
    if (!isOpen('locator')) {
      return refused(`Subinventory ${line.subinventory} keeps no locators in ${organization}; leave the locator out.`);
    }
    if (!sameText(current('locator'), line.locator)) {
      shown = await enterField('locator', line.locator);
      if (opensFlexfieldSearch(shown, field('locator'))) {
        return refused(`Oracle Fusion has no locator ${line.locator} in subinventory ${line.subinventory}.`);
      }
      const refusal = refusalOf(shown, 'locator', line.locator, organization);
      if (refusal) return refused(refusal);
    }
  } else if (isOpen('locator')) {
    return refused(`Subinventory ${line.subinventory} keeps its stock by locator; give the line's locator.`);
  }
  if (!isOpen('quantity')) {
    return refused(
      `Oracle Fusion did not take ${line.locator ? `locator ${line.locator}` : `subinventory ${line.subinventory}`}.`,
    );
  }

  const availability =
    answers
      .map(readAvailability)
      .reverse()
      .find(found => found !== null) ?? null;
  shown = await enterField('quantity', String(line.quantity));
  if (opensPopup(shown, quantityWarningId(form))) {
    return refused(
      availability
        ? `${availability.available} ${availability.uom} of ${line.item} is available at ${placeOf(line)} ` +
            `(${availability.onHand} on hand); this line takes ${line.quantity}.`
        : `Oracle Fusion warned that ${line.quantity} of ${line.item} is more than is available at ${placeOf(line)}.`,
    );
  }
  const quantityRefusal = refusalOf(shown, 'quantity', String(line.quantity), organization);
  if (quantityRefusal) return refused(quantityRefusal);

  return { status: 'entered', uom: current('uom') || (availability?.uom ?? ''), availability };
};

/**
 * Finds the transaction each line posted: the line's item at its subinventory and locator,
 * its quantity in either direction, no earlier than `since` (`YYYY-MM-DD HH:mm`, the minute
 * the form opened), and from `alias` when the type's source is an account alias. Each
 * transaction answers one line at most; a line with none gets null.
 */
export const matchPostedAdjustments = (
  lines: AdjustmentLine[],
  posted: PostedTransaction[],
  since: string,
  alias: string | null,
): (PostedTransaction | null)[] => {
  const used = new Set<string>();
  return lines.map(line => {
    const found = posted.find(
      transaction =>
        !used.has(transaction.id) &&
        transaction.date.slice(0, since.length) >= since &&
        sameText(transaction.item, line.item) &&
        sameText(transaction.subinventory, line.subinventory) &&
        sameText(transaction.locator, line.locator) &&
        Math.abs(transaction.quantity) === line.quantity &&
        (alias === null || sameText(transaction.sourceReference, alias)),
    );
    if (found) used.add(found.id);
    return found ?? null;
  });
};

/** An adjustment as far as it went, with what its type asked for. */
export type AdjustmentAttempt = FormDate & EnteredForm & { typeFields: TypeFields };

/** Enters the header, then every line, and submits the adjustment when Fusion took them all. */
export const fillAdjustment = async (
  session: FormSession,
  header: AdjustmentHeader,
  lines: AdjustmentLine[],
  report: StatusReporter,
): Promise<AdjustmentAttempt> => {
  report(`Choosing ${header.type}`);
  const typeFields = await enterHeader(session, header);
  const entered = await enterAndSubmit(session, lines, line => line.item, enterAdjustmentLine, report);
  return { ...formDate(session.form), ...entered, typeFields };
};

/** A transaction type of the form, with what it asks for beside its lines. */
export interface AdjustmentType extends TypeFields {
  name: string;
  description: string;
  /** Whether this tool can enter the type: Fusion chooses it by its name and it asks for nothing more. */
  usable: boolean;
  /** Why the type is not usable; empty when it is. */
  note: string;
}

/** What the form takes in an organization. */
export interface AdjustmentOptions {
  organization: string;
  types: AdjustmentType[];
  /** Account aliases a type whose source is an account alias takes; empty when no type takes one. */
  accountAliases: string[];
  /** Segments of the account a type that takes one is given, in order; empty when no type takes one. */
  accountSegments: string[];
}

/** Label of the Type lookup's criterion that holds a type's name, and of its description column. */
const TYPE_LOOKUP_LABEL = 'Transaction Type';
const TYPE_DESCRIPTION_HEADING = 'Description';

/**
 * Reads what the form takes: every transaction type its lookup lists, each chosen in turn to
 * see what it asks for, the account aliases, and the segments of an account.
 */
export const readOptionsOnForm = async (session: FormSession, report: StatusReporter): Promise<AdjustmentOptions> => {
  const { form } = session;
  report('Listing the transaction types');
  const listed = await listLookupValues(session.adfWindow, form.typeField, session.fields, TYPE_LOOKUP_LABEL);
  const nameAt = Math.max(0, listed.headings.indexOf(TYPE_LOOKUP_LABEL));
  const descriptionAt = listed.headings.indexOf(TYPE_DESCRIPTION_HEADING);

  const types: AdjustmentType[] = [];
  let accountAliases: string[] | null = null;
  let accountSegments: string[] | null = null;
  for (const row of listed.rows) {
    const name = row[nameAt] ?? '';
    const description = descriptionAt >= 0 ? (row[descriptionAt] ?? '') : '';
    report(`Reading what ${name} asks for`);
    const choice = await chooseType(session, name);
    if (!choice.chosen) {
      types.push({
        name,
        description,
        source: 'none',
        account: false,
        otherFields: [],
        usable: false,
        note: choice.reason,
      });
      continue;
    }
    const { fields } = choice;
    types.push({
      name,
      description,
      ...fields,
      usable: fields.otherFields.length === 0,
      note:
        fields.otherFields.length > 0
          ? `It asks for fields this tool does not enter: ${fields.otherFields.join(', ')}.`
          : '',
    });
    if (fields.source === 'account_alias' && accountAliases === null) {
      report('Listing the account aliases');
      accountAliases = await listFlexfieldValues(
        session.adfWindow,
        headerFieldId(form, 'accountAlias'),
        session.fields,
      );
    }
    if (fields.account && accountSegments === null) {
      report('Reading the account segments');
      accountSegments = await readFlexfieldSegments(session.adfWindow, headerFieldId(form, 'account'), session.fields);
    }
  }
  return {
    organization: form.organization,
    types,
    accountAliases: accountAliases ?? [],
    accountSegments: accountSegments ?? [],
  };
};

const adjustmentForms = createFormTask(ADJUSTMENT_TASK, ADJUSTMENT_COMPONENTS);

/**
 * Reads the transaction types, account aliases and account segments of Inventory Adjustment
 * in the organization the session has selected, on a form left unsubmitted.
 */
export const readAdjustmentOptions = (organization: string, report: StatusReporter): Promise<AdjustmentOptions> =>
  adjustmentForms.run(organization, readOptionsOnForm, report);

/**
 * Makes an inventory adjustment in the organization the session has selected, one line per
 * entry, as one transaction. Adjustments run one at a time in a background window kept
 * between them.
 */
export const adjustInventory = (
  organization: string,
  header: AdjustmentHeader,
  lines: AdjustmentLine[],
  report: StatusReporter,
): Promise<AdjustmentAttempt> =>
  adjustmentForms.run(organization, (session, stage) => fillAdjustment(session, header, lines, stage), report);
