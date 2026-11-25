import { describe, expect, test } from 'vitest';
import { MAX_SCRIPT_TIMEOUT_MS, SCRIPT_TIMEOUT_MS } from './constants.js';
import { nextReportTimeoutMs, scriptTimeoutMessage } from './dispatch-timeout.js';

describe('nextReportTimeoutMs', () => {
  test('waits the default when the report declares no step timeout', () => {
    expect(nextReportTimeoutMs(undefined, 0)).toBe(SCRIPT_TIMEOUT_MS);
  });

  test('waits as long as the step the report declares', () => {
    expect(nextReportTimeoutMs(95_000, 10_000)).toBe(95_000);
  });

  test('never waits less than the default', () => {
    expect(nextReportTimeoutMs(1_000, 0)).toBe(SCRIPT_TIMEOUT_MS);
  });

  test('ignores a declared step timeout that is not a positive number', () => {
    for (const declared of [-5, 0, Number.NaN, Number.POSITIVE_INFINITY, '90000', null]) {
      expect(nextReportTimeoutMs(declared, 0)).toBe(SCRIPT_TIMEOUT_MS);
    }
  });

  test('never runs past the call’s absolute cap', () => {
    expect(nextReportTimeoutMs(120_000, MAX_SCRIPT_TIMEOUT_MS - 30_000)).toBe(30_000);
    expect(nextReportTimeoutMs(undefined, MAX_SCRIPT_TIMEOUT_MS)).toBe(0);
  });
});

describe('scriptTimeoutMessage', () => {
  test('names the wait and tells the caller to check before running the tool again', () => {
    const message = scriptTimeoutMessage(25_000);
    expect(message).toMatch(/^Script execution timed out after 25000ms/);
    expect(message).toContain('check before running it again');
  });
});
