import { ToolError } from '@opentabs-dev/plugin-sdk';
import {
  type AdfMessage,
  elementText,
  escapeRegExp,
  findRegionAround,
  isDisabled,
  type RichResponse,
  richEvent,
} from './adf-protocol.js';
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
 * The transaction forms of the Inventory tasks in Inventory Management, such as Create
 * Subinventory Transfer and Inventory Adjustment. Each has a Type and other header fields
 * above a table of lines, and moves stock in the organization the user's session has
 * selected, as one transaction for all its lines.
 *
 * A line's fields open one at a time, each once the one before it is accepted, and Add
 * takes another line only once the last is complete. Submit posts the whole page and Fusion
 * answers with an empty form and no message, so a transaction is confirmed by finding what
 * it posted.
 */

/** A component of a form, by the end of its id, with the name it is reported by when missing. */
export interface ComponentSpec {
  suffix: string;
  name: string;
}

/** The components every inventory transaction form has, as one form's page names them. */
export interface FormComponents {
  typeField: ComponentSpec;
  tableId: ComponentSpec;
  addButton: ComponentSpec;
  submitButton: ComponentSpec;
  pageToolbar: ComponentSpec;
  cancelButton: ComponentSpec;
  dateField: ComponentSpec;
}

type FormComponent = keyof FormComponents;

/** A form as it opened, its components by client id. */
export interface InventoryForm extends Record<FormComponent, string> {
  /** Task the form belongs to, as its link in the Tasks panel names it. */
  task: string;
  /** Region of the form's controls; every control it submits is named under it. */
  region: string;
  /** Inventory organization the session has selected, which the transaction is made in. */
  organization: string;
  /** Date and time the transaction carries, as the page shows it: when the form opened. */
  date: string;
  /** Display pattern of that date. */
  datePattern: string;
}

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

/** Reads the page a task opens. A page missing a part the form is entered with is an error. */
export const readInventoryForm = (page: RichResponse, task: string, components: FormComponents): InventoryForm => {
  const ids = componentIds(page);
  const found = Object.fromEntries(
    Object.entries(components).map(([key, { suffix }]) => [key, ids.find(id => id.endsWith(suffix)) ?? '']),
  ) as Record<FormComponent, string>;
  const missing = (Object.keys(components) as FormComponent[]).filter(key => found[key] === '');
  if (missing.length > 0) {
    throw ToolError.internal(
      `The Oracle Fusion ${task} page has no ${missing.map(key => components[key].name).join(', ')}.`,
    );
  }

  const region = findRegionAround(page, found.typeField);
  const organization = shownOrganization(page);
  const dateText = page.document.getElementById(`${found.dateField}::content`);
  const datePattern = page.scripts.match(
    new RegExp(`new AdfRichInputDate\\('${escapeRegExp(found.dateField)}',\\{[^}]*?TrDateTimeConverter\\('([^']+)'`),
  )?.[1];
  if (!(region && organization && dateText && datePattern)) {
    throw ToolError.internal(`The Oracle Fusion ${task} page shows no organization or date.`);
  }
  return { ...found, task, region, organization, date: elementText(dateText), datePattern };
};

/** Controls of the form a response rendered, with the values a browser submits for them. */
export const formFields = (response: RichResponse, form: InventoryForm): Record<string, string> =>
  Object.fromEntries(
    Object.entries(controlValues(response.document.documentElement)).filter(([name]) =>
      name.startsWith(`${form.region}:`),
    ),
  );

/** Event that enters a value in a field that submits itself when changed, such as Type or a line's locator. */
export const fieldChangeEvent = (field: string, fields: Record<string, string>): RichEvent => ({
  source: field,
  payload: richEvent('valueChange', { autoSubmit: true, suppressMessageShow: 'true' }),
  fields,
});

/** Event that adds a line, processed under the lines table's toolbar. */
export const addLineEvent = (form: InventoryForm, fields: Record<string, string>): RichEvent => ({
  ...clickEvent(form.addButton, fields),
  process: form.addButton.slice(0, form.addButton.lastIndexOf(':')),
});

/** Id of a line's item field within the line's row. */
export const ITEM_FIELD = 'ip1:lovTxtId';

/** Prefix of the item field's own search, whose controls sit in the line's row too. */
const ITEM_SEARCH = 'ip1:';

