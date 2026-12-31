/**
 * What `unpack` checks about an archive before any file is written (port of the checks in `project_bundle.import_project`):
 * duplicate names, total expanded size, path traversal, absolute or backslash paths and symlink entries. fflate lists
 * names and sizes; the symlink flag lives in the central directory's external attributes, which fflate does not expose,
 * so it is read here.
 */
import { unzipSync } from 'fflate';
import { msg } from '../i18n';
import { ValueError } from './errors';

export const MAX_EXPANDED = 512 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  size: number;
}

/** Names and expanded sizes in archive order, without inflating anything. */
export const listEntries = (data: Uint8Array): ZipEntry[] => {
  const entries: ZipEntry[] = [];
  unzipSync(data, {
    filter: (file) => {
      entries.push({ name: file.name, size: file.originalSize });
      return false;
    },
  });
  return entries;
};

const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const MAX_COMMENT = 0xffff;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const invalidArchive = (): never => {
  throw new ValueError(msg('invalid project archive', '工程压缩包无效'));
};

const zip64Archive = (): never => {
  throw new ValueError(msg('unsupported ZIP64 project archive', '不支持 ZIP64 工程压缩包'));
};

const multiDiskArchive = (): never => {
  throw new ValueError(msg('multi-disk project archive is not supported', '不支持分卷工程压缩包'));
};

/**
 * Names of entries whose Unix mode says "symbolic link". Rejects ZIP64, multi-disk and inconsistent central-directory
 * headers with `ValueError` so this parser cannot disagree with `fflate` and let a symlink entry through.
 */
export const symlinkNames = (data: Uint8Array): Set<string> => {
  if (data.length < 22) invalidArchive();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found = new Set<string>();
  const minEocd = Math.max(0, data.length - 22 - MAX_COMMENT);
  let eocd = data.length - 22;
  while (eocd >= minEocd && view.getUint32(eocd, true) !== EOCD) eocd--;
  if (eocd < minEocd) invalidArchive();
  const archiveCommentLength = view.getUint16(eocd + 20, true);
  if (eocd + 22 + archiveCommentLength !== data.length) invalidArchive();

  const diskNo = view.getUint16(eocd + 4, true);
  const cdDiskNo = view.getUint16(eocd + 6, true);
  if (diskNo !== 0 || cdDiskNo !== 0) multiDiskArchive();

  const diskEntries = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR) ||
    (cdOffset + cdSize <= eocd - 4 && view.getUint32(cdOffset + cdSize, true) === ZIP64_EOCD)
  )
    zip64Archive();
  if (diskEntries !== totalEntries) invalidArchive();
  const cdEnd = cdOffset + cdSize;
  if (cdEnd !== eocd) invalidArchive();

  let offset = cdOffset;
  for (let i = totalEntries; i > 0; i--) {
    if (offset + 46 > cdEnd || view.getUint32(offset, true) !== CENTRAL) invalidArchive();
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > cdEnd) invalidArchive();
    if (view.getUint16(offset + 34, true) !== 0) multiDiskArchive();
    const mode = view.getUint32(offset + 38, true) >>> 16;
    if ((mode & S_IFMT) === S_IFLNK) {
      const utf8 = (view.getUint16(offset + 8, true) & 0x800) !== 0;
      const raw = data.subarray(offset + 46, offset + 46 + nameLength);
      found.add(utf8 ? new TextDecoder('utf-8').decode(raw) : Array.from(raw, (b) => String.fromCharCode(b)).join(''));
    }
    offset = nextOffset;
  }
  if (offset !== cdEnd) invalidArchive();
  return found;
};

const unsafeName = (name: string): boolean =>
  name.startsWith('/') || name.split('/').includes('..') || name.includes('\\');

/** Throws a `ValueError` when the archive must not be unpacked. `manifestName` has to be one of its entries. */
export const assertSafeArchive = (data: Uint8Array, manifestName: string): ZipEntry[] => {
  const links = symlinkNames(data);
  const entries = listEntries(data);
  const names = entries.map((entry) => entry.name);
  if (names.length !== new Set(names).size || !names.includes(manifestName)) throw new ValueError(msg('invalid project archive', '工程压缩包无效'));
  if (entries.reduce((sum, entry) => sum + entry.size, 0) > MAX_EXPANDED) throw new ValueError(msg('project archive too large', '工程压缩包过大'));
  if (entries.some((entry) => unsafeName(entry.name) || links.has(entry.name))) throw new ValueError(msg('unsafe archive path', '压缩包里有不安全的路径'));
  return entries;
};
