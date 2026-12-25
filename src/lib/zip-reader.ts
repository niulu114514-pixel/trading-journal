// 最小 ZIP 读取器：从分成多块存放在 R2 里的压缩包中按需读取文件，用于「从本地导出包导入」。
// - 文件位置以中央目录为准，所以用其他解压工具重新打包过的 ZIP（带数据描述符、本地头附加字段不同）同样能读。
// - 只支持 ZIP32、未加密、store / deflate；其余格式明确报错，而不是读出错误的数据。
// - 每个文件读出后校验 CRC-32 与大小，上传不完整或文件损坏都会在这一步被发现。

import { concatBytes, crc32 } from './zip'

export type ZipPart = { key: string; size: number }
export type ZipEntry = {
  name: string
  method: number
  flags: number
  packed: number
  size: number
  crc: number
  offset: number
}
export type ZipDirectory = { offset: number; size: number; entries: number; base: number }

const END_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const MAX_COMMENT_BYTES = 65535
const ENCRYPTED_FLAG = 0x0001
// 本地文件头的附加字段通常只有几十字节；超出这个长度的条目会多读一次，不影响正确性。
const LOCAL_EXTRA_GUESS = 128
const SINGLE_READ_DATA_BYTES = 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** 压缩包本身的问题（格式不支持、数据损坏、上传不完整）。这类错误重试也不会好，调用方直接让导入失败。 */
export class ZipFormatError extends Error {}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export class ZipReader {
  readonly size: number
  // 每一块在压缩包中的起始字节。
  private readonly starts: number[] = []

  constructor(
    private readonly bucket: R2Bucket,
    readonly parts: ZipPart[]
  ) {
    let offset = 0
    for (const part of parts) {
      this.starts.push(offset)
      offset += part.size
    }
    this.size = offset
  }

  /** 读取压缩包中 [start, start+length) 的字节；范围跨块时逐块读取后拼接。 */
  async read(start: number, length: number): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(length) ||
      start < 0 ||
      length < 0 ||
      start + length > this.size
    ) {
      throw new ZipFormatError('压缩包数据不完整，文件可能没有上传完')
    }
    if (!length) return new Uint8Array(0)
    const chunks: Uint8Array[] = []
    let cursor = start
    let remaining = length
    while (remaining > 0) {
      let index = 0
      while (index < this.parts.length - 1 && this.starts[index + 1] <= cursor) index++
      const take = Math.min(remaining, this.parts[index].size - (cursor - this.starts[index]))
      if (take <= 0) throw new ZipFormatError('压缩包数据不完整，文件可能没有上传完')
      const object = await this.bucket.get(this.parts[index].key, {
        range: { offset: cursor - this.starts[index], length: take }
      })
      if (!object) throw new ZipFormatError(`上传数据缺失（第 ${index + 1} 块），请重新导入`)
      chunks.push(new Uint8Array(await object.arrayBuffer()))
      cursor += take
      remaining -= take
    }
    return chunks.length === 1 ? chunks[0] : concatBytes(chunks)
  }

  /**
   * 定位中央目录：从文件末尾向前找结束记录，再由它得到目录的位置、大小和文件总数。
   * offset 已经换算成压缩包内的绝对位置（兼容前面带附加数据的压缩包）。
   */
  async directory(): Promise<ZipDirectory> {
    if (this.size < 22) throw new ZipFormatError('不是有效的 ZIP 压缩包')
    const tailLength = Math.min(this.size, 22 + MAX_COMMENT_BYTES)
    const tail = await this.read(this.size - tailLength, tailLength)
    const view = viewOf(tail)
    let end = -1
    for (let position = tail.length - 22; position >= 0; position--) {
      if (view.getUint32(position, true) !== END_SIGNATURE) continue
      // 注释长度必须正好延伸到文件末尾，避免把文件内容里碰巧相同的字节当成结束记录。
      if (view.getUint16(position + 20, true) === tail.length - position - 22) {
        end = position
        break
      }
    }
    if (end < 0) throw new ZipFormatError('不是有效的 ZIP 压缩包（缺少结束目录记录）')
    if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0)
      throw new ZipFormatError('不支持分卷压缩包')
    const entriesOnDisk = view.getUint16(end + 8, true)
    const entries = view.getUint16(end + 10, true)
    const size = view.getUint32(end + 12, true)
    const recordedOffset = view.getUint32(end + 16, true)
    if (entriesOnDisk !== entries) throw new ZipFormatError('压缩包目录损坏：文件总数不一致')
    if (!entries) throw new ZipFormatError('压缩包内没有文件')
    const endPosition = this.size - tailLength + end
    if (recordedOffset === 0xffffffff || size === 0xffffffff || entries === 0xffff) {
      // ZIP64 的结束定位记录紧挨在普通结束记录之前。
      if (endPosition >= 20) {
        const locator = await this.read(endPosition - 20, 20)
        if (viewOf(locator).getUint32(0, true) === ZIP64_LOCATOR_SIGNATURE)
          throw new ZipFormatError('不支持 ZIP64 压缩包（超过 4 GB 或 65535 个文件）')
      }
      if (recordedOffset === 0xffffffff || size === 0xffffffff)
        throw new ZipFormatError('不支持 ZIP64 压缩包（超过 4 GB 或 65535 个文件）')
    }
    const base = endPosition - size - recordedOffset
    if (base < 0 || base + recordedOffset + size > endPosition) throw new ZipFormatError('压缩包目录损坏')
    return { offset: base + recordedOffset, size, entries, base }
  }

  /** 读取一个文件并解压；大小或 CRC-32 与目录记录不符时抛出错误。 */
  async open(entry: ZipEntry): Promise<Uint8Array> {
    if (entry.flags & ENCRYPTED_FLAG) throw new ZipFormatError(`文件已加密，无法读取：${entry.name}`)
    if (!Number.isSafeInteger(entry.offset) || entry.offset < 0 || entry.offset >= this.size || entry.packed < 0) {
      throw new ZipFormatError(`压缩包损坏（文件位置无效）：${entry.name}`)
    }
    const nameLength = encoder.encode(entry.name).length
    const available = this.size - entry.offset
    // 小文件一次把文件头和数据一起读出来；大文件先读文件头，再单独读数据。
    const probe = await this.read(
      entry.offset,
      Math.min(30 + nameLength + LOCAL_EXTRA_GUESS + Math.min(entry.packed, SINGLE_READ_DATA_BYTES), available)
    )
    if (probe.length < 30) throw new ZipFormatError(`压缩包损坏（文件头不完整）：${entry.name}`)
    const view = viewOf(probe)
    if (view.getUint32(0, true) !== LOCAL_SIGNATURE)
      throw new ZipFormatError(`压缩包损坏（本地文件头无效）：${entry.name}`)
    const dataStart = 30 + view.getUint16(26, true) + view.getUint16(28, true)
    if (dataStart + entry.packed > available) throw new ZipFormatError(`压缩包损坏（文件数据不完整）：${entry.name}`)
    const have = Math.max(0, Math.min(probe.length - dataStart, entry.packed))
    let data = probe.subarray(dataStart, dataStart + have)
    if (have < entry.packed)
      data = concatBytes([data, await this.read(entry.offset + dataStart + have, entry.packed - have)])
    return inflateEntry(entry, data)
  }
}

