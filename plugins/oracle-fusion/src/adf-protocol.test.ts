import { describe, expect, test } from 'vitest';
import {
  escapeRegExp,
  findRegionAround,
  isDisabled,
  opensPopup,
  parseLoopback,
  parsePageResponse,
  parsePageState,
  parseRichResponse,
  richEvent,
  richEventBatch,
  windowQuery,
} from './adf-protocol.js';

const envelope = (body: string): string =>
  `<?xml version="1.0" ?>\n<?Adf-Rich-Response-Type ?>\n<content action="/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_7&amp;x=1">${body}</content>`;

describe('richEvent', () => {
  test('writes the type last, after the other keys in order', () => {
    expect(richEvent('disclosure', { expand: true })).toBe(
      '<m xmlns="http://oracle.com/richClient/comm"><k v="expand"><b>1</b></k><k v="type"><s>disclosure</s></k></m>',
    );
  });

  test('encodes a null value as a key without a body', () => {
    expect(richEvent('query', { clearAll: null })).toBe(
      '<m xmlns="http://oracle.com/richClient/comm"><k v="clearAll"/><k v="type"><s>query</s></k></m>',
    );
  });

  test('encodes numbers and batches events fired at one component', () => {
    expect(richEventBatch([['rowDisclosure'], ['fetch', { id: 2 }]])).toBe(
      '<a xmlns="http://oracle.com/richClient/comm" n="2"><m><k v="type"><s>rowDisclosure</s></k></m>' +
        '<m><k v="id"><n>2</n></k><k v="type"><s>fetch</s></k></m></a>',
    );
  });

  test('encodes an object as a nested map', () => {
    expect(richEvent('queryOperation', { operation: 'ADD_FIELDS', value: { selectedText: 'LocatorName' } })).toBe(
      '<m xmlns="http://oracle.com/richClient/comm"><k v="operation"><s>ADD_FIELDS</s></k>' +
        '<k v="value"><m><k v="selectedText"><s>LocatorName</s></k></m></k><k v="type"><s>queryOperation</s></k></m>',
    );
  });

  test('escapes markup in string values', () => {
    expect(richEvent('action', { label: 'a<b>&"c"' })).toContain('<s>a&lt;b&gt;&amp;&quot;c&quot;</s>');
  });
});

describe('parseLoopback', () => {
  const loopback =
    `<script>var extraParams = {'_adf.ctrl-state':'abc_3'};\n` +
    `query = _addParam(query, "_afrLoop", "1234567890");</script>`;

  test('reads the loopback id and control state', () => {
    expect(parseLoopback(loopback)).toEqual({ loopbackId: '1234567890', controlState: 'abc_3' });
  });

  test('returns null for a page that is not the loopback script', () => {
    expect(parseLoopback('<html><body><form action="/login"></form></body></html>')).toBeNull();
  });

  test('asks the server for a new window', () => {
    const query = windowQuery({ loopbackId: '1234567890', controlState: 'abc_3' });
    expect(query).toMatchObject({ _afrLoop: '1234567890', _afrWindowId: 'null', '_adf.ctrl-state': 'abc_3' });
  });
});

describe('parsePageState', () => {
  test('reads the form action and view state, decoding the attribute', () => {
    const html =
      '<form id="f1" name="f1" method="POST" action="/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_7&amp;x=1">' +
      '<input type="hidden" name="javax.faces.ViewState" value="!token1"></form>';
    expect(parsePageState(html)).toEqual({
      action: '/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_7&x=1',
      viewState: '!token1',
    });
  });

  test('returns null when the page has no ADF form', () => {
    expect(parsePageState('<html><body>Sign in</body></html>')).toBeNull();
  });
});

describe('parsePageResponse', () => {
  test('reads a page rendered in full: its form, document, scripts and messages', () => {
    const page = parsePageResponse(
      '<html><body><form id="f1" action="/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_8&amp;x=1">' +
        '<input type="hidden" name="javax.faces.ViewState" value="!token2"><h1>Create Subinventory Transfer</h1>' +
        "</form><script>AdfPage.PAGE.addMessage(null,new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'Quantity is short.',null,null))</script>" +
        '</body></html>',
    );
    expect(page?.action).toBe('/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_8&x=1');
    expect(page?.viewState).toBe('!token2');
    expect(page?.document.querySelector('h1')?.textContent).toBe('Create Subinventory Transfer');
    expect(page?.messages).toEqual([{ severity: 'error', field: '', text: 'Quantity is short.' }]);
  });

  test('returns null for an answer without the window’s form', () => {
    expect(parsePageResponse('<html><body>Sign in</body></html>')).toBeNull();
  });
});

