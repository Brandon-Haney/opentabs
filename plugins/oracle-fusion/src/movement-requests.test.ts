import { describe, expect, test } from 'vitest';
import type { RichResponse } from './adf-protocol.js';
import type { AdfWindow } from './adf-window.js';
import {
  attemptClose,
  type CloseTarget,
  parseRequestLines,
  type RequestLine,
  requestCriteria,
  settleClose,
} from './movement-requests.js';
import { respond } from './testing/inventory-form-page.js';
import { scriptedWindow } from './testing/scripted-window.js';

const AP = 'pt1:_FOr1:1:_FONSr2:0:MAnt2:1:pt1:mrph1:0:AP1';
const TABLE = `${AP}:AT1:_ATp:table1`;
const REQUEST = 'ATL081-597450';

/** The page's Actions menu, as the task page renders it. */
const taskPage = respond(
  '<table>' +
    [
      ['camrh', 'Cancel Movement Request'],
      ['comrh', 'Close Movement Request'],
      ['camrl', 'Cancel Movement Request Line'],
      ['clmrl', 'Close Movement Request Line'],
    ]
      .map(([id, text]) => `<tr id="${AP}:AT1:_ATp:${id}" role="menuitem"><td>${text}</td></tr>`)
      .join('') +
    '</table>',
);

/** The results of a search: one row per line, with the frozen columns first. */
const resultsOf = (rows: [request: string, line: number, item: string, status: string][]): RichResponse =>
  respond(
    `<table><tr>${['Movement Request', 'Line Number', 'Item', 'Line Status']
      .map((heading, index) => `<th id="${TABLE}:c${index}">${heading}</th>`)
      .join('')}</tr></table>` +
      `<div id="${TABLE}::db"><table _rowcount="${rows.length}">` +
      rows
        .map(
          ([request, line, item, status], key) =>
            `<tr _afrrk="${key + 1}"><td>${request}</td><td>${line}</td>` +
            `<td><table _afrit="1"><tr><td>${item}</td><td>${status}</td></tr></table></td></tr>`,
        )
        .join('') +
      '</table></div>',
  );

const LINES: RequestLine[] = [
  { rowKey: '1', request: REQUEST, line: 1, item: '6086-MPW', status: 'Closed' },
  { rowKey: '2', request: REQUEST, line: 2, item: '9600-BSH', status: 'Preapproved' },
  { rowKey: '3', request: REQUEST, line: 3, item: '9600-BSH', status: 'Preapproved' },
];

/** The question a Close asks, in the popup given. */
const question = (popup: 'closePp' | 'closeLinePp', request = REQUEST): RichResponse =>
  respond(
    `<div id="${AP}:AT1:${popup}::content"><div id="${AP}:AT1:dialog1"><span>Information</span>` +
      `<div>If you close movement request ${request}, you can do nothing further with it other than view its ` +
      'content. Do you want to continue?</div>' +
      `<button id="${AP}:AT1:cb7">Yes</button><button id="${AP}:AT1:cb8">No</button></div></div>`,
    `new AdfRichPopup('${AP}:AT1:${popup}',{}),new AdfRichDialog('${AP}:AT1:dialog1')`,
  );

const empty = respond('');

const errorAnswer = (text: string): RichResponse =>
  respond('', `AdfPage.PAGE.addMessage(null, new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'${text}',null,null))`);

const page = { taskPage, tableId: TABLE, fields: { f: '1' } };

const close = (window: AdfWindow, target: CloseTarget, lines = LINES) =>
  attemptClose(window, page, lines, REQUEST, target);

describe('requestCriteria', () => {
  test('finds one request by giving it as both ends of the range', () => {
    expect(requestCriteria(REQUEST)).toEqual([
      { label: 'From Movement Request', text: REQUEST },
      { label: 'To Movement Request', text: REQUEST },
    ]);
  });
});

describe('parseRequestLines', () => {
  test('reads each line with the key of its row', () => {
    const results = resultsOf([
      [REQUEST, 1, '6086-MPW', 'Closed'],
      [REQUEST, 2, '9600-BSH', 'Preapproved'],
      [REQUEST, 3, '9600-BSH', 'Preapproved'],
    ]);
    expect(parseRequestLines(results, TABLE)).toEqual(LINES);
  });

  test('refuses a table that rendered only some of its rows', () => {
    const partial = respond(
      `<div id="${TABLE}::db"><table _rowcount="3"><tr _afrrk="1"><td>${REQUEST}</td></tr></table></div>`,
    );
    expect(() => parseRequestLines(partial, TABLE)).toThrow('holds 3 movement request lines but rendered 1');
  });
});

