import { describe, expect, test } from 'vitest';
import { parsePageResponse, parseRichResponse, type RichResponse } from './adf-protocol.js';
import {
  addedLineRow,
  addLineEvent,
  chooseTypeEvent,
  enterItemEvent,
  enterLine,
  type FormSession,
  isDisabled,
  judgeSubmitAnswer,
  lineChangeEvent,
  lineFieldId,
  matchPostedPairs,
  opensLocatorSearch,
  type PostedTransaction,
  readAvailability,
  readTransferForm,
  showButtonsEvent,
  submitTransferEvent,
  type TransferLine,
  unexpectedLineControls,
} from './subinventory-transfer.js';
import { scriptedWindow } from './testing/scripted-window.js';

const REGION = 'pt1:_FOr1:1:_FONSr2:0:MAnt2';
const AP = `${REGION}:1:pt1:ap1`;
const TABLE = `${AP}:AT1:_ATp:table1`;
const ROW = `${TABLE}:0`;

const respond = (html: string, script = ''): RichResponse => {
  const response = parseRichResponse(
    `<?xml version="1.0" ?>\n<content action="/x"><fragment><![CDATA[${html}]]></fragment>` +
      `<script><![CDATA[${script}]]></script></content>`,
  );
  if (!response) throw new Error('fixture is not a rich response');
  return response;
};

/** The lines table's body: its rows' keys, the selected one, and how many it holds. */
const linesBody = (keys: string[], selected?: string) =>
  `<div id="${TABLE}::db"><table _rowCount="${keys.length}" _startRow="0" _selState="{${selected === undefined ? '' : `'${selected}':1`}}">` +
  keys.map(key => `<tr _afrRK="${key}"><td>${key}</td></tr>`).join('') +
  '</table></div>';

const PAGE_SCRIPT = [
  `new AdfRichRegion('${REGION}',{'viewId':'/SubinventoryXferFlow/SubinvXferDefaults'})`,
  `new AdfRichToolbar('${AP}:SPtb1',{'styleClass':'x2sg'})`,
  `new AdfRichCommandButton('${AP}:cb1',{'disabled':true})`,
  `new AdfRichCommandToolbarButton('${AP}:SPc',{'immediate':true})`,
  `new AdfRichInputDate('${AP}:subinvTxnDate',{'readOnly':true,'converter':new TrDateTimeConverter('M/d/yy h:mm a',null,'11/29/17 10:45 AM','DATE')})`,
  `new AdfRichInputComboboxListOfValues('${AP}:subInvTypeId',{'label':'Type','required':true,'autoSubmit':true})`,
  `new AdfRichCommandToolbarButton('${AP}:AT1:_ATp:create',{'disabled':true})`,
  `new AdfRichTable('${TABLE}',{'rowSelection':'single'})`,
].join(',');

const PAGE_HTML =
  '<table><tr><td><label>Inventory Organization</label></td><td><table><tr><td>' +
  '<a id="pt1:_FOTsr2:0:cl1"><span>GA0081</span></a></td></tr></table></td></tr></table>' +
  `<table><tr id="${AP}:subinvTxnDate"><td><label>Date</label></td>` +
  `<td><span id="${AP}:subinvTxnDate::content">11/16/26 2:51 PM</span></td></tr></table>` +
  `<input name="${AP}:subInvTypeId" value=""><input name="pt1:_UISsearch" value="x">` +
  linesBody([]);

const page = respond(PAGE_HTML, PAGE_SCRIPT);
const form = readTransferForm(page);

describe('readTransferForm', () => {
  test('reads the page’s controls, organization and date', () => {
    expect(form).toEqual({
      typeField: `${AP}:subInvTypeId`,
      tableId: TABLE,
      addButton: `${AP}:AT1:_ATp:create`,
      submitButton: `${AP}:cb1`,
      pageToolbar: `${AP}:SPtb1`,
      cancelButton: `${AP}:SPc`,
      dateField: `${AP}:subinvTxnDate`,
      region: REGION,
      organization: 'GA0081',
      date: '11/16/26 2:51 PM',
      datePattern: 'M/d/yy h:mm a',
    });
  });

  test('refuses a page missing a part the transfer is entered with', () => {
    const partial = respond(
      PAGE_HTML,
      PAGE_SCRIPT.replace(`new AdfRichCommandButton('${AP}:cb1',{'disabled':true}),`, ''),
    );
    expect(() => readTransferForm(partial)).toThrow(
      'The Oracle Fusion Create Subinventory Transfer page has no Submit button.',
    );
    expect(() => readTransferForm(respond('<div></div>', PAGE_SCRIPT))).toThrow(/shows no organization or date/);
  });
});

