import { crc32, inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const EOCD64_SIGNATURE = 0x06064b50;
const EOCD64_LOCATOR_SIGNATURE = 0x07064b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 65_535;
const CD_HEADER_FIXED_BYTES = 46;
const LFH_FIXED_BYTES = 30;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const FLAG_CD_ENCRYPTED = 0x2000;
const FLAG_ANY_ENCRYPTION = FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED | FLAG_CD_ENCRYPTED;

const HOST_OS_UNIX = 3;
const HOST_OS_DARWIN = 19;

const EXTRA_ID_ZIP64 = 0x0001;
const EXTRA_ID_STRONG_ENCRYPTION = 0x0017;
const EXTRA_ID_AES_ENCRYPTION = 0x9901;

const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const UNIX_MODE_TYPE_MASK = 0o170000;
const UNIX_MODE_SYMLINK = 0o120000;
const UNIX_MODE_REGULAR = 0o100000;
const UNIX_MODE_DIR = 0o040000;

/** 순수 `node:zlib` ZIP 해제 기본 보안 상한. */
export const DEFAULT_ZIP_EXTRACT_LIMITS = Object.freeze({
  /** 입력 ZIP 아카이브 최대 바이트(8 MiB). */
  maxArchiveBytes: 8 * 1024 * 1024,
  /** Central Directory 최대 엔트리 수. */
  maxEntries: 64,
  /** 단일 엔트리 최대 해제 바이트(16 MiB). */
  maxEntryBytes: 16 * 1024 * 1024,
  /** 전체 엔트리 합산 최대 해제 바이트(16 MiB). */
  maxTotalBytes: 16 * 1024 * 1024,
  /** 허용 최대 압축비(`uncompressed / compressed`). */
  maxCompressionRatio: 100,
  /** 압축비 상한 검사를 적용할 최소 해제 크기(4 KiB). */
  minRatioCheckBytes: 4096,
});

export interface ZipExtractOptions {
  readonly maxArchiveBytes?: number;
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxCompressionRatio?: number;
  readonly minRatioCheckBytes?: number;
}

export type ZipExtractErrorCode =
  | 'INVALID_ARCHIVE'
  | 'ARCHIVE_TOO_LARGE'
  | 'ZIP64_UNSUPPORTED'
  | 'MULTI_DISK_UNSUPPORTED'
  | 'EMPTY_ARCHIVE'
  | 'TOO_MANY_ENTRIES'
  | 'ENCRYPTED_ENTRY'
  | 'UNSUPPORTED_COMPRESSION'
  | 'SYMLINK_FORBIDDEN'
  | 'UNSUPPORTED_FILE_TYPE'
  | 'UNSAFE_ENTRY_NAME'
  | 'DUPLICATE_ENTRY'
  | 'SIZE_LIMIT_EXCEEDED'
  | 'COMPRESSION_RATIO_EXCEEDED'
  | 'ENTRY_NOT_FOUND'
  | 'HEADER_MISMATCH'
  | 'DECOMPRESS_FAILED'
  | 'CRC_MISMATCH';

/** PKZIP 파싱·검증·해제 단계의 Fail-Closed 예외. */
export class ZipExtractError extends Error {
  constructor(
    readonly code: ZipExtractErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ZipExtractError';
  }
}

interface CentralDirectoryEntry {
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly generalPurposeBitFlag: number;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ZipExtractError('INVALID_ARCHIVE', `ZIP 제한 옵션(${label})이 올바르지 않습니다.`);
  }
  return value;
}

/**
 * ZIP 엔트리 경로에 경로 탈출(`..`), 절대경로(`/`·`\`·드라이브 문자), NUL 바이트가 없는지 검증한다.
 */
