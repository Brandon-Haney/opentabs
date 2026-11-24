import { describe, expect, test } from 'vitest';
import type { RichResponse } from './adf-protocol.js';
import {
  addedLineRow,
  addLineEvent,
  enterAndSubmit,
  enterItemEvent,
  type FormComponents,
  type FormSession,
  fieldChangeEvent,
  formDate,
  judgeSubmitAnswer,
  type LineEntry,
  lineAnswers,
  linesPopupId,
  readAvailability,
  readInventoryForm,
  showButtonsEvent,
  submitFormEvent,
  unexpectedLineControls,
} from './inventory-form.js';
import {
  AP,
  answered,
  availabilityHtml,
  formPage,
  linesBody,
  REGION,
  ROW,
  respond,
  TABLE,
} from './testing/inventory-form-page.js';
import { scriptedWindow } from './testing/scripted-window.js';

const COMPONENTS: FormComponents = {
  typeField: { suffix: ':ap1:typeId', name: 'Type field' },
  tableId: { suffix: ':ap1:AT1:_ATp:table1', name: 'lines table' },
  addButton: { suffix: ':ap1:AT1:_ATp:create', name: 'Add button' },
  submitButton: { suffix: ':ap1:cb1', name: 'Submit button' },
  pageToolbar: { suffix: ':ap1:SPtb1', name: 'button bar' },
  cancelButton: { suffix: ':ap1:SPc', name: 'Cancel button' },
  dateField: { suffix: ':ap1:txnDate', name: 'Date field' },
};
const IDS = { viewId: '/Flow/Defaults', typeId: 'typeId', dateId: 'txnDate' };
const TASK = 'Create Something';

const form = readInventoryForm(formPage(IDS), TASK, COMPONENTS);

describe('readInventoryForm', () => {
  test('reads the page’s controls, organization and date', () => {
    expect(form).toEqual({
      typeField: `${AP}:typeId`,
      tableId: TABLE,
      addButton: `${AP}:AT1:_ATp:create`,
      submitButton: `${AP}:cb1`,
      pageToolbar: `${AP}:SPtb1`,
      cancelButton: `${AP}:SPc`,
      dateField: `${AP}:txnDate`,
      task: TASK,
      region: REGION,
      organization: 'GA0081',
      date: '11/16/26 2:51 PM',
      datePattern: 'M/d/yy h:mm a',
    });
    expect(formDate(form)).toEqual({ organization: 'GA0081', date: '11/16/26 2:51 PM', dateTime: '2026-11-16 14:51' });
  });

  test('refuses a page missing a part the form is entered with', () => {
    const page = formPage(IDS);
    const partial = respond(
      page.document.body.innerHTML,
      page.scripts.replace(`new AdfRichCommandButton('${AP}:cb1',{'disabled':true}),`, ''),
    );
    expect(() => readInventoryForm(partial, TASK, COMPONENTS)).toThrow(
      'The Oracle Fusion Create Something page has no Submit button.',
    );
    expect(() => readInventoryForm(respond('<div></div>', page.scripts), TASK, COMPONENTS)).toThrow(
      /shows no organization or date/,
    );
  });
});