/**
 * Event that enters an item. The item field is a search field of its own: leaving it fires a
 * custom event carrying the text typed, and the server looks the item up.
 */
export const enterItemEvent = (field: string, item: string, fields: Record<string, string>): RichEvent => ({
  source: field,
  payload: richEvent('lovInternalTab', { _custom: true, filterString: item, immediate: true }),
  fields,
});

/**
 * Event that re-renders the page's button bar by selecting a line, so the bar shows whether
 * Submit is enabled now that the lines are entered.
 */
export const showButtonsEvent = (form: InventoryForm, row: string, fields: Record<string, string>): RichEvent => ({
  source: form.tableId,
  payload: richEvent('selection'),
  fields,
  render: form.pageToolbar,
  deltas: `{${form.tableId}={selectedRowKeys=${row}}}`,
});

/** Event that submits the form. Submit posts the whole page. */
export const submitFormEvent = (form: InventoryForm, fields: Record<string, string>): RichEvent =>
  clickEvent(form.submitButton, fields);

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
 * level entered so far, down to the locator. Null when it showed none.
 */
export const readAvailability = (response: RichResponse): Availability | null => {
  const available = labelledQuantity(response, 'Available Quantity');
  const onHand = labelledQuantity(response, 'On-Hand Quantity');
  return available && onHand ? { available: available.quantity, onHand: onHand.quantity, uom: available.uom } : null;
};

/**
 * Client id of a popup the lines table's region holds, by the end of its id, such as the
 * warning a form opens for a quantity over what is available.
 */
export const linesPopupId = (form: InventoryForm, popup: string): string =>
  `${form.tableId.slice(0, form.tableId.lastIndexOf(':_ATp:'))}:${popup}`;

/**
 * Key of the row Add created: the one row a response shows that was not there before, which
 * the page selects. Null when Add created none.
 */
export const addedLineRow = (response: RichResponse, form: InventoryForm, known: string[]): string | null => {
  const fresh = parseRowKeys(response, form.tableId).filter(key => !known.includes(key));
  const [selected] = parseTableState(response, form.tableId).selectedRowKeys;
  return fresh.length === 1 && fresh[0] === selected ? (fresh[0] ?? null) : null;
};

/**
 * Controls a line shows beyond the fields the form's tool fills (`lineFields`, by their ids
 * within the row), such as the serial or lot numbers some items need.
 */
export const unexpectedLineControls = (
  fields: Record<string, string>,
  form: InventoryForm,
  row: string,
  lineFields: readonly string[],
): string[] => {
  const prefix = `${form.tableId}:${row}:`;
  const known = new Set(lineFields);
  return Object.keys(fields)
    .filter(name => name.startsWith(prefix))
    .map(name => name.slice(prefix.length))
    .filter(id => !known.has(id) && !id.startsWith(ITEM_SEARCH));
};

export const describeMessages = (messages: AdfMessage[]): string =>
  messages.map(message => (message.field ? `${message.field}: ${message.text}` : message.text)).join(' ');

/** How Fusion answered Submit. */
export type SubmitAnswer = { accepted: true } | { accepted: false; text: string };

/**
 * Judges Fusion's answer to Submit. A transaction it takes is answered with an empty form and
 * no message; a message, a dialog, or a form still holding lines is an answer that did not.
 */
export const judgeSubmitAnswer = (answer: RichResponse, form: InventoryForm): SubmitAnswer => {
  const problems = answer.messages.filter(
    message => message.severity !== 'info' && message.severity !== 'confirmation',
  );
  if (problems.length > 0) return { accepted: false, text: describeMessages(problems) };
  if (/findComponent\('[^']+'\)\.show\(\)/.test(answer.scripts)) {
    return { accepted: false, text: 'Oracle Fusion answered Submit with a dialog.' };
  }
  if (!answer.document.getElementById(`${form.tableId}::db`) || parseRowKeys(answer, form.tableId).length > 0) {
    return { accepted: false, text: `Oracle Fusion did not return an empty ${form.task} form after Submit.` };
  }
  return { accepted: true };
};

/** What became of one line before Submit. */
export type LineEntry =
  | {
      status: 'entered';
      uom: string;
      /** What the page showed available where the line takes or puts its stock; null when it showed nothing. */
      availability: Availability | null;
    }
  | { status: 'refused'; reason: string }
  | { status: 'not_entered' };