function validateEntryName(name: string, allowTrailingSlash: boolean): void {
  if (name.length === 0) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '빈 ZIP 엔트리 이름은 허용되지 않습니다.');
  }
  if (name.includes('\0')) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', 'NUL 바이트가 포함된 ZIP 엔트리 이름은 허용되지 않습니다.');
  }
  if (name.includes('\\')) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '역슬래시가 포함된 ZIP 엔트리 이름은 허용되지 않습니다.');
  }
  if (name.startsWith('/')) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '절대 경로 ZIP 엔트리 이름은 허용되지 않습니다.');
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '드라이브 문자가 포함된 ZIP 엔트리 이름은 허용되지 않습니다.');
  }
  const trailingSlash = name.endsWith('/');
  if (trailingSlash && !allowTrailingSlash) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '디렉터리 경로는 추출 대상으로 지정할 수 없습니다.');
  }
  const trimmed = trailingSlash ? name.slice(0, -1) : name;
  if (trimmed.length === 0) {
    throw new ZipExtractError('UNSAFE_ENTRY_NAME', '유효하지 않은 ZIP 엔트리 경로입니다.');
  }
  for (const segment of trimmed.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new ZipExtractError('UNSAFE_ENTRY_NAME', `경로 탈출 또는 모호한 ZIP 엔트리 경로가 감지되었습니다: ${name}`);
    }
  }
}

/**
 * Extra Field 블록을 순회하며 Zip64·암호화 확장 필드를 Fail-Closed로 거부한다.
 */
function inspectExtraFields(extra: Buffer): void {
  let offset = 0;
  while (offset < extra.length) {
    if (offset + 4 > extra.length) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP extra field 헤더가 잘려 있습니다.');
    }
    const headerId = extra.readUInt16LE(offset);
    const dataSize = extra.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extra.length) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP extra field 길이가 범위를 초과합니다.');
    }
    if (headerId === EXTRA_ID_ZIP64) {
      throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 확장 필드는 지원하지 않습니다.');
    }
    if (headerId === EXTRA_ID_STRONG_ENCRYPTION || headerId === EXTRA_ID_AES_ENCRYPTION) {
      throw new ZipExtractError('ENCRYPTED_ENTRY', '암호화된 ZIP 엔트리는 지원하지 않습니다.');
    }
    offset += dataSize;
  }
}

function findEndOfCentralDirectory(archive: Buffer): number {
  if (archive.length < EOCD_MIN_BYTES) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 버퍼가 EOCD 최소 길이보다 짧습니다.');
  }
  const minOffset = Math.max(0, archive.length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES);
  for (let pos = archive.length - EOCD_MIN_BYTES; pos >= minOffset; pos--) {
    if (archive.readUInt32LE(pos) !== EOCD_SIGNATURE) continue;
    const commentLength = archive.readUInt16LE(pos + 20);
    if (pos + EOCD_MIN_BYTES + commentLength === archive.length) {
      return pos;
    }
  }
  throw new ZipExtractError('INVALID_ARCHIVE', '유효한 ZIP EOCD 레코드를 찾지 못했습니다.');
}

function checkCompressionRatio(
  compressedSize: number,
  uncompressedSize: number,
  maxCompressionRatio: number,
  minRatioCheckBytes: number,
): void {
  if (uncompressedSize > 0 && compressedSize === 0) {
    throw new ZipExtractError('COMPRESSION_RATIO_EXCEEDED', '압축 크기가 0인데 해제 크기가 양수인 비정상 ZIP 엔트리입니다.');
  }
  if (
    uncompressedSize > minRatioCheckBytes &&
    compressedSize > 0 &&
    uncompressedSize / compressedSize > maxCompressionRatio
  ) {
    throw new ZipExtractError(
      'COMPRESSION_RATIO_EXCEEDED',
      `ZIP 압축비 상한(${maxCompressionRatio}:1)을 초과했습니다.`,
    );
  }
}

function hasDisguisedZip64Signature(archive: Buffer, start: number, end: number): boolean {
  if (start + 4 > end) return false;
  const sig = archive.readUInt32LE(start);
  return sig === EOCD64_SIGNATURE || sig === EOCD64_LOCATOR_SIGNATURE;
}

