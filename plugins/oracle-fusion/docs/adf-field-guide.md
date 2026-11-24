# Oracle Fusion ADF field guide

How this plugin talks to Oracle Fusion Cloud, and every behaviour of Fusion's UI layer that
shaped the code. Read this before changing the plugin or adding a screen; the companion
[adding-a-screen.md](adding-a-screen.md) is the step-by-step recipe.

## Why the plugin drives the UI instead of an API

- **REST is closed to the browser session.** `/fscmRestApi/resources/*` answers 401 to the
  SSO cookie and to the signed JWT embedded in page links; the token-relay endpoints 404 or
  401. A REST call made with `credentials: 'include'` also makes Chrome pop a native Basic
  sign-in dialog on the user's screen — never fetch REST paths with cookies. Any REST probe
  must use `credentials: 'omit'`.
- **OTBI was ruled out** as the basis for the screens the UI already shows. Custom BI Publisher
  reports are used where they hold data no UI page does (the RGN reports; see below).
- So the plugin replays the classic UI's own requests: Oracle ADF Faces ("ADF rich client")
  partial page requests, the same ones the browser sends when a person clicks.

## The protocol in one page

Every action is a form POST to `/fscmUI/faces/FuseWelcome?_adf.ctrl-state=…` with the
header `Adf-Rich-Message: true`. The body carries:

| Field | Meaning |
| --- | --- |
| `javax.faces.ViewState` | Page state token; take the newest one from each response |
| `org.apache.myfaces.trinidad.faces.FORM` | Always `f1` |
| `event` | Client id of the component the event fires on; several ids, comma-separated, when one request fires several events |
| `event.<id>` | The event itself, as `<m xmlns="http://oracle.com/richClient/comm">…</m>` — key/value pairs ending in `type` (`action`, `query`, `valueChange`, `disclosure`, `selection`, `fetch`, `dialog`, …) |
| `oracle.adf.view.rich.PROCESS` | Component(s) the server processes the event under (often a parent) |
| `oracle.adf.view.rich.RENDER` | Component(s) to re-render, when not implied |
| `oracle.adf.view.rich.DELTAS` | Client-side state the server has not seen, e.g. `{table={selectedRowKeys=3,viewportSize=10000}}` |
| every form field | Current values of the page's inputs, as a browser submits them |

Responses are XML: `<content action="…">` with `<fragment>` CDATA (HTML of re-rendered
regions) and `<script>` CDATA (component setup, messages). A `<noop/>` or `<redirect>`
answer, or a download with the wrong content type, means the server no longer holds the
window. Messages arrive as
`AdfPage.PAGE.addMessage(id|null, new AdfFacesMessage(TYPE_ERROR, summary, detail, null), label)`.

`adf-protocol.ts` builds events (`richEvent`, `richEventBatch`) and parses responses
(`parseRichResponse`, `parseMessages`).

## BI Publisher reports (the second transport)

Some data exists only in custom BI Publisher reports (Oracle Analytics Publisher), such as
the RGN reports (`R-077`, `R-442`). They run through the same signed-in session, with no
REST call and no extra sign-in; `bi-publisher.ts` replays the report viewer:

1. GET the report page `/xmlpserver/<catalog path>.xdo`. Its `xdoRptForm` carries a session
   token (`_sTkn`), the default layout (`_xt`) and the parameter fields; each date parameter
   has `data-datepattern`, and each list parameter's choices are in
   `new MultiChoiceList('…', '_paramsP_X', [['value', 'label'], …])`.
2. POST that form to `/xmlpserver/servlet/xdo` with `_xf=<format>`, `_xpt=0`,
   `_xautorun=true` and `_paramsP_<NAME>=<value>` (repeat a name for several values; omit it
   for All). The answer is a loading page whose `runStatusCheck` names a status URL.
3. POST the status URL with an empty body until it answers with anything, then POST it once
   more with `fromLoadingPage=true&finalRequest=true` for the output.

Traps:

