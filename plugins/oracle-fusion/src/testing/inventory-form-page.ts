import { parsePageResponse, parseRichResponse, type RichResponse } from '../adf-protocol.js';

/**
 * Pieces of the inventory transaction forms' responses, for tests: a form as its task opens
 * it, the lines table, availability, popups the page binds, and whole-page answers.
 */

export const REGION = 'pt1:_FOr1:1:_FONSr2:0:MAnt2';
export const AP = `${REGION}:1:pt1:ap1`;
export const TABLE = `${AP}:AT1:_ATp:table1`;
export const ROW = `${TABLE}:0`;

/** A rich response rendering the HTML given and running the script given. */
export const respond = (html: string, script = ''): RichResponse => {
  const response = parseRichResponse(
    `<?xml version="1.0" ?>\n<content action="/x"><fragment><![CDATA[${html}]]></fragment>` +
      `<script><![CDATA[${script}]]></script></content>`,
  );
  if (!response) throw new Error('fixture is not a rich response');
  return response;
};

/** A whole page, as Fusion answers Submit. */
export const answered = (body: string, script = ''): RichResponse => {
  const page = parsePageResponse(
    `<html><body><form id="f1" action="/fscmUI/faces/FuseWelcome?_adf.ctrl-state=x_9">` +
      `<input type="hidden" name="javax.faces.ViewState" value="!2">${body}</form>` +
      `<script>${script}</script></body></html>`,
  );
  if (!page) throw new Error('fixture is not a page');
  return page;
};

/** The lines table's body: its rows' keys, the selected one, and how many it holds. */
export const linesBody = (keys: string[], selected?: string): string =>
  `<div id="${TABLE}::db"><table _rowCount="${keys.length}" _startRow="0" _selState="{${selected === undefined ? '' : `'${selected}':1`}}">` +
  keys.map(key => `<tr _afrRK="${key}"><td>${key}</td></tr>`).join('') +
  '</table></div>';

/** Ids of the controls a form names differently from another. */
export interface FormPageIds {
  viewId: string;
  typeId: string;
  dateId: string;
}

/** A form as its task opens it: Type, the date, the buttons and an empty lines table, in organization GA0081. */
export const formPage = ({ viewId, typeId, dateId }: FormPageIds, extraHtml = ''): RichResponse =>
  respond(
    '<table><tr><td><label>Inventory Organization</label></td><td><table><tr><td>' +
      '<a id="pt1:_FOTsr2:0:cl1"><span>GA0081</span></a></td></tr></table></td></tr></table>' +
      `<table><tr id="${AP}:${dateId}"><td><label>Date</label></td>` +
      `<td><span id="${AP}:${dateId}::content">11/16/26 2:51 PM</span></td></tr></table>` +
      `<input name="${AP}:${typeId}" value=""><input name="pt1:_UISsearch" value="x">${extraHtml}` +
      linesBody([]),
    [
      `new AdfRichRegion('${REGION}',{'viewId':'${viewId}'})`,
      `new AdfRichToolbar('${AP}:SPtb1',{'styleClass':'x2sg'})`,
      `new AdfRichCommandButton('${AP}:cb1',{'disabled':true})`,
      `new AdfRichCommandToolbarButton('${AP}:SPc',{'immediate':true})`,
      `new AdfRichInputDate('${AP}:${dateId}',{'readOnly':true,'converter':new TrDateTimeConverter('M/d/yy h:mm a',null,'11/29/17 10:45 AM','DATE')})`,
      `new AdfRichInputComboboxListOfValues('${AP}:${typeId}',{'label':'Type','required':true,'autoSubmit':true})`,
      `new AdfRichCommandToolbarButton('${AP}:AT1:_ATp:create',{'disabled':true})`,
      `new AdfRichTable('${TABLE}',{'rowSelection':'single'})`,
    ].join(','),
  );

/** The Availability section, showing the quantities given in EACH. */
export const availabilityHtml = (available: number, onHand = available): string =>
  ['Available Quantity', 'On-Hand Quantity']
    .map(
      (label, index) =>
        `<table><tr><td><label>${label}</label></td><td><table><tr><td>${index === 0 ? available : onHand}</td>` +
        '<td>EACH</td></tr></table></td></tr></table>',
    )
    .join('');

/** The script by which Fusion opens a popup it sent the content of. */
export const popupBinding = (popupId: string): string =>
  `var popup = AdfPage.PAGE.findComponent('${popupId}');if (popup) { var peer = popup.getPeer();peer.bind(popup)}`;

/** The script of a message Fusion shows, about the field labelled `field` when one is given. */
export const errorMessage = (text: string, field?: string): string =>
  `AdfPage.PAGE.addMessage(${field ? "'x'" : 'null'},new AdfFacesMessage(AdfFacesMessage.TYPE_ERROR,'${text}',null,null)` +
  `${field ? `,'${field}'` : ''})`;
