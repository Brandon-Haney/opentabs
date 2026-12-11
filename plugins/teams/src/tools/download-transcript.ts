import { defineTool, SAVE_FILE_PATH_FORMAT, saveLocalFile, ToolError } from '@opentabs-dev/plugin-sdk';
import { z } from 'zod';
import { bytesToBase64 } from '../chat-files.js';
import { browserTimeZone, toLocalIso } from '../local-time.js';
import {
  downloadTranscriptFile,
  listRecapTranscripts,
  MEETING_CLIENT_TIMEOUT_MS,
  type TranscriptFileFormat,
} from '../meeting-artifacts.js';
import {
  parseRecapLink,
  parseTranscriptDocument,
  recapTitle,
  recordingTimeRange,
  renderText,
  transcriptSpeakers,
  transcriptWords,
} from '../meeting-transcript.js';
import { runReportedStep } from '../reported-step.js';
import { readZipEntry } from '../zip-entry.js';

const formatSchema = z.enum(['txt', 'vtt', 'docx', 'pdf']);

export const downloadTranscript = defineTool({
  name: 'download_transcript',
  displayName: 'Download Transcript',
  description:
    'Save the transcript of a recorded meeting whose recap was shared in a chat, as the recap’s own Download ' +
    'button does: works for meetings you did not attend, and only where Teams lets you download the transcript. ' +
    'Pass the recap link from the message (read_messages shows it as a "Recap: <meeting> …" link to ' +
    'teams.microsoft.com/l/meetingrecap) and its link text as recap_title. format "txt" (default) groups what each ' +
    'speaker said under their name and start time, like the recap’s transcript pane; "vtt", "docx" and "pdf" are ' +
    'the files Teams’ Download gives. The file is written straight to save_to. To read a transcript without keeping ' +
    'it, save it to your temporary or scratch directory, read it there, and delete it when done. When reporting, ' +
    'give the file and counts, not the transcript text.',
  summary: 'Save a shared meeting recap’s transcript to a path',
  icon: 'file-text',
  group: 'Messages',
  input: z.object({
    recap_url: z
      .string()
      .min(1)
      .describe('The meeting recap link from a message: https://teams.microsoft.com/l/meetingrecap?driveId=…'),
    recap_title: z
      .string()
      .optional()
      .describe(
        'The recap link’s text, e.g. "Recap: Weekly sync Thursday, November 5 | Meeting | Microsoft Teams"; the ' +
          'meeting title is read from it',
      ),
    save_to: z
      .string()
      .min(1)
      .meta({ format: SAVE_FILE_PATH_FORMAT })
      .describe(
        'Absolute path to write the transcript to, including the file name — e.g. a file in your temporary ' +
          'directory. The folder must exist; an existing file at the path is overwritten.',
      ),
    format: formatSchema
      .optional()
      .describe(
        '"txt" (default) for text by speaker turn, or Teams’ own file: "vtt" (WebVTT captions), "docx" (Word) or "pdf"',
      ),
    part: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Which transcript to save when the recording has several (see `parts`), from 1, earliest first'),
  }),
  output: z.object({
    saved_to: z.string().describe('Path the transcript was written to'),
    title: z.string().nullable().describe('Meeting title, from recap_title; null when none was given'),
    started_at: z.string().nullable().describe('When the transcribed recording started, in local time'),
    ended_at: z.string().nullable().describe('When it ended, in local time'),
    duration_seconds: z.number().nullable().describe('Length of the recording'),
    format: formatSchema.describe('Format the transcript was saved in'),
    part: z.number().describe('Which transcript was saved, from 1'),
    parts: z.number().describe('How many transcripts the recording has'),
    entries: z.number().describe('Number of transcript entries, as the recap’s transcript pane lists them'),
    words: z.number().describe('Number of words spoken'),
    speakers: z.array(z.string()).describe('Speakers in order of first appearance'),
    size: z.number().describe('Size of the saved file in bytes'),
  }),
  handle: async (params, context) => {
    const link = parseRecapLink(params.recap_url);
    if (!link) {
      throw ToolError.validation(
        'recap_url must be a meeting recap link like https://teams.microsoft.com/l/meetingrecap?driveId=…' +
          '&driveItemId=…&threadId=…&callId=…, as it appears in the message.',
      );
    }
    const transcripts = await runReportedStep(
      context,
      { message: 'Finding the meeting’s transcript' },
      MEETING_CLIENT_TIMEOUT_MS,
      () => listRecapTranscripts(link),
    );
    if (transcripts.length === 0) {
      throw ToolError.notFound(
        'This meeting recording has no transcript: transcription was not turned on, or the transcript was deleted.',
      );
    }
    const part = params.part ?? 1;
    const transcript = transcripts[part - 1];
    if (!transcript) {
      throw ToolError.validation(
        `part ${part} does not exist: this recording has ${transcripts.length} transcript(s).`,
      );
    }

    const download = (format: TranscriptFileFormat, what: string): Promise<Uint8Array> =>
      runReportedStep(context, { message: `Downloading the ${what}` }, MEETING_CLIENT_TIMEOUT_MS, async () => {
        const file = await downloadTranscriptFile(transcript, format);
        return new Uint8Array(await file.arrayBuffer());
      });

    // The Word document holds the transcript's exact text, so every count and the text format come from it.
    const docx = await download('Docx', 'transcript');
    const documentXml = await readZipEntry(docx, 'word/document.xml');
    if (!documentXml) throw ToolError.internal('The transcript Teams gave holds no document.');
    const entries = parseTranscriptDocument(new TextDecoder().decode(documentXml));
    const title = params.recap_title ? recapTitle(params.recap_title) || null : null;
    const format = params.format ?? 'txt';

    let bytes: Uint8Array;
    if (format === 'docx') bytes = docx;
    else if (format === 'vtt') bytes = await download('Vtt', 'WebVTT captions');
    else if (format === 'pdf') bytes = await download('Pdf', 'PDF');
    else {
      const when =
        transcript.startMs !== null ? recordingTimeRange(transcript.startMs, transcript.endMs, browserTimeZone()) : '';
      bytes = new TextEncoder().encode(renderText([title ?? '', when], entries));
    }
    saveLocalFile(context, params.save_to, bytesToBase64(bytes));

    const { startMs, endMs } = transcript;
    return {
      saved_to: params.save_to,
      title,
      started_at: startMs !== null ? toLocalIso(startMs) : null,
      ended_at: endMs !== null ? toLocalIso(endMs) : null,
      duration_seconds: startMs !== null && endMs !== null ? Math.round((endMs - startMs) / 1000) : null,
      format,
      part,
      parts: transcripts.length,
      entries: entries.length,
      words: transcriptWords(entries),
      speakers: transcriptSpeakers(entries),
      size: bytes.byteLength,
    };
  },
});
