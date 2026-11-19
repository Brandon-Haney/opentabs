import { describe, expect, test } from 'vitest';
import { parseRichResponse, type RichResponse } from './adf-protocol.js';
import {
  advancedLookupEvent,
  closeLookupEvent,
  listLookupValues,
  lookupPanelId,
  lookupTableId,
  lookupViewportDeltas,
  openLookupEvents,
} from './lookup.js';
import { scriptedWindow } from './testing/scripted-window.js';

const FIELD = 'r:app:rcvQry:value00';

describe('lookup dialog events', () => {
  test('names the dialog’s panel and table after the field', () => {
    expect(lookupPanelId(FIELD)).toBe(`${FIELD}::_afrLovInternalQueryId`);
    expect(lookupTableId(FIELD)).toBe(`${FIELD}_afrLovInternalTableId`);
    expect(lookupViewportDeltas(FIELD)).toBe(`{${FIELD}_afrLovInternalTableId={viewportSize=10000}}`);
  });

  test('opens the dialog with the field’s search command, then its popup', () => {
    const [search, launch] = openLookupEvents(FIELD, { a: '1' });
    expect(search).toMatchObject({ source: FIELD, fields: { a: '1' }, deltas: `{${FIELD}lovPopupId={_shown=}}` });
    expect(search?.payload).toContain('<k v="action"><s>click</s></k><k v="type"><s>lovInternal</s></k>');
    expect(launch?.payload).toContain('<s>launchPopup</s>');
  });

  test('switches the dialog to its advanced mode', () => {
    const event = advancedLookupEvent(FIELD, {});
    expect(event.source).toBe(`${FIELD}::_afrLovInternalQueryId`);
    expect(event.payload).toContain('<k v="operation"><s>MODE_CHANGE</s></k><k v="type"><s>queryOperation</s></k>');
  });

  test('closes the dialog without choosing a value', () => {
    const event = closeLookupEvent(FIELD, {});
    expect(event.source).toBe(FIELD);
    expect(event.payload).toContain('<k v="operation"><s>CANCEL</s></k><k v="type"><s>lovInternalpopupclosed</s></k>');
  });
});

describe('listLookupValues', () => {
  const respond = (html: string, script = ''): RichResponse => {
    const response = parseRichResponse(
      `<?xml version="1.0" ?>
<content action="/x"><fragment><![CDATA[${html}]]></fragment>` + `<script><![CDATA[${script}]]></script></content>`,
    );
    if (!response) throw new Error('fixture is not a rich response');
    return response;
  };
  const PANEL = `${FIELD}::_afrLovInternalQueryId`;
  const TABLE = `${FIELD}_afrLovInternalTableId`;
  const dialog = respond(
    `<div id="${FIELD}lovPopupId::content"><div id="${FIELD}lovDialog"></div></div>`,
    `new AdfRichDialog('${FIELD}lovDialog',{})`,
  );
  const advanced = respond(
    `<div id="${PANEL}" role="search"><label for="${PANEL}:value00::content">Transaction Type</label>` +
      `<input id="${PANEL}:value00::content" name="${PANEL}:value00" value="">` +
      `<select name="${PANEL}:operator0"><option value="">&nbsp;</option></select></div>`,
  );
  const found = (count: number) =>
    respond(
      `<table><tr><th id="${TABLE}:c1">Transaction Type</th><th id="${TABLE}:c2">Description</th></tr></table>` +
        `<div id="${TABLE}::db"><table _rowCount="${count}">` +
        ['Miscellaneous Issue', 'Positive On Hand Adjustment']
          .map(
            (name, key) =>
              `<tr _afrRK="${key}"><td><div><table _afrIT="1"><tr><td>${name}</td><td>${name}</td></tr></table></div></td></tr>`,
          )
          .join('') +
        '</table></div>',
    );

  test('searches the value criterion with the wildcard and returns every value, closing the dialog', async () => {
    const { adfWindow, events } = scriptedWindow([respond(''), dialog, advanced, found(2), respond('')]);
    expect(await listLookupValues(adfWindow, FIELD, { a: '1' }, 'Transaction Type')).toEqual({
      headings: ['Transaction Type', 'Description'],
      rows: [
        ['Miscellaneous Issue', 'Miscellaneous Issue'],
        ['Positive On Hand Adjustment', 'Positive On Hand Adjustment'],
      ],
    });
    expect(events.map(event => event.source)).toEqual([FIELD, FIELD, PANEL, PANEL, FIELD]);
    expect(events[3]).toMatchObject({
      fields: { a: '1', [`${PANEL}:value00`]: '%' },
      deltas: `{${TABLE}={viewportSize=10000}}`,
    });
    expect(events[4]?.payload).toContain('lovInternalpopupclosed');
  });

  test('raises an error when the dialog returns fewer values than it holds', async () => {
    const { adfWindow } = scriptedWindow([respond(''), dialog, advanced, found(3), respond('')]);
    await expect(listLookupValues(adfWindow, FIELD, {}, 'Transaction Type')).rejects.toThrow(
      /holds 3 values but returned 2/,
    );
  });
});
