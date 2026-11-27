import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { dispatchToExtension } from './extension-protocol.js';
import {
  classifySessionFailure,
  describeRecoveryFailure,
  markSessionWorking,
  RECOVERY_COOLDOWN_MS,
  RECOVERY_LOOP_NAVIGATIONS,
  RECOVERY_READY_TIMEOUT_MS,
  RECOVERY_SETTLE_MS,
  recoverSession,
  recoveryUrl,
  rememberReadyTab,
} from './session-recovery.js';
import type { ExtensionConnection, RegisteredPlugin, ServerState } from './state.js';
import { createState } from './state.js';

const configDir = vi.hoisted(() => ({ path: '' }));
vi.mock('./config.js', () => ({ getConfigDir: () => configDir.path }));
vi.mock('./extension-protocol.js', () => ({ dispatchToExtension: vi.fn() }));
vi.mock('./logger.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const plugin = (overrides: Partial<RegisteredPlugin> = {}): RegisteredPlugin =>
  ({
    name: 'servicenow',
    displayName: 'ServiceNow',
    urlPatterns: ['*://*.service-now.com/*'],
    excludePatterns: [],
    tools: [],
    ...overrides,
  }) as RegisteredPlugin;

/** A connection from the browser, new on every connect as after a Chrome restart. */
const browserConnection = (): ExtensionConnection => ({
  ws: { send() {}, close() {} },
  connectionId: 'conn',
  profileLabel: 'A',
  tabMapping: new Map(),
  activeNetworkCaptures: new Set(),
});

const connect = (state: ServerState): ExtensionConnection => {
  const conn = browserConnection();
  state.extensionConnections.set('conn', conn);
  return conn;
};

interface TabBehavior {
  /** The HTTP status the page loaded with, or null when the browser cannot say. */
  httpStatus?: number | null;
  /** Whether the browser reports where the tab is; when false, getTabInfo carries no URL. */
  reportsUrl?: boolean;
  /** Whether the page reloads at a new address on every look, never settling. */
  reloads?: boolean;
}

/**
 * Make the extension open tab `tabId` and report it ready when `ready` is true.
 * Its page stays at the address it opened, loaded, unless `reloads` is set.
 */
const openTabAs = (
  conn: ExtensionConnection,
  tabId: number,
  ready: boolean,
  { httpStatus = 200, reportsUrl = true, reloads = false }: TabBehavior = {},
): void => {
  let opened = '';
  let looks = 0;
  vi.mocked(dispatchToExtension).mockImplementation(async (_state, method, params) => {
    if (method === 'browser.getTabInfo') {
      looks++;
      const url = reloads ? `${opened}?_afrLoop=${looks}` : opened;
      return { id: tabId, httpStatus, status: 'complete', ...(reportsUrl && { url }) };
    }
    if (method === 'browser.closeTab') {
      conn.tabMapping.delete('servicenow');
      return { ok: true };
    }
    opened = String((params as { url: string }).url);
    conn.tabMapping.set('servicenow', {
      state: ready ? 'ready' : 'unavailable',
      tabs: [{ tabId, url: opened, title: '', ready }],
    });
    return { id: tabId };
  });
};

interface FakeTab {
  url: string;
  title?: string;
  active?: boolean;
}

/**
 * A browser holding `tabs`, of which `mapped` are matched by the plugin. A tab
 * recovery reloads or opens (new ones get ids from 90) is matched and comes back
 * ready when `signsIn` is true. Every page answers `httpStatus`.
 */
const browserWith = (
  conn: ExtensionConnection,
  tabs: Record<number, FakeTab>,
  signsIn: boolean,
  mapped: number[] = [],
  httpStatus = 200,
): void => {
  const matched = new Set(mapped);
  const ready = new Set<number>();
  let next = 90;
  const sync = (): void => {
    conn.tabMapping.set('servicenow', {
      state: ready.size > 0 ? 'ready' : 'unavailable',
      tabs: [...matched].map(id => ({ tabId: id, url: tabs[id]?.url ?? '', title: '', ready: ready.has(id) })),
    });
  };
  sync();
  vi.mocked(dispatchToExtension).mockImplementation(async (_state, method, params) => {
    const p = params as { tabId?: number; url?: string };
    if (method === 'browser.getTabInfo') {
      const tab = tabs[p.tabId ?? -1];
      if (!tab) throw new Error(`No tab with id: ${p.tabId}`);
      return {
        id: p.tabId,
        url: tab.url,
        title: tab.title ?? '',
        active: tab.active ?? false,
        status: 'complete',
        httpStatus,
      };
    }
    if (method === 'browser.closeTab') {
      delete tabs[p.tabId ?? -1];
      matched.delete(p.tabId ?? -1);
      sync();
      return { ok: true };
    }
    const id = method === 'browser.openTab' ? next++ : (p.tabId ?? -1);
    // A reload keeps the page's address; opening or navigating moves the tab to the URL given.
    tabs[id] = { ...tabs[id], url: method === 'browser.reloadTab' ? (tabs[id]?.url ?? '') : String(p.url) };
    matched.add(id);
    if (signsIn) ready.add(id);
    sync();
    return { id };
  });
};

/** Run a recovery on a faked clock, letting the tab settle or the wait run out. */
const recoverOnFakeClock = async (state: ServerState, target: RegisteredPlugin) => {
  // Read the saved URLs before the clock is faked: the file read is real I/O.
  await recoveryUrl(state, target);
  vi.useFakeTimers();
  const pending = recoverSession(state, target);
  await vi.advanceTimersByTimeAsync(RECOVERY_READY_TIMEOUT_MS + 1_000);
  return pending;
};

/** The tabs recovery asked the browser to open. */
const openedTabs = (): unknown[] =>
  vi
    .mocked(dispatchToExtension)
    .mock.calls.filter(([, method]) => method === 'browser.openTab')
    .map(([, , params]) => params);

beforeEach(() => {
  configDir.path = mkdtempSync(join(tmpdir(), 'session-recovery-'));
  vi.mocked(dispatchToExtension).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(configDir.path, { recursive: true, force: true });
});

describe('classifySessionFailure', () => {
  const enabled = (): ServerState => {
    const state = createState();
    state.sessionRecovery.enabled = true;
    return state;
  };
  const NO_TAB = { code: -32001, message: 'No matching tab for plugin "x" (state: closed)' };

  test('recognizes a missing tab, an unready adapter and a rejected session', () => {
    expect(classifySessionFailure(enabled(), NO_TAB, false)).toBe('no_tab');
    expect(classifySessionFailure(enabled(), { code: -32002, message: 'Adapter "x" not ready' }, false)).toBe(
      'not_ready',
    );
    expect(
      classifySessionFailure(
        enabled(),
        { code: -32603, message: 'HTTP 401', data: { code: 'AUTH_ERROR', category: 'auth' } },
        false,
      ),
    ).toBe('auth');
  });

  test('leaves alone a tab that closed mid-call, other errors, and targeted calls', () => {
    const state = enabled();
    expect(classifySessionFailure(state, { code: -32001, message: 'Tab closed during tool dispatch' }, false)).toBe(
      undefined,
    );
    expect(
      classifySessionFailure(state, { code: -32603, message: 'boom', data: { category: 'internal' } }, false),
    ).toBeUndefined();
    expect(classifySessionFailure(state, { code: -32002, message: 'Adapter "x" not ready' }, true)).toBeUndefined();
  });

  test('recovers nothing unless the sessionRecovery setting is on', () => {
    expect(classifySessionFailure(createState(), NO_TAB, false)).toBeUndefined();
  });
});

describe('recovery URL', () => {
  /** A state whose registry holds the given plugins. */
  const stateWith = (...plugins: RegisteredPlugin[]): ServerState => {
    const state = createState();
    state.registry = {
      plugins: new Map(plugins.map(p => [p.name, p])),
      toolLookup: new Map(),
      failures: [],
    } as unknown as ServerState['registry'];
    return state;
  };

  const readyTab = (url: string) => ({ state: 'ready' as const, tabs: [{ tabId: 2, url, title: '', ready: true }] });

  test('remembers the origin of a ready tab, not the record it shows, and saves it', async () => {
    vi.useFakeTimers();
    const state = stateWith(plugin());
    rememberReadyTab(
      state,
      'servicenow',
      {
        state: 'ready',
        tabs: [
          { tabId: 1, url: 'https://gpc.service-now.com/login.do', title: '', ready: false },
          {
            tabId: 2,
            url: 'https://gpc.service-now.com/now/nav/ui/classic/incident.do?sys_id=1#x',
            title: '',
            ready: true,
          },
        ],
      },
      browserConnection(),
    );

    expect(await recoveryUrl(state, plugin())).toBe('https://gpc.service-now.com/');
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(join(configDir.path, 'session-urls.json'), 'utf-8'))).toEqual({
        servicenow: 'https://gpc.service-now.com/',
      }),
    );
  });

  test('keeps the fixed path the URL pattern requires', async () => {
    const fusion = plugin({ name: 'oracle-fusion', urlPatterns: ['*://*.oraclecloud.com/fscmUI/*'] });
    const state = stateWith(fusion);

    rememberReadyTab(
      state,
      'oracle-fusion',
      readyTab('https://x.fa.ocs.oraclecloud.com/fscmUI/faces/FuseWelcome?_adf=1'),
      browserConnection(),
    );

    expect(await recoveryUrl(state, fusion)).toBe('https://x.fa.ocs.oraclecloud.com/fscmUI/');
  });

  test("opens the plugin's entry path on the host it was last ready on", async () => {
    const fusion = plugin({
      name: 'oracle-fusion',
      urlPatterns: ['*://*.oraclecloud.com/fscmUI/*'],
      entryPath: '/fscmUI/faces/FuseWelcome',
    });
    const state = stateWith(fusion);

    rememberReadyTab(
      state,
      'oracle-fusion',
      readyTab('https://x.fa.ocs.oraclecloud.com/fscmUI/faces/Item?id=1'),
      browserConnection(),
    );

    expect(state.sessionRecovery.urls.get('oracle-fusion')).toBe('https://x.fa.ocs.oraclecloud.com/fscmUI/');
    expect(await recoveryUrl(state, fusion)).toBe('https://x.fa.ocs.oraclecloud.com/fscmUI/faces/FuseWelcome');
  });

  test('opens the entry path on the host the user signs in to when the homepage is another host', async () => {
    const teams = plugin({
      name: 'teams',
      homepage: 'https://teams.live.com/v2/',
      urlPatterns: ['*://teams.live.com/*', '*://teams.cloud.microsoft/*'],
      entryPath: '/v2/',
    });
    const state = stateWith(teams);

    rememberReadyTab(state, 'teams', readyTab('https://teams.cloud.microsoft/?tenant=1'), browserConnection());

    expect(await recoveryUrl(state, teams)).toBe('https://teams.cloud.microsoft/v2/');
  });

  test('opens the homepage rather than a fixed path that names a kind of link', async () => {
    const excel = plugin({
      name: 'excel-online',
      homepage: 'https://excel.cloud.microsoft/',
      urlPatterns: ['*://excel.cloud.microsoft/*', '*://*.sharepoint.com/:x:/*'],
    });
    const state = stateWith(excel);

    rememberReadyTab(
      state,
      'excel-online',
      readyTab('https://contoso-my.sharepoint.com/:x:/r/personal/a/Book.xlsx'),
      browserConnection(),
    );

    expect(state.sessionRecovery.urls.get('excel-online')).toBe('https://contoso-my.sharepoint.com/:x:/');
    expect(await recoveryUrl(state, excel)).toBe('https://excel.cloud.microsoft/');
  });

  test('opens the root of the host the user signs in to when the homepage is another host', async () => {
    const teams = plugin({
      name: 'teams',
      homepage: 'https://teams.live.com/v2/',
      urlPatterns: ['*://teams.live.com/*', '*://teams.cloud.microsoft/*'],
    });
    const state = stateWith(teams);

    rememberReadyTab(state, 'teams', readyTab('https://teams.cloud.microsoft/?tenant=1'), browserConnection());

    expect(await recoveryUrl(state, teams)).toBe('https://teams.cloud.microsoft/');
  });

  test('keeps a homepage on the host the plugin was last ready on', async () => {
    const jira = plugin({
      name: 'jira',
      homepage: 'https://contoso.atlassian.net/jira/for-you',
      urlPatterns: ['*://*.atlassian.net/*'],
    });
    const state = stateWith(jira);

    rememberReadyTab(state, 'jira', readyTab('https://contoso.atlassian.net/browse/OPS-1'), browserConnection());

    expect(await recoveryUrl(state, jira)).toBe('https://contoso.atlassian.net/jira/for-you');
  });

  test('ignores a plugin the registry does not hold', async () => {
    const state = stateWith();

    rememberReadyTab(state, 'servicenow', readyTab('https://gpc.service-now.com/'), browserConnection());

    expect(state.sessionRecovery.urls.size).toBe(0);
  });

  test('reads the saved page after a restart, and falls back to the homepage', async () => {
    writeFileSync(
      join(configDir.path, 'session-urls.json'),
      JSON.stringify({ servicenow: 'https://a.service-now.com/' }),
    );

    expect(await recoveryUrl(createState(), plugin())).toBe('https://a.service-now.com/');
    expect(
      await recoveryUrl(createState(), plugin({ name: 'teams', homepage: 'https://teams.microsoft.com/v2/?x' })),
    ).toBe('https://teams.microsoft.com/v2/');
    expect(await recoveryUrl(createState(), plugin({ name: 'jira' }))).toBeUndefined();
  });
});

