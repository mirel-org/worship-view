/**
 * Reads the weight information of an uploaded font file so it can be passed
 * to the FontFace API. Without descriptors a FontFace is registered as weight
 * 400, which pins a variable font to its regular instance and makes every
 * weight other than 400 look the same (or synthetically bold).
 *
 * Supports TrueType/OpenType, WOFF and WOFF2 files. Anything that cannot be
 * read falls back to the browser defaults. WOFF2 data is Brotli-compressed,
 * which DecompressionStream does not support in Chromium yet; there only the
 * uncompressed table directory is used, to tell variable fonts apart.
 */

// `null` marks a table that is present but could not be decompressed
type FontTables = Map<string, DataView | null>;

const WGHT_AXIS = 'wght';

// Used for variable fonts whose axis range cannot be read: the font itself
// clamps the requested weight to the range of its `wght` axis
const FULL_WEIGHT_RANGE = '1 1000';

// Table tags with a known index in the WOFF2 table directory
const WOFF2_KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm',
  'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern',
  'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
  'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty',
  'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat',
  'Gloc', 'Feat', 'Sill',
];

// Only these tables are needed to determine the weight
const WANTED_TABLES = new Set(['fvar', 'OS/2']);

function readTag(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

async function decompress(
  bytes: Uint8Array,
  format: 'deflate' | 'brotli',
): Promise<ArrayBuffer> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream(format as CompressionFormat));
  return new Response(stream).arrayBuffer();
}

function readSfntTables(view: DataView): FontTables {
  const tables: FontTables = new Map();
  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const entry = 12 + i * 16;
    const tag = readTag(view, entry);
    if (!WANTED_TABLES.has(tag)) continue;
    const offset = view.getUint32(entry + 8);
    const length = view.getUint32(entry + 12);
    tables.set(tag, new DataView(view.buffer, view.byteOffset + offset, length));
  }
  return tables;
}

async function readWoffTables(view: DataView): Promise<FontTables> {
  const tables: FontTables = new Map();
  const numTables = view.getUint16(12);
  for (let i = 0; i < numTables; i++) {
    const entry = 44 + i * 20;
    const tag = readTag(view, entry);
    if (!WANTED_TABLES.has(tag)) continue;
    const offset = view.getUint32(entry + 4);
    const compLength = view.getUint32(entry + 8);
    const origLength = view.getUint32(entry + 12);
    const data = new Uint8Array(view.buffer, view.byteOffset + offset, compLength);
    // WOFF tables are zlib-compressed unless compression would not save space
    const table =
      compLength < origLength ? await decompress(data, 'deflate') : data.slice().buffer;
    tables.set(tag, new DataView(table));
  }
  return tables;
}

function readUIntBase128(view: DataView, cursor: { offset: number }): number {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = view.getUint8(cursor.offset++);
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error('Invalid UIntBase128 value');
}

async function readWoff2Tables(view: DataView): Promise<FontTables> {
  const numTables = view.getUint16(12);
  const compressedLength = view.getUint32(20);
  const cursor = { offset: 48 };
  const entries: { tag: string; offset: number; length: number }[] = [];
  let dataOffset = 0;

  for (let i = 0; i < numTables; i++) {
    const flags = view.getUint8(cursor.offset++);
    const tagIndex = flags & 0x3f;
    let tag: string;
    if (tagIndex === 0x3f) {
      tag = readTag(view, cursor.offset);
      cursor.offset += 4;
    } else {
      tag = WOFF2_KNOWN_TAGS[tagIndex] ?? '';
    }
    const transformVersion = (flags >> 6) & 0x03;
    const origLength = readUIntBase128(view, cursor);
    // glyf/loca are transformed with version 0, hmtx with version 1; all
    // other tables are stored as they are
    const transformed =
      tag === 'glyf' || tag === 'loca' ? transformVersion !== 3 : transformVersion !== 0;
    const length = transformed ? readUIntBase128(view, cursor) : origLength;
    entries.push({ tag, offset: dataOffset, length });
    dataOffset += length;
  }

  const tables: FontTables = new Map();
  if (!entries.some((entry) => WANTED_TABLES.has(entry.tag))) return tables;

  // All table data is a single Brotli stream following the table directory
  const compressed = new Uint8Array(
    view.buffer,
    view.byteOffset + cursor.offset,
    compressedLength,
  );
  let data: ArrayBuffer | null = null;
  try {
    data = await decompress(compressed, 'brotli');
  } catch {
    // Brotli is not supported by DecompressionStream in this browser
  }
  for (const entry of entries) {
    if (WANTED_TABLES.has(entry.tag)) {
      tables.set(entry.tag, data && new DataView(data, entry.offset, entry.length));
    }
  }
  return tables;
}

async function readFontTables(data: ArrayBuffer): Promise<FontTables> {
  const view = new DataView(data);
  const signature = readTag(view, 0);
  if (signature === 'wOFF') return readWoffTables(view);
  if (signature === 'wOF2') return readWoff2Tables(view);
  if (signature === '\0\x01\0\0' || signature === 'OTTO' || signature === 'true') {
    return readSfntTables(view);
  }
  throw new Error('Unknown font format');
}

/** Range of the `wght` axis of a variable font, if it has one. */
function readWeightAxis(fvar: DataView): [number, number] | null {
  const axesOffset = fvar.getUint16(4);
  const axisCount = fvar.getUint16(8);
  const axisSize = fvar.getUint16(10);
  for (let i = 0; i < axisCount; i++) {
    const axis = axesOffset + i * axisSize;
    if (readTag(fvar, axis) === WGHT_AXIS) {
      // Fixed 16.16 values
      const min = fvar.getInt32(axis + 4) / 65536;
      const max = fvar.getInt32(axis + 12) / 65536;
      return [Math.round(min), Math.round(max)];
    }
  }
  return null;
}

/**
 * Returns the FontFace descriptors that describe the weights available in the
 * font file: the `wght` axis range of a variable font, or the weight class of
 * a static font.
 */
export async function readFontFaceDescriptors(
  data: ArrayBuffer,
): Promise<FontFaceDescriptors> {
  try {
    const tables = await readFontTables(data);

    const fvar = tables.get('fvar');
    if (fvar === null) {
      return { weight: FULL_WEIGHT_RANGE };
    }
    const axis = fvar ? readWeightAxis(fvar) : null;
    if (axis) {
      const [min, max] = axis;
      return { weight: min === max ? String(min) : `${min} ${max}` };
    }

    const os2 = tables.get('OS/2');
    if (os2) {
      const weightClass = os2.getUint16(4);
      if (weightClass >= 1 && weightClass <= 1000) {
        return { weight: String(weightClass) };
      }
    }
  } catch (err) {
    console.warn('Could not read font weight information:', err);
  }
  return {};
}
