/**
 * Session recovery for plugin tool calls.
 *
 * A plugin tool fails without doing anything when its site has no open tab,
 * when no matching tab has a ready adapter, or when the site rejects the
 * session (the adapter throws an `auth` ToolError, typically on HTTP 401).
 * All three have the same remedy a person would apply: open the site. Corporate
 * single sign-on usually re-establishes the session on its own while the page
 * loads, after which the call can run again.
 *
 * Recovery reuses a tab the site already has before it opens a new one, so
 * repeated failures leave no row of sign-in tabs behind (see `reusableTab`): a
 * tab of the plugin's site, reloaded where it is, or the tab the plugin was
 * last in, in the same browser session, that a signed-out site has since sent
 * to a sign-in page, sent back to the site. The tab in front of the user is
 * left alone while it shows the site itself (a call, an unsaved form); a
 * sign-in page in front of the user is reused, as it holds nothing to lose.
 * Only when no such tab exists does recovery open a background tab, at the
 * plugin's homepage or at the site it was last ready on when that is the user's
 * own host (see `recoveryUrl`), and it remembers that tab so the next recovery
 * reuses it rather than opening another. The session counts as recovered only when the
 * page settled (stayed on one address, loaded, for a few seconds), loaded
 * without an HTTP error, and the adapter reports ready. A page that answers
 * with an error, or that keeps reloading without settling, is reported as
 * SITE_UNAVAILABLE, and closed only when recovery opened it. When the tab does
 * not become ready (the site is waiting on an interactive sign-in), it is left
 * open for the user and the call fails with a structured NEEDS_LOGIN error
 * naming the site and URL.
 *
 * Recovery on failing calls is opt-in (config `sessionRecovery`), because it
 * trades a fast, precise failure for a wait of up to a minute: the right call
 * for an unattended run, not for someone watching. `plugin_check_sessions`
 * with `recover` runs it on request either way.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from '@opentabs-dev/shared';
import { getConfigDir } from './config.js';
import { dispatchToExtension } from './extension-protocol.js';
import { log } from './logger.js';
import type { ExtensionConnection, RegisteredPlugin, ServerState, TabMapping } from './state.js';
import { getAnyConnection } from './state.js';

/** JSON-RPC codes the extension uses for tab problems (see browser-extension json-rpc-errors.ts). */
const NO_USABLE_TAB = -32001;
const ADAPTER_NOT_READY = -32002;

/** How long a recovery tab may take to load, sign in and report its adapter ready. */
export const RECOVERY_READY_TIMEOUT_MS = 60_000;
const RECOVERY_POLL_INTERVAL_MS = 500;

/**
 * How long a recovery tab must stay on one address, with its adapter ready, to
 * count as loaded. A page can report ready on every load while it keeps
 * navigating, so a ready report alone does not mean the page has settled.
 */
export const RECOVERY_SETTLE_MS = 3_000;

/**
 * Navigations after which a recovery tab that has not settled is taken to be
 * reloading in a loop. Signing in takes a handful of redirects and then waits
 * on a page; a page that cannot finish loading can reload about once a second
 * for as long as the tab stays open.
 */
export const RECOVERY_LOOP_NAVIGATIONS = 20;

/**
 * After a recovery ends at a sign-in page or in a reload loop, further calls
 * report the same outcome for this long without opening another tab, so a run
 * of failing calls leaves one tab for the user rather than one per call.
 */
export const RECOVERY_COOLDOWN_MS = 10 * 60_000;

const SESSION_URLS_FILE = 'session-urls.json';
const SESSION_URLS_WRITE_DELAY_MS = 2_000;

/** Why a call could not run in a usable session. */
export type SessionFailure = 'no_tab' | 'not_ready' | 'auth';

/**
 * `reused` marks an outcome in a tab that was already open (the user's own, or
 * one an earlier recovery opened), which a caller must not close as its own.
 */