/** The form being filled in a window, with every control's value as the next request submits it. */
export interface FormSession {
  adfWindow: AdfWindow;
  form: InventoryForm;
  fields: Record<string, string>;
}

/** Fires an event in the form, taking up the controls the answer renders. */
export const send = async (session: FormSession, event: RichEvent): Promise<RichResponse> => {
  const response = await session.adfWindow.submit(event);
  Object.assign(session.fields, formFields(response, session.form));
  return response;
};

/** Sets a field and fires the event entering it, the value travelling with every later request too. */
export const enter = (
  session: FormSession,
  field: string,
  value: string,
  event: (field: string, fields: Record<string, string>) => RichEvent,
): Promise<RichResponse> => {
  session.fields[field] = value;
  return send(session, event(field, session.fields));
};

/**
 * The answers Fusion gave while one line was entered. An answer renders only the controls it
 * changed, so a field stands as the newest answer that rendered it left it.
 */
export interface LineAnswers {
  /** Enters a value in a field of the line, as `enter` does, and keeps Fusion's answer. */
  enter(
    field: string,
    value: string,
    event?: (field: string, fields: Record<string, string>) => RichEvent,
  ): Promise<RichResponse>;
  /** Whether a field is open for entry; closed when no answer has rendered it. */
  isOpen(field: string): boolean;
  /** The availability the newest answer showing one showed; null when none has. */
  availability(): Availability | null;
}

/** Starts keeping the answers to one line's entry. */
export const lineAnswers = (session: FormSession): LineAnswers => {
  const answers: RichResponse[] = [];
  const newestFirst = () => [...answers].reverse();
  return {
    enter: async (field, value, event = fieldChangeEvent) => {
      const shown = await enter(session, field, value, event);
      answers.push(shown);
      return shown;
    },
    isOpen: field => {
      for (const shown of newestFirst()) {
        const disabled = isDisabled(shown, field);
        if (disabled !== null) return !disabled;
      }
      return false;
    },
    availability: () =>
      newestFirst()
        .map(readAvailability)
        .find(found => found !== null) ?? null,
  };
};

/** Why Fusion refused a value, in the words of its message, naming the value when Fusion did not know it. */
export const refusalOf = (response: RichResponse, what: string, value: string, organization: string): string | null => {
  const refused = refusedBy(response);
  if (refused.length === 0) return null;
  if (refused.every(isUnknownValue)) return `Oracle Fusion has no ${what} ${value} in ${organization}.`;
  return describeMessages(refused);
};

export const sameText = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Enters one line on the row Add created for it. */
export type LineEnterer<L> = (session: FormSession, row: string, line: L) => Promise<LineEntry>;

/** A form's lines as far as they went, and Fusion's answer to Submit; null when Submit was not sent. */
export interface EnteredForm {
  lines: LineEntry[];
  answer: SubmitAnswer | null;
}

/**
 * Enters every line, each on a row of its own, and submits the form once Fusion took them
 * all. Entry stops at the first line refused, and then nothing is submitted. Nothing after
 * Submit throws: a failure there is recorded as the answer, since the transaction may have
 * posted.
 */
export const enterAndSubmit = async <L>(
  session: FormSession,
  lines: L[],
  describe: (line: L) => string,
  enterLine: LineEnterer<L>,
  report: StatusReporter,
): Promise<EnteredForm> => {
  const { form } = session;
  const entries: LineEntry[] = lines.map(() => ({ status: 'not_entered' }));
  const rows: string[] = [];
  for (const [index, line] of lines.entries()) {
    report(`Entering line ${index + 1} of ${lines.length}: ${describe(line)}`);
    const row = addedLineRow(await send(session, addLineEvent(form, session.fields)), form, rows);
    if (row === null) throw ToolError.internal(`Oracle Fusion did not add line ${index + 1} to the ${form.task} form.`);
    rows.push(row);
    const entry = await enterLine(session, row, line);
    entries[index] = entry;
    if (entry.status === 'refused') break;
  }

  const lastRow = rows.at(-1);
  if (entries.some(entry => entry.status !== 'entered') || lastRow === undefined) {
    return { lines: entries, answer: null };
  }

  const buttons = await send(session, showButtonsEvent(form, lastRow, session.fields));
  if (isDisabled(buttons, form.submitButton) !== false) {
    throw ToolError.internal(`Oracle Fusion did not enable Submit on the ${form.task} form.`);
  }

  report('Submitting');
  try {
    const answered = await session.adfWindow.submitPage(submitFormEvent(form, session.fields));
    session.fields = formFields(answered, form);
    return { lines: entries, answer: judgeSubmitAnswer(answered, form) };
  } catch (error) {
    return {
      lines: entries,
      answer: { accepted: false, text: `No readable answer from Oracle Fusion after Submit: ${messageOf(error)}` },
    };
  }
};

