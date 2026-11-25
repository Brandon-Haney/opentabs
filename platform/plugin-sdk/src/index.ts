import type { ConfigSchema, LocalFile } from '@opentabs-dev/shared';
import type { z } from 'zod';
import type { LucideIconName } from './lucide-icon-names.js';

// ---------------------------------------------------------------------------
// Re-exports from @opentabs-dev/shared (single source of truth)
// ---------------------------------------------------------------------------

export type {
  ConfigSchema,
  ConfigSettingDefinition,
  ConfigSettingType,
  LocalFile,
  ManifestTool,
  PluginManifest as Manifest,
  ToolErrorDetails,
} from '@opentabs-dev/shared';
export {
  LOCAL_FILE_PATH_FORMAT,
  MAX_LOCAL_FILE_BYTES,
  NAME_REGEX,
  RESERVED_NAMES,
  SAVE_FILE_PATH_FORMAT,
  validatePluginName,
  validateUrlPattern,
} from '@opentabs-dev/shared';
export type { LucideIconName } from './lucide-icon-names.js';
export { LUCIDE_ICON_NAMES } from './lucide-icon-names.js';

// ---------------------------------------------------------------------------
// Progress reporting
// ---------------------------------------------------------------------------

/** Options for reporting incremental progress during long-running tool operations. */
export interface ProgressOptions {
  /** Current progress value (e.g., 3 of 10 items processed). Omit for indeterminate progress. */
  progress?: number;
  /** Total expected value (e.g., 10 items total). Omit for indeterminate progress. */
  total?: number;
  /** Optional human-readable message describing the current step. */
  message?: string;
  /**
   * The longest the step this report starts may run, in milliseconds. The
   * platform ends a tool that reports nothing for 25 seconds; a report that
   * sets this waits that long instead, up to the platform's 295-second cap per
   * call. Set it to the step's own timeout and report once, rather than
   * repeating a report on a timer: Chrome runs a background tab's timers as
   * rarely as once a minute, so a repeated report can arrive too late.
   */
  stepTimeoutMs?: number;
}