describe('attemptClose', () => {
  test('closes a line: selects its row, asks Close Movement Request Line, and answers Yes', async () => {
    const scripted = scriptedWindow([empty, question('closeLinePp'), empty]);
    expect(await close(scripted.adfWindow, { scope: 'line', line: 3, item: '9600-BSH' })).toEqual({
      status: 'answered',
      messages: '',
      refused: false,
    });
    const [select, ask, yes] = scripted.events;
    expect(select?.deltas).toBe(`{${TABLE}={selectedRowKeys=3}}`);
    expect(ask?.source).toBe(`${AP}:AT1:_ATp:clmrl`);
    expect(yes).toEqual({
      source: `${AP}:AT1:cb7`,
      payload: '<m xmlns="http://oracle.com/richClient/comm"><k v="type"><s>action</s></k></m>',
      fields: { f: '1' },
      process: `${AP}:AT1:closeLinePp`,
      deltas: `{${AP}:AT1:closeLinePp={_shown=${AP}:AT1:closeLinePp}}`,
    });
  });

  test('closes the whole request through its first open line', async () => {
    const scripted = scriptedWindow([empty, question('closePp'), empty]);
    expect((await close(scripted.adfWindow, { scope: 'request' })).status).toBe('answered');
    expect(scripted.events[0]?.deltas).toBe(`{${TABLE}={selectedRowKeys=2}}`);
    expect(scripted.events[1]?.source).toBe(`${AP}:AT1:_ATp:comrh`);
  });

  test.each([
    [{ scope: 'line', line: 9, item: '9600-BSH' }, `Movement request ${REQUEST} has no line 9.`],
    [{ scope: 'line', line: 2, item: '6086-MPW' }, 'Line 2 is item 9600-BSH, not 6086-MPW.'],
    [{ scope: 'line', line: 1, item: '6086-MPW' }, 'Line 1 is already Closed.'],
  ] as const)('skips %j without sending anything', async (target, reason) => {
    const scripted = scriptedWindow([]);
    expect(await close(scripted.adfWindow, target)).toEqual({ status: 'skipped', reason });
    expect(scripted.events).toEqual([]);
  });

  test('skips a request whose every line is finished', async () => {
    const finished = LINES.map((line, index) => ({ ...line, status: index === 0 ? 'Closed' : 'Canceled' }));
    const scripted = scriptedWindow([]);
    expect(await close(scripted.adfWindow, { scope: 'request' }, finished)).toEqual({
      status: 'skipped',
      reason: `Every line of ${REQUEST} is already Closed or Canceled.`,
    });
  });

  test('reports a Close Fusion asks nothing for, without answering', async () => {
    const scripted = scriptedWindow([empty, empty]);
    expect(await close(scripted.adfWindow, { scope: 'line', line: 2, item: '9600-BSH' })).toEqual({
      status: 'unavailable',
      reason: 'Oracle Fusion offers no Close Movement Request Line for line 2, which is Preapproved.',
    });
    expect(scripted.events).toHaveLength(2);
  });

  test.each([
    ['a question in another popup', question('closePp')],
    ['a question about another request', question('closeLinePp', 'ATL081-5974501')],
  ])('throws rather than answer %s', async (_case, asked) => {
    const scripted = scriptedWindow([empty, asked]);
    await expect(close(scripted.adfWindow, { scope: 'line', line: 2, item: '9600-BSH' })).rejects.toThrow(
      'unexpected dialog',
    );
    expect(scripted.events).toHaveLength(2);
  });

  test('reports Fusion refusing the Close', async () => {
    const scripted = scriptedWindow([empty, question('closeLinePp'), errorAnswer('The line is being picked.')]);
    expect(await close(scripted.adfWindow, { scope: 'line', line: 2, item: '9600-BSH' })).toEqual({
      status: 'answered',
      messages: 'The line is being picked.',
      refused: true,
    });
  });

  test('reports an answer to Yes that could not be read, rather than throwing', async () => {
    const scripted = scriptedWindow([empty, question('closeLinePp')]);
    expect(await close(scripted.adfWindow, { scope: 'line', line: 2, item: '9600-BSH' })).toEqual({
      status: 'unanswered',
      problem: `no response scripted for the event on ${AP}:AT1:cb7`,
    });
  });
});

describe('settleClose', () => {
  const accepted = { status: 'answered', messages: '', refused: false } as const;

  test('is closed when nothing reads open afterwards', () => {
    expect(settleClose(accepted, { stillOpen: [] }, 'line 2')).toEqual({
      closed: true,
      detail: 'Oracle Fusion accepted the close of line 2.',
    });
  });

  test('is not closed when a line still reads open, though Fusion accepted', () => {
    expect(settleClose(accepted, { stillOpen: ['the line reads Preapproved'] }, 'line 2')).toEqual({
      closed: false,
      detail: 'Oracle Fusion accepted the close of line 2. Yet the line reads Preapproved afterwards.',
    });
  });

  test('gives Fusion’s refusal alone', () => {
    const refused = { status: 'answered', messages: 'The line is being picked.', refused: true } as const;
    expect(settleClose(refused, { stillOpen: ['the line reads Preapproved'] }, 'line 2')).toEqual({
      closed: false,
      detail: 'The line is being picked.',
    });
  });

  test('rests on Fusion’s answer when the request could not be read back', () => {
    expect(settleClose(accepted, { problem: 'window closed' }, 'line 2')).toEqual({
      closed: true,
      detail:
        'Oracle Fusion accepted the close of line 2. The request could not be read back afterwards (window closed).',
    });
  });

  test('is not closed when neither the answer nor the request could be read', () => {
    const unanswered = { status: 'unanswered', problem: 'timeout' } as const;
    expect(settleClose(unanswered, { problem: 'window closed' }, 'line 2')).toEqual({
      closed: false,
      detail:
        "Oracle Fusion's answer to Yes could not be read (timeout). Nor could the request be read back " +
        'afterwards (window closed); check line 2 in Fusion.',
    });
  });

  test('settles an unread answer from the read-back', () => {
    const unanswered = { status: 'unanswered', problem: 'timeout' } as const;
    expect(settleClose(unanswered, { stillOpen: [] }, 'line 2').closed).toBe(true);
  });
});