export type RecoveryOutcome =
  | { kind: 'recovered'; tabId: number; url: string; reused?: true }
  | { kind: 'needs_login'; url: string; tabId?: number; reason: string; reused?: true }
  /** The page answered with an HTTP error; recovery closed the tab if it opened it. */
  | { kind: 'page_error'; url: string; status: number; reused?: true }
  /** The page kept navigating without settling; recovery closed the tab if it opened it. */
  | { kind: 'reload_loop'; url: string; navigations: number; reused?: true }
  | { kind: 'no_url' };

/** A recovery that another attempt soon after would only repeat. */
export type StalledRecovery = Extract<RecoveryOutcome, { kind: 'needs_login' | 'reload_loop' }>;

/** Per-server recovery state, kept on ServerState. */
export interface SessionRecoveryState {
  /** Whether failing plugin calls recover on their own (config `sessionRecovery`). */
  enabled: boolean;
  /** Plugin name → the site it was last ready on: origin + the fixed path of its URL pattern. */
  urls: Map<string, string>;
  /** Resolves once `urls` has been merged with the copy on disk. */
  loaded: Promise<void> | null;
  writeTimer: ReturnType<typeof setTimeout> | null;
  /** One recovery per plugin at a time; concurrent failing calls share it. */
  inFlight: Map<string, Promise<RecoveryOutcome>>;
  /** Plugin name → the last recovery that stalled, at a sign-in page or in a reload loop. */
  stalled: Map<string, { at: number; outcome: StalledRecovery }>;
  /**
   * Plugin name → the tab the plugin was last ready in, or the last tab recovery
   * used for it. A signed-out site sends its tab to a sign-in page the plugin no
   * longer matches, so without this the next recovery would open another tab.
   */
  tabs: Map<string, RecoveryTab>;
}

/** A tab recovery works in, with the extension connection (the browser) that holds it. */
export interface RecoveryTab {
  tabId: number;
  /**
   * The connection the tab was seen on. Chrome numbers tabs afresh after a
   * restart, which also opens a new connection, so a remembered tab counts only
   * while this very connection is still open: after a restart its id may name
   * an unrelated tab. Every request about the tab goes to this connection.
   */
  connection: ExtensionConnection;
}

/** Whether a tab's connection is still the open one, so its tab id still names the same tab. */
const isLive = (state: ServerState, tab: RecoveryTab): boolean =>
  state.extensionConnections.get(tab.connection.connectionId) === tab.connection;

/** Send a request about a recovery tab to the browser that holds it. */
const dispatchForTab = (
  state: ServerState,
  method: string,
  tab: RecoveryTab,
  params: Record<string, unknown> = {},
): Promise<unknown> =>
  dispatchToExtension(state, method, { ...params, tabId: tab.tabId, connectionId: tab.connection.connectionId });

/**
 * Classify a failed dispatch. Returns undefined when recovery is off, for
 * failures recovery cannot help with, and for calls that targeted a tab: recovery runs the call again
 * in a different tab, which would override the caller's choice.
 *
 * Only failures that happen before the tool does anything qualify — a tab that
 * closes mid-call is not retried, because the tool may already have written.
 */
export const classifySessionFailure = (
  state: ServerState,
  error: { code: number; message: string; data?: Record<string, unknown> },
  targeted: boolean,
): SessionFailure | undefined => {
  if (!state.sessionRecovery.enabled || targeted) return undefined;
  if (error.data?.category === 'auth') return 'auth';
  if (error.code === NO_USABLE_TAB && error.message.startsWith('No matching tab')) return 'no_tab';
  if (error.code === ADAPTER_NOT_READY) return 'not_ready';
  return undefined;
};

/** An http(s) URL without its query or fragment, or undefined for anything else. */
const pageUrl = (url: string): URL | undefined => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    parsed.search = '';
    parsed.hash = '';
    return parsed;
  } catch {
    return undefined;
  }
};

/** The literal path a Chrome match pattern requires before its first wildcard (`/fscmUI/*` → `/fscmUI/`). */
const patternPathPrefix = (pattern: string): string => {
  const hostStart = pattern.indexOf('://');
  const pathStart = hostStart < 0 ? -1 : pattern.indexOf('/', hostStart + 3);
  if (pathStart < 0) return '/';
  const path = pattern.slice(pathStart);
  const wildcard = path.indexOf('*');
  return wildcard < 0 ? path : path.slice(0, wildcard);
};

