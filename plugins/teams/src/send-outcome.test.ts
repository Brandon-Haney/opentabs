import { ToolError } from '@opentabs-dev/plugin-sdk';
import { describe, expect, test } from 'vitest';
import { nothingPostedError, postFailedError } from './send-outcome.js';

const FILES = [
  { name: '9.png', url: 'https://contoso-my.sharepoint.com/9.png' },
  { name: '10.png', url: 'https://contoso-my.sharepoint.com/10.png' },
];

describe('nothingPostedError', () => {
  test('says nothing was posted and keeps the cause’s classification', () => {
    const error = nothingPostedError(ToolError.timeout('Teams request timed out: upload'), []);

    expect(error.message).toBe('Nothing was posted. Teams request timed out: upload');
    expect(error.code).toBe('TIMEOUT');
    expect(error.category).toBe('timeout');
    expect(error.retryable).toBe(true);
    expect(error.details).toMatchObject({ posted: false, uploadedFiles: 0 });
  });

  test('names the files already in OneDrive', () => {
    const error = nothingPostedError(new Error('sharing failed'), FILES);

    expect(error.message).toBe(
      'Nothing was posted. sharing failed These files are already in your OneDrive (Microsoft Teams Chat Files) ' +
        'but were not posted: 9.png, 10.png.',
    );
    expect(error.code).toBe('INTERNAL_ERROR');
  });

  test('keeps an auth failure before any upload as auth, so session recovery may rerun it', () => {
    expect(nothingPostedError(ToolError.auth('token expired'), []).category).toBe('auth');
  });

  test('reports an auth failure after an upload as internal, so the files are not uploaded again', () => {
    expect(nothingPostedError(ToolError.auth('token expired'), FILES.slice(0, 1)).category).toBe('internal');
  });
});

describe('postFailedError', () => {
  test('a post the chat service refused posted nothing', () => {
    const error = postFailedError(ToolError.validation('Message too long'), []);

    expect(error.message).toBe('Nothing was posted. Message too long');
    expect(error.details).toMatchObject({ posted: false });
  });

  test('a post the front door turned away before forwarding posted nothing', () => {
    const cause = new ToolError('front door failed', 'UPSTREAM_UNAVAILABLE', {
      category: 'internal',
      retryable: true,
    }).withDetails({ frontDoorLabel: 'Microsoft::M365::RoutingPlane::NanoProxy::HttpProxy::OnHttpRequest' });

    const error = postFailedError(cause, []);

    expect(error.message).toBe('Nothing was posted. front door failed');
    expect(error.retryable).toBe(true);
  });

  test('a post that timed out may have posted and is never retryable', () => {
    const error = postFailedError(ToolError.timeout('Teams request timed out: Teams Chat API POST'), FILES);

    expect(error.message).toBe(
      'The message may have posted: Teams request timed out: Teams Chat API POST Read the chat before sending again.',
    );
    expect(error.retryable).toBe(false);
    expect(error.category).toBe('timeout');
    expect(error.details).toMatchObject({ posted: 'unknown', uploadedFiles: 2 });
  });

  test('a 502 after the request left may have posted', () => {
    const cause = new ToolError('Teams returned HTTP 502', 'UPSTREAM_UNAVAILABLE', {
      category: 'internal',
      retryable: true,
      retryAfterMs: 5_000,
    }).withDetails({ httpStatus: 502 });

    const error = postFailedError(cause, []);

    expect(error.message).toMatch(/^The message may have posted:/);
    expect(error.retryable).toBe(false);
    expect(error.retryAfterMs).toBeUndefined();
  });
});
