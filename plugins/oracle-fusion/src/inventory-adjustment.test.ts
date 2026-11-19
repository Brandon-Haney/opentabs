import { describe, expect, test } from 'vitest';
import type { RichResponse } from './adf-protocol.js';
import {
  ADJUSTMENT_COMPONENTS,
  ADJUSTMENT_TASK,
  type AdjustmentHeader,
  type AdjustmentLine,
  enterAdjustmentLine,
  enterHeader,
  headerFieldId,
  matchPostedAdjustments,
  quantityWarningId,
  readOptionsOnForm,
  readTypeFields,
} from './inventory-adjustment.js';
import { type FormSession, readInventoryForm } from './inventory-form.js';
import type { PostedTransaction } from './inventory-transactions.js';
import {
  AP,
  availabilityHtml,
  errorMessage,
  formPage,
  popupBinding,
  ROW,
  respond,
} from './testing/inventory-form-page.js';
import { scriptedWindow } from './testing/scripted-window.js';

const form = readInventoryForm(
  formPage({ viewId: '/MiscTxnFlow/MiscTxnDefaults', typeId: 'miscTransactionTypeIdId', dateId: 'miscTxnDate' }),
  ADJUSTMENT_TASK,
  ADJUSTMENT_COMPONENTS,
);

const TYPE = `${AP}:miscTransactionTypeIdId`;
const SOURCE_TEXT = `${AP}:miscTxnSource`;
const ALIAS = `${AP}:kf4CS`;
const ACCOUNT = `${AP}:kf3CS`;

interface TypeAnswer {
  alias?: boolean;
  sourceText?: boolean;
  account?: boolean;
  extraHtml?: string;
  extraScript?: string;
}

/**
 * The header as Fusion renders it once a type is chosen: Type holding the type it kept, the
 * free-text Source hidden unless the type takes it, the alias Source when the type takes
 * one, and Account locked unless the type takes one.
 */
const typeAnswer = (kept: string, { alias, sourceText, account, extraHtml = '', extraScript }: TypeAnswer = {}) =>
  respond(
    `<input name="${TYPE}" value="${kept}"><select name="${AP}:soc1"><option value="1" selected>Yes</option></select>` +
      `<table><tr id="${SOURCE_TEXT}"${sourceText ? '' : ' style="display:none"'}><td>` +
      `<input name="${SOURCE_TEXT}" value=""></td></tr></table>` +
      `${alias ? `<input name="${ALIAS}" value="">` : ''}<input name="${ACCOUNT}" value="">` +
      `<input name="${AP}:AT1:qryId1:value10" value="">${extraHtml}`,
    [
      `new AdfRichSelectOneChoice('${AP}:soc1',{'required':true,'autoSubmit':true})`,
      `new AdfRichInputText('${SOURCE_TEXT}',{'autoSubmit':true,'maximumLength':80})`,
      alias ? `new AdfRichInputText('${ALIAS}',{'simple':true,'autoSubmit':true})` : '',
      `new AdfRichInputText('${ACCOUNT}',{${account ? '' : "'disabled':true,"}'simple':true,'autoSubmit':true})`,
      `new AdfRichInputComboboxListOfValues('${AP}:AT1:qryId1:value10',{'autoSubmit':true})`,
      extraScript ?? '',
    ]
      .filter(Boolean)
      .join(','),
  );

const session = (responses: RichResponse[]) => {
  const scripted = scriptedWindow(responses);
  const formSession: FormSession = { adfWindow: scripted.adfWindow, form, fields: {} };
  return { ...scripted, formSession };
};

describe('readTypeFields', () => {
  test('reads a type whose account alias is its source and decides its account', () => {
    expect(readTypeFields(typeAnswer('Negative On Hand Adjustment', { alias: true }), form)).toEqual({
      source: 'account_alias',
      account: false,
      otherFields: [],
    });
  });

  test('reads a type that takes a free-text source and an account', () => {
    expect(readTypeFields(typeAnswer('Miscellaneous Issue', { sourceText: true, account: true }), form)).toEqual({
      source: 'text',
      account: true,
      otherFields: [],
    });
    expect(readTypeFields(typeAnswer('Other'), form)).toEqual({ source: 'none', account: false, otherFields: [] });
  });

  test('names other header fields the type opens, leaving out hidden, locked and line controls', () => {
    const answer = typeAnswer('Project Issue', {
      extraHtml:
        `<input name="${AP}:projectId" value=""><input name="${AP}:lockedId" value="">` +
        `<div style="display:none"><input name="${AP}:hiddenId" value=""></div>`,
      extraScript:
        `new AdfRichInputText('${AP}:projectId',{'autoSubmit':true}),new AdfRichInputText('${AP}:lockedId',{'disabled':true}),` +
        `new AdfRichInputText('${AP}:hiddenId',{'autoSubmit':true})`,
    });
    expect(readTypeFields(answer, form).otherFields).toEqual(['projectId']);
  });
});

