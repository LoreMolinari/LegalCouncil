/**
 * Worker code (a string, spliced into DOCX_WORKER_SOURCE) that finds word/document.xml in a DOCX
 * archive and inflates it with a bound on the real output, not the size the archive claims.
 *
 * The central directory is read by hand so a hostile archive can be refused before anything is
 * inflated: more than `maxEntries` entries, or more than one word/document.xml (a reader would
 * have to pick one). Inflation feeds the compressed bytes in small slices to fflate's streaming
 * Inflate, so each step produces a bounded amount of output, and stops as soon as the output
 * passes the declared size or `maxXmlBytes`.
 *
 * Expects `workerData.limits = { maxEntries, maxXmlBytes }` and `Inflate` from fflate in scope.
 * `readDocumentXml(bytes)` returns the XML bytes, undefined for a corrupt archive or a missing
 * entry, and throws a ZipRefusal for an archive it refuses.
 */
export const DOCX_ZIP_READER_SOURCE = String.raw`
const DOCUMENT_ENTRY = 'word/document.xml';
const INFLATE_SLICE = 16 * 1024;

class ZipRefusal extends Error {}

function megabytes(bytes) {
  return bytes / (1024 * 1024) + ' MB';
}

function endOfDirectory(zip) {
  const last = Math.max(0, zip.length - 22 - 0xffff);
  for (let at = zip.length - 22; at >= last; at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) return at;
  }
  return -1;
}

// The central directory entry of word/document.xml, or undefined when there is none.
function findDocumentEntry(zip) {
  const end = endOfDirectory(zip);
  if (end < 0) return undefined;
  const directoryEnd = zip.readUInt32LE(end + 16) + zip.readUInt32LE(end + 12);
  let at = zip.readUInt32LE(end + 16);
  let count = 0;
  let found;
  while (at + 46 <= directoryEnd && at + 46 <= zip.length && zip.readUInt32LE(at) === 0x02014b50) {
    if (++count > workerData.limits.maxEntries) {
      throw new ZipRefusal('the archive has more than ' + workerData.limits.maxEntries + ' entries');
    }
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    if (name === DOCUMENT_ENTRY) {
      if (found) throw new ZipRefusal('the archive has more than one ' + DOCUMENT_ENTRY);
      found = {
        method: zip.readUInt16LE(at + 10),
        compressedSize: zip.readUInt32LE(at + 20),
        size: zip.readUInt32LE(at + 24),
        localOffset: zip.readUInt32LE(at + 42),
      };
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return found;
}

function compressedData(zip, entry) {
  const local = entry.localOffset;
  if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) return undefined;
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  if (start + entry.compressedSize > zip.length) return undefined;
  return zip.subarray(start, start + entry.compressedSize);
}

function tooLarge(declared) {
  return new ZipRefusal(
    declared
      ? DOCUMENT_ENTRY + ' is larger than ' + megabytes(workerData.limits.maxXmlBytes) + ' uncompressed'
      : DOCUMENT_ENTRY + ' is larger than it declares',
  );
}

function inflateBounded(data, limit) {
  const chunks = [];
  let total = 0;
  const inflater = new Inflate((chunk) => {
    total += chunk.length;
    if (total > limit) throw tooLarge(limit === workerData.limits.maxXmlBytes);
    chunks.push(chunk);
  });
  try {
    for (let at = 0; at < data.length; at += INFLATE_SLICE) {
      inflater.push(data.subarray(at, at + INFLATE_SLICE), at + INFLATE_SLICE >= data.length);
    }
  } catch (err) {
    if (err instanceof ZipRefusal) throw err;
    return undefined; // corrupt DEFLATE data
  }
  return Buffer.concat(chunks);
}

function readDocumentXml(zip) {
  const entry = findDocumentEntry(zip);
  if (!entry) return undefined;
  if (entry.size > workerData.limits.maxXmlBytes) throw tooLarge(true);
  const data = compressedData(zip, entry);
  if (!data) return undefined;
  if (entry.method === 0) {
    if (data.length > entry.size) throw tooLarge(false);
    return data;
  }
  if (entry.method !== 8) return undefined;
  return inflateBounded(data, entry.size);
}
`;
