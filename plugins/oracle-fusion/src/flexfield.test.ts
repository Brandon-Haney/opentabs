import { describe, expect, test } from 'vitest';
import { flexfieldSegments, listFlexfieldValues, opensFlexfieldSearch, readFlexfieldSegments } from './flexfield.js';
import { AP, errorMessage, popupBinding, ROW, respond } from './testing/inventory-form-page.js';
import { scriptedWindow } from './testing/scripted-window.js';

const ALIAS = `${AP}:kf4CS`;
const ACCOUNT = `${AP}:kf3CS`;

/** The answer opening a flexfield's search: the popup bound, with a criterion per segment. */
const searchOpened = (base: string, segments: Record<string, string>) =>
  respond(
    Object.entries(segments)
      .map(([index, value]) => `<input name="${base}SPOP_queryreal:value${index}" value="${value}">`)
      .join(''),
    [
      popupBinding(`${base}SPOP`),
      ...Object.keys(segments).map(
        (index, position) =>
          `new AdfRichInputComboboxListOfValues('${base}SPOP_queryreal:value${index}',{'label':' Segment ${position + 1}'})`,
      ),
    ].join(';'),
  );

/** The answer to the search: the combinations found, in the results table. */
const combinations = (base: string, values: string[]) =>
  respond(
    `<div id="${base}SPOP_kffResultTable::db"><table _rowCount="${values.length}">` +
      values
        .map(
          (value, key) =>
            `<tr _afrRK="${key}"><td><div><table _afrIT="1"><tr><td>${value}</td></tr></table></div></td></tr>`,
        )
        .join('') +
      '</table></div>',
  );

describe('opensFlexfieldSearch', () => {
  test('recognises the search Fusion opens for a combination it does not know', () => {
    const searched = respond('', popupBinding(`${ROW}:locatoridSPOP`));
    expect(opensFlexfieldSearch(searched, `${ROW}:locatoridCS`)).toBe(true);
    expect(opensFlexfieldSearch(searched, ALIAS)).toBe(false);
    expect(opensFlexfieldSearch(respond('', `new AdfRichPopup('${ROW}:locatoridSPOP',{})`), `${ROW}:locatoridCS`)).toBe(
      false,
    );
  });

  test('refuses a field that is not a flexfield’s combination', () => {
    expect(() => opensFlexfieldSearch(respond(''), `${AP}:miscTxnSource`)).toThrow(/is not a flexfield/);
  });
});

describe('flexfield searches', () => {
  test('reads the segments’ labels, in order', () => {
    expect(flexfieldSegments(searchOpened(`${AP}:kf3`, { '00': '', '10': '' }), ACCOUNT)).toEqual([
      'Segment 1',
      'Segment 2',
    ]);
    const { adfWindow, events } = scriptedWindow([searchOpened(`${AP}:kf3`, { '00': '' }), respond('')]);
    return readFlexfieldSegments(adfWindow, ACCOUNT, {}).then(segments => {
      expect(segments).toEqual(['Segment 1']);
      expect(events.map(event => event.source)).toEqual([`${AP}:kf3KBIMG`, `${AP}:kf3CNL`]);
    });
  });

  test('lists every combination with the segments left blank, then closes the search', async () => {
    const { adfWindow, events } = scriptedWindow([
      searchOpened(`${AP}:kf4`, { '00': 'Found on Shelf' }),
      combinations(`${AP}:kf4`, ['Cycle Counts', 'Found on Shelf']),
      respond(''),
    ]);
    expect(await listFlexfieldValues(adfWindow, ALIAS, { [ALIAS]: 'Found on Shelf' })).toEqual([
      'Cycle Counts',
      'Found on Shelf',
    ]);
    expect(events.map(event => event.source)).toEqual([`${AP}:kf4KBIMG`, `${AP}:kf4QRBT`, `${AP}:kf4CNL`]);
    expect(events[1]).toMatchObject({
      process: `${AP}:kf4SPOP`,
      fields: { [ALIAS]: 'Found on Shelf', [`${AP}:kf4SPOP_queryreal:value00`]: '' },
      deltas: `{${AP}:kf4SPOP_kffResultTable={viewportSize=10000}}`,
    });
  });

  test('closes the search even when Fusion refuses it', async () => {
    const { adfWindow, events } = scriptedWindow([
      searchOpened(`${AP}:kf4`, { '00': '' }),
      respond('', errorMessage('Search failed.')),
      respond(''),
    ]);
    await expect(listFlexfieldValues(adfWindow, ALIAS, {})).rejects.toThrow(/refused the search .*Search failed\./);
    expect(events.at(-1)?.source).toBe(`${AP}:kf4CNL`);
  });

  test('raises an error when the icon opens no search', async () => {
    const { adfWindow } = scriptedWindow([respond('')]);
    await expect(listFlexfieldValues(adfWindow, ALIAS, {})).rejects.toThrow(/did not open its search/);
  });
});