describe('enterHeader', () => {
  const header = (fields: Partial<AdjustmentHeader>): AdjustmentHeader => ({
    type: 'Negative On Hand Adjustment',
    source: null,
    account: null,
    ...fields,
  });
  const aliasType = typeAnswer('Negative On Hand Adjustment', { alias: true });

  test('chooses the type, then enters the account alias it takes', async () => {
    const { formSession, events } = session([aliasType, respond('')]);
    expect(await enterHeader(formSession, header({ source: 'On-Hand Adjustment' }))).toMatchObject({
      source: 'account_alias',
    });
    expect(events.map(event => event.source)).toEqual([TYPE, ALIAS]);
    expect(events[1]?.fields).toMatchObject({ [TYPE]: 'Negative On Hand Adjustment', [ALIAS]: 'On-Hand Adjustment' });
  });

  test('enters a free-text source and an account for a type that takes them', async () => {
    const miscType = typeAnswer('Miscellaneous Issue', { sourceText: true, account: true });
    const { formSession, events } = session([miscType, respond(''), respond('')]);
    await enterHeader(formSession, header({ type: 'Miscellaneous Issue', source: 'Shelf count', account: '10100-1' }));
    expect(events.map(event => event.source)).toEqual([TYPE, SOURCE_TEXT, ACCOUNT]);
  });

  test('refuses a type that needs an account alias when none is given', async () => {
    const { formSession } = session([aliasType]);
    await expect(enterHeader(formSession, header({}))).rejects.toThrow(/takes an account alias as its source/);
  });

  test('refuses an account alias Fusion does not know, by its message or by its search', async () => {
    for (const refusal of [errorMessage('The combination is not valid.'), popupBinding(`${AP}:kf4SPOP`)]) {
      const { formSession } = session([aliasType, respond('', refusal)]);
      await expect(enterHeader(formSession, header({ source: 'Shelf' }))).rejects.toThrow(
        /has no account alias "Shelf" in GA0081/,
      );
    }
  });

  test('refuses a name Fusion takes as another type, such as one differing only in letter case', async () => {
    const { formSession } = session([typeAnswer('Miscellaneous Issue', { sourceText: true, account: true })]);
    await expect(enterHeader(formSession, header({ type: 'Miscellaneous issue' }))).rejects.toThrow(
      /takes "Miscellaneous issue" as "Miscellaneous Issue"/,
    );
  });

  test('refuses a source or an account the type does not take', async () => {
    const plain = session([typeAnswer('Other')]);
    await expect(enterHeader(plain.formSession, header({ type: 'Other', source: 'x' }))).rejects.toThrow(
      'The transaction type "Other" takes no source.',
    );
    const alias = session([aliasType, respond('')]);
    await expect(
      enterHeader(alias.formSession, header({ source: 'On-Hand Adjustment', account: '10100-1' })),
    ).rejects.toThrow(/takes no account; its account alias decides the account/);
  });

  test('refuses an account Fusion answers by opening its search', async () => {
    const { formSession } = session([
      typeAnswer('Miscellaneous Receipt', { sourceText: true, account: true }),
      respond('', popupBinding(`${AP}:kf3SPOP`)),
    ]);
    await expect(
      enterHeader(formSession, header({ type: 'Miscellaneous Receipt', account: '99999-1' })),
    ).rejects.toThrow(/has no account 99999-1/);
  });

  test('refuses a type that asks for fields this tool does not enter', async () => {
    const { formSession } = session([
      typeAnswer('Project Issue', {
        extraHtml: `<input name="${AP}:projectId" value="">`,
        extraScript: `new AdfRichInputText('${AP}:projectId',{'autoSubmit':true})`,
      }),
    ]);
    await expect(enterHeader(formSession, header({ type: 'Project Issue' }))).rejects.toThrow(
      /asks for fields this tool does not enter \(projectId\)/,
    );
  });
});

