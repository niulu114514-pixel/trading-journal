// 最小 ZIP 写入器（不依赖第三方库）：用于把备份打包成可在电脑/手机直接解压的 .zip。
// - 文本条目用 deflate（压缩方法 8），图片等已压缩内容用 store（方法 0）。
// - 不生成 ZIP64，所以包大小、单文件大小上限 4 GB，条目上限 65535；超出时由调用方报错。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index++) crc = CRC_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export const ZIP_MAX_BYTES = 0xffffffff;
export const ZIP_MAX_ENTRIES = 0xffff;
const UTF8_FLAG = 0x0800;
const encoder = new TextEncoder();

export type ZipSource = { name: string; body: Uint8Array; deflate?: boolean; modified?: Date };
export type ZipRecord = { name: string; crc: number; size: number; compressed: number; method: number; offset: number; modified: number };

/** 把任意路径规范成安全的 ZIP 条目名：统一斜杠、去掉绝对前缀与 `..` 段。 */
export function safeZipPath(name: string): string {
  const parts = name.replace(/\\/g, '/').split('/').map(part => part.trim()).filter(part => part && part !== '.' && part !== '..');
  return parts.length ? parts.join('/') : 'unnamed';
}

export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate()
  };
}

async function deflateBytes(body: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([body]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * 生成一个条目的「本地文件头 + 数据」，并返回写中央目录所需的记录。
 * offset 是该条目在 ZIP 包中的起始字节位置，由调用方维护。
 */
export async function zipEntry(source: ZipSource, offset: number): Promise<{ chunk: Uint8Array; record: ZipRecord }> {
  if (offset > ZIP_MAX_BYTES || source.body.length > ZIP_MAX_BYTES) throw new Error('导出包超过 4 GB，当前格式不支持');
  const name = safeZipPath(source.name);
  const nameBytes = encoder.encode(name);
  const method = source.deflate ? 8 : 0;
  const packed = source.deflate ? await deflateBytes(source.body) : source.body;
  // 小文本压缩后可能反而更大：这种情况退回不压缩，解压工具两种方法都支持。
  const useDeflate = method === 8 && packed.length < source.body.length;
  const data = useDeflate ? packed : source.body;
  const checksum = crc32(source.body);
  const { time, date } = dosDateTime(source.modified ?? new Date());

  const header = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true); // 本地文件头签名
  view.setUint16(4, 20, true); // 解压所需版本 2.0
  view.setUint16(6, UTF8_FLAG, true); // 文件名为 UTF-8
  view.setUint16(8, useDeflate ? 8 : 0, true);
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  view.setUint32(14, checksum, true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, source.body.length, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  header.set(nameBytes, 30);

  return {
    chunk: concatBytes([header, data]),
    record: { name, crc: checksum, size: source.body.length, compressed: data.length, method: useDeflate ? 8 : 0, offset, modified: (source.modified ?? new Date()).getTime() }
  };
}

/**
 * 生成中央目录 + 结束记录，必须放在全部条目数据之后。
 * centralOffset 是中央目录在包内的起始字节（即全部条目数据写完后的偏移）。
 */
export function zipCentralDirectory(records: ZipRecord[], centralOffset: number): Uint8Array {
  if (records.length > ZIP_MAX_ENTRIES) throw new Error(`导出包文件数超过 ${ZIP_MAX_ENTRIES} 个，当前格式不支持`);
  if (centralOffset > ZIP_MAX_BYTES) throw new Error('导出包超过 4 GB，当前格式不支持');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (const record of records) {
    const nameBytes = encoder.encode(record.name);
    const entry = new Uint8Array(46 + nameBytes.length);
    const view = new DataView(entry.buffer);
    const time = dosDateTime(new Date(record.modified));
    view.setUint32(0, 0x02014b50, true); // 中央目录文件头签名
    view.setUint16(4, 20, true); // 制作平台 MS-DOS，版本 2.0
    view.setUint16(6, 20, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, record.method, true);
    // 修改时间与本地文件头保持一致：列表工具（如 unzip -l）读的是中央目录里的时间。
    view.setUint16(12, time.time, true);
    view.setUint16(14, time.date, true);
    view.setUint32(16, record.crc, true);
    view.setUint32(20, record.compressed, true);
    view.setUint32(24, record.size, true);
    view.setUint16(28, nameBytes.length, true);
    // 30 扩展字段长度、32 注释长度、34 起始磁盘、36 内部属性、38 外部属性 均为 0
    view.setUint32(42, record.offset, true);
    entry.set(nameBytes, 46);
    chunks.push(entry);
    size += entry.length;
  }
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true); // 结束中央目录签名
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, records.length, true);
  view.setUint16(10, records.length, true);
  view.setUint32(12, size, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  chunks.push(end);
  return concatBytes(chunks);
}
