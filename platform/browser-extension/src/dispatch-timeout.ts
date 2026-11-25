import { MAX_SCRIPT_TIMEOUT_MS, SCRIPT_TIMEOUT_MS } from './constants.js';

/**
 * How long the extension waits for a tool's next progress report or its
 * result. A report may declare a longer `stepTimeoutMs` for the step it
 * starts, so a handler waiting on one long request does not have to repeat
 * reports on a page timer, which Chrome throttles in background tabs. The
 * wait never runs past the call's absolute cap.
 */
export const nextReportTimeoutMs = (stepTimeoutMs: unknown, elapsedMs: number): number => {
  const declared =
    typeof stepTimeoutMs === 'number' && Number.isFinite(stepTimeoutMs) && stepTimeoutMs > 0 ? stepTimeoutMs : 0;
  return Math.min(Math.max(SCRIPT_TIMEOUT_MS, declared), MAX_SCRIPT_TIMEOUT_MS - elapsedMs);
};

/** The error a call fails with when the extension stops waiting for it. */
export const scriptTimeoutMessage = (waitedMs: number): string =>
  `Script execution timed out after ${waitedMs}ms with no progress. The tool was told to stop; anything it ` +
  'finished before then still stands, so check before running it again.';

/** The error a call fails with when its page reloaded or navigated away while the tool ran. */
export const PAGE_LEFT_MESSAGE =
  'The page reloaded or navigated away while the tool was running, so the tool never finished. Anything it ' +
  'finished before then still stands, so check before running it again.';

/**
 * Tell a tool still running in the page that the extension stopped waiting
 * for it, which aborts its `context.signal`. Best effort: the page may be gone.
 */
export const abortDispatchInPage = async (tabId: number, dispatchId: string, reason: string): Promise<void> => {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (dId: string, why: string) => {
        document.dispatchEvent(new CustomEvent(`opentabs:abort:${dId}`, { detail: why }));
      },
      args: [dispatchId, reason],
    });
  } catch {
    // The tab closed or navigated: nothing is left running to abort.
  }
};

/** How long the check for a replaced document waits on a page that is still loading. */
const DOCUMENT_CHECK_TIMEOUT_MS = 2_000;

/**
 * The time origin of the document a tab now shows, or null when the tab cannot
 * be scripted or does not answer in time. A reload or navigation replaces the
 * document and with it the time origin, so comparing two readings tells
 * whether the page was replaced between them.
 */
export const documentTimeOrigin = async (tabId: number): Promise<number | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        injectImmediately: true,
        func: () => performance.timeOrigin,
      }),
      new Promise<[]>(resolve => {
        timer = setTimeout(() => resolve([]), DOCUMENT_CHECK_TIMEOUT_MS);
      }),
    ]);
    const origin = results[0]?.result;
    return typeof origin === 'number' ? origin : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};