function verifyDataDescriptor(
  archive: Buffer,
  dataEnd: number,
  cdOffset: number,
  entry: CentralDirectoryEntry,
  preferredEnd?: number,
): number {
  const canTrySigned =
    dataEnd + 16 <= cdOffset &&
    (preferredEnd === undefined || preferredEnd < dataEnd + 12 || preferredEnd >= dataEnd + 16);
  if (canTrySigned && archive.readUInt32LE(dataEnd) === DATA_DESCRIPTOR_SIGNATURE) {
    const ddCrc = archive.readUInt32LE(dataEnd + 4);
    const ddComp = archive.readUInt32LE(dataEnd + 8);
    const ddUncomp = archive.readUInt32LE(dataEnd + 12);
    if (ddCrc === entry.crc32 && ddComp === entry.compressedSize && ddUncomp === entry.uncompressedSize) {
      return dataEnd + 16;
    }
  }
  if (dataEnd + 12 <= cdOffset) {
    const ddCrc = archive.readUInt32LE(dataEnd);
    const ddComp = archive.readUInt32LE(dataEnd + 4);
    const ddUncomp = archive.readUInt32LE(dataEnd + 8);
    if (ddCrc === entry.crc32 && ddComp === entry.compressedSize && ddUncomp === entry.uncompressedSize) {
      return dataEnd + 12;
    }
  }
  throw new ZipExtractError('HEADER_MISMATCH', 'ZIP data descriptor 값이 Central Directory와 일치하지 않거나 잘려 있습니다.');
}

function verifyLocalEntryRecord(
  archive: Buffer,
  entry: CentralDirectoryEntry,
  cdOffset: number,
  preferredNextOffset: number,
  hasFollowingEntry: boolean,
): { dataOffset: number; dataEnd: number; recordEnd: number } {
  const lfhOffset = entry.localHeaderOffset;
  if (lfhOffset + LFH_FIXED_BYTES > cdOffset) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Local File Header 위치가 손상되었습니다.');
  }
  if (archive.readUInt32LE(lfhOffset) !== LFH_SIGNATURE) {
    throw new ZipExtractError('HEADER_MISMATCH', 'ZIP Local File Header 시그니처가 일치하지 않습니다.');
  }

  const lfhFlags = archive.readUInt16LE(lfhOffset + 6);
  const lfhMethod = archive.readUInt16LE(lfhOffset + 8);
  const lfhCrc32 = archive.readUInt32LE(lfhOffset + 14);
  const lfhCompSize = archive.readUInt32LE(lfhOffset + 18);
  const lfhUncompSize = archive.readUInt32LE(lfhOffset + 22);
  const lfhNameLen = archive.readUInt16LE(lfhOffset + 26);
  const lfhExtraLen = archive.readUInt16LE(lfhOffset + 28);

  if ((lfhFlags & FLAG_ANY_ENCRYPTION) !== 0) {
    throw new ZipExtractError('ENCRYPTED_ENTRY', 'Local File Header에 암호화 플래그가 설정되어 있습니다.');
  }
  if (lfhMethod !== entry.compressionMethod) {
    throw new ZipExtractError('HEADER_MISMATCH', 'Local File Header와 Central Directory의 압축 방식이 다릅니다.');
  }

  const lfhNameStart = lfhOffset + LFH_FIXED_BYTES;
  const lfhExtraStart = lfhNameStart + lfhNameLen;
  const dataOffset = lfhExtraStart + lfhExtraLen;
  if (dataOffset > cdOffset) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Local File Header가 Central Directory 영역을 침범합니다.');
  }

  const lfhNameBytes = archive.subarray(lfhNameStart, lfhNameStart + lfhNameLen);
  if (Buffer.compare(lfhNameBytes, entry.nameBytes) !== 0) {
    throw new ZipExtractError('HEADER_MISMATCH', 'Local File Header와 Central Directory의 엔트리 이름이 다릅니다.');
  }
  if (lfhExtraLen > 0) {
    inspectExtraFields(archive.subarray(lfhExtraStart, dataOffset));
  }

  const cdHasDescriptor = (entry.generalPurposeBitFlag & FLAG_DATA_DESCRIPTOR) !== 0;
  const lfhHasDescriptor = (lfhFlags & FLAG_DATA_DESCRIPTOR) !== 0;
  if (cdHasDescriptor !== lfhHasDescriptor) {
    throw new ZipExtractError('HEADER_MISMATCH', 'Local File Header와 Central Directory의 data descriptor 플래그가 다릅니다.');
  }

  if (!cdHasDescriptor) {
    if (
      lfhCrc32 !== entry.crc32 ||
      lfhCompSize !== entry.compressedSize ||
      lfhUncompSize !== entry.uncompressedSize
    ) {
      throw new ZipExtractError('HEADER_MISMATCH', 'Local File Header와 Central Directory의 크기 또는 CRC-32가 다릅니다.');
    }
  } else {
    if (
      (lfhCrc32 !== 0 && lfhCrc32 !== entry.crc32) ||
      (lfhCompSize !== 0 && lfhCompSize !== entry.compressedSize) ||
      (lfhUncompSize !== 0 && lfhUncompSize !== entry.uncompressedSize)
    ) {
      throw new ZipExtractError('HEADER_MISMATCH', 'data descriptor 엔트리의 Local File Header 메타데이터가 모순됩니다.');
    }
  }

  const dataEnd = dataOffset + entry.compressedSize;
  if (dataEnd > cdOffset) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 압축 데이터가 잘려 있거나 Central Directory를 침범합니다.');
  }
  const minRecordEnd = cdHasDescriptor ? dataEnd + 12 : dataEnd;
  if (hasFollowingEntry && minRecordEnd > preferredNextOffset) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 엔트리 바이트 범위가 서로 겹칩니다.');
  }
  const recordEnd = cdHasDescriptor
    ? verifyDataDescriptor(archive, dataEnd, cdOffset, entry, preferredNextOffset)
    : dataEnd;

  return { dataOffset, dataEnd, recordEnd };
}

