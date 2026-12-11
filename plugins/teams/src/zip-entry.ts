// Read one file out of a zip archive (an Office document such as a .docx is
// one), using the browser's DecompressionStream for deflated entries.

import { ToolError } from '@opentabs-dev/plugin-sdk';

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

const notAZip = (): ToolError => ToolError.internal('The downloaded file is not a valid Office document.');

/** Offset of the end-of-central-directory record, searched back from the end past any trailing comment. */
const findEndOfCentralDirectory = (view: DataView): number => {
  for (let offset = view.byteLength - 22; offset >= Math.max(0, view.byteLength - 22 - 0xffff); offset--) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw notAZip();
};

const inflateRaw = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/** The bytes of the file `name` in a zip archive, or null when the archive holds no such file. */
export const readZipEntry = async (archive: Uint8Array, name: string): Promise<Uint8Array | null> => {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  if (archive.byteLength < 22) throw notAZip();
  const end = findEndOfCentralDirectory(view);
  const entryCount = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > archive.byteLength || view.getUint32(offset, true) !== CENTRAL_DIRECTORY_ENTRY) throw notAZip();
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeader = view.getUint32(offset + 42, true);
    const entryName = decoder.decode(archive.subarray(offset + 46, offset + 46 + nameLength));
    if (entryName === name) {
      if (localHeader + 30 > archive.byteLength || view.getUint32(localHeader, true) !== LOCAL_FILE_HEADER) {
        throw notAZip();
      }
      const dataStart =
        localHeader + 30 + view.getUint16(localHeader + 26, true) + view.getUint16(localHeader + 28, true);
      const data = archive.subarray(dataStart, dataStart + compressedSize);
      if (data.byteLength !== compressedSize) throw notAZip();
      if (method === STORED) return data;
      if (method === DEFLATED) return inflateRaw(data);
      throw ToolError.internal(`The downloaded document uses an unsupported compression method (${method}).`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
};
