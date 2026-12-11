// A meeting's recordings and transcripts, read the way the Teams recap page
// reads them: through Teams' own GraphQL client, which resolves the queries in
// the page with Teams' own sign-in and checks the user's permission. Two
// operations back the recap's transcript Download button:
//
//   query    meetingArtifactsV3(threadId, iCalUid, organizer, callId)
//            → { resources: [… on MeetingArtifactV2TranscriptV2 { driveId driveItemId transcriptId … }] }
//   mutation downloadODSPTranscript(location, driveId, driveItemId, transcriptId, format: Vtt | Docx | Pdf)
//            → a blob: URL holding the file
//
// The client resolves these in the page rather than sending them to one HTTP
// endpoint, so it is the only way to run them. The documents are written out
// here as GraphQL syntax trees; Teams' bundles carry their own, under module
// ids that change with every Teams build.

import { ToolError } from '@opentabs-dev/plugin-sdk';
import { type RecapLink, ticksToUnixMs } from './meeting-transcript.js';

/** The part of Teams' Apollo client the adapter uses. */
interface TeamsGraphqlClient {
  query(options: { query: unknown; variables: Record<string, unknown>; fetchPolicy: 'no-cache' }): Promise<{
    data?: unknown;
  }>;
  mutate(options: { mutation: unknown; variables: Record<string, unknown> }): Promise<{ data?: unknown }>;
}

/**
 * Teams' GraphQL client, held by its calling app (`window.msteamscalling`, a
 * WeakRef) for the chat message service. Null until Teams has loaded it.
 */
const teamsGraphqlClient = (): TeamsGraphqlClient | null => {
  try {
    const ref = (globalThis as { msteamscalling?: unknown }).msteamscalling;
    const app = ref && typeof (ref as WeakRef<object>).deref === 'function' ? (ref as WeakRef<object>).deref() : ref;
    const client = (app as { messageFetchService?: { client?: Partial<TeamsGraphqlClient> } } | undefined)
      ?.messageFetchService?.client;
    return typeof client?.query === 'function' && typeof client.mutate === 'function'
      ? (client as TeamsGraphqlClient)
      : null;
  } catch {
    return null;
  }
};

const requireClient = (): TeamsGraphqlClient => {
  const client = teamsGraphqlClient();
  if (!client) {
    throw ToolError.internal(
      'Teams has not finished loading its meeting client in this tab. Wait for Teams to load, then try again. ' +
        'Requires work or school Teams.',
    );
  }
  return client;
};

// ---------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------

const name = (value: string) => ({ kind: 'Name', value });
const variable = (n: string) => ({ kind: 'Variable', name: name(n) });

const field = (n: string, selections?: unknown[], args: string[] = []) => ({
  kind: 'Field',
  name: name(n),
  arguments: args.map(arg => ({ kind: 'Argument', name: name(arg), value: variable(arg) })),
  directives: [],
  ...(selections ? { selectionSet: { kind: 'SelectionSet', selections } } : {}),
});

const onType = (type: string, selections: unknown[]) => ({
  kind: 'InlineFragment',
  typeCondition: { kind: 'NamedType', name: name(type) },
  directives: [],
  selectionSet: { kind: 'SelectionSet', selections },
});

const variableDefinition = (n: string, type: string, required = false) => ({
  kind: 'VariableDefinition',
  variable: variable(n),
  type: required
    ? { kind: 'NonNullType', type: { kind: 'NamedType', name: name(type) } }
    : { kind: 'NamedType', name: name(type) },
  directives: [],
});

const document = (operation: 'query' | 'mutation', n: string, variables: unknown[], selections: unknown[]) => ({
  kind: 'Document',
  definitions: [
    {
      kind: 'OperationDefinition',
      operation,
      name: name(n),
      variableDefinitions: variables,
      directives: [],
      selectionSet: { kind: 'SelectionSet', selections },
    },
  ],
});

const TRANSCRIPT_FIELDS = ['id', 'location', 'driveId', 'driveItemId', 'transcriptId', 'startTime', 'endTime'];

const MEETING_TRANSCRIPTS = document(
  'query',
  'OpenTabsMeetingTranscripts',
  [
    variableDefinition('threadId', 'ID'),
    variableDefinition('iCalUid', 'ID'),
    variableDefinition('organizer', 'String'),
    variableDefinition('callId', 'String'),
  ],
  [
    field(
      'meetingArtifactsV3',
      [
        field('id'),
        field('resources', [
          field('__typename'),
          onType(
            'MeetingArtifactV2TranscriptV2',
            TRANSCRIPT_FIELDS.map(f => field(f)),
          ),
        ]),
        field('errorState', [field('code'), field('subCode')]),
      ],
      ['threadId', 'iCalUid', 'organizer', 'callId'],
    ),
  ],
);

const DOWNLOAD_TRANSCRIPT = document(
  'mutation',
  'OpenTabsDownloadTranscript',
  [
    variableDefinition('location', 'String', true),
    variableDefinition('driveId', 'String', true),
    variableDefinition('driveItemId', 'String', true),
    variableDefinition('transcriptId', 'String', true),
    variableDefinition('format', 'TranscriptDownloadFormat', true),
  ],
  [field('downloadODSPTranscript', undefined, ['location', 'driveId', 'driveItemId', 'transcriptId', 'format'])],
);

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** How long one call to Teams' client may take before the tool gives up on it. */
export const MEETING_CLIENT_TIMEOUT_MS = 60_000;