describe('recoverSession', () => {
  test('opens a background tab at the remembered page and waits for it to settle ready', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/now/nav/ui/home');
    openTabAs(conn, 7, true);
    await recoveryUrl(state, plugin());
    vi.useFakeTimers();

    let outcome: unknown;
    void recoverSession(state, plugin()).then(result => {
      outcome = result;
    });
    await vi.advanceTimersByTimeAsync(RECOVERY_SETTLE_MS - 500);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome).toEqual({ kind: 'recovered', tabId: 7, url: 'https://gpc.service-now.com/now/nav/ui/home' });
    expect(openedTabs()).toEqual([
      { url: 'https://gpc.service-now.com/now/nav/ui/home', active: false, connectionId: 'conn' },
    ]);
  });

  test('closes a tab that keeps reloading although its adapter reports ready, then holds off another', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true, { reloads: true });

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toEqual({
      kind: 'reload_loop',
      url: 'https://gpc.service-now.com/',
      navigations: RECOVERY_LOOP_NAVIGATIONS + 1,
    });
    expect(dispatchToExtension).toHaveBeenCalledWith(state, 'browser.closeTab', { tabId: 7, connectionId: 'conn' });
    expect(await recoverSession(state, plugin())).toEqual(outcome);
    expect(openedTabs()).toHaveLength(1);
  });

  test('counts a page that answered with an HTTP error as unusable, even when its adapter reports ready', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true, { httpStatus: 404 });

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toEqual({ kind: 'page_error', url: 'https://gpc.service-now.com/', status: 404 });
    expect(dispatchToExtension).toHaveBeenCalledWith(state, 'browser.closeTab', { tabId: 7, connectionId: 'conn' });
  });

  test('counts a ready page as recovered when the browser cannot tell its HTTP status', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true, { httpStatus: null });

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 7 });
  });

  test('counts a ready tab as recovered at once when the browser cannot say where it is', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true, { reportsUrl: false });

    expect(await recoverSession(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 7 });
  });

  test('treats a page that answered 401 as a sign-in, leaving its tab open', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true, { httpStatus: 401 });

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toEqual({
      kind: 'needs_login',
      url: 'https://gpc.service-now.com/',
      tabId: 7,
      reason: 'the page answered HTTP 401, asking for credentials',
    });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.closeTab', expect.anything());
  });

  test('shares one recovery between concurrent calls', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, true);
    await recoveryUrl(state, plugin());
    vi.useFakeTimers();

    const both = Promise.all([recoverSession(state, plugin()), recoverSession(state, plugin())]);
    await vi.advanceTimersByTimeAsync(RECOVERY_SETTLE_MS + 1_000);
    const [first, second] = await both;

    expect(first).toEqual(second);
    expect(openedTabs()).toHaveLength(1);
  });

  test('reports needs_login when the tab never becomes ready, then holds off opening another', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    openTabAs(conn, 7, false);

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toMatchObject({ kind: 'needs_login', url: 'https://gpc.service-now.com/', tabId: 7 });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.closeTab', expect.anything());
    expect(await recoverSession(state, plugin())).toEqual(outcome);
    expect(openedTabs()).toHaveLength(1);

    // After the cooldown the same tab is reloaded; no second tab is opened.
    vi.setSystemTime(Date.now() + RECOVERY_COOLDOWN_MS);
    browserWith(conn, { 7: { url: 'https://gpc.service-now.com/' } }, true, [7]);
    const next = recoverSession(state, plugin());
    await vi.advanceTimersByTimeAsync(RECOVERY_SETTLE_MS + 1_000);
    expect(await next).toMatchObject({ kind: 'recovered', tabId: 7, reused: true });
    expect(openedTabs()).toHaveLength(1);
  });

  test("reloads the plugin's own tab where it is instead of opening another", async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    browserWith(conn, { 5: { url: 'https://gpc.service-now.com/now/incident/123' } }, true, [5]);

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toEqual({ kind: 'recovered', tabId: 5, url: 'https://gpc.service-now.com/', reused: true });
    expect(dispatchToExtension).toHaveBeenCalledWith(state, 'browser.reloadTab', { tabId: 5, connectionId: 'conn' });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.navigateTab', expect.anything());
    expect(openedTabs()).toHaveLength(0);
  });

  test('reuses the tab a signed-out site sent to a sign-in page, and never closes it', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    state.sessionRecovery.tabs.set('servicenow', { tabId: 5, connection: conn });
    browserWith(
      conn,
      {
        5: { url: 'https://login.microsoftonline.com/abc/oauth2/authorize?client=1', title: 'Sign in to your account' },
      },
      false,
    );

    const outcome = await recoverOnFakeClock(state, plugin());

    expect(outcome).toMatchObject({ kind: 'needs_login', tabId: 5, reused: true });
    expect(dispatchToExtension).toHaveBeenCalledWith(state, 'browser.navigateTab', {
      tabId: 5,
      url: 'https://gpc.service-now.com/',
      connectionId: 'conn',
    });
    expect(openedTabs()).toHaveLength(0);
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.closeTab', expect.anything());
  });

  test('reloads a sign-in page even in front of the user', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    state.sessionRecovery.tabs.set('servicenow', { tabId: 5, connection: conn });
    browserWith(conn, { 5: { url: 'https://login.microsoftonline.com/abc', active: true } }, true);

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 5, reused: true });
    expect(openedTabs()).toHaveLength(0);
  });

  test('leaves the site tab in front of the user alone, then reuses the one tab it opened', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    browserWith(conn, { 5: { url: 'https://gpc.service-now.com/now/incident/123', active: true } }, false, [5]);

    const first = await recoverOnFakeClock(state, plugin());
    expect(first).toMatchObject({ kind: 'needs_login', tabId: 90 });
    expect(first).not.toHaveProperty('reused');
    expect(dispatchToExtension).not.toHaveBeenCalledWith(
      state,
      'browser.navigateTab',
      expect.objectContaining({ tabId: 5 }),
    );

    vi.setSystemTime(Date.now() + RECOVERY_COOLDOWN_MS);
    const second = recoverSession(state, plugin());
    await vi.advanceTimersByTimeAsync(RECOVERY_READY_TIMEOUT_MS + 1_000);
    expect(await second).toMatchObject({ kind: 'needs_login', tabId: 90, reused: true });
    expect(openedTabs()).toHaveLength(1);
  });

  test('leaves a remembered tab that moved on to another site alone', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    state.sessionRecovery.tabs.set('servicenow', { tabId: 5, connection: conn });
    browserWith(conn, { 5: { url: 'https://www.example.com/news' } }, true);

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 90 });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.navigateTab', expect.anything());
  });

  test("leaves a remembered tab alone that shows another site's sign-in page by its title only", async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    state.sessionRecovery.tabs.set('servicenow', { tabId: 5, connection: conn });
    browserWith(conn, { 5: { url: 'https://www.example.com/account', title: 'Sign in to Example' } }, true);

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 90 });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.navigateTab', expect.anything());
  });

  test('forgets a remembered tab once the browser has reconnected, as its id may name another tab', async () => {
    const state = createState();
    const before = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    state.sessionRecovery.tabs.set('servicenow', { tabId: 5, connection: before });
    // Chrome restarted: a new connection whose tab 5 is an unrelated sign-in page.
    const after = connect(state);
    browserWith(after, { 5: { url: 'https://login.microsoftonline.com/other-tenant' } }, true);

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'recovered', tabId: 90 });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.getTabInfo', {
      tabId: 5,
      connectionId: 'conn',
    });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.navigateTab', expect.anything());
  });

  test('remembers the tab a plugin is ready in, on the connection that reported it', () => {
    const state = createState();
    const conn = connect(state);
    rememberReadyTab(
      state,
      'servicenow',
      { state: 'ready', tabs: [{ tabId: 4, url: 'https://gpc.service-now.com/', title: '', ready: true }] },
      conn,
    );
    expect(state.sessionRecovery.tabs.get('servicenow')).toEqual({ tabId: 4, connection: conn });
  });

  test('does not close a reused tab that answers with an HTTP error', async () => {
    const state = createState();
    const conn = connect(state);
    state.sessionRecovery.urls.set('servicenow', 'https://gpc.service-now.com/');
    browserWith(conn, { 5: { url: 'https://gpc.service-now.com/' } }, true, [5], 503);

    expect(await recoverOnFakeClock(state, plugin())).toMatchObject({ kind: 'page_error', status: 503, reused: true });
    expect(dispatchToExtension).not.toHaveBeenCalledWith(state, 'browser.closeTab', expect.anything());
  });

  test('a successful call ends the cooldown', async () => {
    const state = createState();
    connect(state);
    state.sessionRecovery.stalled.set('servicenow', {
      at: Date.now(),
      outcome: { kind: 'needs_login', url: 'https://gpc.service-now.com/', reason: 'r' },
    });

    markSessionWorking(state, 'servicenow');

    expect(state.sessionRecovery.stalled.has('servicenow')).toBe(false);
  });

  test('reports no_url for a plugin never seen signed in and without a homepage', async () => {
    expect(await recoverSession(createState(), plugin({ name: 'jira' }))).toEqual({ kind: 'no_url' });
    expect(dispatchToExtension).not.toHaveBeenCalled();
  });
});