/**
 * The site of a tab in which the plugin was ready: its origin plus the longest
 * fixed path among the plugin's URL patterns that the tab is under. A tab's own
 * path names one record or message, and some sites redirect their root outside
 * the plugin's patterns (Oracle Fusion's root leads to a page the plugin does
 * not match). A fixed path need not be a page that works on its own: it can be
 * a kind of link (SharePoint's `/:x:/` before a file's id), or a page that loads
 * only with a live session (Fusion's `/fscmUI/` reloads in a loop after a
 * sign-in). That is why `recoveryUrl` prefers a homepage or a declared entry
 * path to it.
 */
const siteUrl = (tabUrl: string, urlPatterns: string[]): string | undefined => {
  const page = pageUrl(tabUrl);
  if (!page) return undefined;
  const prefix = urlPatterns
    .map(patternPathPrefix)
    .filter(candidate => page.pathname.startsWith(candidate))
    .reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest), '/');
  return `${page.origin}${prefix}`;
};

const sessionUrlsPath = (): string => join(getConfigDir(), SESSION_URLS_FILE);

const ensureLoaded = (recovery: SessionRecoveryState): Promise<void> => {
  recovery.loaded ??= readFile(sessionUrlsPath(), 'utf-8')
    .then(text => {
      const stored = JSON.parse(text) as unknown;
      if (typeof stored !== 'object' || stored === null) return;
      for (const [plugin, url] of Object.entries(stored)) {
        // A URL seen since startup is newer than the one on disk.
        if (typeof url === 'string' && !recovery.urls.has(plugin)) recovery.urls.set(plugin, url);
      }
    })
    .catch(() => {
      // No file yet, or an unreadable one: start from what this process has seen.
    });
  return recovery.loaded;
};

const scheduleWrite = (recovery: SessionRecoveryState): void => {
  if (recovery.writeTimer) return;
  recovery.writeTimer = setTimeout(() => {
    recovery.writeTimer = null;
    void ensureLoaded(recovery)
      .then(() => atomicWrite(sessionUrlsPath(), `${JSON.stringify(Object.fromEntries(recovery.urls), null, 2)}\n`))
      .catch((err: unknown) => log.warn('Could not save session recovery URLs:', err));
  }, SESSION_URLS_WRITE_DELAY_MS);
  recovery.writeTimer.unref?.();
};

/**
 * Remember where a plugin's site is signed in, and the tab it is ready in, from
 * a tab report of the extension `connection`. Called for every tab sync; writes
 * to disk only when the address changes.
 */
export const rememberReadyTab = (
  state: ServerState,
  pluginName: string,
  mapping: TabMapping,
  connection: ExtensionConnection,
): void => {
  const readyTab = mapping.tabs.find(tab => tab.ready);
  if (readyTab) state.sessionRecovery.tabs.set(pluginName, { tabId: readyTab.tabId, connection });
  const plugin = state.registry.plugins.get(pluginName);
  const url = readyTab && plugin ? siteUrl(readyTab.url, plugin.urlPatterns) : undefined;
  if (!url) return;
  const recovery = state.sessionRecovery;
  if (recovery.urls.get(pluginName) === url) return;
  recovery.urls.set(pluginName, url);
  scheduleWrite(recovery);
};

/**
 * Record that a call to the plugin succeeded, ending any recovery cooldown. A
 * ready tab alone does not end it: a tab whose server session has expired
 * still reports ready, which is how the failure arose in the first place.
 */
export const markSessionWorking = (state: ServerState, pluginName: string): void => {
  state.sessionRecovery.stalled.delete(pluginName);
};

/**
 * The URL recovery opens for a plugin, or undefined when it has no homepage and
 * has never been seen ready. The homepage, the plugin's own entry point, comes
 * first. The site the plugin was last ready on replaces it only when that site
 * is the root of another host: the user's own instance, or the work edition of
 * a site whose homepage is the consumer one. A host's root is always a page,
 * while a fixed path from a URL pattern may not be. Without a homepage, the
 * site last seen ready is the only address known. Wherever recovery opens that
 * site, a plugin's declared entry path (`opentabs.entryPath`) takes the place
 * of the site's own path, so the tab opens the page the site is entered by.
 */