/**
 * Node 24 내장 `node:zlib`만으로 PKZIP 아카이브에서 지정 단일 엔트리를 안전하게 추출한다.
 * - EOCD → Central Directory → Local File Header 양쪽 교차 검증(data descriptor bit 3 포함).
 * - Zip Bomb(엔트리 수·단일/총 해제 크기·`inflateRawSync.maxOutputLength`·압축비) 차단.
 * - Zip Slip(`..`·절대경로·드라이브 문자·역슬래시·NUL·심볼릭 링크) 및 암호화/Zip64/멀티디스크 거부.
 * - `zlib.crc32` 및 해제 길이 엄격 검증(Fail-Closed).
 */
export function extractZipEntry(
  rawArchive: Uint8Array,
  targetEntryName: string,
  options: ZipExtractOptions = {},
): Buffer {
  const maxArchiveBytes = assertPositiveInt(
    options.maxArchiveBytes ?? DEFAULT_ZIP_EXTRACT_LIMITS.maxArchiveBytes,
    'maxArchiveBytes',
  );
  const maxEntries = assertPositiveInt(
    options.maxEntries ?? DEFAULT_ZIP_EXTRACT_LIMITS.maxEntries,
    'maxEntries',
  );
  const maxEntryBytes = assertPositiveInt(
    options.maxEntryBytes ?? DEFAULT_ZIP_EXTRACT_LIMITS.maxEntryBytes,
    'maxEntryBytes',
  );
  const maxTotalBytes = assertPositiveInt(
    options.maxTotalBytes ?? DEFAULT_ZIP_EXTRACT_LIMITS.maxTotalBytes,
    'maxTotalBytes',
  );
  const maxCompressionRatio = assertPositiveInt(
    options.maxCompressionRatio ?? DEFAULT_ZIP_EXTRACT_LIMITS.maxCompressionRatio,
    'maxCompressionRatio',
  );
  const minRatioCheckBytes =
    options.minRatioCheckBytes === undefined
      ? DEFAULT_ZIP_EXTRACT_LIMITS.minRatioCheckBytes
      : Number.isSafeInteger(options.minRatioCheckBytes) && options.minRatioCheckBytes >= 0
        ? options.minRatioCheckBytes
        : (() => {
            throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 제한 옵션(minRatioCheckBytes)이 올바르지 않습니다.');
          })();

  validateEntryName(targetEntryName, false);

  const archive = Buffer.isBuffer(rawArchive)
    ? rawArchive
    : Buffer.from(rawArchive.buffer, rawArchive.byteOffset, rawArchive.byteLength);

  if (archive.length > maxArchiveBytes) {
    throw new ZipExtractError(
      'ARCHIVE_TOO_LARGE',
      `ZIP 아카이브 크기가 상한(${maxArchiveBytes}B)을 초과했습니다.`,
    );
  }

  const eocdOffset = findEndOfCentralDirectory(archive);
  if (eocdOffset >= 20 && archive.readUInt32LE(eocdOffset - 20) === EOCD64_LOCATOR_SIGNATURE) {
    throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 아카이브는 지원하지 않습니다.');
  }

  const diskNumber = archive.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = archive.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = archive.readUInt16LE(eocdOffset + 8);
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const cdSize = archive.readUInt32LE(eocdOffset + 12);
  const cdOffset = archive.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 센티넬이 포함된 아카이브는 지원하지 않습니다.');
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipExtractError('MULTI_DISK_UNSUPPORTED', '멀티디스크 ZIP 아카이브는 지원하지 않습니다.');
  }
  if (totalEntries === 0) {
    throw new ZipExtractError('EMPTY_ARCHIVE', 'ZIP 아카이브에 엔트리가 없습니다.');
  }
  if (totalEntries > maxEntries) {
    throw new ZipExtractError(
      'TOO_MANY_ENTRIES',
      `ZIP 엔트리 수(${totalEntries})가 상한(${maxEntries})을 초과했습니다.`,
    );
  }
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOffset || cdSize < totalEntries * CD_HEADER_FIXED_BYTES) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 범위가 손상되었습니다.');
  }
  if (cdEnd < eocdOffset) {
    if (hasDisguisedZip64Signature(archive, cdEnd, eocdOffset)) {
      throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 아카이브는 지원하지 않습니다.');
    }
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 끝과 EOCD 사이에 미해석 바이트가 존재합니다.');
  }

  const seenNames = new Set<string>();
  const seenLocalHeaderOffsets = new Set<number>();
  const cdEntries: CentralDirectoryEntry[] = [];
  let targetEntry: CentralDirectoryEntry | null = null;
  let totalDeclaredUncompressed = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + CD_HEADER_FIXED_BYTES > cdEnd) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 헤더가 잘려 있습니다.');
    }
    if (archive.readUInt32LE(cursor) !== CD_HEADER_SIGNATURE) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 시그니처가 일치하지 않습니다.');
    }

    const versionMadeBy = archive.readUInt16LE(cursor + 4);
    const generalPurposeBitFlag = archive.readUInt16LE(cursor + 8);
    const compressionMethod = archive.readUInt16LE(cursor + 10);
    const entryCrc32 = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const fileNameLength = archive.readUInt16LE(cursor + 28);
    const extraFieldLength = archive.readUInt16LE(cursor + 30);
    const fileCommentLength = archive.readUInt16LE(cursor + 32);
    const diskNumberStart = archive.readUInt16LE(cursor + 34);
    const externalFileAttributes = archive.readUInt32LE(cursor + 38);
    const localHeaderOffset = archive.readUInt32LE(cursor + 42);

    const recordEnd =
      cursor + CD_HEADER_FIXED_BYTES + fileNameLength + extraFieldLength + fileCommentLength;
    if (recordEnd > cdEnd) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 엔트리가 범위를 초과합니다.');
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskNumberStart === 0xffff
    ) {
      throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 엔트리는 지원하지 않습니다.');
    }
    if (diskNumberStart !== 0) {
      throw new ZipExtractError('MULTI_DISK_UNSUPPORTED', '멀티디스크 ZIP 엔트리는 지원하지 않습니다.');
    }
    if ((generalPurposeBitFlag & FLAG_ANY_ENCRYPTION) !== 0) {
      throw new ZipExtractError('ENCRYPTED_ENTRY', '암호화된 ZIP 엔트리는 지원하지 않습니다.');
    }
    if (compressionMethod !== METHOD_STORED && compressionMethod !== METHOD_DEFLATE) {
      throw new ZipExtractError(
        'UNSUPPORTED_COMPRESSION',
        `지원하지 않는 ZIP 압축 방식(${compressionMethod})입니다.`,
      );
    }

    const hostOs = versionMadeBy >> 8;
    const isUnixLikeHost = hostOs === HOST_OS_UNIX || hostOs === HOST_OS_DARWIN;
    const unixMode = (externalFileAttributes >>> 16) & 0xffff;
    const unixType = unixMode & UNIX_MODE_TYPE_MASK;
    if (unixType === UNIX_MODE_SYMLINK) {
      throw new ZipExtractError('SYMLINK_FORBIDDEN', '심볼릭 링크 ZIP 엔트리는 허용되지 않습니다.');
    }
    if (
      isUnixLikeHost &&
      unixType !== 0 &&
      unixType !== UNIX_MODE_REGULAR &&
      unixType !== UNIX_MODE_DIR
    ) {
      throw new ZipExtractError('UNSUPPORTED_FILE_TYPE', '특수 파일 형식의 ZIP 엔트리는 허용되지 않습니다.');
    }

    const nameStart = cursor + CD_HEADER_FIXED_BYTES;
    const nameBytes = archive.subarray(nameStart, nameStart + fileNameLength);
    let name: string;
    try {
      name = utf8FatalDecoder.decode(nameBytes);
    } catch {
      throw new ZipExtractError('UNSAFE_ENTRY_NAME', 'ZIP 엔트리 이름의 UTF-8 인코딩이 올바르지 않습니다.');
    }
    validateEntryName(name, true);
    if (isUnixLikeHost && unixType === UNIX_MODE_DIR && !name.endsWith('/')) {
      throw new ZipExtractError('UNSUPPORTED_FILE_TYPE', '디렉터리 모드의 ZIP 엔트리 이름이 슬래시(/)로 끝나지 않습니다.');
    }

    if (seenNames.has(name)) {
      throw new ZipExtractError('DUPLICATE_ENTRY', `중복된 ZIP 엔트리 이름이 감지되었습니다: ${name}`);
    }
    seenNames.add(name);

    if (seenLocalHeaderOffsets.has(localHeaderOffset)) {
      throw new ZipExtractError(
        'INVALID_ARCHIVE',
        '중복(에일리어싱)된 ZIP Local File Header 오프셋이 감지되었습니다.',
      );
    }
    seenLocalHeaderOffsets.add(localHeaderOffset);

    const extraStart = nameStart + fileNameLength;
    if (extraFieldLength > 0) {
      inspectExtraFields(archive.subarray(extraStart, extraStart + extraFieldLength));
    }

    if (compressionMethod === METHOD_STORED && compressedSize !== uncompressedSize) {
      throw new ZipExtractError('HEADER_MISMATCH', 'Stored ZIP 엔트리의 압축·원본 크기가 일치하지 않습니다.');
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new ZipExtractError(
        'SIZE_LIMIT_EXCEEDED',
        `ZIP 엔트리 크기(${uncompressedSize}B)가 단일 상한(${maxEntryBytes}B)을 초과했습니다.`,
      );
    }
    totalDeclaredUncompressed += uncompressedSize;
    if (totalDeclaredUncompressed > maxTotalBytes) {
      throw new ZipExtractError(
        'SIZE_LIMIT_EXCEEDED',
        `ZIP 전체 해제 크기(${totalDeclaredUncompressed}B)가 총 상한(${maxTotalBytes}B)을 초과했습니다.`,
      );
    }
    checkCompressionRatio(compressedSize, uncompressedSize, maxCompressionRatio, minRatioCheckBytes);

    const cdEntry: CentralDirectoryEntry = {
      name,
      nameBytes,
      generalPurposeBitFlag,
      compressionMethod,
      crc32: entryCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory: name.endsWith('/'),
    };
    cdEntries.push(cdEntry);
    if (name === targetEntryName) {
      targetEntry = cdEntry;
    }

    cursor = recordEnd;
  }

  if (cursor !== cdEnd) {
    throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP Central Directory 끝에 미해석 바이트가 남아 있습니다.');
  }

  // 전 엔트리 바이트 레이아웃 연속성 및 Local File Header ↔ Central Directory 교차 검증
  // (SFX 선두 접두 바이트, 엔트리 범위 겹침, LFH 에일리어싱, 엔트리 간/CD 앞 미해석 공백 및 위장 Zip64 차단)
  const sortedEntries = [...cdEntries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  if (sortedEntries[0].localHeaderOffset !== 0) {
    if (hasDisguisedZip64Signature(archive, 0, sortedEntries[0].localHeaderOffset)) {
      throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 레코드는 지원하지 않습니다.');
    }
    throw new ZipExtractError(
      'INVALID_ARCHIVE',
      'ZIP 아카이브 선두에 비허용 접두(SFX/쓰레기) 바이트가 존재합니다.',
    );
  }

  let expectedOffset = 0;
  let targetDataOffset = 0;
  let targetDataEnd = 0;
  for (let idx = 0; idx < sortedEntries.length; idx++) {
    const entry = sortedEntries[idx];
    if (entry.localHeaderOffset < expectedOffset) {
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 엔트리 바이트 범위가 서로 겹칩니다.');
    }
    if (entry.localHeaderOffset > expectedOffset) {
      if (hasDisguisedZip64Signature(archive, expectedOffset, entry.localHeaderOffset)) {
        throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 레코드는 지원하지 않습니다.');
      }
      throw new ZipExtractError('INVALID_ARCHIVE', 'ZIP 엔트리 사이에 미해석 공백 바이트가 존재합니다.');
    }
    const hasFollowingEntry = idx + 1 < sortedEntries.length;
    const nextUpper = hasFollowingEntry ? sortedEntries[idx + 1].localHeaderOffset : cdOffset;
    const verified = verifyLocalEntryRecord(archive, entry, cdOffset, nextUpper, hasFollowingEntry);
    expectedOffset = verified.recordEnd;
    if (entry === targetEntry) {
      targetDataOffset = verified.dataOffset;
      targetDataEnd = verified.dataEnd;
    }
  }

  if (expectedOffset < cdOffset) {
    if (hasDisguisedZip64Signature(archive, expectedOffset, cdOffset)) {
      throw new ZipExtractError('ZIP64_UNSUPPORTED', 'Zip64 레코드는 지원하지 않습니다.');
    }
    throw new ZipExtractError(
      'INVALID_ARCHIVE',
      '마지막 ZIP 엔트리와 Central Directory 사이에 미해석 공백 바이트가 존재합니다.',
    );
  }

  if (!targetEntry || targetEntry.isDirectory) {
    throw new ZipExtractError('ENTRY_NOT_FOUND', `ZIP 아카이브에서 대상 엔트리(${targetEntryName})를 찾지 못했습니다.`);
  }

  const compressed = archive.subarray(targetDataOffset, targetDataEnd);
  let output: Buffer;
  if (targetEntry.compressionMethod === METHOD_STORED) {
    output = Buffer.from(compressed);
  } else {
    // Node `inflateRawSync`의 `maxOutputLength`는 1 이상 정수만 허용하므로 0바이트 엔트리에는 1을 상한으로 둔다.
    const outputCap = Math.max(1, Math.min(maxEntryBytes, targetEntry.uncompressedSize));
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      inflated = inflateRawSync(compressed, {
        maxOutputLength: outputCap,
        info: true,
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') {
        throw new ZipExtractError(
          'SIZE_LIMIT_EXCEEDED',
          `ZIP 해제 출력이 허용 상한(${outputCap}B)을 초과해 즉시 차단했습니다.`,
        );
      }
      throw new ZipExtractError('DECOMPRESS_FAILED', 'ZIP deflate 스트림 해제에 실패했습니다.');
    }
    if (
      !Buffer.isBuffer(inflated.buffer) ||
      typeof inflated.engine?.bytesWritten !== 'number' ||
      inflated.engine.bytesWritten !== compressed.length
    ) {
      throw new ZipExtractError(
        'DECOMPRESS_FAILED',
        'ZIP deflate 스트림 종료 이후 후행 미소비 바이트가 감지되었습니다.',
      );
    }
    output = inflated.buffer;
  }

  if (output.length !== targetEntry.uncompressedSize || output.length > maxEntryBytes) {
    throw new ZipExtractError('HEADER_MISMATCH', 'ZIP 실제 해제 크기가 헤더 선언 크기와 일치하지 않습니다.');
  }
  checkCompressionRatio(compressed.length, output.length, maxCompressionRatio, minRatioCheckBytes);

  const actualCrc = crc32(output) >>> 0;
  if (actualCrc !== (targetEntry.crc32 >>> 0)) {
    throw new ZipExtractError('CRC_MISMATCH', 'ZIP 엔트리 CRC-32 무결성 검증에 실패했습니다.');
  }

  return output;
}
