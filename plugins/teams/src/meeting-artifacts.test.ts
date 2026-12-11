import { ToolError } from '@opentabs-dev/plugin-sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  downloadTranscriptFile,
  listRecapTranscripts,
  MEETING_CLIENT_TIMEOUT_MS,
  type MeetingTranscript,
  meetingClientError,
} from './meeting-artifacts.js';
import type { RecapLink } from './meeting-transcript.js';

const LINK: RecapLink = {
  threadId: '19:meeting_abc@thread.v2',
  iCalUid: 'ical-1',
  organizerId: 'organizer-1',
  callId: 'call-1',
  driveItemId: 'ITEM-1',
};

const resource = (driveItemId: string, transcriptId: string, startTime: string) => ({
  __typename: 'MeetingArtifactV2TranscriptV2',
  id: `id-${transcriptId}`,
  location: 'https://contoso-my.sharepoint.com/personal/organizer',
  driveId: 'b!drive',
  driveItemId,
  transcriptId,
  startTime,
  endTime: String(BigInt(startTime) + 36_000_000_000n),
});

const RECORDING = { __typename: 'MeetingArtifactV2Recording', id: 'recording' };

let query: ReturnType<typeof vi.fn>;
let mutate: ReturnType<typeof vi.fn>;

/** Installs Teams' calling app the way the page holds it: a WeakRef to an object carrying the GraphQL client. */
const installClient = (): void => {
  const app = { messageFetchService: { client: { query, mutate } } };
  vi.stubGlobal('msteamscalling', { deref: () => app });
};

const operationName = (document: unknown): string =>
  (document as { definitions: { name: { value: string } }[] }).definitions[0]?.name.value ?? '';

/** Rejection of `promise` as a ToolError. */
const rejection = async (promise: Promise<unknown>): Promise<ToolError> => {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(ToolError);
  return outcome as ToolError;
};

beforeEach(() => {
  query = vi.fn();
  mutate = vi.fn();
  installClient();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('listRecapTranscripts', () => {
  test("lists the recording's transcripts, earliest first, without Teams' cache", async () => {
    query.mockResolvedValueOnce({
      data: {
        meetingArtifactsV3: {
          resources: [
            RECORDING,
            resource('ITEM-1', 'later', '639294990000000000'),
            resource('OTHER', 'other-recording', '639294980000000000'),
            resource('ITEM-1', 'earlier', '639294982398886797'),
          ],
          errorState: null,
        },
      },
    });

    const transcripts = await listRecapTranscripts(LINK);

    expect(transcripts.map(t => t.transcriptId)).toEqual(['earlier', 'later']);
    expect(transcripts[0]).toMatchObject({
      location: 'https://contoso-my.sharepoint.com/personal/organizer',
      driveId: 'b!drive',
      startMs: Date.UTC(2026, 10, 5, 17, 57, 19, 888),
      endMs: Date.UTC(2026, 10, 5, 18, 57, 19, 888),
    });
    const [options] = query.mock.calls[0] ?? [];
    expect(operationName(options.query)).toBe('OpenTabsMeetingTranscripts');
    expect(options).toMatchObject({
      variables: { threadId: LINK.threadId, iCalUid: 'ical-1', organizer: 'organizer-1', callId: 'call-1' },
      fetchPolicy: 'no-cache',
    });
  });

  test('falls back to every transcript of the meeting when none is of the linked recording', async () => {
    query.mockResolvedValueOnce({
      data: { meetingArtifactsV3: { resources: [resource('OTHER', 'only', '639294982398886797')] } },
    });

    expect((await listRecapTranscripts(LINK)).map(t => t.transcriptId)).toEqual(['only']);
  });

  test('answers no transcripts for a recording without any', async () => {
    query.mockResolvedValueOnce({ data: { meetingArtifactsV3: { resources: [RECORDING], errorState: null } } });

    expect(await listRecapTranscripts(LINK)).toEqual([]);
  });

  test('reports the error state Teams gives instead of the transcripts', async () => {
    query.mockResolvedValueOnce({ data: { meetingArtifactsV3: { resources: [], errorState: { code: 'Throttled' } } } });

    const error = await rejection(listRecapTranscripts(LINK));

    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.message).toContain('Throttled');
  });

  test('fails without a call when Teams has not loaded its client', async () => {
    vi.stubGlobal('msteamscalling', undefined);

    const error = await rejection(listRecapTranscripts(LINK));

    expect(error.message).toContain('not finished loading');
    expect(query).not.toHaveBeenCalled();
  });

  test('gives up on a lookup Teams never answers', async () => {
    vi.useFakeTimers();
    query.mockReturnValueOnce(new Promise(() => {}));

    const outcome = rejection(listRecapTranscripts(LINK));
    await vi.advanceTimersByTimeAsync(MEETING_CLIENT_TIMEOUT_MS);

    expect((await outcome).code).toBe('TIMEOUT');
  });
});

describe('meetingClientError', () => {
  test.each([
    ['Response failed with statusCode: 403', 'NOT_FOUND', 'not shared with you'],
    ['statusCode: 404', 'NOT_FOUND', 'deleted'],
    ['ListContentsJob: failed with error code: 400 BadRequest', 'INTERNAL_ERROR', 'open the recap in Teams once'],
    ['Network request failed', 'INTERNAL_ERROR', 'Network request failed'],
  ])('%s → %s', (message, code, text) => {
    const error = meetingClientError(new Error(message), 'the lookup');
    expect(error.code).toBe(code);
    expect(error.message).toContain(text);
  });
});

describe('downloadTranscriptFile', () => {
  const TRANSCRIPT: MeetingTranscript = {
    location: 'https://contoso-my.sharepoint.com/personal/organizer',
    driveId: 'b!drive',
    driveItemId: 'ITEM-1',
    transcriptId: 'transcript-1',
    startMs: null,
    endMs: null,
  };

  test('downloads through the recap’s Download mutation and releases the blob URL Teams gives', async () => {
    mutate.mockResolvedValueOnce({ data: { downloadODSPTranscript: 'blob:https://teams.microsoft.com/abc' } });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('WEBVTT\n'));
    vi.stubGlobal('fetch', fetchMock);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const file = await downloadTranscriptFile(TRANSCRIPT, 'Docx');

    expect(await file.text()).toBe('WEBVTT\n');
    const [options] = mutate.mock.calls[0] ?? [];
    expect(operationName(options.mutation)).toBe('OpenTabsDownloadTranscript');
    expect(options.variables).toEqual({
      location: TRANSCRIPT.location,
      driveId: 'b!drive',
      driveItemId: 'ITEM-1',
      transcriptId: 'transcript-1',
      format: 'Docx',
    });
    expect(fetchMock).toHaveBeenCalledWith('blob:https://teams.microsoft.com/abc');
    expect(revoke).toHaveBeenCalledWith('blob:https://teams.microsoft.com/abc');
  });

  test('reports a download Teams refuses', async () => {
    mutate.mockRejectedValueOnce(new Error('statusCode: 403'));

    expect((await rejection(downloadTranscriptFile(TRANSCRIPT, 'Vtt'))).code).toBe('NOT_FOUND');
  });

  test('reports a download that gives no file', async () => {
    mutate.mockResolvedValueOnce({ data: { downloadODSPTranscript: null } });

    expect((await rejection(downloadTranscriptFile(TRANSCRIPT, 'Vtt'))).message).toContain('no transcript file');
  });
});