export const recoveryUrl = async (state: ServerState, plugin: RegisteredPlugin): Promise<string | undefined> => {
  await ensureLoaded(state.sessionRecovery);
  const lastSite = state.sessionRecovery.urls.get(plugin.name);
  const site = lastSite ? pageUrl(lastSite) : undefined;
  const entryOn = (host: URL): string => (plugin.entryPath ? new URL(plugin.entryPath, host.origin).href : host.href);
  const homepage = plugin.homepage ? pageUrl(plugin.homepage) : undefined;
  if (!homepage) return site ? entryOn(site) : undefined;
  return site && site.pathname === '/' && site.origin !== homepage.origin ? entryOn(site) : homepage.href;
};

const isTabReady = (pluginName: string, tab: RecoveryTab): boolean =>
  tab.connection.tabMapping.get(pluginName)?.tabs.some(mapped => mapped.tabId === tab.tabId && mapped.ready) ?? false;

/** What the browser reports about the page in a tab. */
interface TabPage {
  url: string;
  /** Whether the tab is the selected one in its window, which may be in front of the user. */
  active: boolean;
  /** Whether the page has finished loading. */
  loaded: boolean;
  /**
   * The HTTP status the page answered with when it loaded, or null when the
   * browser cannot say. An adapter may report ready from the URL alone, so an
   * error page can look ready.
   */
  httpStatus: number | null;
}

/** The page in a tab, or null when the browser cannot say. */
const readTabPage = async (state: ServerState, tab: RecoveryTab): Promise<TabPage | null> => {
  try {
    const info = (await dispatchForTab(state, 'browser.getTabInfo', tab)) as {
      url?: unknown;
      active?: unknown;
      status?: unknown;
      httpStatus?: unknown;
    };
    if (typeof info?.url !== 'string') return null;
    return {
      url: info.url,
      active: info.active === true,
      loaded: info.status === 'complete',
      httpStatus: typeof info.httpStatus === 'number' ? info.httpStatus : null,
    };
  } catch {
    return null;
  }
};

/**
 * How a recovery tab ended up: settled on a page, still not settled when the
 * wait ran out (often a sign-in page that is not ready), or reloading in a loop.
 */
type Settling =
  | { kind: 'settled'; page: TabPage | null }
  | { kind: 'not_settled'; page: TabPage | null }
  | { kind: 'reloading'; navigations: number };

/**
 * Wait for a recovery tab to settle: its adapter ready and its page left on one
 * address, loaded, for RECOVERY_SETTLE_MS. A page that keeps navigating has not
 * settled however often it reports ready; once it has navigated more than
 * RECOVERY_LOOP_NAVIGATIONS times it is taken to be reloading in a loop. When
 * the browser cannot say where the tab is, readiness alone decides.
 */
const waitForSettledTab = async (state: ServerState, pluginName: string, tab: RecoveryTab): Promise<Settling> => {
  const deadline = Date.now() + RECOVERY_READY_TIMEOUT_MS;
  let address: string | undefined;
  let since = Date.now();
  let navigations = 0;
  for (;;) {
    const page = await readTabPage(state, tab);
    if (page && page.url !== address) {
      if (address !== undefined) navigations++;
      address = page.url;
      since = Date.now();
    }
    // A reloaded tab can sit at the same address while it loads: the settle
    // time counts from when the page last finished loading.
    if (page && !page.loaded) since = Date.now();
    if (navigations > RECOVERY_LOOP_NAVIGATIONS) return { kind: 'reloading', navigations };
    const steady = page === null || (page.loaded && Date.now() - since >= RECOVERY_SETTLE_MS);
    if (steady && isTabReady(pluginName, tab)) return { kind: 'settled', page };
    if (Date.now() >= deadline) return { kind: 'not_settled', page };
    await new Promise(resolve => setTimeout(resolve, RECOVERY_POLL_INTERVAL_MS));
  }
};

