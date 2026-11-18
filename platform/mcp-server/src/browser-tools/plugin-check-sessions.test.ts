import { beforeEach, describe, expect, test, vi } from 'vitest';
import { recoverSession } from '../session-recovery.js';
import type { RegisteredPlugin, ServerState, TabMapping } from '../state.js';
import { createState } from '../state.js';
import { pluginCheckSessions } from './plugin-check-sessions.js';

vi.mock('../session-recovery.js', () => ({ recoverSession: vi.fn() }));

const plugin = (name: string, displayName: string): RegisteredPlugin =>
  ({ name, displayName, urlPatterns: [], excludePatterns: [], tools: [] }) as unknown as RegisteredPlugin;

/** A state with the given plugins installed and the given tab mapping reported by one connection. */
const stateWith = (plugins: RegisteredPlugin[], mapping: Record<string, TabMapping>): ServerState => {
  const state = createState();
  state.registry = {
    plugins: new Map(plugins.map(p => [p.name, p])),
    toolLookup: new Map(),
    failures: [],
  } as unknown as ServerState['registry'];
  state.extensionConnections.set('conn', {
    ws: { send() {}, close() {} },
    connectionId: 'conn',
    profileLabel: 'A',
    tabMapping: new Map(Object.entries(mapping)),
    activeNetworkCaptures: new Set(),
  });
  return state;
};

const TEAMS = plugin('teams', 'Microsoft Teams');
const JIRA = plugin('jira', 'Jira');
const FUSION = plugin('oracle-fusion', 'Oracle Fusion');

const READY_TEAMS: TabMapping = {
  state: 'ready',
  tabs: [{ tabId: 11, url: 'https://teams.cloud.microsoft/', title: '', ready: true }],
};

beforeEach(() => {
  vi.mocked(recoverSession).mockReset();
});

describe('plugin_check_sessions', () => {
  test('reports each plugin from the tab mapping without opening anything', async () => {
    const state = stateWith([TEAMS, JIRA], { teams: READY_TEAMS });

    const reports = await pluginCheckSessions.handler({ plugins: undefined, recover: undefined }, state);

    expect(reports).toEqual([
      { plugin: 'teams', site: 'Microsoft Teams', tabs: 1, status: 'ready', tabId: 11 },
      { plugin: 'jira', site: 'Jira', tabs: 0, status: 'no_tab' },
    ]);
    expect(recoverSession).not.toHaveBeenCalled();
  });

  test('marks only the tabs recovery opened, never a ready tab the user already had', async () => {
    const state = stateWith([TEAMS, JIRA, FUSION], { teams: READY_TEAMS });
    vi.mocked(recoverSession).mockImplementation(async (_state, target) =>
      target.name === 'jira'
        ? { kind: 'recovered', tabId: 21, url: 'https://gpcprod.atlassian.net/' }
        : { kind: 'needs_login', tabId: 31, url: 'https://x.oraclecloud.com/fscmUI/', reason: 'it timed out' },
    );

    const reports = await pluginCheckSessions.handler(
      { plugins: ['teams', 'jira', 'oracle-fusion'], recover: true },
      state,
    );

    expect(reports).toEqual([
      { plugin: 'teams', site: 'Microsoft Teams', tabs: 1, status: 'ready', tabId: 11 },
      {
        plugin: 'jira',
        site: 'Jira',
        tabs: 1,
        status: 'recovered',
        tabId: 21,
        openedTabId: 21,
        url: 'https://gpcprod.atlassian.net/',
      },
      expect.objectContaining({ plugin: 'oracle-fusion', status: 'needs_login', tabId: 31, openedTabId: 31 }),
    ]);
    expect(recoverSession).toHaveBeenCalledTimes(2);
  });

  test('reports a page that answered with an HTTP error as a site error, with no tab to close', async () => {
    const state = stateWith([JIRA], {});
    vi.mocked(recoverSession).mockResolvedValue({
      kind: 'page_error',
      url: 'https://contoso.atlassian.net/',
      status: 404,
    });

    const [report] = (await pluginCheckSessions.handler({ plugins: ['jira'], recover: true }, state)) as unknown[];

    expect(report).toEqual({
      plugin: 'jira',
      site: 'Jira',
      tabs: 0,
      status: 'site_error',
      url: 'https://contoso.atlassian.net/',
      note: 'https://contoso.atlassian.net/ answered HTTP 404, so recovery closed the tab it opened. Open Jira in the browser once.',
    });
  });

  test('marks the tab a recent failed recovery left open', async () => {
    const state = stateWith([FUSION], {});
    state.sessionRecovery.stalled.set('oracle-fusion', {
      at: Date.now(),
      outcome: { kind: 'needs_login', tabId: 31, url: 'https://x.oraclecloud.com/fscmUI/', reason: 'it timed out' },
    });

    const [report] = (await pluginCheckSessions.handler({ plugins: ['oracle-fusion'] }, state)) as unknown[];

    expect(report).toMatchObject({ status: 'needs_login', tabId: 31, openedTabId: 31 });
  });

  test('reports a page that kept reloading as a site error, now and after a recent recovery', async () => {
    const state = stateWith([FUSION], {});
    const loop = {
      kind: 'reload_loop' as const,
      url: 'https://x.oraclecloud.com/fscmUI/faces/FuseWelcome',
      navigations: 21,
    };
    const note =
      'https://x.oraclecloud.com/fscmUI/faces/FuseWelcome kept reloading (21 navigations without settling), so ' +
      'recovery closed the tab it opened. Sign in to Oracle Fusion in the browser once.';
    vi.mocked(recoverSession).mockResolvedValue(loop);

    const [recovered] = (await pluginCheckSessions.handler(
      { plugins: ['oracle-fusion'], recover: true },
      state,
    )) as unknown[];
    state.sessionRecovery.stalled.set('oracle-fusion', { at: Date.now(), outcome: loop });
    const [later] = (await pluginCheckSessions.handler({ plugins: ['oracle-fusion'] }, state)) as unknown[];

    for (const report of [recovered, later]) {
      expect(report).toEqual({
        plugin: 'oracle-fusion',
        site: 'Oracle Fusion',
        tabs: 0,
        status: 'site_error',
        url: loop.url,
        note,
      });
    }
  });

  test('requires the plugins to recover, and rejects unknown names', async () => {
    const state = stateWith([TEAMS], {});

    expect(await pluginCheckSessions.handler({ recover: true }, state)).toEqual({
      error: 'recover needs the plugins to open; name them in plugins.',
    });
    expect(await pluginCheckSessions.handler({ plugins: ['nope'] }, state)).toMatchObject({
      error: expect.stringContaining('Unknown plugin(s): nope'),
    });
  });
});
