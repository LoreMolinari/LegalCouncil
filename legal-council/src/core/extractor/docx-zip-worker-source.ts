/**
 * Worker code (a string, spliced into DOCX_WORKER_SOURCE) that finds the main document part of a
 * DOCX archive and its styles part, and inflates them with a bound on the real output, not the size the archive claims.
 *
 * The main part is the one `_rels/.rels` names, as Word reads it. An archive without `_rels/.rels`
 * is read from word/document.xml. A target that leaves the archive, matches no entry or matches
 * more than one is refused, so the text cannot differ from what a reader shows. Part names are
 * compared percent-decoded, in any case and with either slash, as package readers may do, both for
 * `_rels/.rels` and for the target.
 *
 * The styles part is the one the relationships of the main part name. A document without one is
 * normal. Relationships that name two, or a target outside the archive, are refused.
 *
 * The central directory is read by hand so a hostile archive can be refused before anything is
 * inflated: more than `maxEntries` entries, an entry name with a ".." segment, or more than one
 * entry for a part (a reader would have to pick one). Inflation feeds the compressed bytes in small slices to fflate's streaming
 * Inflate, so each step produces a bounded amount of output, and stops as soon as the output
 * passes the declared size or `maxXmlBytes`. Every part read gets the limits of the main part.
 *
 * Expects `workerData.limits = { maxEntries, maxXmlBytes }`, `Inflate` from fflate and
 * `parseStringPromise` from xml2js in scope. `readWordParts(bytes)` resolves to the XML bytes of both
 * parts as { document, styles }, with styles undefined when there are none, or to undefined for a corrupt archive or a missing entry, and rejects with a ZipRefusal for an archive
 * it refuses.
 */
