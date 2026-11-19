import { ToolError } from '@opentabs-dev/plugin-sdk';
import { type RichResponse, richEvent, VIEWPORT_ROWS } from './adf-protocol.js';
import type { AdfWindow, RichEvent } from './adf-window.js';
import { type FlatTable, parseFlatTable } from './flat-table.js';
import { findDialog } from './row-actions.js';
import { parseQueryPanel, searchEvent } from './search-page.js';

/**
 * The lookup dialog of a search field ("Search and Select"): a query panel of its own
 * whose results list the values the field accepts. It finds values by part of their text,
 * which the search field itself does not; the field then takes the full value found.
 *
 * Its components are named after the field: `<field>::_afrLovInternalQueryId` is its query
 * panel and `<field>_afrLovInternalTableId` its results table.
 */

export const lookupPanelId = (field: string): string => `${field}::_afrLovInternalQueryId`;
export const lookupTableId = (field: string): string => `${field}_afrLovInternalTableId`;

/**
 * Events that open a field's lookup dialog, in order: the field's "Search..." command and
 * the popup launch that renders the dialog.
 */
export const openLookupEvents = (field: string, fields: Record<string, string>): RichEvent[] => [
  {
    source: field,
    payload: richEvent('lovInternal', { action: 'click' }),
    fields,
    deltas: `{${field}lovPopupId={_shown=}}`,
  },
  {
    source: field,
    payload: richEvent('launchPopup'),
    fields,
    deltas: `{${field}::dropdownPopup={_shown=},${field}::dropdownPopup::dropDownContent={viewportSize=2,rows=1}}`,
  },
];

/**
 * Event that switches the dialog's query panel to its advanced mode, which adds an operator
 * to each criterion so a value can be matched by the text it contains.
 */
export const advancedLookupEvent = (field: string, fields: Record<string, string>): RichEvent => ({
  source: lookupPanelId(field),
  payload: richEvent('queryOperation', { operation: 'MODE_CHANGE' }),
  fields,
  deltas: `{${field}={_shown=${field}},${field}lovPopupId={_shown=${field}lovPopupId}}`,
});

/** Client state that makes the dialog's results table render every match at once. */
export const lookupViewportDeltas = (field: string): string =>
  `{${lookupTableId(field)}={viewportSize=${VIEWPORT_ROWS}}}`;

/** Event that closes the dialog without choosing a value, leaving the field as it was. */
export const closeLookupEvent = (field: string, fields: Record<string, string>): RichEvent => ({
  source: field,
  payload: richEvent('lovInternalpopupclosed', { operation: 'CANCEL' }),
  fields,
  deltas: `{${field}={_shown=},${field}lovPopupId={_shown=}}`,
});

/** Fusion's wildcard: a lookup criterion holding it matches every value. */
const EVERY_VALUE = '%';

/**
 * Lists every value a field's lookup dialog finds, with the columns it shows beside each.
 * The dialog asks for at least one criterion, so the one labelled `valueLabel`, which holds
 * the field's own value, is searched with Fusion's wildcard. The dialog is closed without
 * choosing a value, so the field keeps its own.
 */
export const listLookupValues = async (
  adfWindow: AdfWindow,
  field: string,
  fields: Record<string, string>,
  valueLabel: string,
): Promise<Pick<FlatTable, 'headings' | 'rows'>> => {
  let opened: RichResponse | null = null;
  for (const event of openLookupEvents(field, fields)) opened = await adfWindow.submit(event);
  if (!opened || !findDialog(opened)) {
    throw ToolError.internal(`The Oracle Fusion field ${field} did not open a lookup dialog.`);
  }
  const advanced = await adfWindow.submit(advancedLookupEvent(field, fields));
  const panel = parseQueryPanel(advanced, lookupPanelId(field));
  if (!panel) throw ToolError.internal(`The Oracle Fusion lookup of ${field} has no search panel.`);

  const query = searchEvent(panel, [{ label: valueLabel, text: EVERY_VALUE }]);
  const answer = await adfWindow.submit({
    ...query,
    fields: { ...fields, ...query.fields },
    deltas: lookupViewportDeltas(field),
  });
  await adfWindow.submit(closeLookupEvent(field, { ...fields, ...panel.values }));

  const refused = answer.messages.filter(message => message.severity !== 'info' && message.severity !== 'confirmation');
  if (refused.length > 0) {
    throw ToolError.internal(
      `Oracle Fusion refused the lookup of ${valueLabel}: ${refused.map(message => message.text).join(' ')}`,
    );
  }
  const table = parseFlatTable(answer, lookupTableId(field));
  if (table.rowCount !== null && table.rows.length !== table.rowCount) {
    throw ToolError.internal(
      `The Oracle Fusion lookup of ${valueLabel} holds ${table.rowCount} values but returned ${table.rows.length}.`,
    );
  }
  return { headings: table.headings, rows: table.rows };
};