/** Context object injected into tool handlers at runtime by the adapter. */
export interface ToolHandlerContext {
  /** Report incremental progress during a long-running operation. Fire-and-forget. */
  reportProgress(opts: ProgressOptions): void;
  /**
   * Aborted when the platform stops waiting for this call, because it timed out
   * and the caller was told so. A handler about to take an irreversible step
   * (sending a message, posting a record) calls `signal?.throwIfAborted()`
   * first, so a call reported as failed cannot complete afterwards. Present
   * only when the platform running the tool supports it.
   */
  signal?: AbortSignal;
  /**
   * Run a frame-bridge call on this tab and resolve with the engine's result,
   * for a handler that has to act on what the app returned — read a value and
   * then write it, or turn the payload into the tool's own output.
   *
   * Pass the same directive a handler may return instead (`{ __bridge: … }`).
   * Returning the directive stays the simpler choice when the call's result is
   * the tool's result. Rejects when the app refuses the call, so a refused write
   * is never mistaken for an applied one. Present only when the platform running
   * the tool supports it.
   */
  bridge?(directive: unknown): Promise<unknown>;
  /**
   * The local file the MCP server read for this call from `path` — the exact
   * value the caller passed in an input field declared with
   * `format: LOCAL_FILE_PATH_FORMAT`. Throws when no file was read for that
   * path. Present only when the platform running the tool supports it; call it
   * through `readLocalFile`, which reports a missing platform as a tool error.
   */
  localFile?(path: string): LocalFile;
  /**
   * Hand file bytes back for the MCP server to write to `path` — the exact
   * value the caller passed in an input field declared with
   * `format: SAVE_FILE_PATH_FORMAT`. The bytes travel beside the tool's output
   * and the server writes them once the handler returns; a failed write turns
   * the whole call into an error. Present only when the platform running the
   * tool supports it; call it through `saveLocalFile`, which reports a missing
   * platform as a tool error.
   */
  saveFile?(path: string, contentBase64: string): void;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

export interface ToolDefinition<
  TInput extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>,
  TOutput extends z.ZodType = z.ZodType,
> {
  /** Tool name — auto-prefixed with plugin name (e.g., 'send_message' → 'slack__send_message') */
  name: string;
  /** Human-readable display name shown in the side panel (e.g., 'Send Message'). Auto-derived from name during build when omitted. */
  displayName?: string;
  /** Human-readable description shown to MCP clients / AI agents */
  description: string;
  /** Short human-readable summary for the UI. Falls back to description if omitted. */
  summary?: string;
  /** Lucide icon name (kebab-case) displayed in the side panel. Defaults to 'wrench' during build when omitted. See https://lucide.dev/icons */
  icon?: LucideIconName;
  /** Optional group name for visual grouping in the side panel. Tools with the same group are rendered together under a section header. */
  group?: string;
  /** Zod schema — used for MCP registration + server-side input validation */
  input: TInput;
  /** Zod schema describing the tool output shape. Used for manifest generation and MCP tool registration. */
  output: TOutput;
  /** Execute the tool. Runs in the browser page context. Input is pre-validated. Context is injected by the adapter runtime. */
  handle(params: z.infer<TInput>, context?: ToolHandlerContext): Promise<z.infer<TOutput>>;
}

/** Type-safe factory — identity function that provides generic inference */
export const defineTool = <TInput extends z.ZodObject<z.ZodRawShape>, TOutput extends z.ZodType>(
  config: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> => config;

/**
 * Abstract base class for all OpenTabs plugins.
 * Plugin authors extend this and export an instance.
 */
export abstract class OpenTabsPlugin {
  /** Unique identifier (lowercase alphanumeric + hyphens) */
  abstract readonly name: string;
  /** Brief description of the plugin's purpose */
  abstract readonly description: string;
  /**
   * Chrome match patterns — determines which tabs get the adapter injected.
   * @see https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns
   */
  abstract readonly urlPatterns: string[];
  /**
   * Chrome match patterns for URLs that should NOT match this plugin.
   * Tabs matching both urlPatterns and excludePatterns are excluded.
   * Useful when a broad urlPattern overlaps with another plugin's domain.
   * @see https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns
   */
  readonly excludePatterns?: string[];
  /**
   * URL to open when no matching tab exists and the user triggers an
   * 'open tab' action from the side panel. Should be a concrete URL
   * (e.g., 'https://github.com'), not a match pattern.
   */
  readonly homepage?: string;
  /** Typed configuration schema — declares settings that users provide via config.json or the side panel. */
  readonly configSchema?: ConfigSchema;
  /** All tool definitions for this plugin */
  abstract readonly tools: ToolDefinition[];
  /**
   * Readiness probe (Kubernetes convention).
   * Called by the extension to determine if the service in the current
   * tab is ready to accept tool requests. Runs in the page context.
   *
   * Tab state mapping:
   *   - No matching tab exists     → 'closed'
   *   - Tab exists, isReady=false  → 'unavailable'
   *   - Tab exists, isReady=true   → 'ready'
   *
   * @returns true if the user is authenticated and the service is operational
   */
  abstract isReady(): Promise<boolean>;
  /** Human-readable display name shown in the side panel and health endpoint */
  abstract readonly displayName: string;
  /**
   * Called by the platform before re-injection (plugin.update) to allow
   * cleanup of event listeners, timers, or global state set up by the
   * previous adapter version. Optional — plugins that do not set up
   * persistent side effects can omit this.
   */
  teardown?(): void;
  /**
   * Called once after the adapter is registered on
   * `globalThis.__openTabs.adapters`. Use for setting up page-level event
   * listeners, observers, or other resources that should exist for the
   * adapter's lifetime.
   */
  onActivate?(): void;
  /**
   * Called when the adapter is being removed — either before `teardown()`
   * on plugin update, or when the tab navigates away from a matching URL.
   * Use for cleanup of resources set up in `onActivate`.
   *
   * Ordering: `onDeactivate` fires before `teardown` when both are defined.
   */
  onDeactivate?(): void;
  /**
   * Called on in-page URL changes (pushState, replaceState, popstate,
   * hashchange). Runs in the page context. If the plugin does not
   * implement this method, no navigation listeners are set up.
   *
   * @param url — the new URL after the navigation (window.location.href)
   */
  onNavigate?(url: string): void;
  /**
   * Called before each `tool.handle()` execution. Runs in the page context.
   * Receives the tool name (unprefixed, e.g. "send_message" not
   * "slack__send_message"). Errors thrown here are caught and logged — they
   * do not prevent tool execution.
   *
   * @param toolName — the unprefixed tool name
   */
  onToolInvocationStart?(toolName: string): void;
  /**
   * Called after each `tool.handle()` completes, whether it succeeded or
   * threw. Receives the tool name, a boolean indicating success, and the
   * wall-clock duration in milliseconds. Errors thrown here are caught and
   * logged.
   *
   * @param toolName — the unprefixed tool name
   * @param success — true if handle() resolved, false if it threw
   * @param durationMs — wall-clock time of tool.handle() in milliseconds
   */
  onToolInvocationEnd?(toolName: string, success: boolean, durationMs: number): void;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type { ErrorCategory, ToolErrorOptions } from './errors.js';
export { ToolError } from './errors.js';

// ---------------------------------------------------------------------------
// SDK utilities — DOM
// ---------------------------------------------------------------------------

export type { ObserveDOMOptions, WaitForSelectorOptions } from './dom.js';
export {
  getMetaContent,
  getTextContent,
  observeDOM,
  querySelectorAll,
  waitForSelector,
  waitForSelectorRemoval,
} from './dom.js';

// ---------------------------------------------------------------------------
// SDK utilities — Fetch
// ---------------------------------------------------------------------------

export type {
  DeleteJSON,
  FetchFromPageOptions,
  FetchJSON,
  PatchJSON,
  PostForm,
  PostFormData,
  PostJSON,
  PutJSON,
} from './fetch.js';
export {
  buildQueryString,
  deleteJSON,
  fetchFromPage,
  fetchJSON,
  fetchJSONImpl,
  fetchText,
  httpStatusToToolError,
  parseRateLimitHeader,
  parseRetryAfterMs,
  patchJSON,
  postForm,
  postFormData,
  postJSON,
  putJSON,
  stripUndefined,
  TRANSIENT_HTTP_STATUSES,
} from './fetch.js';

// ---------------------------------------------------------------------------
// SDK utilities — Fetch with retry
// ---------------------------------------------------------------------------

export type { FetchRetryEvent, FetchWithRetryOptions } from './fetch-retry.js';
export { fetchWithRetry } from './fetch-retry.js';

// ---------------------------------------------------------------------------
// SDK utilities — Timing
// ---------------------------------------------------------------------------

export type { RetryOptions, SleepOptions, WaitUntilOptions } from './timing.js';
export { retry, sleep, waitUntil } from './timing.js';

// ---------------------------------------------------------------------------
// SDK utilities — Storage
// ---------------------------------------------------------------------------

export {
  clearAuthCache,
  findLocalStorageEntry,
  getAuthCache,
  getCookie,
  getLocalStorage,
  getSessionStorage,
  removeLocalStorage,
  removeSessionStorage,
  setAuthCache,
  setLocalStorage,
  setSessionStorage,
} from './storage.js';

// ---------------------------------------------------------------------------
// SDK utilities — Config
// ---------------------------------------------------------------------------

export { getConfig } from './config.js';

// ---------------------------------------------------------------------------
// SDK utilities — Page State
// ---------------------------------------------------------------------------

export { getCurrentUrl, getPageGlobal, getPageTitle } from './page-state.js';

// ---------------------------------------------------------------------------
// SDK utilities — Local Files
// ---------------------------------------------------------------------------

export { readLocalFile, saveLocalFile } from './local-files.js';

// ---------------------------------------------------------------------------
// SDK utilities — Pre-Script
// ---------------------------------------------------------------------------

export { getPreScriptValue } from './pre-script-reader.js';

// ---------------------------------------------------------------------------
// SDK utilities — Logging
// ---------------------------------------------------------------------------

export type { LogEntry, LogLevel, LogTransport } from './log.js';
export { log } from './log.js';

// ---------------------------------------------------------------------------
// SDK utilities — Readiness
// ---------------------------------------------------------------------------

export { notifyReadinessChanged } from './readiness.js';