/** The machine-readable block at the end of a recovery failure. */
const blockOf = (text: string): Record<string, unknown> =>
  JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, unknown>;

describe('describeRecoveryFailure', () => {
  test('names the site, the URL and the open tab, with a machine-readable block', () => {
    const { code, category, text } = describeRecoveryFailure(
      plugin(),
      { kind: 'needs_login', url: 'https://gpc.service-now.com/', tabId: 7, reason: 'it timed out' },
      'HTTP 401 User is not authenticated',
    );

    expect({ code, category }).toEqual({ code: 'NEEDS_LOGIN', category: 'auth' });
    expect(text).toContain('[ERROR code=NEEDS_LOGIN category=auth retryable=false] ServiceNow is not signed in.');
    expect(text).toContain('sign in at https://gpc.service-now.com/ (tab 7 is open there)');
    expect(text).toContain('Original error: HTTP 401 User is not authenticated');
    expect(blockOf(text)).toEqual({
      code: 'NEEDS_LOGIN',
      category: 'auth',
      retryable: false,
      plugin: 'servicenow',
      site: 'ServiceNow',
      url: 'https://gpc.service-now.com/',
      tabId: 7,
    });
  });

  test('reports a page that kept reloading as unavailable, naming how often it navigated', () => {
    const { code, category, text } = describeRecoveryFailure(
      plugin(),
      { kind: 'reload_loop', url: 'https://gpc.service-now.com/', navigations: 21 },
      'Failed to fetch',
    );

    expect({ code, category }).toEqual({ code: 'SITE_UNAVAILABLE', category: 'internal' });
    expect(text).toContain('https://gpc.service-now.com/ kept reloading (21 navigations without settling)');
    expect(blockOf(text)).toEqual({
      code: 'SITE_UNAVAILABLE',
      category: 'internal',
      retryable: false,
      plugin: 'servicenow',
      site: 'ServiceNow',
      url: 'https://gpc.service-now.com/',
      navigations: 21,
    });
  });

  test('reports a page that answered with an HTTP error as unavailable, not as a sign-in', () => {
    const { code, category, text } = describeRecoveryFailure(
      plugin(),
      { kind: 'page_error', url: 'https://gpc.service-now.com/', status: 404 },
      'No matching tab',
    );

    expect({ code, category }).toEqual({ code: 'SITE_UNAVAILABLE', category: 'internal' });
    expect(text).toContain('https://gpc.service-now.com/ answered HTTP 404');
    expect(text).not.toContain('sign in');
    expect(blockOf(text)).toEqual({
      code: 'SITE_UNAVAILABLE',
      category: 'internal',
      retryable: false,
      plugin: 'servicenow',
      site: 'ServiceNow',
      url: 'https://gpc.service-now.com/',
      httpStatus: 404,
    });
    expect(
      blockOf(describeRecoveryFailure(plugin(), { kind: 'page_error', url: 'https://x.test/', status: 503 }, 'x').text)
        .retryable,
    ).toBe(true);
  });
});