- **Formats are per layout.** The RGN reports allow HTML, PDF, RTF and Excel but not CSV or
  XML; Pending Store Manager Review allows no HTML at all. An unsupported format answers with
  an error page (`#errordetailtable`: "Invalid format requested: csv"). HTML is parsed.
- **The report body is not in the page** you open — the viewer loads it into a frame — so
  reading the outer page finds nothing.
- **List parameters reject unknown values** with "Invalid parameters requested", raised as
  `ReportParametersRejectedError`; for a lookup by number that means not found.
- **Report tables** are found by their first heading ("Return Type", "Line Abbrv") and run to
  a row labelled Total. Row links carry ids, e.g. a debit memo's `InvoiceId=`.
- **Report names** come from the dashboard's drill links (`saw.dll?bipublisherEntry…bipPath=`),
  which also show each drill report's parameter names and `*` for All.

## Background windows

ADF keeps page state **per window**. The plugin opens its own window with plain requests
(`adf-window.ts`): GET `FuseWelcome` returns a loopback page, and a second GET with
`_afrWindowId=null` makes the server allocate a new window. Nothing is rendered in the
browser, so searches never touch the pages the user is looking at.

Each search screen keeps **one** window (`search-screen.ts`), opened on first use and reused;
operations on it are queued, because every request depends on the state the previous one
left. ADF keeps a bounded number of page states per session: opening many windows evicts
older ones, including the user's own, and Fusion then answers the evicted window with a
generic "An application error occurred". The plugin treats that error as a closed window and
reopens once. **Keep debug harness windows to one or two.**

When the Fusion session itself ends, the tabs still look signed in (the ADF client is loaded),
but `GET FuseWelcome` answers with the identity service's auto-submitting sign-in form instead
of the loopback page. The plugin reports that as needing a sign-in.

## Session timeouts

Every classic page runs ADF's `AdfSessionTimeoutHelper` (`AdfPage.PAGE.__getSessionTimeoutHelper()`),
with the server's session timeout (30 minutes here) and a two-minute warning. The session's
expiry is shared between tabs in localStorage, under
`oracle.adfinternal.view.rich.sessionKey_<AdfPage.PAGE.getSessionIdentifier()>`, and the last
click or keypress under `userActivityKey_<id>`. When the warning timer fires, a page that saw
activity calls `_extendSessionInServer()` (a GET of the page URL plus `_afrTS=<now>`, then a
new shared expiry); one that did not shows the warning, then "Page Expired", then
`location.replace(FuseWelcome)`. The plugin's background-window traffic reaches the server but
never this timer, so it does not stop the page expiring. `session-keep-alive.ts` calls the same
`_extendSessionInServer()` once the shared expiry is five minutes away, when the
`keepSessionAlive` setting is on. No extension outlasts the identity service's own session
limit; one session ended after about 8¾ hours under a call every few seconds.

**Never open the bare `/fscmUI/` to sign back in.** With a live session it loops back once and
lands on the home page, but straight after an identity-service sign-in it reloads about once a
second (`?_adf.ctrl-state=…&_afrLoop=<new each time>`, never a window id) for as long as the tab
stays open. The sign-in itself returns to `FuseWelcome`, which is why the package declares
`"entryPath": "/fscmUI/faces/FuseWelcome"` for session recovery.

## State that belongs to the session, not the window

Some choices are stored per user session, so a change in the plugin's window shows up in the
user's own tabs, and the user's own clicks change what the plugin's window sees:

| State | Consequence | Handling |
| --- | --- | --- |
| Tasks panel category (Inventory / Counts / Shipments / Receipts) | The plugin found "no such task" after a category switch elsewhere | `openTask` sets the category every time |
| Expanded rows of a tree table | Rows expanded by the plugin show expanded for the user | Documented in the README |
| Collapsed / expanded sections of a detail page | A section may already be open, or not | `findCollapsedSection` returns null when already open; both paths work |
| Table column visibility (Show All) | Persists beyond the window — the user's table shows the same columns | Only done where the user agreed (movement requests) |
| Expanded groups and scroll position of an Add Fields dialog of attributes | The dialog can open scrolled down, with the rows above it unrendered | `addAttributeField` fetches the rows above, then expands only what is still collapsed |