describe('transfer events', () => {
  const fields = { [`${AP}:subInvTypeId`]: '' };

  test('chooses the type through the field, which submits itself', () => {
    expect(chooseTypeEvent(form, fields)).toEqual({
      source: `${AP}:subInvTypeId`,
      payload:
        '<m xmlns="http://oracle.com/richClient/comm"><k v="autoSubmit"><b>1</b></k>' +
        '<k v="suppressMessageShow"><s>true</s></k><k v="type"><s>valueChange</s></k></m>',
      fields: { [`${AP}:subInvTypeId`]: 'Subinventory Transfer' },
    });
  });

  test('adds a line under the lines table’s toolbar', () => {
    expect(addLineEvent(form, fields)).toMatchObject({
      source: `${AP}:AT1:_ATp:create`,
      payload: '<m xmlns="http://oracle.com/richClient/comm"><k v="type"><s>action</s></k></m>',
      process: `${AP}:AT1:_ATp`,
    });
  });

  test('enters an item as the item field’s own custom event', () => {
    expect(enterItemEvent(lineFieldId(form, '0', 'item'), '1515-FIL', fields)).toEqual({
      source: `${ROW}:ip1:lovTxtId`,
      payload:
        '<m xmlns="http://oracle.com/richClient/comm"><k v="_custom"><b>1</b></k>' +
        '<k v="filterString"><s>1515-FIL</s></k><k v="immediate"><b>1</b></k>' +
        '<k v="type"><s>lovInternalTab</s></k></m>',
      fields,
    });
  });

  test('enters the other line fields as changes that submit themselves', () => {
    expect(lineChangeEvent(lineFieldId(form, '1', 'fromLocator'), fields)).toMatchObject({
      source: `${TABLE}:1:kf1CS`,
      payload: expect.stringContaining('<s>valueChange</s>'),
    });
  });

  test('re-renders the button bar through a line’s selection, then submits with the button', () => {
    expect(showButtonsEvent(form, '1', fields)).toEqual({
      source: TABLE,
      payload: '<m xmlns="http://oracle.com/richClient/comm"><k v="type"><s>selection</s></k></m>',
      fields,
      render: `${AP}:SPtb1`,
      deltas: `{${TABLE}={selectedRowKeys=1}}`,
    });
    expect(submitTransferEvent(form, fields)).toMatchObject({ source: `${AP}:cb1`, fields });
  });
});

