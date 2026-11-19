import { describe, expect, test } from 'vitest';
import type { RichResponse } from './adf-protocol.js';
import { type FormSession, readInventoryForm } from './inventory-form.js';
import type { PostedTransaction } from './inventory-transactions.js';
import {
  enterLine,
  fillTransfer,
  lineFieldId,
  matchPostedPairs,
  TRANSFER_COMPONENTS,
  TRANSFER_TASK,
  type TransferLine,
} from './subinventory-transfer.js';
import {
  AP,
  availabilityHtml,
  errorMessage,
  formPage,
  popupBinding,
  ROW,
  respond,
  TABLE,
} from './testing/inventory-form-page.js';
import { scriptedWindow } from './testing/scripted-window.js';

const form = readInventoryForm(
  formPage({ viewId: '/SubinventoryXferFlow/SubinvXferDefaults', typeId: 'subInvTypeId', dateId: 'subinvTxnDate' }),
  TRANSFER_TASK,
  TRANSFER_COMPONENTS,
);

const session = (responses: RichResponse[]) => {
  const scripted = scriptedWindow(responses);
  const formSession: FormSession = { adfWindow: scripted.adfWindow, form, fields: {} };
  return { ...scripted, formSession };
};

describe('the transfer form', () => {
  test('is read with the page’s own ids', () => {
    expect(form).toMatchObject({
      typeField: `${AP}:subInvTypeId`,
      tableId: TABLE,
      dateField: `${AP}:subinvTxnDate`,
      task: 'Create Subinventory Transfer',
    });
    expect(lineFieldId(form, '1', 'fromLocator')).toBe(`${TABLE}:1:kf1CS`);
  });

  test('refuses to go on when Fusion refuses the transfer type', async () => {
    const { formSession, events } = session([
      respond('', errorMessage('Invalid value: Subinventory Transfer.', 'Type')),
    ]);
    await expect(fillTransfer(formSession, [], () => {})).rejects.toThrow(
      'Oracle Fusion refused the Subinventory Transfer type: Type: Invalid value: Subinventory Transfer.',
    );
    expect(events.map(event => event.fields?.[`${AP}:subInvTypeId`])).toEqual(['Subinventory Transfer']);
  });
});

describe('matchPostedPairs', () => {
  const line: TransferLine = {
    item: '1515-FIL',
    fromSubinventory: 'SALESFLOOR',
    fromLocator: 'P03.02',
    toSubinventory: 'BACKSTOCK',
    toLocator: '101.01.00',
    quantity: 1,
  };
  const posted = (
    id: string,
    date: string,
    subinventory: string,
    locator: string,
    quantity: number,
  ): PostedTransaction => ({ id, date, item: '1515-FIL', subinventory, locator, quantity, sourceReference: '' });

  const out = posted('575284', '2026-11-16 14:27:11', 'SALESFLOOR', 'P03.02', -1);
  const into = posted('575285', '2026-11-16 14:27:11', 'BACKSTOCK', '101.01.00', 1);
  const returnOut = posted('575904', '2026-11-16 14:29:15', 'BACKSTOCK', '101.01.00', -1);
  const returnIn = posted('575905', '2026-11-16 14:29:15', 'SALESFLOOR', 'P03.02', 1);

  test('finds the pair a line posted: out of the source and into the destination at the same moment', () => {
    expect(matchPostedPairs([line], [returnIn, out, returnOut, into], '2026-11-16 14:27')).toEqual([
      { from: out, to: into },
    ]);
  });

  test('ignores transactions dated before the form opened', () => {
    expect(matchPostedPairs([line], [out, into], '2026-11-16 14:28')).toEqual([null]);
  });

  test('gives each transaction to one line only', () => {
    const second = posted('575300', '2026-11-16 14:27:11', 'SALESFLOOR', 'P03.02', -1);
    const secondIn = posted('575301', '2026-11-16 14:27:11', 'BACKSTOCK', '101.01.00', 1);
    expect(matchPostedPairs([line, line, line], [out, into, second, secondIn], '2026-11-16 14:27')).toEqual([
      { from: out, to: into },
      { from: second, to: secondIn },
      null,
    ]);
  });

  test('requires the same quantity, locators and item, in any letter case', () => {
    expect(matchPostedPairs([{ ...line, quantity: 2 }], [out, into], '2026-11-16 14:27')).toEqual([null]);
    expect(matchPostedPairs([{ ...line, toLocator: '101.01.01' }], [out, into], '2026-11-16 14:27')).toEqual([null]);
    expect(matchPostedPairs([{ ...line, item: '1515-fil' }], [out, into], '2026-11-16 14:27')).toEqual([
      { from: out, to: into },
    ]);
  });
});

