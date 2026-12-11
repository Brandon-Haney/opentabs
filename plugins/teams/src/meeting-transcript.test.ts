import { describe, expect, test } from 'vitest';
import {
  parseRecapLink,
  parseTranscriptDocument,
  recapTitle,
  recordingTimeRange,
  renderText,
  ticksToUnixMs,
  transcriptSpeakers,
  transcriptWords,
} from './meeting-transcript.js';

const THREAD = '19%3Ameeting_NjUxODk2Y2U%40thread.v2';
const RECAP_LINK =
  'https://teams.microsoft.com/l/meetingrecap?driveId=b%21QZ-P_52aD02&driveItemId=012ZQW6JMY' +
  `&sitePath=https%3A%2F%2Fcontoso-my.sharepoint.com%2F%3Av%3A%2Fg%2Fx&iCalUid=0400000082&threadId=${THREAD}` +
  '&organizerId=a31ab2d4&tenantId=b439d764&callId=6efb38cc&threadType=Meeting&recapType=RecordingAndTranscript';

describe('parseRecapLink', () => {
  test('reads the meeting thread, calendar id, organizer, call and recording', () => {
    expect(parseRecapLink(RECAP_LINK)).toEqual({
      threadId: '19:meeting_NjUxODk2Y2U@thread.v2',
      iCalUid: '0400000082',
      organizerId: 'a31ab2d4',
      callId: '6efb38cc',
      driveItemId: '012ZQW6JMY',
    });
  });

  test('reads a link as it appears in message HTML, and on teams.cloud.microsoft', () => {
    const link = RECAP_LINK.replace('teams.microsoft.com', 'teams.cloud.microsoft').replace(/&/g, '&amp;');
    expect(parseRecapLink(link)?.callId).toBe('6efb38cc');
  });

  test('leaves out the calendar id and organizer when the link lacks them', () => {
    const link = RECAP_LINK.replace(/&iCalUid=[^&]+/, '').replace(/&organizerId=[^&]+/, '');
    expect(parseRecapLink(link)).toMatchObject({ iCalUid: null, organizerId: null });
  });

  test.each([
    ['another Teams link', RECAP_LINK.replace('/l/meetingrecap', '/l/meetup-join')],
    ['another host', RECAP_LINK.replace('teams.microsoft.com', 'example.com')],
    ['no call', RECAP_LINK.replace(/&callId=[^&]+/, '')],
    ['no recording', RECAP_LINK.replace(/&driveItemId=[^&]+/, '')],
    ['a thread id that is not one', RECAP_LINK.replace(THREAD, 'meeting')],
    ['not a URL', 'Recap: IWO Training'],
  ])('rejects %s', (_case, link) => {
    expect(parseRecapLink(link)).toBeNull();
  });
});

describe('recapTitle', () => {
  test.each([
    [
      'Recap: IWO Training Session 2 of 2 Thursday, November 5 | Meeting | Microsoft Teams',
      'IWO Training Session 2 of 2',
    ],
    ['Recap: Budget review Monday, January 12, 2027 | Meeting | Microsoft Teams', 'Budget review'],
    ['Weekly sync', 'Weekly sync'],
  ])('%s → %s', (text, title) => {
    expect(recapTitle(text)).toBe(title);
  });
});

describe('recording times', () => {
  test('converts .NET ticks to Unix milliseconds', () => {
    expect(ticksToUnixMs('639294982398886797')).toBe(Date.UTC(2026, 10, 5, 17, 57, 19, 888));
    expect(ticksToUnixMs('639295040772886797')).toBe(Date.UTC(2026, 10, 5, 19, 34, 37, 288));
    expect(ticksToUnixMs(null)).toBeNull();
    expect(ticksToUnixMs('2026-11-05')).toBeNull();
    expect(ticksToUnixMs('12')).toBeNull();
  });

  test('shows the time range as the recap card does, with the end date only across midnight', () => {
    const start = Date.UTC(2026, 10, 5, 17, 57);
    expect(recordingTimeRange(start, start + 97 * 60_000, 'America/Chicago')).toBe(
      'Thursday, November 5, 2026 · 11:57 AM – 1:34 PM',
    );
    expect(recordingTimeRange(start, start + 8 * 3_600_000, 'America/Chicago')).toBe(
      'Thursday, November 5, 2026 · 11:57 AM – 7:57 PM',
    );
    expect(recordingTimeRange(start, start + 14 * 3_600_000, 'America/Chicago')).toBe(
      'Thursday, November 5, 2026 · 11:57 AM – Friday, November 6, 2026 · 1:57 AM',
    );
    expect(recordingTimeRange(start, null, 'UTC')).toBe('Thursday, November 5, 2026 · 5:57 PM');
  });
});

/** A Teams transcript paragraph: timing, speaker and text as runs separated by line breaks. */
const paragraph = (...lines: string[]): string =>
  `<w:p><w:r><w:rPr><w:rFonts w:ascii="Segoe UI" /></w:rPr>${lines.map(line => `<w:t xml:space="preserve">${line}</w:t>`).join('<w:br />')}</w:r></w:p>`;

const DOCUMENT_XML =
  '<?xml version="1.0" encoding="utf-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  '<w:p><w:r><w:t>Weekly sync</w:t></w:r></w:p>' +
  paragraph('0:0:57.589 --&gt; 0:0:57.989', 'Matthew Stevens', 'Yes.') +
  paragraph('0:3:3.909 --&gt; 0:3:6.1', 'Jessica Haggy', 'It&apos;s showing a $22,000 gain.') +
  paragraph('1:2:3.0 --&gt; 1:2:4.5', 'Jessica Haggy', 'A &lt; B &amp; C &gt; D &#233;') +
  paragraph('1:2:5 --&gt; 1:2:6', '', 'Bye.') +
  '</w:body></w:document>';

describe('parseTranscriptDocument', () => {
  const entries = parseTranscriptDocument(DOCUMENT_XML);

  test('reads one entry per paragraph of timing, speaker and text, and nothing else', () => {
    expect(entries).toHaveLength(4);
    expect(entries[0]).toEqual({ speaker: 'Matthew Stevens', start: 57.589, end: 57.989, text: 'Yes.' });
    expect(entries[1]).toEqual({
      speaker: 'Jessica Haggy',
      start: 183.909,
      end: 186.1,
      text: "It's showing a $22,000 gain.",
    });
  });

  test('reads unpadded times over an hour, escaped text, and an entry without a speaker', () => {
    expect(entries[2]).toMatchObject({ start: 3723, end: 3724.5, text: 'A < B & C > D é' });
    expect(entries[3]).toMatchObject({ speaker: 'Unknown speaker', start: 3725, text: 'Bye.' });
  });

  test('counts speakers in order of first appearance, and words', () => {
    expect(transcriptSpeakers(entries)).toEqual(['Matthew Stevens', 'Jessica Haggy', 'Unknown speaker']);
    expect(transcriptWords(entries)).toBe(15);
  });

  test('renders text by speaker turn under its header lines', () => {
    expect(renderText(['Weekly sync', '', 'Thursday'], entries)).toBe(
      'Weekly sync\nThursday\n\n' +
        'Matthew Stevens  0:57\nYes.\n\n' +
        "Jessica Haggy  3:03\nIt's showing a $22,000 gain.\nA < B & C > D é\n\n" +
        'Unknown speaker  1:02:05\nBye.\n',
    );
    expect(renderText([], entries.slice(0, 1))).toBe('Matthew Stevens  0:57\nYes.\n');
  });
});