describe('enterAdjustmentLine', () => {
  const line: AdjustmentLine = { item: '1515-FIL', subinventory: 'SALESFLOOR', locator: 'P03.02', quantity: 1 };
  const id = (field: string) => `${ROW}:${field}`;

  /** A line answer: the line's controls with the values given, those named enabled or disabled. */
  const lineAnswer = (
    values: Record<string, string>,
    states: Record<string, boolean>,
    extraHtml = '',
    extraScript = '',
  ) =>
    respond(
      Object.entries(values)
        .map(([field, value]) => `<input name="${id(field)}" value="${value}">`)
        .join('') + extraHtml,
      [
        ...Object.entries(states).map(
          ([field, enabled]) =>
            `new AdfRichInputText('${id(field)}',{${enabled ? '' : "'disabled':true,"}'autoSubmit':true})`,
        ),
        extraScript,
      ]
        .filter(Boolean)
        .join(','),
    );

  const blankItem = lineAnswer(
    { 'ip1:lovTxtId': '1515-FIL', subinventoryCodeId: '', locatoridCS: '', transactionUnitOfMeasureId: 'EACH' },
    { subinventoryCodeId: true, locatoridCS: false, txnQtyid: false },
    availabilityHtml(4),
  );
  const filledItem = (subinventory: string, locator: string) =>
    lineAnswer(
      {
        'ip1:lovTxtId': '1515-FIL',
        subinventoryCodeId: subinventory,
        locatoridCS: locator,
        transactionUnitOfMeasureId: 'EACH',
      },
      { subinventoryCodeId: true, locatoridCS: true, txnQtyid: true },
      availabilityHtml(4),
    );
  const subinventoryTaken = lineAnswer({}, { locatoridCS: true, txnQtyid: false }, availabilityHtml(4));
  const locatorTaken = lineAnswer({}, { txnQtyid: true }, availabilityHtml(3, 4));

  test('enters the location of a type that leaves it blank, and reads the availability there', async () => {
    const { formSession, events } = session([blankItem, subinventoryTaken, locatorTaken, respond('')]);
    expect(await enterAdjustmentLine(formSession, '0', line)).toEqual({
      status: 'entered',
      uom: 'EACH',
      availability: { available: 3, onHand: 4, uom: 'EACH' },
    });
    expect(events.map(event => event.source)).toEqual([
      id('ip1:lovTxtId'),
      id('subinventoryCodeId'),
      id('locatoridCS'),
      id('txnQtyid'),
    ]);
    expect(events.at(-1)?.fields).toMatchObject({ [id('locatoridCS')]: 'P03.02', [id('txnQtyid')]: '1' });
  });

  test('leaves the location alone when Fusion filled in the one asked for, and changes only what differs', async () => {
    const same = session([filledItem('SALESFLOOR', 'P03.02'), respond('')]);
    expect(await enterAdjustmentLine(same.formSession, '0', line)).toMatchObject({ status: 'entered' });
    expect(same.events.map(event => event.source)).toEqual([id('ip1:lovTxtId'), id('txnQtyid')]);

    const otherLocator = session([filledItem('salesfloor', 'P03.05'), locatorTaken, respond('')]);
    expect(await enterAdjustmentLine(otherLocator.formSession, '0', line)).toMatchObject({ status: 'entered' });
    expect(otherLocator.events.map(event => event.source)).toEqual([
      id('ip1:lovTxtId'),
      id('locatoridCS'),
      id('txnQtyid'),
    ]);
  });

  test('refuses an item Fusion does not take: the subinventory stays locked', async () => {
    const { formSession } = session([lineAnswer({}, { subinventoryCodeId: false })]);
    expect(await enterAdjustmentLine(formSession, '0', line)).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no item 1515-FIL in GA0081.',
    });
  });

  test('refuses an item that asks for more than a quantity, such as serial numbers', async () => {
    const withSerial = lineAnswer({ startSerialId: '' }, { subinventoryCodeId: true });
    const { formSession } = session([withSerial]);
    expect(await enterAdjustmentLine(formSession, '0', line)).toMatchObject({
      status: 'refused',
      reason: expect.stringContaining('(startSerialId)'),
    });
  });

  test('refuses a locator Fusion answers by opening its search', async () => {
    const searched = respond('', popupBinding(`${ROW}:locatoridSPOP`));
    const { formSession } = session([blankItem, subinventoryTaken, searched]);
    expect(await enterAdjustmentLine(formSession, '0', { ...line, locator: 'P03.99' })).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no locator P03.99 in subinventory SALESFLOOR.',
    });
  });

  test('refuses a quantity Fusion warns is more than is available, rather than confirming it', async () => {
    const warned = respond('', popupBinding(quantityWarningId(form)));
    const { formSession } = session([filledItem('SALESFLOOR', 'P03.02'), warned]);
    expect(quantityWarningId(form)).toBe(`${AP}:AT1:QtyWarning`);
    expect(await enterAdjustmentLine(formSession, '0', { ...line, quantity: 10 })).toEqual({
      status: 'refused',
      reason: '4 EACH of 1515-FIL is available at SALESFLOOR P03.02 (4 on hand); this line takes 10.',
    });
  });

  test('enters a subinventory that keeps no locators without one, and refuses a locator for it', async () => {
    const noLocators = lineAnswer({}, { locatoridCS: false, txnQtyid: true });
    const without = session([blankItem, noLocators, respond('')]);
    expect(await enterAdjustmentLine(without.formSession, '0', { ...line, locator: '' })).toMatchObject({
      status: 'entered',
    });
    const withLocator = session([blankItem, noLocators]);
    expect(await enterAdjustmentLine(withLocator.formSession, '0', line)).toEqual({
      status: 'refused',
      reason: 'Subinventory SALESFLOOR keeps no locators in GA0081; leave the locator out.',
    });
  });

  test('refuses a line without a locator in a subinventory that keeps stock by locator', async () => {
    const { formSession } = session([blankItem, subinventoryTaken]);
    expect(await enterAdjustmentLine(formSession, '0', { ...line, locator: '' })).toEqual({
      status: 'refused',
      reason: "Subinventory SALESFLOOR keeps its stock by locator; give the line's locator.",
    });
  });

  test('refuses an unknown subinventory with the subinventory named', async () => {
    const { formSession } = session([
      blankItem,
      respond('', errorMessage('Invalid value: SALESFLOR.', 'Subinventory')),
    ]);
    expect(await enterAdjustmentLine(formSession, '0', { ...line, subinventory: 'SALESFLOR' })).toEqual({
      status: 'refused',
      reason: 'Oracle Fusion has no subinventory SALESFLOR in GA0081.',
    });
  });
});