export const DOCX_ZIP_READER_SOURCE = String.raw`
const DOCUMENT_ENTRY = 'word/document.xml';
const RELATIONSHIPS_ENTRY = '_rels/.rels';
const RELATIONSHIPS_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MAIN_DOCUMENT_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument',
]);
const STYLES_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/styles',
]);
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

// The central directory entries, or undefined when there is no directory.
function archiveEntries(zip) {
  const end = endOfDirectory(zip);
  if (end < 0) return undefined;
  const directoryEnd = zip.readUInt32LE(end + 16) + zip.readUInt32LE(end + 12);
  let at = zip.readUInt32LE(end + 16);
  const entries = [];
  while (at + 46 <= directoryEnd && at + 46 <= zip.length && zip.readUInt32LE(at) === 0x02014b50) {
    if (entries.length === workerData.limits.maxEntries) {
      throw new ZipRefusal('the archive has more than ' + workerData.limits.maxEntries + ' entries');
    }
    const nameLength = zip.readUInt16LE(at + 28);
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      method: zip.readUInt16LE(at + 10),
      compressedSize: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      localOffset: zip.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  // No valid part name has a ".." segment, and what it removes depends on when a reader decodes.
  if (entries.some((entry) => decodedPath(entry.name).split('/').includes('..'))) {
    throw new ZipRefusal('the archive has an entry name with a ".." segment');
  }
  return entries;
}

// An entry name as readers compare it: percent-decoded, any case, a backslash as "/", no leading
// "/" or "." segments.
function partKey(name) {
  // Lower case before decoding too: a decoded letter can change how the one before it is lowered.
  const path = decodedPath(name.toLowerCase());
  return (normalizedPath(path) ?? path).toLowerCase();
}

function decodedPath(name) {
  const decoded = name.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) =>
    Buffer.from(escapes.replace(/%/g, ''), 'hex').toString('utf8'),
  );
  return decoded.replace(/\\/g, '/');
}

// The one entry for this part, or undefined when there is none.
function onlyEntry(entries, name) {
  const key = partKey(name);
  const found = entries.filter((entry) => partKey(entry.name) === key);
  if (found.length > 1) throw new ZipRefusal('the archive has more than one ' + name);
  return found[0];
}

function compressedData(zip, entry) {
  const local = entry.localOffset;
  if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) return undefined;
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  if (start + entry.compressedSize > zip.length) return undefined;
  return zip.subarray(start, start + entry.compressedSize);
}

function tooLarge(name, declared) {
  return new ZipRefusal(
    declared
      ? name + ' is larger than ' + megabytes(workerData.limits.maxXmlBytes) + ' uncompressed'
      : name + ' is larger than it declares',
  );
}

function inflateBounded(data, entry) {
  const chunks = [];
  let total = 0;
  const inflater = new Inflate((chunk) => {
    total += chunk.length;
    if (total > entry.size) throw tooLarge(entry.name, entry.size === workerData.limits.maxXmlBytes);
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

// The bytes of an entry, or undefined when its data is corrupt or uses another method.
function readEntry(zip, entry) {
  if (entry.size > workerData.limits.maxXmlBytes) throw tooLarge(entry.name, true);
  const data = compressedData(zip, entry);
  if (!data) return undefined;
  if (entry.method === 0) {
    if (data.length > entry.size) throw tooLarge(entry.name, false);
    return data;
  }
  if (entry.method !== 8) return undefined;
  return inflateBounded(data, entry);
}

// A path without empty and "." segments and with ".." applied, or undefined when nothing is left or
// it leaves the archive.
function normalizedPath(path) {
  const segments = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) return undefined;
  }
  return segments.length > 0 ? segments.join('/') : undefined;
}

// A relationship target as an archive entry name, or undefined when it is not inside the archive.
// A relative target starts from the folder of the part that has the relationship.
function targetEntryName(target, folder) {
  if (target === '' || /[\\?#]/.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  return normalizedPath(target.startsWith('/') ? target : folder + target);
}

// The targets of the relationships with one of these types ('' for an external one), or undefined
// when the part cannot be read.
async function relationshipTargets(rels, types) {
  let parsed;
  try {
    parsed = await parseStringPromise(rels.toString('utf8'), {
      explicitChildren: true,
      preserveChildrenOrder: true,
      xmlns: true,
    });
  } catch {
    return undefined;
  }
  const isPackage = (node, local) =>
    node?.$ns?.uri === RELATIONSHIPS_NAMESPACE && node.$ns.local === local;
  const root = parsed && Object.values(parsed)[0];
  if (!isPackage(root, 'Relationships')) return undefined;
  return (root.$$ || [])
    .filter((node) => isPackage(node, 'Relationship') && types.has(node.$?.Type?.value))
    .map((node) => (node.$?.TargetMode?.value === 'External' ? '' : node.$?.Target?.value ?? ''));
}

// A reader that takes names as written misses a relationships part spelled with a backslash or an
// escape.
function isSpelled(entry, name) {
  return normalizedPath(entry.name)?.toLowerCase() === normalizedPath(name).toLowerCase();
}

// The entry of the main document part, or undefined when the archive has none to read.
async function mainEntry(zip, entries) {
  const relsEntry = onlyEntry(entries, RELATIONSHIPS_ENTRY);
  if (!relsEntry) return onlyEntry(entries, DOCUMENT_ENTRY);
  const rels = readEntry(zip, relsEntry);
  if (!rels) return undefined;
  const targets = await relationshipTargets(rels, MAIN_DOCUMENT_TYPES);
  if (targets?.length !== 1) {
    throw new ZipRefusal(RELATIONSHIPS_ENTRY + ' does not name one main document part');
  }
  const name = targetEntryName(targets[0], '');
  // A reader that misses this relationships part reads the default main part.
  if (!isSpelled(relsEntry, RELATIONSHIPS_ENTRY) && name && partKey(name) !== DOCUMENT_ENTRY) {
    throw new ZipRefusal(RELATIONSHIPS_ENTRY + ' has an unusual name and names another main part');
  }
  const entry = name && onlyEntry(entries, name);
  if (!entry) {
    throw new ZipRefusal('the main document part named in ' + RELATIONSHIPS_ENTRY + ' is not in the archive');
  }
  return entry;
}

// The bytes of the styles part of a main part, or undefined when it has none.
async function readStylesPart(zip, entries, mainName) {
  const folder = /^.*(?:[\\/]|%2f|%5c)/is.exec(mainName)?.[0] ?? '';
  const relsName = folder + '_rels/' + mainName.slice(folder.length) + '.rels';
  const relsEntry = onlyEntry(entries, relsName);
  if (!relsEntry) return undefined;
  const rels = readEntry(zip, relsEntry);
  const targets = rels && (await relationshipTargets(rels, STYLES_TYPES));
  if (!targets) throw new ZipRefusal('the relationships in ' + relsName + ' are not valid');
  if (targets.length === 0) return undefined;
  if (!isSpelled(relsEntry, relsName)) {
    throw new ZipRefusal(relsName + ' has an unusual name and names a styles part');
  }
  const name = targets.length === 1 ? targetEntryName(targets[0], folder) : undefined;
  if (!name) throw new ZipRefusal(relsName + ' does not name one styles part in the archive');
  const entry = onlyEntry(entries, name);
  if (!entry) return undefined;
  const styles = readEntry(zip, entry);
  if (!styles) throw new ZipRefusal('the styles part is not valid');
  return styles;
}

async function readWordParts(zip) {
  const entries = archiveEntries(zip);
  const entry = entries && (await mainEntry(zip, entries));
  const document = entry && readEntry(zip, entry);
  return document && { document, styles: await readStylesPart(zip, entries, entry.name) };
}
`;