## Traps, by symptom

Each of these cost a debugging session. The fix is in the code; this is why it is there.

### A search returns 0 rows, no error

- **Panel folded.** After a successful search the query panel collapses; a collapsed panel
  ignores submitted criteria and re-runs the previous search. Unfold it first with a
  `disclosure` event carrying `DELTAS {panel={disclosed=true}}` — putting the delta on the
  query itself does not work. (`expandPanelEvent`)
- **Operator changed in the same request.** An operator dropdown (Starts with / Contains)
  changed in the query POST is silently ignored. Commit it first as its own `valueChange`.
  The same applies to Organization, whose change also resets dependent criteria. These are
  `leading` criteria. (`leadingChangeEvent`)
- **Safety net.** The panel stays open after a search that found nothing; the plugin then
  compares every submitted value with the value the server re-rendered and errors on a
  mismatch instead of returning an empty result. (`unappliedCriteria`) A criterion the page
  fills in itself is left out of the comparison (`filledByPage`): View Item Quantities
  replaces Item Description with the item's own description, so an item with no stock would
  otherwise fail as stale criteria. Such a search returns no rows and a message saying so; an
  item number the page does not know is refused as "Item: Invalid value".

### A search returns rows that do not match

- **Rejected search, stale rows.** A refused search (bad item, org, subinventory) leaves the
  previous results on the page. Messages are checked before any rows are read; warnings
  count ("Too many matching records" truncates silently otherwise).
- **Default criteria.** Some panels pre-fill fields: Manage Orders fills Buyer with the
  signed-in user. Clear every criterion the tool does not set, explicitly.
- **Date filter in another time zone.** Manage Pending Transactions filters its date in ≈UTC
  but displays local time. The tool searches a day wider each side and filters by the
  displayed date.

### A criterion the page shows is not on the panel

- **Fields added from Add Fields.** A criterion with a remove icon beside it ("Remove: Locator")
  was added from the panel's Add Fields menu; a new window's panel lacks it. Clicking the menu
  item does nothing on the server: the page cancels that action and fires a `queryOperation`
  event on the panel with `operation=ADD_FIELDS` and a nested map
  `value={sourceId=<menu item id>, selectedText=<attribute>}`. The attribute (e.g.
  `LocatorName`) is in the item's setup script,
  `new AdfRichCommandMenuItem('<id>',{'selectedText':'…'})`. The window keeps the field once
  added, so the screen adds it before its first search. (`addFieldEvent`)