describe('parseRichResponse', () => {
  test('returns null for the answers a closed window gets', () => {
    expect(parseRichResponse('<?xml version="1.0" ?>\n<noop/>')).toBeNull();
    expect(
      parseRichResponse('<?xml version="1.0" ?>\n<?Adf-Rich-Response-Type ?>\n<redirect>/fscmUI/faces/x</redirect>'),
    ).toBeNull();
  });

  test('merges fragments into one document and restates the page state', () => {
    const response = parseRichResponse(
      envelope(
        '<fragment><![CDATA[<div id="a">one</div>]]></fragment>' +
          '<fragment><![CDATA[<span id="f1::postscript"><input type="hidden" name="javax.faces.ViewState" value="!token2"></span>]]></fragment>',
      ),
    );
    expect(response?.action).toBe('/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc_7&x=1');
    expect(response?.viewState).toBe('!token2');
    expect(response?.document.getElementById('a')?.textContent).toBe('one');
    expect(response?.messages).toEqual([]);
  });

  test('leaves the view state unset when the response does not restate it', () => {
    expect(parseRichResponse(envelope('<fragment><![CDATA[<div></div>]]></fragment>'))?.viewState).toBeNull();
  });

  test('ignores script-library elements and reads inline scripts', () => {
    const response = parseRichResponse(
      envelope('<script-library>/fscmUI/afr/x.js</script-library><script><![CDATA[var ready=1;]]></script>'),
    );
    expect(response?.scripts).toBe('var ready=1;');
  });

  test('reads a field-level error with its label', () => {
    const response = parseRichResponse(
      envelope(
        `<script><![CDATA[AdfPage.PAGE.clearSubtreeMessages('r:q1');AdfPage.PAGE.addMessage('r:q1:value10', ` +
          `new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'Invalid value: X\\'1.','Invalid value: X\\'1.',null),' Item');]]></script>`,
      ),
    );
    expect(response?.messages).toEqual([{ severity: 'error', field: 'Item', text: "Invalid value: X'1." }]);
  });

  test('reads a page-level error that has no summary or label', () => {
    const response = parseRichResponse(
      envelope(
        '<script><![CDATA[AdfPage.PAGE.addMessage(null, new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,null,' +
          `'At least one of the following attributes is required.',null));]]></script>`,
      ),
    );
    expect(response?.messages).toEqual([
      { severity: 'error', field: '', text: 'At least one of the following attributes is required.' },
    ]);
  });

  test('reduces an application message wrapped in html to plain text', () => {
    const response = parseRichResponse(
      envelope(
        `<script><![CDATA[AdfPage.PAGE.addMessage(null, new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,null,'<html>Enter an <b>item</b>. (INV-1)</html>',null));]]></script>`,
      ),
    );
    expect(response?.messages[0]?.text).toBe('Enter an item. (INV-1)');
  });

  test('keeps the severity of non-error messages', () => {
    const response = parseRichResponse(
      envelope(
        `<script><![CDATA[AdfPage.PAGE.addMessage(null, new AdfFacesMessage(AdfFacesMessage.TYPE_WARNING,'Heads up','Heads up',null));]]></script>`,
      ),
    );
    expect(response?.messages[0]?.severity).toBe('warning');
  });
});

describe('findRegionAround', () => {
  const regions = parseRichResponse(
    envelope(
      "<script><![CDATA[AdfPage.PAGE.addComponents(new AdfRichRegion('r:MAt2'),new AdfRichRegion('r:MAt2:0:pt1:ItemC1')," +
        "new AdfRichRegion('r:MAt2:0:pt1:ItemC1:0:sp1:region2'),new AdfRichRegion('r:MAt2:0:pt1:ItemC1:0:sp1:region20'));]]></script>",
    ),
  );

  test('finds the innermost region whose id prefixes the component', () => {
    if (!regions) throw new Error('fixture is not a rich response');
    expect(findRegionAround(regions, 'r:MAt2:0:pt1:ItemC1:0:sp1:region2:0:rstab:_ATp:table1')).toBe(
      'r:MAt2:0:pt1:ItemC1:0:sp1:region2',
    );
    expect(findRegionAround(regions, 'r:MAt2:0:pt1:ap1:srel')).toBe('r:MAt2');
  });

  test('returns null when no region holds the component', () => {
    if (!regions) throw new Error('fixture is not a rich response');
    expect(findRegionAround(regions, 'r:MAt3:0:pt1:ap1:srel')).toBeNull();
  });
});

describe('reading component setups', () => {
  const scripted = (script: string) => {
    const response = parseRichResponse(envelope(`<script><![CDATA[${script}]]></script>`));
    if (!response) throw new Error('fixture is not a rich response');
    return response;
  };

  test('tells an enabled component from a disabled one and from one not set up', () => {
    const answer = scripted(
      "new AdfRichInputText('r:0:kf1CS',{'simple':true,'disabled':true,'autoSubmit':true})," +
        "new AdfRichCommandButton('r:cb1'),new AdfRichInputText('r:0:txnQty',{'autoSubmit':true})",
    );
    expect(isDisabled(answer, 'r:0:kf1CS')).toBe(true);
    expect(isDisabled(answer, 'r:cb1')).toBe(false);
    expect(isDisabled(answer, 'r:0:txnQty')).toBe(false);
    expect(isDisabled(answer, 'r:0:kf2CS')).toBeNull();
  });

  test('recognises a popup the answer binds, which shows it, and not one it only sets up', () => {
    const bound = scripted(
      "var popup = AdfPage.PAGE.findComponent('r:AT1:QtyWarning');if (popup) { var peer = popup.getPeer();peer.bind(popup)}",
    );
    expect(opensPopup(bound, 'r:AT1:QtyWarning')).toBe(true);
    expect(opensPopup(bound, 'r:AT1:p1')).toBe(false);
    expect(opensPopup(scripted("new AdfRichPopup('r:AT1:QtyWarning',{})"), 'r:AT1:QtyWarning')).toBe(false);
  });

  test('escapes the characters a regular expression treats specially', () => {
    expect(new RegExp(`^${escapeRegExp('a.b$c[0]')}$`).test('a.b$c[0]')).toBe(true);
  });
});