const openRecoveryTab = async (state: ServerState, url: string): Promise<RecoveryTab> => {
  const connection = getAnyConnection(state);
  if (!connection) throw new Error('Extension not connected');
  const opened = (await dispatchToExtension(state, 'browser.openTab', {
    url,
    active: false,
    connectionId: connection.connectionId,
  })) as { id?: unknown };
  if (typeof opened?.id !== 'number') throw new Error('the browser did not report the new tab');
  return { tabId: opened.id, connection };
};

/**
 * Hosts of the single sign-on pages a signed-out site sends its tab to: a host
 * whose first label names a sign-in (login., sso., adfs-, ...), or a known
 * identity provider. Only the host counts. A page title says "Sign in" on any
 * site, and a tab recovery takes over must be one the plugin's site sent there.
 */
const SIGN_IN_HOST =
  /^(login|logon|signin|sso|auth|adfs|sts|idp)[.-]|(^|\.)(microsoftonline\.com|okta\.com|oktapreview\.com|id\.atlassian\.com|identity\.oraclecloud\.com)$/i;

interface Reusable {
  tab: RecoveryTab;
  page: TabPage;
  /** One of the plugin's own tabs, reloaded where it is; otherwise the tab is sent to the recovery URL. */
  own: boolean;
}

/**
 * A tab to reuse instead of opening another: one of the plugin's own tabs, or
 * the tab it was last in (see `SessionRecoveryState.tabs`) when that now shows
 * the plugin's site or a sign-in page. A tab that has moved on to anything else
 * is the user's and is left alone, as is a tab in front of the user unless it
 * shows a sign-in page. A tab in the background is preferred.
 */
const reusableTab = async (
  state: ServerState,
  plugin: RegisteredPlugin,
  url: string,
): Promise<Reusable | undefined> => {
  const own: RecoveryTab[] = [...state.extensionConnections.values()].flatMap(connection =>
    (connection.tabMapping.get(plugin.name)?.tabs ?? []).map(tab => ({ tabId: tab.tabId, connection })),
  );
  const remembered = state.sessionRecovery.tabs.get(plugin.name);
  const rememberedElsewhere =
    remembered !== undefined &&
    isLive(state, remembered) &&
    !own.some(tab => tab.tabId === remembered.tabId && tab.connection === remembered.connection);
  const recoveryHost = pageUrl(url)?.host;
  let inFront: Reusable | undefined;
  for (const tab of rememberedElsewhere ? [...own, remembered] : own) {
    const page = await readTabPage(state, tab);
    if (!page) continue;
    const isOwn = tab !== remembered;
    const host = pageUrl(page.url)?.host;
    const onSignIn = host !== undefined && SIGN_IN_HOST.test(host);
    if (!isOwn && !onSignIn && host !== recoveryHost) continue;
    if (!page.active) return { tab, page, own: isOwn };
    if (onSignIn) inFront ??= { tab, page, own: isOwn };
  }
  return inFront;
};

/**
 * Reuse a tab: reload one of the plugin's own tabs where it is, or send any
 * other to the recovery URL, starting the sign-in over. The reload is a real
 * one that answers once the reloaded page's readiness has been reported, so
 * readiness from before the reload can never count as recovered.
 */
const reuseTab = async (state: ServerState, reuse: Reusable, url: string): Promise<void> => {
  if (reuse.own) await dispatchForTab(state, 'browser.reloadTab', reuse.tab);
  else await dispatchForTab(state, 'browser.navigateTab', reuse.tab, { url });
};

/** HTTP statuses that ask for credentials: the page is a sign-in, not a missing or broken one. */
const SIGN_IN_STATUSES = new Set([401, 407]);

/** Close a tab recovery opened, and forget it. */
const closeRecoveryTab = async (state: ServerState, pluginName: string, tab: RecoveryTab): Promise<void> => {
  if (state.sessionRecovery.tabs.get(pluginName) === tab) state.sessionRecovery.tabs.delete(pluginName);
  try {
    await dispatchForTab(state, 'browser.closeTab', tab);
  } catch (err) {
    log.warn(`Session recovery: could not close tab ${tab.tabId}:`, err);
  }
};