/**
 * 解析中央目录中的一个条目。bytes 是从 position 开始的目录数据；
 * 这个条目还没有完整落在 bytes 里时返回 null，由调用方读入更多数据后重试。
 */
export function parseCentralEntry(
  bytes: Uint8Array,
  position: number,
  base: number
): { entry: ZipEntry; length: number } | null {
  if (position + 46 > bytes.length) return null
  const view = viewOf(bytes)
  if (view.getUint32(position, true) !== CENTRAL_SIGNATURE) throw new ZipFormatError('压缩包目录损坏：条目签名无效')
  const nameLength = view.getUint16(position + 28, true)
  const extraLength = view.getUint16(position + 30, true)
  const commentLength = view.getUint16(position + 32, true)
  const length = 46 + nameLength + extraLength + commentLength
  if (position + length > bytes.length) return null
  const packed = view.getUint32(position + 20, true)
  const size = view.getUint32(position + 24, true)
  const localOffset = view.getUint32(position + 42, true)
  if (packed === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff)
    throw new ZipFormatError('不支持 ZIP64 压缩包（超过 4 GB 或 65535 个文件）')
  return {
    entry: {
      name: decoder.decode(bytes.subarray(position + 46, position + 46 + nameLength)),
      method: view.getUint16(position + 10, true),
      flags: view.getUint16(position + 8, true),
      packed,
      size,
      crc: view.getUint32(position + 16, true),
      offset: base + localOffset
    },
    length
  }
}

async function inflateEntry(entry: ZipEntry, data: Uint8Array): Promise<Uint8Array> {
  let output = data
  if (entry.method === 0) {
    if (data.length !== entry.size) throw new ZipFormatError(`文件大小与目录记录不符：${entry.name}`)
  } else if (entry.method === 8) {
    output = await inflateBounded(data, entry.size, entry.name)
  } else {
    throw new ZipFormatError(`不支持的压缩方法（${entry.method}），请用系统默认方式重新压缩：${entry.name}`)
  }
  if (crc32(output) !== entry.crc) throw new ZipFormatError(`CRC 校验失败，文件已损坏：${entry.name}`)
  return output
}

/** 解压一个 deflate 条目，产出不得超过目录记录的大小：防止压缩包谎报大小撑爆内存。 */
async function inflateBounded(data: Uint8Array, expected: number, name: string): Promise<Uint8Array> {
  if (!expected) return new Uint8Array(0)
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > expected) {
        await reader.cancel()
        throw new ZipFormatError(`解压后大小与目录记录不符：${name}`)
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('解压后大小')) throw error
    throw new ZipFormatError(`文件解压失败：${name}`)
  } finally {
    reader.releaseLock()
  }
  if (total !== expected) throw new ZipFormatError(`解压后大小与目录记录不符：${name}`)
  return chunks.length === 1 ? chunks[0] : concatBytes(chunks)
}