- **Add Fields as a dialog of attributes.** Manage Items opens "Select and Add: Attributes"
  instead of a menu: a tree of entity → attribute group → attribute (GTIN is under Item
  Relationships → GTIN → GTIN), Move (`[title=Move]`, processed under the dialog's region) and
  OK (processed under the popup). Select the attribute row (`selection` with
  `selectedRowKeys`), Move, check it in the chosen list, OK. Row keys are handed out as rows
  first render, so they differ per window; find rows by label and parent. The tree's node cell
  sits inside the row's inner table, not in the row itself. The tree keeps its expansion and
  scroll position across the session's windows: when its body starts past row 0
  (`_startRow`), fetch the rows above with a `fetch` event, `subtype 1`, `index` and
  `clientKey` of the first rendered row; they arrive in a hidden `::dataW` copy of the body.
  Name such criteria in the screen's `attributeFields`. (`addAttributeField`)
- **Required fields checked only in the browser.** Manage Items refuses a search without an
  Item, Description or Keyword, but only client-side; the server runs a search by GTIN alone.

### A work area opens but its Tasks panel is not found

- **Drawer tab ids differ per work area** (`…_itemNode_InvTasksList`,
  `…_itemNode__FndTasksList`, `…_FOTsdiItemRegionalArea`). The Tasks tab is the drawer item
  whose icon is titled Tasks. (`findTasksTab`)

### Columns land under the wrong headings

- **Frozen columns** render as cells of the row itself, ahead of the cell holding the inner
  values table. Read `row.cells` in order, expanding the inner table in place. (`parseFlatTable`)
- **Expandable rows** (a disclosure triangle at the left, as in Manage Items and an item's
  GTIN table) carry a cell marked `_afrDetCol` with no heading. Skip it like the row-header
  cell. (`parseFlatTable`)
- **Cells that contain tables** (a link beside a notes icon): take the inner table's own
  `rows[0].cells`, never every `td` inside it.
- **A dialog left on the page** after it closes is re-rendered by later responses, with its
  own `tr[_afrRK]` rows and `th` headings. Tree rows are recognised by their node cell
  (`td[_afrNdCol]`); headings by ids under the table's own id.
- **Grouped export headings.** An export can have two `<th>` heading rows: a group (e.g.
  "Additional Information", colspan 31) above the grouped columns' own names. `parseExport`
  builds a rowspan/colspan grid and takes each column's lowest heading.
- **A lookup dialog's fields share the panel's name prefix** (`<field>::_afrLovInternalQueryId:value00`).
  Names with a nested `::component:` segment belong to the nested panel, not the main one.

### Detail pages return the wrong record

- **Tables that open the selected row.** On Manage Orders a row link opens the *selected*
  row, not the clicked one. Every row-link click carries `{table={selectedRowKeys=<key>}}`,
  as a browser's click does.
- **Tabbed shell (newer work areas).** Records open in a tab of their own; Done answers with
  a "You have not saved your changes. If you close this tab…" warning
  (`findComponent('…:MAwarn').show()`). Fetch the popup and click its Yes button
  (`…:MAyes`), or the record tab stays active and the search panel stops answering. Only
  that shell warning is ever confirmed automatically.
- **Done's response may not redraw the results** in a tabbed shell; row links are then found
  in the search response, whose ids do not change.
- **A link that opens nothing.** On Manage Items an item link sent alone answers with a few
  hidden regions and no page. The browser sends the table's `selection` and the link's
  `action` in one request (`event=<table>,<link>`, PROCESS `<table>,<toolbar>`, RENDER the
  region around the table); do the same with `RichEvent.preceding`. (`openItemEvent`)
- **Pages that open in edit mode.** The item page opens as "Edit Item: …". Read it, then leave
  with its Cancel button (processed and rendered under the `MAt<n>` tab region), which closes
  the tab with no question. Never send Save. A question after Cancel arrives as
  `findComponent('…').show()`; a dialog merely set up in the response (`new AdfRichDialog`,
  such as the Add Fields dialog) is not one. (`cancelItemEvent`, `findShownPopup`)

### Large results

- **Paged tables show ten rows, whatever viewport is asked for.** A table set up with
  `'scrollPolicy':'page'` and `'rows':10` (an order's lines table) has a navigation bar
  ("Page (1-10 items) 1 2", `::nb_nx`, `::nb_in_pg`) and renders one page per response;
  `viewportSize` changes nothing. Its `_rowCount` stays `-1` until the last page has been
  shown, so a row count cannot reveal a partial read. Page as the bar does: a `rangeChange`
  event on the table (`oldStart`, `oldEnd`, `newStart`, `newEnd`, strings), rendering the
  table; a start past the end shows the last full page. The body's `_startRow` gives the
  first row's position. (`parsePageSize`, `pageEvent`, `findOrderLines`)
- **Row keys of a paged table are not stable.** Keys are handed out as pages load and
  passed to other rows later (line 141 had key 20, then line 21 had it), so a key names a
  row only within the response that rendered it. Selecting a row redraws the table from the
  selected row on (`'displayRow':'selected'`), and the selection survives paging: an order
  opens with line 1 selected (`_selState="{'0':1}"`) and stays so on every page until another
  row is selected. A command acting on the selected row (Lines → Close) must follow a
  selection checked against `_selState`. (`parseTableState`, `selectLine`)
- **Scrolling tables render only a first block** (`'scrollPolicy':'scrollPrefetch'`): a
  Manage Orders search rendered 17 of 2,000 orders with `_rowCount="-1"`. A search asks for
  every row with `viewportDeltas` on the query event. A table on a page opened later, such as
  a movement request's lines, is asked again: re-select the row already selected, rendering
  the table, with `viewportSize` in the delta. The answer carries `'fetchSize':9975` and the
  real `_rowCount`; check the rendered rows against it. (`everyRowEvent`, `everyRowKey`)
  The item page's Relationships tables (GTIN, Cross-References, Trading Partner Items) set
  `'fetchSize':5`: up to five rows arrive counted; when they do not, the sub-tab is shown
  again with `viewportDeltas` for its table. (`rendersEveryRow`, `showRelationshipEvent`)
- **Rendered tables cap at 500 rows** however large a viewport is asked for. Tools refuse a
  larger result with the count so the caller narrows it. Paging past 500 would need a capture
  of the table's scroll fetch.
- **Exports return every row** but only the columns the table shows.
- **A tool call silent for ~25 s is killed.** `operation-queue` repeats the current stage every 10 s.

### An entry form takes a value but posts something else (Create Subinventory Transfer)

- **Order matters.** The lines table takes a line only once Type is chosen
  (`subInvTypeId`, autoSubmit). Each line field is set up disabled and opens once the one
  before it is accepted: item, source subinventory, source locator (`kf1CS`), destination
  subinventory, destination locator (`kf2CS`), quantity. Add creates no line while the last
  one is incomplete; the line it creates gets a new row key, shows first and is selected.
- **A subinventory without locators skips its locator.** Its locator field stays locked and
  the field after it opens (the destination subinventory, or the quantity), with no message;
  Review Completed Transactions shows its transactions with a blank locator. An answer
  renders only the controls it changed, so read whether a field is open from the newest
  answer that rendered it. (`lineAnswers`)
- **The item field is a search of its own.** Leaving it fires a custom event,
  `lovInternalTab` with `_custom`, `filterString` and `immediate` (the page's
  `itemPickerKeyDown`), not a value change. (`enterItemEvent`)
- **Unknown values get no message.** An unknown item leaves the source subinventory locked
  and opens the item search; an unknown locator keeps the previous locator and binds the
  locator flexfield's search popup (`kf1SPOP`). Only an unknown subinventory answers
  "Invalid value". Check that the next field opened and that no search was bound.
  (`isDisabled`, `opensFlexfieldSearch`)
- **Availability is counted for the move.** The page's "Line N: Availability" panel shows
  available and on-hand at the source, and recounts available once the destination is entered:
  1 at BACKSTOCK SPO.01.01 became 0 for a move to STAGING, which held −1 of the item. After the
  quantity it shows the source's figure again, so read it just before the quantity.
- **A quantity over what is available opens a question, not an error**: popup
  `AT1:QtyWarnSubinvDef` (INV-2415144) is bound with no message; going on regardless ends in
  error INV-2415089. Refuse the line; never answer Yes. (`readAvailability`, `opensPopup`)
- **Submit posts the whole page.** The button has no partial submit: send a plain form post
  with no `PROCESS`, `RENDER` or `DELTAS` (`AdfWindow.submitPage`). Fusion answers with a new,
  empty form and no message, and posts the transactions some seconds later, a pair per line
  (out of the source, into the destination) under one transaction set. Confirm from Review
  Completed Transactions. Whether Submit is enabled shows only once the button bar is
  re-rendered (a line's selection with `RENDER` the bar).
- **The form's Date is when it opened**, and the transfer carries it. Each transfer opens a
  fresh form: leave with Cancel, confirm the close-tab warning, and click the task link again
  in the same window. (`openTaskLink`, `leaveTab`)

### An adjustment form fills in what it takes out (Inventory Adjustment)

Inventory Adjustment is Oracle's miscellaneous transaction, on the same form pattern as the
transfer (`inventory-form.ts` holds what they share). What differs:

- **The type decides the header.** Type (`miscTransactionTypeIdId`) is a combobox that
  matches names without regard to case and takes the first match, so of two types differing
  only in case, one cannot be chosen by name. A type whose source is an account alias shows the
  alias flexfield (`kf4CS`, one segment) and keeps Account (`kf3CS`) locked, because the alias
  decides it; a miscellaneous issue or receipt shows a free-text Source (`miscTxnSource`, 80
  characters, otherwise in a hidden row) and opens Account, a general ledger combination of
  every segment. Read what a type takes from the header the answer re-renders: set up enabled
  and not inside a `display:none` element. (`readTypeFields`)
- **Unknown header values.** An unknown alias answers "The combination is not valid." and Add
  stays disabled; an unknown account binds the account flexfield's search (`kf3SPOP`), with no
  message.
- **Listing values.** The Type lookup asks for at least one criterion, so search it with `%`
  after switching it to advanced mode (`listLookupValues`). The alias flexfield's search lists
  every alias with its segment left blank, but only when the search is processed under the
  popup; processed under its button alone it reruns the previous search. (`listFlexfieldValues`)
- **A type that takes stock out fills in the location.** Entering the item fills in its
  subinventory and locator; a type that puts stock in leaves them blank. Entering the value a
  field already holds is answered with nothing re-rendered, so enter only what differs, and
  read whether a field is open from the newest answer that set it up.
- **Taking out more than is available opens a question, not an error**: popup `AT1:QtyWarning`
  (INV-2415144, "Do you want to continue? Yes/No") is bound with no message. Refuse the line;
  never answer Yes. A quantity is always positive (−1 is "not valid"); the type gives the
  direction.
- **Line ids differ from the transfer's**: locator `locatoridCS`, quantity `txnQtyid`, and Use
  Current Item Cost `useItmCstId`, which stays Yes like the header's `soc1`.
- **Read back** from Review Completed Transactions by type: an alias adjustment carries source
  type Account Alias with the alias as Source Reference, and one transaction per line, positive
  in, negative out.

### Close Line asks about the whole request (Manage Movement Requests)

The results table's Actions menu acts on the selected line: Close Movement Request
(`AT1:_ATp:comrh`) closes its whole request, and Close Movement Request Line (`clmrl`) closes
that line. Cancel (`camrh`, `camrl`) sits beside them; the plugin never uses it.

- **Each Close asks first.** The menu item is a server action that binds a Yes/No popup:
  `AT1:closePp` for the request, `AT1:closeLinePp` for the line. Their content is lazy, so
  the message arrives with the binding answer and names the selected row's request. A popup
  fetched on its own (a `fetch` event) shows the buttons but an empty message. Yes and No
  are buttons inside the dialog (`cb7`/`cb8`, `cb11`/`cb12`), clicked as an action processed
  under the popup with its `_shown` delta. No changes nothing and re-renders nothing.
  (`attemptClose`, `dialogButtonEvent`)
- **The question cannot tell the two Closes apart.** Both read "If you close movement
  request ATL081-597450, you can do nothing further with it other than view its content. Do
  you want to continue?", for a line of a four-line request too. The line tool therefore
  reads the whole request back and reports the lines it was not asked to close.
- **No Close is offered for a closed line**: the menu item answers with nothing at all, no
  popup and no message. (`unavailable`)
- **The menu's disabled state is client-side.** The page renders the Close items disabled
  until a row is selected, and the selection answer does not re-render them. The server
  checks the selected row itself when the item is clicked.
- **Each Close searches afresh.** A search folds the query panel, and the next search must
  unfold it first (`search-screen` does). Row keys belong to the response that rendered
  them, so each Close runs on the rows of its own search.
- **Line numbers name a line; items do not.** One request can hold the same item on two
  lines (ATL081-597450 lines 2 and 3), so a line is named by number and checked by item.

## Module map

| Module | Responsibility |
| --- | --- |
| `adf-protocol.ts` | Event encoding, response parsing, messages, `elementText`, `isDisabled`, `opensPopup` |
| `adf-window.ts` | Background window: `submit`, `submitPage` (whole-page posts), `download`, `WindowClosedError` |
| `work-area.ts` | Home tiles, Tasks panel, task category, finding and opening a task's link |
| `search-page.ts` | Query panel parsing, criteria (`Criterion`), search/export events, `parseExport` |
| `operation-queue.ts` | One window's queue of operations, with the progress heartbeat |
| `search-screen.ts` | One kept window per screen; reopen, leading criteria, lookups, `SearchRejectedError` |
| `results.ts` | Results readers: export, export + detail pages, tree, rendered rows (+ details) |
| `flat-table.ts` | Plain table parsing, row keys, paging and selection state, Show All columns |
| `tree-table.ts` | Tree tables: rows, expansion events |
| `detail-page.ts` | Row links, label/value fields, sections, Done, leaving a tab through its close-tab warning |
| `row-actions.ts` | Row selection, menu commands, dialogs and their buttons (About This Record, availability, picks) |
| `movement-requests.ts` | Manage Movement Requests: its columns, a request's lines, Close Movement Request and Close Movement Request Line |
| `lookup.ts` | A field's "Search and Select" dialog: partial-number matches, or every value it lists |
| `attribute-fields.ts` | The Add Fields dialog of attributes: tree walk, Move, OK |
| `item-page.ts` | The Manage Items item page: open from a row, Relationships sub-tabs, Cancel |
| `product-information.ts` | Product Information Management tile setting, Manage Items screen, criteria and reader |
| `gtin.ts` | Barcodes to GTIN-14, GS1 check digit |
| `purchase-order-lines.ts` | An order's lines table (paging to a line, a checked selection) and the Close Line dialog |
| `receiving.ts` | The Receive Expected Shipments screen and its document criteria |
| `inventory-transactions.ts` | The Review Completed Transactions screen and its criteria |
| `inventory-form.ts` | The Inventory tasks' transaction forms: reading a form, entering fields, lines and availability, Submit and its answer, one kept window per task |
| `flexfield.ts` | Key flexfields (locators, account aliases, accounts): their search, listing combinations, segment labels |
| `subinventory-transfer.ts` | Create Subinventory Transfer: the type, entering and checking lines, matching the posted pairs |
| `inventory-adjustment.ts` | Inventory Adjustment: what each type takes, the header, lines, the options, matching what each line posted |
| `bi-publisher.ts` | BI Publisher reports: run with parameters, poll, parse HTML output |
| `session-keep-alive.ts` | Extending the page's ADF session before it expires, when `keepSessionAlive` is on |
| `rgn.ts` | The RGN reports (R-077 stages, return bank, unmatched credits, dashboard; R-442 print) |
| `inventory.ts`, `procurement.ts` | Work-area tile settings, task categories and Manage Orders criteria |
| `tools/schemas.ts` | Output schemas and row mappers for every tool |
| `tools/posted-transactions.ts` | Reading a submitted form's transactions back from Review Completed Transactions |

## Output conventions

- **Optional data is absent, not blank.** Fields read only on request (`include_details`,
  `include_availability`, `include_lines`) are left out when not requested. An agent once
  read blank placeholders as "Fusion has no value". When present, an empty string means
  Fusion has no value.
- **Failure is an error, never an empty result.** "No data" and "failed quietly" must not
  look alike.
- **Statuses over errors** where the answer is informative: an unknown document number is a
  `not_found` status, not a thrown rejection.
- **Full data.** Return locators, not just subinventories; keep every column the page
  exports (`additional_columns`, `columns`, `details`).