const runRecovery = async (
  state: ServerState,
  plugin: RegisteredPlugin,
  onStatus: (message: string) => void,
): Promise<RecoveryOutcome> => {
  const url = await recoveryUrl(state, plugin);
  if (!url) return { kind: 'no_url' };

  let tab: RecoveryTab;
  const reuse = await reusableTab(state, plugin, url);
  const reused = reuse ? ({ reused: true } as const) : {};
  if (reuse) {
    onStatus(`Reloading ${plugin.displayName} to restore its session`);
    try {
      await reuseTab(state, reuse, url);
    } catch (err) {
      return {
        kind: 'needs_login',
        url,
        tabId: reuse.tab.tabId,
        reused: true,
        reason: `the tab could not be reloaded (${String(err)})`,
      };
    }
    tab = reuse.tab;
    log.info(
      reuse.own
        ? `Session recovery: reloaded tab ${tab.tabId} for ${plugin.name} at ${reuse.page.url}`
        : `Session recovery: sent tab ${tab.tabId} for ${plugin.name} from ${reuse.page.url} to ${url}`,
    );
  } else {
    onStatus(`Opening ${plugin.displayName} to restore its session`);
    try {
      tab = await openRecoveryTab(state, url);
    } catch (err) {
      return { kind: 'needs_login', url, reason: `the tab could not be opened (${String(err)})` };
    }
    log.info(`Session recovery: opened tab ${tab.tabId} for ${plugin.name} at ${url}`);
  }
  state.sessionRecovery.tabs.set(plugin.name, tab);
  const { tabId } = tab;

  onStatus(`Waiting for ${plugin.displayName} to sign in`);
  const settling = await waitForSettledTab(state, plugin.name, tab);
  if (settling.kind === 'reloading') {
    log.info(
      `Session recovery: ${url} kept reloading for ${plugin.name} (${settling.navigations} navigations)` +
        (reuse ? `; leaving tab ${tabId} as it is` : `; closing tab ${tabId}`),
    );
    if (!reuse) await closeRecoveryTab(state, plugin.name, tab);
    return { kind: 'reload_loop', url, navigations: settling.navigations, ...reused };
  }
  const ready = settling.kind === 'settled';
  const status = settling.page?.httpStatus ?? null;
  const signInStatus = status !== null && SIGN_IN_STATUSES.has(status);
  if (status !== null && status >= 400 && !signInStatus) {
    log.info(
      `Session recovery: ${url} answered HTTP ${status} for ${plugin.name}` +
        (reuse ? `; leaving tab ${tabId} as it is` : `; closing tab ${tabId}`),
    );
    if (!reuse) await closeRecoveryTab(state, plugin.name, tab);
    return { kind: 'page_error', url, status, ...reused };
  }
  if (ready && !signInStatus) return { kind: 'recovered', tabId, url, ...reused };
  return {
    kind: 'needs_login',
    url,
    tabId,
    ...reused,
    reason: signInStatus
      ? `the page answered HTTP ${status}, asking for credentials`
      : `the page did not finish signing in within ${RECOVERY_READY_TIMEOUT_MS / 1000}s`,
  };
};

/** Start the cooldown for a plugin whose recovery stalled, at a sign-in page or in a reload loop. */
export const recordStalledRecovery = (state: ServerState, pluginName: string, outcome: StalledRecovery): void => {
  state.sessionRecovery.stalled.set(pluginName, { at: Date.now(), outcome });
};

/**
 * Reload the plugin's site in a tab it already has, or open it in a new
 * background tab, and wait for it to settle with its adapter ready. Concurrent callers for one plugin share a single recovery,
 * and a recovery that recently stalled is reported again without opening
 * another tab.
 */