describe('matchPostedAdjustments', () => {
  const line: AdjustmentLine = { item: '1515-FIL', subinventory: 'SALESFLOOR', locator: 'P03.02', quantity: 1 };
  const posted = (
    id: string,
    date: string,
    quantity: number,
    sourceReference = 'On-Hand Adjustment',
  ): PostedTransaction => ({
    id,
    date,
    item: '1515-FIL',
    subinventory: 'SALESFLOOR',
    locator: 'P03.02',
    quantity,
    sourceReference,
  });

  test('finds the transaction a line posted, in either direction, from the alias given', () => {
    const added = posted('600001', '2026-11-19 10:05:02', 1);
    const taken = posted('600002', '2026-11-19 10:06:40', -1);
    expect(matchPostedAdjustments([line], [added], '2026-11-19 10:05', 'On-Hand Adjustment')).toEqual([added]);
    expect(matchPostedAdjustments([line], [taken], '2026-11-19 10:06', 'on-hand adjustment')).toEqual([taken]);
  });

  test('ignores transactions before the form opened, of another quantity or from another alias', () => {
    const earlier = posted('599000', '2026-11-19 09:59:59', 1);
    const larger = posted('600003', '2026-11-19 10:05:02', 2);
    const otherAlias = posted('600004', '2026-11-19 10:05:02', 1, 'Found on Shelf');
    expect(
      matchPostedAdjustments([line], [earlier, larger, otherAlias], '2026-11-19 10:05', 'On-Hand Adjustment'),
    ).toEqual([null]);
    expect(matchPostedAdjustments([line], [otherAlias], '2026-11-19 10:05', null)).toEqual([otherAlias]);
  });

  test('gives each transaction to one line only', () => {
    const first = posted('600005', '2026-11-19 10:05:02', -1);
    expect(matchPostedAdjustments([line, line], [first], '2026-11-19 10:05', null)).toEqual([first, null]);
  });
});

