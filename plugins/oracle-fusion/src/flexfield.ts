import { ToolError } from '@opentabs-dev/plugin-sdk';
import {
  type AdfMessage,
  escapeRegExp,
  opensPopup,
  type RichResponse,
  richEvent,
  viewportDeltas,
} from './adf-protocol.js';
import type { AdfWindow, RichEvent } from './adf-window.js';
import { clickEvent } from './detail-page.js';
import { parseFlatTable } from './flat-table.js';
import { controlValues } from './row-actions.js';

/**
 * Key flexfields: values made of segments, such as a locator (row, rack, shelf), an account
 * alias or a general ledger account. A form shows one as a single text field, `<base>CS`,
 * that takes the segments joined by the flexfield's delimiter. Beside it an icon,
 * `<base>KBIMG`, opens a search popup, `<base>SPOP`: a criterion for each segment, a Search
 * button `<base>QRBT`, a table of the combinations found `<base>SPOP_kffResultTable`, and a
 * Cancel button `<base>CNL`.
 *
 * Fusion answers a combination it does not know either with a message or by opening that
 * search with the segments entered, and the field keeps the value it had.
 */

const COMBINATION_SUFFIX = 'CS';

const baseOf = (field: string): string => {
  if (!field.endsWith(COMBINATION_SUFFIX)) {
    throw ToolError.internal(`The Oracle Fusion field ${field} is not a flexfield.`);
  }
  return field.slice(0, -COMBINATION_SUFFIX.length);
};

const searchPopupOf = (field: string): string => `${baseOf(field)}SPOP`;

/** Whether a response opened a flexfield's search, as Fusion does for a combination it does not know. */
export const opensFlexfieldSearch = (response: RichResponse, field: string): boolean =>
  opensPopup(response, searchPopupOf(field));

/** Labels of a flexfield's segments, in order, as a response that opened its search set them up. */
export const flexfieldSegments = (response: RichResponse, field: string): string[] =>
  [
    ...response.scripts.matchAll(
      new RegExp(
        `new AdfRich\\w+\\('${escapeRegExp(searchPopupOf(field))}_queryreal:value\\d+',\\{[^}]*?'label':'([^']*)'`,
        'g',
      ),
    ),
  ].map(match => (match[1] ?? '').trim());

/** Event that opens a flexfield's search popup. */
export const openFlexfieldSearchEvent = (field: string, fields: Record<string, string>): RichEvent =>
  clickEvent(`${baseOf(field)}KBIMG`, fields);

/**
 * Event that runs a flexfield's search with the criteria in the fields given. It is processed
 * under the popup, or the server runs the search with the criteria it had before.
 */
export const flexfieldSearchEvent = (field: string, fields: Record<string, string>): RichEvent => ({
  source: `${baseOf(field)}QRBT`,
  payload: richEvent('action'),
  fields,
  process: searchPopupOf(field),
  deltas: viewportDeltas(`${searchPopupOf(field)}_kffResultTable`),
});

/** Event that closes a flexfield's search without choosing a combination. */
export const closeFlexfieldSearchEvent = (field: string, fields: Record<string, string>): RichEvent =>
  clickEvent(`${baseOf(field)}CNL`, fields);

const refusals = (response: RichResponse): AdfMessage[] =>
  response.messages.filter(message => message.severity !== 'info' && message.severity !== 'confirmation');

/**
 * Opens a flexfield's search, hands the answer to `read`, and closes the search again, so
 * the field keeps its value.
 */
const withSearchOpen = async <T>(
  adfWindow: AdfWindow,
  field: string,
  fields: Record<string, string>,
  read: (opened: RichResponse, criteria: Record<string, string>) => Promise<T>,
): Promise<T> => {
  const opened = await adfWindow.submit(openFlexfieldSearchEvent(field, fields));
  if (!opensFlexfieldSearch(opened, field)) {
    throw ToolError.internal(`The Oracle Fusion field ${field} did not open its search.`);
  }
  const criteria = Object.fromEntries(
    Object.keys(controlValues(opened.document.documentElement))
      .filter(name => name.startsWith(searchPopupOf(field)))
      .map(name => [name, '']),
  );
  try {
    return await read(opened, criteria);
  } finally {
    await adfWindow.submit(closeFlexfieldSearchEvent(field, { ...fields, ...criteria }));
  }
};

/** Reads the labels of a flexfield's segments from its search. */
export const readFlexfieldSegments = (
  adfWindow: AdfWindow,
  field: string,
  fields: Record<string, string>,
): Promise<string[]> => withSearchOpen(adfWindow, field, fields, async opened => flexfieldSegments(opened, field));

/**
 * Lists every combination a flexfield accepts, through its search with every segment left
 * blank, as the search's results show each one.
 */
export const listFlexfieldValues = (
  adfWindow: AdfWindow,
  field: string,
  fields: Record<string, string>,
): Promise<string[]> =>
  withSearchOpen(adfWindow, field, fields, async (_opened, criteria) => {
    const found = await adfWindow.submit(flexfieldSearchEvent(field, { ...fields, ...criteria }));
    const refused = refusals(found);
    if (refused.length > 0) {
      throw ToolError.internal(
        `Oracle Fusion refused the search of ${field}: ${refused.map(message => message.text).join(' ')}`,
      );
    }
    const table = parseFlatTable(found, `${searchPopupOf(field)}_kffResultTable`);
    if (table.rowCount !== null && table.rows.length !== table.rowCount) {
      throw ToolError.internal(
        `The Oracle Fusion search of ${field} holds ${table.rowCount} combinations but returned ${table.rows.length}.`,
      );
    }
    return table.rows.map(row => row.join(' ').trim()).filter(Boolean);
  });