describe('form events', () => {
  const fields = { [`${AP}:typeId`]: 'Some Type' };

  test('enters a value through a field that submits itself', () => {
    expect(fieldChangeEvent(`${AP}:typeId`, fields)).toEqual({
      source: `${AP}:typeId`,
      payload:
        '<m xmlns="http://oracle.com/richClient/comm"><k v="autoSubmit"><b>1</b></k>' +
        '<k v="suppressMessageShow"><s>true</s></k><k v="type"><s>valueChange</s></k></m>',
      fields,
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
    expect(enterItemEvent(`${ROW}:ip1:lovTxtId`, '1515-FIL', fields)).toEqual({
      source: `${ROW}:ip1:lovTxtId`,
      payload:
        '<m xmlns="http://oracle.com/richClient/comm"><k v="_custom"><b>1</b></k>' +
        '<k v="filterString"><s>1515-FIL</s></k><k v="immediate"><b>1</b></k>' +
        '<k v="type"><s>lovInternalTab</s></k></m>',
      fields,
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
    expect(submitFormEvent(form, fields)).toMatchObject({ source: `${AP}:cb1`, fields });
  });
});

describe('reading the page’s answers', () => {
  test('reads the availability shown for the line', () => {
    expect(readAvailability(respond(availabilityHtml(4, 1200).replace('1200', '1,200')))).toEqual({
      available: 4,
      onHand: 1200,
      uom: 'EACH',
    });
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
      [`${ROW}:qty`]: '',
      [`${TABLE}:1:startSerialId`]: '',
    };
    expect(unexpectedLineControls(fields, form, '0', ['ip1:lovTxtId', 'qty'])).toEqual([]);
    expect(unexpectedLineControls({ ...fields, [`${ROW}:startSerialId`]: '' }, form, '0', ['qty'])).toEqual([
      'startSerialId',
    ]);
  });

  test('takes an empty form with no message as Fusion accepting Submit', () => {
    expect(judgeSubmitAnswer(answered(`<h1>Create Something</h1>${linesBody([])}`), form)).toEqual({ accepted: true });
  });

  test('takes a message, a dialog or lines left on the form as Submit not accepted', () => {
    const refused = answered(
      linesBody(['0'], '0'),
      "AdfPage.PAGE.addMessage(null,new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'Insufficient quantity.',null,null))",
    );
    expect(judgeSubmitAnswer(refused, form)).toEqual({ accepted: false, text: 'Insufficient quantity.' });
    expect(judgeSubmitAnswer(answered(linesBody([]), "AdfPage.PAGE.findComponent('r:warn').show();"), form)).toEqual({
      accepted: false,
      text: 'Oracle Fusion answered Submit with a dialog.',
    });
    expect(judgeSubmitAnswer(answered(linesBody(['0'], '0')), form)).toEqual({
      accepted: false,
      text: 'Oracle Fusion did not return an empty Create Something form after Submit.',
    });
  });

  test('names a popup of the lines region by the end of its id', () => {
    expect(linesPopupId(form, 'QtyWarning')).toBe(`${AP}:AT1:QtyWarning`);
  });
});

describe('lineAnswers', () => {
  const field = (id: string) => `${ROW}:${id}`;
  const settingUp = (states: Record<string, boolean>, html = '') =>
    respond(
      html,
      Object.entries(states)
        .map(([id, enabled]) => `new AdfRichInputText('${field(id)}',{${enabled ? '' : "'disabled':true"}})`)
        .join(','),
    );

  test('reads a field as the newest answer that rendered it left it, and closed before any has', async () => {
    const { adfWindow, events } = scriptedWindow([
      settingUp({ locator: true, qty: false }),
      settingUp({ qty: true }),
      settingUp({ locator: false }),
    ]);
    const answers = lineAnswers({ adfWindow, form, fields: {} });
    expect(answers.isOpen(field('locator'))).toBe(false);
    await answers.enter(field('subinventory'), 'SALESFLOOR');
    await answers.enter(field('locator'), 'P03.02');
    expect([answers.isOpen(field('locator')), answers.isOpen(field('qty'))]).toEqual([true, true]);
    await answers.enter(field('qty'), '1');
    expect([answers.isOpen(field('locator')), answers.isOpen(field('qty'))]).toEqual([false, true]);
    expect(events.map(event => [event.source, event.fields?.[event.source]])).toEqual([
      [field('subinventory'), 'SALESFLOOR'],
      [field('locator'), 'P03.02'],
      [field('qty'), '1'],
    ]);
  });

  test('reads the availability the newest answer showing one showed', async () => {
    const { adfWindow } = scriptedWindow([respond(availabilityHtml(4)), respond(availabilityHtml(0, 4)), respond('')]);
    const answers = lineAnswers({ adfWindow, form, fields: {} });
    expect(answers.availability()).toBeNull();
    for (const id of ['subinventory', 'destination', 'qty']) await answers.enter(field(id), 'x');
    expect(answers.availability()).toEqual({ available: 0, onHand: 4, uom: 'EACH' });
  });
});

describe('enterAndSubmit', () => {
  const added = (keys: string[], selected: string) => respond(linesBody(keys, selected));
  const submitEnabled = respond('', `new AdfRichCommandButton('${AP}:cb1')`);
  const emptyForm = answered(linesBody([]));
  const entered: LineEntry = { status: 'entered', uom: 'EACH', availability: null };

  const session = (responses: RichResponse[]) => {
    const scripted = scriptedWindow(responses);
    const formSession: FormSession = { adfWindow: scripted.adfWindow, form, fields: {} };
    return { ...scripted, formSession };
  };

  test('adds a row for each line, then submits once every line is entered', async () => {
    const { formSession, events, pagePosts } = session([
      added(['0'], '0'),
      added(['1', '0'], '1'),
      submitEnabled,
      emptyForm,
    ]);
    const rows: string[] = [];
    const result = await enterAndSubmit(
      formSession,
      ['a', 'b'],
      line => line,
      async (_session, row) => {
        rows.push(row);
        return entered;
      },
      () => {},
    );
    expect(rows).toEqual(['0', '1']);
    expect(result).toEqual({ lines: [entered, entered], answer: { accepted: true } });
    expect(events.map(event => event.source)).toEqual([
      `${AP}:AT1:_ATp:create`,
      `${AP}:AT1:_ATp:create`,
      TABLE,
      `${AP}:cb1`,
    ]);
    expect(pagePosts).toHaveLength(1);
  });

  test('stops at the first line refused and submits nothing', async () => {
    const { formSession, events } = session([added(['0'], '0')]);
    const result = await enterAndSubmit(
      formSession,
      ['a', 'b'],
      line => line,
      async () => ({ status: 'refused', reason: 'no such item' }),
      () => {},
    );
    expect(result).toEqual({
      lines: [{ status: 'refused', reason: 'no such item' }, { status: 'not_entered' }],
      answer: null,
    });
    expect(events).toHaveLength(1);
  });

  test('raises an error when Submit stays disabled, before submitting', async () => {
    const disabled = respond('', `new AdfRichCommandButton('${AP}:cb1',{'disabled':true})`);
    const { formSession, pagePosts } = session([added(['0'], '0'), disabled]);
    await expect(
      enterAndSubmit(
        formSession,
        ['a'],
        line => line,
        async () => entered,
        () => {},
      ),
    ).rejects.toThrow('Oracle Fusion did not enable Submit on the Create Something form.');
    expect(pagePosts).toHaveLength(0);
  });

  test('records a failure after Submit as the answer, since the transaction may have posted', async () => {
    const { formSession } = session([added(['0'], '0'), submitEnabled]);
    const result = await enterAndSubmit(
      formSession,
      ['a'],
      line => line,
      async () => entered,
      () => {},
    );
    expect(result.answer).toEqual({
      accepted: false,
      text: expect.stringMatching(/^No readable answer from Oracle Fusion after Submit: no response scripted/),
    });
  });
});