describe('reading the page’s answers', () => {
  test('tells an enabled component from a disabled one and from one not rendered', () => {
    const answer = respond(
      '',
      `new AdfRichInputText('${ROW}:kf1CS',{'simple':true,'disabled':true,'autoSubmit':true}),` +
        `new AdfRichCommandButton('${AP}:cb1'),new AdfRichInputText('${ROW}:txnQty',{'autoSubmit':true})`,
    );
    expect(isDisabled(answer, `${ROW}:kf1CS`)).toBe(true);
    expect(isDisabled(answer, `${AP}:cb1`)).toBe(false);
    expect(isDisabled(answer, `${ROW}:txnQty`)).toBe(false);
    expect(isDisabled(answer, `${ROW}:kf2CS`)).toBeNull();
  });

  test('recognises the locator search Fusion opens for a locator it does not know', () => {
    const searched = respond(
      '',
      `var popup = AdfPage.PAGE.findComponent('${ROW}:kf1SPOP');if (popup) { var peer = popup.getPeer();peer.bind(popup)}`,
    );
    expect(opensLocatorSearch(searched, `${ROW}:kf1CS`)).toBe(true);
    expect(opensLocatorSearch(searched, `${ROW}:kf2CS`)).toBe(false);
    expect(opensLocatorSearch(respond('', `new AdfRichPopup('${ROW}:kf1SPOP',{})`), `${ROW}:kf1CS`)).toBe(false);
  });

  const availability = (available: string, onHand: string) =>
    respond(
      ['Available Quantity', 'On-Hand Quantity']
        .map(
          (label, index) =>
            `<table><tr><td><label>${label}</label></td><td><table><tr><td>${index === 0 ? available : onHand}</td>` +
            '<td>EACH</td></tr></table></td></tr></table>',
        )
        .join(''),
    );

  test('reads the availability shown for the line', () => {
    expect(readAvailability(availability('4', '1,200'))).toEqual({ available: 4, onHand: 1200, uom: 'EACH' });
    expect(
      readAvailability(respond('<table><tr><td><label>Available Quantity</label></td><td></td></tr></table>')),
    ).toBeNull();
  });

  test('finds the row Add created: the new one, which the page selects', () => {
    expect(addedLineRow(respond(linesBody(['0'], '0')), form, [])).toBe('0');
    expect(addedLineRow(respond(linesBody(['1', '0'], '1')), form, ['0'])).toBe('1');
    expect(addedLineRow(respond(linesBody(['0'], '0')), form, ['0'])).toBeNull();
    expect(addedLineRow(respond(linesBody(['1', '0'], '0')), form, ['0'])).toBeNull();
  });

  test('names controls a line shows beyond the fields entered, ignoring the item field’s own search', () => {
    const fields = {
      [`${ROW}:ip1:lovTxtId`]: '1515-FIL',
      [`${ROW}:ip1:Popup1:0:Advan1:0:efqrp:value00`]: '',
      [`${ROW}:txnQty`]: '',
      [`${TABLE}:1:startSerialId`]: '',
    };
    expect(unexpectedLineControls(fields, form, '0')).toEqual([]);
    expect(unexpectedLineControls({ ...fields, [`${ROW}:startSerialId`]: '' }, form, '0')).toEqual(['startSerialId']);
  });

  const answered = (body: string, script = '') =>
    parsePageResponse(
      `<html><body><form id="f1" action="/fscmUI/faces/FuseWelcome?_adf.ctrl-state=x_9">` +
        `<input type="hidden" name="javax.faces.ViewState" value="!2">${body}</form>` +
        `<script>${script}</script></body></html>`,
    );

  test('takes an empty form with no message as Fusion accepting Submit', () => {
    const fresh = answered(`<h1>Create Subinventory Transfer</h1>${linesBody([])}`);
    if (!fresh) throw new Error('fixture is not a page');
    expect(judgeSubmitAnswer(fresh, form)).toEqual({ accepted: true });
  });

  test('takes a message, a dialog or lines left on the form as Submit not accepted', () => {
    const refused = answered(
      linesBody(['0'], '0'),
      "AdfPage.PAGE.addMessage(null,new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'Insufficient quantity.',null,null))",
    );
    const asked = answered(linesBody([]), "AdfPage.PAGE.findComponent('r:warn').show();");
    const kept = answered(linesBody(['0'], '0'));
    if (!(refused && asked && kept)) throw new Error('fixture is not a page');
    expect(judgeSubmitAnswer(refused, form)).toEqual({ accepted: false, text: 'Insufficient quantity.' });
    expect(judgeSubmitAnswer(asked, form)).toEqual({
      accepted: false,
      text: 'Oracle Fusion answered Submit with a dialog.',
    });
    expect(judgeSubmitAnswer(kept, form)).toEqual({
      accepted: false,
      text: 'Oracle Fusion did not return an empty transfer form after Submit.',
    });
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
  ): PostedTransaction => ({ id, date, item: '1515-FIL', subinventory, locator, quantity });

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

  const availabilityHtml = (available: number) =>
    ['Available Quantity', 'On-Hand Quantity']
      .map(
        label =>
          `<table><tr><td><label>${label}</label></td><td><table><tr><td>${available}</td><td>EACH</td>` +
          '</tr></table></td></tr></table>',
      )
      .join('');

  const accepted = (available = 4) => [
    enabling('subinventoryCodeId', `<input name="${ROW}:transactionUnitOfMeasureId" value="EACH">`),
    enabling('kf1CS'),
    enabling('transferSubinventoryId', availabilityHtml(available)),
    enabling('kf2CS'),
    enabling('txnQty'),
    respond(''),
  ];

  const session = (responses: RichResponse[]) => {
    const scripted = scriptedWindow(responses);
    const formSession: FormSession = { adfWindow: scripted.adfWindow, form, fields: {} };
    return { ...scripted, formSession };
  };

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
    const invalid = respond(
      '',
      "AdfPage.PAGE.addMessage('x',new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'Invalid value: SALESFLOR.',null,null),'Subinventory')",
    );
    const { formSession } = session([item as RichResponse, invalid]);
    expect(await enterLine(formSession, '0', { ...line, fromSubinventory: 'SALESFLOR' }, new Map())).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no subinventory SALESFLOR in GA0081.',
    });
  });

  test('refuses a locator Fusion answers by opening its search', async () => {
    const [item, subinventory] = accepted();
    const searched = respond(
      '',
      `var popup = AdfPage.PAGE.findComponent('${ROW}:kf1SPOP');if (popup) { var peer = popup.getPeer();peer.bind(popup)}`,
    );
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
