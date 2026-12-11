// A meeting recap shared in chat is a card linking to
// `https://teams.microsoft.com/l/meetingrecap?driveId&driveItemId&sitePath&fileUrl&iCalUid&threadId
// &organizerId&tenantId&callId&…`, with link text like
// `Recap: Weekly sync Thursday, November 5 | Meeting | Microsoft Teams`.
// This module reads the link and the transcript Teams downloads for it;
// meeting-artifacts.ts fetches the transcript through Teams' own client.

/** The meeting and recording a recap link identifies. */
export interface RecapLink {
  /** The meeting chat thread, `19:meeting_…@thread.v2`. */
  threadId: string;
  iCalUid: string | null;
  organizerId: string | null;
  callId: string;
  /** The recording's drive item, used to pick its transcripts among the meeting's artifacts. */
  driveItemId: string;
}

const TEAMS_HOST = /^teams\.(?:microsoft\.com|cloud\.microsoft)$/i;
const THREAD_ID = /^19:\S+@thread\.(?:v2|skype|tacv2)$/i;

/**
 * Read a meeting recap link as it appears in a message, HTML-escaped or not.
 * Null when the text is not a recap link or lacks the meeting thread, call or
 * recording.
 */
export const parseRecapLink = (link: string): RecapLink | null => {
  let url: URL;
  try {
    url = new URL(link.trim().replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
  if (!TEAMS_HOST.test(url.hostname) || !/\/l\/meetingrecap\/?$/i.test(url.pathname)) return null;
  const param = (key: string): string | null => url.searchParams.get(key)?.trim() || null;
  const threadId = param('threadId');
  const callId = param('callId');
  const driveItemId = param('driveItemId');
  if (!threadId || !THREAD_ID.test(threadId) || !callId || !driveItemId) return null;
  return { threadId, iCalUid: param('iCalUid'), organizerId: param('organizerId'), callId, driveItemId };
};

/**
 * The meeting title in a recap card's link text:
 * `Recap: Weekly sync Thursday, November 5 | Meeting | Microsoft Teams` → `Weekly sync`.
 */
export const recapTitle = (linkText: string): string =>
  linkText
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^recap:\s*/i, '')
    .replace(/\s*\|\s*meeting\s*\|\s*microsoft teams\s*$/i, '')
    .replace(/\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),\s+[a-z]+\s+\d{1,2}(?:,\s*\d{4})?$/i, '')
    .trim();

/** .NET ticks (100 ns since 0001-01-01 UTC) between 0001-01-01 and the Unix epoch. */
const UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;

/** Unix milliseconds of a .NET ticks value as Teams sends it (a decimal string), or null. */
export const ticksToUnixMs = (ticks: string | null | undefined): number | null => {
  if (!ticks || !/^\d+$/.test(ticks)) return null;
  const value = BigInt(ticks);
  return value > UNIX_EPOCH_TICKS ? Number((value - UNIX_EPOCH_TICKS) / 10_000n) : null;
};

/**
 * When a recording ran, as the recap card shows it:
 * `Thursday, November 5, 2026 · 11:57 AM – 1:34 PM`, in `timeZone`. The end
 * time carries its date too when the recording ran past midnight.
 */
export const recordingTimeRange = (startMs: number, endMs: number | null, timeZone: string): string => {
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  const start = `${date.format(startMs)} · ${time.format(startMs)}`;
  if (endMs === null) return start;
  const sameDay = date.format(startMs) === date.format(endMs);
  return `${start} – ${sameDay ? time.format(endMs) : `${date.format(endMs)} · ${time.format(endMs)}`}`;
};

/** One entry of a transcript: what one speaker said in one stretch, as the recap's transcript pane lists it. */
export interface TranscriptEntry {
  speaker: string;
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
  text: string;
}

/** `h:m:s.fff` (fields unpadded, as Teams writes them in its Word transcript), in seconds. */
const offsetSeconds = (time: string): number => time.split(':').reduce((total, part) => total * 60 + Number(part), 0);

const ENTRY_TIMING = /^(\d+:\d+:\d+(?:\.\d+)?)\s*-->\s*(\d+:\d+:\d+(?:\.\d+)?)$/;

const decodeXmlText = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, '&');

/** The lines of a Word paragraph: its text runs, split where the paragraph has a line break. */
const paragraphLines = (paragraph: string): string[] =>
  paragraph
    .split(/<w:br\b[^>]*\/>/)
    .map(segment =>
      decodeXmlText([...segment.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(match => match[1] ?? '').join('')),
    );

/**
 * The entries of a transcript in the Word document Teams' Download gives
 * (`word/document.xml`). Each entry is a paragraph of three lines: its timing
 * (`0:5:15.607 --> 0:5:16.727`, from the start of the recording), the
 * speaker, and what they said. This is the transcript's exact text; Teams'
 * WebVTT wraps it at display width, even inside numbers. Paragraphs of any
 * other shape are not entries and are left out.
 */
export const parseTranscriptDocument = (documentXml: string): TranscriptEntry[] =>
  [...documentXml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].flatMap((match): TranscriptEntry[] => {
    const [timingLine = '', speaker = '', ...textLines] = paragraphLines(match[1] ?? '');
    const timing = ENTRY_TIMING.exec(timingLine.trim());
    if (!timing || textLines.length === 0) return [];
    return [
      {
        speaker: speaker.trim() || 'Unknown speaker',
        start: offsetSeconds(timing[1] ?? '0'),
        end: offsetSeconds(timing[2] ?? '0'),
        text: textLines.join(' ').replace(/\s+/g, ' ').trim(),
      },
    ];
  });

/** `h:mm:ss`, or `m:ss` under an hour — the timestamps the recap's transcript pane shows. */
const clockTime = (seconds: number): string => {
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

/**
 * The transcript as plain text, laid out like the recap's transcript pane:
 * a `Speaker  m:ss` line each time the speaker changes, then what they said,
 * under the header lines given (title, date).
 */
export const renderText = (header: string[], entries: TranscriptEntry[]): string => {
  const turns: { speaker: string; lines: string[] }[] = [];
  for (const entry of entries) {
    const turn = turns.at(-1);
    if (turn?.speaker === entry.speaker) turn.lines.push(entry.text);
    else turns.push({ speaker: entry.speaker, lines: [`${entry.speaker}  ${clockTime(entry.start)}`, entry.text] });
  }
  const body = turns.map(turn => turn.lines.join('\n')).join('\n\n');
  const head = header.filter(line => line !== '');
  return head.length > 0 ? `${head.join('\n')}\n\n${body}\n` : `${body}\n`;
};

/** The speakers of a transcript, in order of first appearance. */
export const transcriptSpeakers = (entries: TranscriptEntry[]): string[] => [...new Set(entries.map(e => e.speaker))];

/** The number of words spoken in a transcript. */
export const transcriptWords = (entries: TranscriptEntry[]): number =>
  entries.reduce((total, entry) => total + (entry.text.match(/\S+/g)?.length ?? 0), 0);