/** When a form's transaction is dated, as the form showed it and as `YYYY-MM-DD HH:mm`. */
export interface FormDate {
  organization: string;
  date: string;
  /** Null when the date's pattern could not be read. */
  dateTime: string | null;
}

export const formDate = (form: InventoryForm): FormDate => ({
  organization: form.organization,
  date: form.date,
  dateTime: parseDisplayDateTime(form.date, form.datePattern),
});

/** One task's forms, filled one at a time in a background window kept between them. */
export interface FormTask {
  /**
   * Opens a fresh form of the task, checks it is in the organization given, and hands it to
   * `fill`. Leaves the form afterwards with Cancel, discarding whatever was not submitted, so
   * the window waits on the work area. When the window has closed on the server before
   * `fill` is done, the whole fill runs again in a new window; `fill` must therefore not
   * throw once it has submitted.
   */
  run<T>(
    organization: string,
    fill: (session: FormSession, report: StatusReporter) => Promise<T>,
    report: StatusReporter,
  ): Promise<T>;
}

/** A background window kept between forms, with the task link that opens a form in it. */
interface KeptWindow {
  adfWindow: AdfWindow;
  task: TaskLink;
}

export const createFormTask = (task: string, components: FormComponents): FormTask => {
  let kept: KeptWindow | null = null;
  const enqueue = createOperationQueue(`Waiting for the previous ${task}`);

  /**
   * Opens a fresh form, in the kept window when there is one. The form carries the time it
   * opens as the transaction's date, so every transaction starts on a form of its own.
   */
  const openForm = async (report: StatusReporter): Promise<{ adfWindow: AdfWindow; page: RichResponse }> => {
    if (!kept) {
      report(`Opening ${task}`);
      const adfWindow = await openWindow();
      const tile = findHomeTile(adfWindow.homeHtml, inventoryWorkArea(), INVENTORY_WORK_AREA_SETTING_LABEL);
      kept = { adfWindow, task: await findTaskLink(adfWindow, tile, INVENTORY_TASKS, task) };
    }
    return { adfWindow: kept.adfWindow, page: await openTaskLink(kept.adfWindow, kept.task) };
  };

  const fillOnce = async <T>(
    organization: string,
    fill: (session: FormSession, report: StatusReporter) => Promise<T>,
    report: StatusReporter,
  ): Promise<T> => {
    const { adfWindow, page } = await openForm(report);
    const form = readInventoryForm(page, task, components);
    const session: FormSession = { adfWindow, form, fields: formFields(page, form) };
    try {
      if (!sameText(form.organization, organization)) {
        throw ToolError.validation(
          `Oracle Fusion has organization ${form.organization} selected, not ${organization}. ${task} works in ` +
            'the organization selected for the work area; change it in Fusion first.',
        );
      }
      return await fill(session, report);
    } finally {
      await leaveTab(adfWindow, clickEvent(form.cancelButton, session.fields)).catch(() => {
        // The window's page is in an unknown state; the next form opens in a new window.
        kept = null;
      });
    }
  };

  return {
    run: (organization, fill, report) =>
      enqueue(async stage => {
        try {
          return await fillOnce(organization, fill, stage);
        } catch (error) {
          kept = null;
          if (!(error instanceof WindowClosedError)) throw error;
        }
        try {
          return await fillOnce(organization, fill, stage);
        } catch (error) {
          kept = null;
          if (error instanceof WindowClosedError) {
            throw ToolError.internal(
              'Oracle Fusion closed the background window twice in a row — reload the Fusion tab.',
            );
          }
          throw error;
        }
      }, report),
  };
};
