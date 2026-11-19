import { describe, expect, test } from 'vitest';
import { completedTransactionCriteria } from './inventory-transactions.js';
import { type QueryPanel, searchEvent, unappliedCriteria } from './search-page.js';

const LABELS = [
  'Organization',
  'Item',
  'Item Description Operator',
  'Item Description',
  'From Transaction Date',
  'To Transaction Date',
  'Subinventory',
  'Source Type',
  'Transaction Type',
  'Transaction Action',
];
const DESCRIPTION = 'q:value3';

/** The Review Completed Transactions panel, left open as it is after a search that found nothing. */
const openPanel = (values: Record<string, string>): QueryPanel => ({
  id: 'q',
  collapsed: false,
  values,
  fieldsByLabel: new Map(LABELS.map((label, index) => [label, `q:value${index}`])),
  datePatterns: new Map([
    ['q:value4', 'M/d/yy'],
    ['q:value5', 'M/d/yy'],
  ]),
  checkboxValues: new Map(),
  choices: new Map(),
  addableFields: new Map(),
});

describe('completedTransactionCriteria', () => {
  const day = {
    organization: 'GA0081',
    itemDescriptionOperator: 'STARTSWITH',
    dateFrom: '2026-11-19',
    dateTo: '2026-11-19',
  };

  test('takes an item with nothing in the range as an empty result, though the page fills in its description', () => {
    const criteria = completedTransactionCriteria({ ...day, item: '1515-FIL' });
    const sent = searchEvent(openPanel({}), criteria);
    const shown = openPanel({ ...sent.fields, [DESCRIPTION]: 'NAPA Gold Engine Oil Filter' });
    expect(unappliedCriteria(sent, shown, criteria)).toEqual([]);
  });

  test('still catches a description the search ran without when no item is given', () => {
    const criteria = completedTransactionCriteria({ ...day, itemDescription: 'Rotor' });
    const sent = searchEvent(openPanel({}), criteria);
    const shown = openPanel({ ...sent.fields, [DESCRIPTION]: 'Brake' });
    expect(unappliedCriteria(sent, shown, criteria)).toEqual([
      { label: 'Item Description', sent: 'Rotor', shown: 'Brake' },
    ]);
  });
});