export const recoverSession = (
  state: ServerState,
  plugin: RegisteredPlugin,
  onStatus: (message: string) => void = () => {},
): Promise<RecoveryOutcome> => {
  const recovery = state.sessionRecovery;
  const recent = recovery.stalled.get(plugin.name);
  if (recent && Date.now() - recent.at < RECOVERY_COOLDOWN_MS) return Promise.resolve(recent.outcome);

  const running = recovery.inFlight.get(plugin.name);
  if (running) return running;

  const outcome = runRecovery(state, plugin, onStatus)
    .then(result => {
      if (result.kind === 'needs_login' || result.kind === 'reload_loop') {
        recordStalledRecovery(state, plugin.name, result);
      }
      return result;
    })
    .finally(() => recovery.inFlight.delete(plugin.name));
  recovery.inFlight.set(plugin.name, outcome);
  return outcome;
};

/** A recovery that left no usable tab, as an MCP client is told of it. */
export interface RecoveryFailure {
  code: 'NEEDS_LOGIN' | 'SITE_UNAVAILABLE';
  category: 'auth' | 'internal';
  /** A readable line plus a machine-readable block. */
  text: string;
}

/**
 * Describe a recovery that left no usable tab: NEEDS_LOGIN when the site waits
 * on a sign-in or there is no address to open, SITE_UNAVAILABLE when the page
 * recovery opened answered with an HTTP error or kept reloading.
 */
export const describeRecoveryFailure = (
  plugin: RegisteredPlugin,
  outcome: Exclude<RecoveryOutcome, { kind: 'recovered' }>,
  cause: string,
): RecoveryFailure => {
  const site = { plugin: plugin.name, site: plugin.displayName };
  const withBlock = (line: string, block: Record<string, unknown>): string =>
    `${line} Original error: ${cause}\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``;

  if (outcome.kind === 'page_error') {
    const retryable = outcome.status >= 500;
    return {
      code: 'SITE_UNAVAILABLE',
      category: 'internal',
      text: withBlock(
        `[ERROR code=SITE_UNAVAILABLE category=internal retryable=${retryable}] ${plugin.displayName} could not ` +
          `be reopened: ${outcome.url} answered HTTP ${outcome.status}` +
          (outcome.reused ? '. ' : ', so recovery closed the tab it opened. ') +
          `Open ${plugin.displayName} in the browser, then try again.`,
        {
          code: 'SITE_UNAVAILABLE',
          category: 'internal',
          retryable,
          ...site,
          url: outcome.url,
          httpStatus: outcome.status,
        },
      ),
    };
  }

  if (outcome.kind === 'reload_loop') {
    return {
      code: 'SITE_UNAVAILABLE',
      category: 'internal',
      text: withBlock(
        `[ERROR code=SITE_UNAVAILABLE category=internal retryable=false] ${plugin.displayName} could not be ` +
          `reopened: ${outcome.url} kept reloading (${outcome.navigations} navigations without settling)` +
          (outcome.reused ? '. ' : ', so recovery closed the tab it opened. ') +
          `Sign in to ${plugin.displayName} in the browser, then try again.`,
        {
          code: 'SITE_UNAVAILABLE',
          category: 'internal',
          retryable: false,
          ...site,
          url: outcome.url,
          navigations: outcome.navigations,
        },
      ),
    };
  }

  const url = outcome.kind === 'needs_login' ? outcome.url : undefined;
  const tabId = outcome.kind === 'needs_login' ? outcome.tabId : undefined;
  const action =
    outcome.kind === 'no_url'
      ? `There is no known address to open for it — open ${plugin.displayName} in the browser and sign in, then try again.`
      : `It needs an interactive sign-in: sign in at ${url}${tabId !== undefined ? ` (tab ${tabId} is open there)` : ''}, then try again.`;
  const detail = outcome.kind === 'needs_login' ? ` Recovery stopped because ${outcome.reason}.` : '';
  const block = {
    code: 'NEEDS_LOGIN',
    category: 'auth',
    retryable: false,
    ...site,
    ...(url !== undefined && { url }),
    ...(tabId !== undefined && { tabId }),
  };
  return {
    code: 'NEEDS_LOGIN',
    category: 'auth',
    text: withBlock(
      `[ERROR code=NEEDS_LOGIN category=auth retryable=false] ${plugin.displayName} is not signed in. ${action}${detail}`,
      block,
    ),
  };
};