describe('enterLine', () => {
  const line: TransferLine = {
    item: '1515-FIL',
    fromSubinventory: 'SALESFLOOR',
    fromLocator: 'P03.02',
    toSubinventory: 'BACKSTOCK',
    toLocator: '101.01.00',
    quantity: 1,
  };

  /** A response enabling the line field named, with any more HTML and script. */
  const enabling = (field: string, html = '', script = '') =>
    respond(html, `new AdfRichInputText('${ROW}:${field}',{'autoSubmit':true})${script ? `,${script}` : ''}`);

  const accepted = (available = 4) => [
    enabling('subinventoryCodeId', `<input name="${ROW}:transactionUnitOfMeasureId" value="EACH">`),
    enabling('kf1CS'),
    enabling('transferSubinventoryId', availabilityHtml(available)),
    enabling('kf2CS'),
    enabling('txnQty'),
    respond(''),
  ];

  test('enters every field in order and reads the availability at the source locator', async () => {
    const { formSession, events } = session(accepted());
    expect(await enterLine(formSession, '0', line, new Map())).toEqual({
      status: 'entered',
      uom: 'EACH',
      availability: { available: 4, onHand: 4, uom: 'EACH' },
    });
    expect(events.map(event => event.source)).toEqual([
      `${ROW}:ip1:lovTxtId`,
      `${ROW}:subinventoryCodeId`,
      `${ROW}:kf1CS`,
      `${ROW}:transferSubinventoryId`,
      `${ROW}:kf2CS`,
      `${ROW}:txnQty`,
    ]);
    expect(events.at(-1)?.fields).toMatchObject({
      [`${ROW}:ip1:lovTxtId`]: '1515-FIL',
      [`${ROW}:kf2CS`]: '101.01.00',
      [`${ROW}:txnQty`]: '1',
    });
  });

  test('refuses an item Fusion does not take: the source subinventory stays locked', async () => {
    const locked = respond('', `new AdfRichInputComboboxListOfValues('${ROW}:subinventoryCodeId',{'disabled':true})`);
    const { formSession, events } = session([locked]);
    expect(await enterLine(formSession, '0', line, new Map())).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no item 1515-FIL in GA0081.',
    });
    expect(events).toHaveLength(1);
  });

  test('refuses an unknown subinventory with the subinventory named', async () => {
    const [item] = accepted();
    const invalid = respond('', errorMessage('Invalid value: SALESFLOR.', 'Subinventory'));
    const { formSession } = session([item as RichResponse, invalid]);
    expect(await enterLine(formSession, '0', { ...line, fromSubinventory: 'SALESFLOR' }, new Map())).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no subinventory SALESFLOR in GA0081.',
    });
  });

  test('refuses a locator Fusion answers by opening its search', async () => {
    const [item, subinventory] = accepted();
    const searched = respond('', popupBinding(`${ROW}:kf1SPOP`));
    const { formSession } = session([item as RichResponse, subinventory as RichResponse, searched]);
    expect(await enterLine(formSession, '0', { ...line, fromLocator: 'P03.99' }, new Map())).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no locator P03.99 in subinventory SALESFLOOR.',
    });
  });

  test('refuses more than the source has available, counting earlier lines from it', async () => {
    const drawn = new Map([[JSON.stringify(['1515-FIL', 'SALESFLOOR', 'P03.02']), 3]]);
    const { formSession, events } = session(accepted(4).slice(0, 3));
    expect(await enterLine(formSession, '0', { ...line, quantity: 2 }, drawn)).toEqual({
      status: 'refused',
      reason:
        '4 EACH of 1515-FIL is available at SALESFLOOR P03.02 (4 on hand); this line asks for 2 after earlier ' +
        'lines took 3.',
    });
    expect(events).toHaveLength(3);
  });

  test('refuses an item that asks for more than a quantity, such as serial numbers', async () => {
    const withSerial = enabling(
      'subinventoryCodeId',
      `<input name="${ROW}:transactionUnitOfMeasureId" value="EACH"><input name="${ROW}:startSerialId" value="">`,
    );
    const { formSession } = session([withSerial]);
    const entry = await enterLine(formSession, '0', line, new Map());
    expect(entry).toMatchObject({ status: 'refused', reason: expect.stringContaining('(startSerialId)') });
  });
});