/** Settle with `promise`, or reject with a timeout naming `what` after MEETING_CLIENT_TIMEOUT_MS. */
const withTimeout = async <T>(promise: Promise<T>, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(ToolError.timeout(`Teams did not answer within ${MEETING_CLIENT_TIMEOUT_MS / 1000} s: ${what}`)),
      MEETING_CLIENT_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The ToolError for a rejection from Teams' client, which carries the
 * service's status in its message ("statusCode: 404", "ListContentsJob:
 * failed with error code: 400").
 */
export const meetingClientError = (error: unknown, what: string): ToolError => {
  if (error instanceof ToolError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const status = /(?:statusCode|error code):?\s*(\d{3})/i.exec(message)?.[1];
  if (status === '401' || status === '403') {
    return ToolError.notFound(
      `Teams refused ${what} (HTTP ${status}): the recording is not shared with you, or its organizer does not ` +
        'allow its transcript to be downloaded.',
    );
  }
  if (status === '404') return ToolError.notFound(`The recording or its transcript has been deleted (HTTP 404).`);
  if (status !== undefined) {
    return ToolError.internal(
      `Teams could not complete ${what} (HTTP ${status}). This is often temporary: open the recap in Teams once, ` +
        'then try again.',
    );
  }
  return ToolError.internal(`Teams could not complete ${what}: ${message.slice(0, 200)}`);
};

/** One transcript of a meeting recording. */
export interface MeetingTranscript {
  location: string;
  driveId: string;
  driveItemId: string;
  transcriptId: string;
  /** Unix milliseconds the transcribed stretch of the recording started and ended, or null. */
  startMs: number | null;
  endMs: number | null;
}

interface RawTranscriptResource {
  location?: string | null;
  driveId?: string | null;
  driveItemId?: string | null;
  transcriptId?: string | null;
  startTime?: string | null;
  endTime?: string | null;
}

/**
 * The transcripts of the recording a recap link points to, earliest first.
 * Teams lists every artifact of the meeting; those of other recordings of the
 * same meeting are left out.
 */
export const listRecapTranscripts = async (link: RecapLink): Promise<MeetingTranscript[]> => {
  const client = requireClient();
  const what = 'the lookup of the meeting’s transcripts';
  let data: unknown;
  try {
    ({ data } = await withTimeout(
      client.query({
        query: MEETING_TRANSCRIPTS,
        variables: { threadId: link.threadId, iCalUid: link.iCalUid, organizer: link.organizerId, callId: link.callId },
        fetchPolicy: 'no-cache',
      }),
      what,
    ));
  } catch (error) {
    throw meetingClientError(error, what);
  }
  const artifacts = (data as { meetingArtifactsV3?: { resources?: unknown; errorState?: { code?: unknown } | null } })
    ?.meetingArtifactsV3;
  const resources = Array.isArray(artifacts?.resources) ? (artifacts.resources as RawTranscriptResource[]) : [];
  const transcripts = resources.flatMap((resource): MeetingTranscript[] => {
    const { location, driveId, driveItemId, transcriptId } = resource ?? {};
    if (!driveId || !driveItemId || !transcriptId) return [];
    return [
      {
        location: location ?? '',
        driveId,
        driveItemId,
        transcriptId,
        startMs: ticksToUnixMs(resource.startTime),
        endMs: ticksToUnixMs(resource.endTime),
      },
    ];
  });
  if (transcripts.length === 0 && artifacts?.errorState?.code) {
    throw ToolError.internal(
      `Teams could not list the meeting’s recordings (${String(artifacts.errorState.code)}). Open the recap in ` +
        'Teams once, then try again.',
    );
  }
  const ofRecording = transcripts.filter(t => t.driveItemId === link.driveItemId);
  return (ofRecording.length > 0 ? ofRecording : transcripts).sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
};

/** A file format Teams' transcript download offers. */
export type TranscriptFileFormat = 'Vtt' | 'Docx' | 'Pdf';

/**
 * Download a transcript the way the recap's Download button does. Teams hands
 * back a blob: URL in the page, read here and then released.
 */
export const downloadTranscriptFile = async (
  transcript: MeetingTranscript,
  format: TranscriptFileFormat,
): Promise<Blob> => {
  const client = requireClient();
  const what = 'the transcript download';
  let data: unknown;
  try {
    ({ data } = await withTimeout(
      client.mutate({
        mutation: DOWNLOAD_TRANSCRIPT,
        variables: {
          location: transcript.location,
          driveId: transcript.driveId,
          driveItemId: transcript.driveItemId,
          transcriptId: transcript.transcriptId,
          format,
        },
      }),
      what,
    ));
  } catch (error) {
    throw meetingClientError(error, what);
  }
  const url = (data as { downloadODSPTranscript?: unknown } | undefined)?.downloadODSPTranscript;
  if (typeof url !== 'string' || !url.startsWith('blob:')) {
    throw ToolError.internal('Teams gave no transcript file for the download.');
  }
  try {
    return await (await fetch(url)).blob();
  } finally {
    URL.revokeObjectURL(url);
  }
};
