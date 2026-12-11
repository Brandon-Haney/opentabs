import { deflateRawSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { readZipEntry } from './zip-entry.js';

interface ZipFile {
  name: string;
  content: string;
  deflate?: boolean;
}

/** A zip archive holding `files`, laid out as Office writes one (local headers, central directory, end record). */
const zip = (files: ZipFile[], comment = ''): Uint8Array => {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const raw = encoder.encode(file.content);
    const data = file.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, file.deflate ? 8 : 0, true);
    local.setUint32(18, data.byteLength, true);
    local.setUint32(22, raw.byteLength, true);
    local.setUint16(26, name.byteLength, true);
    locals.push(new Uint8Array(local.buffer), name, data);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(10, file.deflate ? 8 : 0, true);
    central.setUint32(20, data.byteLength, true);
    central.setUint32(24, raw.byteLength, true);
    central.setUint16(28, name.byteLength, true);
    central.setUint32(42, offset, true);
    centrals.push(new Uint8Array(central.buffer), name);
    offset += 30 + name.byteLength + data.byteLength;
  }
  const centralSize = centrals.reduce((total, part) => total + part.byteLength, 0);
  const commentBytes = encoder.encode(comment);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  end.setUint16(20, commentBytes.byteLength, true);
  const parts = [...locals, ...centrals, new Uint8Array(end.buffer), commentBytes];
  const archive = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    archive.set(part, at);
    at += part.byteLength;
  }
  return archive;
};

const text = (bytes: Uint8Array | null): string | null => (bytes ? new TextDecoder().decode(bytes) : null);

describe('readZipEntry', () => {
  const ARCHIVE = zip(
    [
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: '<w:document>héllo</w:document>'.repeat(20), deflate: true },
    ],
    'an archive comment',
  );

  test('reads a deflated entry', async () => {
    expect(text(await readZipEntry(ARCHIVE, 'word/document.xml'))).toBe('<w:document>héllo</w:document>'.repeat(20));
  });

  test('reads a stored entry', async () => {
    expect(text(await readZipEntry(ARCHIVE, '[Content_Types].xml'))).toBe('<Types/>');
  });

  test('answers null for a file the archive does not hold', async () => {
    expect(await readZipEntry(ARCHIVE, 'word/missing.xml')).toBeNull();
  });

  test('rejects bytes that are not a zip archive', async () => {
    await expect(readZipEntry(new TextEncoder().encode('WEBVTT\n\nnot a zip archive at all'), 'x')).rejects.toThrow(
      /not a valid Office document/,
    );
  });
});