describe('readOptionsOnForm', () => {
  const LOOKUP_PANEL = `${TYPE}::_afrLovInternalQueryId`;
  const LOOKUP_TABLE = `${TYPE}_afrLovInternalTableId`;
  const dialog = respond(
    `<div id="${TYPE}lovPopupId::content"><div id="${TYPE}lovDialog"></div></div>`,
    `new AdfRichDialog('${TYPE}lovDialog',{})`,
  );
  const advanced = respond(
    `<div id="${LOOKUP_PANEL}" role="search"><label for="${LOOKUP_PANEL}:value00::content">Transaction Type</label>` +
      `<input id="${LOOKUP_PANEL}:value00::content" name="${LOOKUP_PANEL}:value00" value=""></div>`,
  );
  const listed = (names: string[]) =>
    respond(
      `<table><tr><th id="${LOOKUP_TABLE}:c1">Transaction Type</th><th id="${LOOKUP_TABLE}:c2">Description</th></tr></table>` +
        `<div id="${LOOKUP_TABLE}::db"><table _rowCount="${names.length}">` +
        names
          .map(
            (name, key) =>
              `<tr _afrRK="${key}"><td><div><table _afrIT="1"><tr><td>${name}</td><td>${name} type</td></tr></table></div></td></tr>`,
          )
          .join('') +
        '</table></div>',
    );
  const searchOpened = (base: string, labels: string[]) =>
    respond(
      labels.map((_label, index) => `<input name="${base}SPOP_queryreal:value${index}0" value="">`).join(''),
      [
        popupBinding(`${base}SPOP`),
        ...labels.map(
          (label, index) =>
            `new AdfRichInputComboboxListOfValues('${base}SPOP_queryreal:value${index}0',{'label':' ${label}'})`,
        ),
      ].join(';'),
    );
  const aliases = respond(
    `<div id="${AP}:kf4SPOP_kffResultTable::db"><table _rowCount="2">` +
      ['Cycle Counts', 'On-Hand Adjustment']
        .map(
          (alias, key) =>
            `<tr _afrRK="${key}"><td><div><table _afrIT="1"><tr><td>${alias}</td></tr></table></div></td></tr>`,
        )
        .join('') +
      '</table></div>',
  );

  test('chooses every listed type to read what it asks for, and lists the aliases and account segments', async () => {
    const { formSession, events } = session([
      respond(''),
      dialog,
      advanced,
      listed(['Negative On Hand Adjustment', 'Miscellaneous issue', 'Miscellaneous Issue']),
      respond(''),
      typeAnswer('Negative On Hand Adjustment', { alias: true }),
      searchOpened(`${AP}:kf4`, ['Account Alias Type']),
      aliases,
      respond(''),
      typeAnswer('Miscellaneous Issue', { sourceText: true, account: true }),
      typeAnswer('Miscellaneous Issue', { sourceText: true, account: true }),
      searchOpened(`${AP}:kf3`, ['GPC Business Unit', 'GPC Account']),
      respond(''),
    ]);
    expect(await readOptionsOnForm(formSession, () => {})).toEqual({
      organization: 'GA0081',
      types: [
        {
          name: 'Negative On Hand Adjustment',
          description: 'Negative On Hand Adjustment type',
          source: 'account_alias',
          account: false,
          otherFields: [],
          usable: true,
          note: '',
        },
        {
          name: 'Miscellaneous issue',
          description: 'Miscellaneous issue type',
          source: 'none',
          account: false,
          otherFields: [],
          usable: false,
          note: 'Oracle Fusion takes "Miscellaneous issue" as "Miscellaneous Issue"; it cannot choose between types whose names differ only in letter case.',
        },
        {
          name: 'Miscellaneous Issue',
          description: 'Miscellaneous Issue type',
          source: 'text',
          account: true,
          otherFields: [],
          usable: true,
          note: '',
        },
      ],
      accountAliases: ['Cycle Counts', 'On-Hand Adjustment'],
      accountSegments: ['GPC Business Unit', 'GPC Account'],
    });
    expect(events.filter(event => event.source === TYPE && event.payload.includes('valueChange'))).toHaveLength(3);
    expect(headerFieldId(form, 'accountAlias')).toBe(ALIAS);
  });
});
