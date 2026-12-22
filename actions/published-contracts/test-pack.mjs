// Builds module packs for the tests.
import { execFileSync } from 'node:child_process'
import * as zlib from 'node:zlib'

const zstdCompressSync = zlib.zstdCompressSync ?? (buf => execFileSync('zstd', ['-c', '-q'], { input: buf, maxBuffer: 1 << 28 }))

export const entry = (kind, { meta = {}, data = {} } = {}) => ({ kind, meta, data })
export const message = value => {
  const head = (small, limit, wide, size) => size < limit ? Buffer.from([small + size]) : (() => { const out = Buffer.alloc(5); out[0] = wide; out.writeUInt32BE(size, 1); return out })()
  if (value === null || value === undefined) return Buffer.from([0xc0])
  if (typeof value === 'boolean') return Buffer.from([value ? 0xc3 : 0xc2])
  if (typeof value === 'number') { if (Number.isInteger(value) && value >= 0) { const out = Buffer.alloc(9); out[0] = 0xcf; out.writeBigUInt64BE(BigInt(value), 1); return out } const out = Buffer.alloc(9); out[0] = 0xcb; out.writeDoubleBE(value, 1); return out }
  if (typeof value === 'string') { const text = Buffer.from(value); return Buffer.concat([head(0xa0, 32, 0xdb, text.length), text]) }
  if (Array.isArray(value)) return Buffer.concat([head(0x90, 16, 0xdd, value.length), ...value.map(message)])
  const pairs = Object.entries(value); return Buffer.concat([head(0x80, 16, 0xdf, pairs.length), ...pairs.flatMap(([key, item]) => [message(key), message(item)])])
}
const split = id => ({ ns: id.slice(0, id.indexOf(':')), name: id.slice(id.indexOf(':') + 1) })
export function pack(entries, trees = {}, filler = 0) {
  const parts = [Buffer.concat([Buffer.from('WIPPYPACK'), Buffer.alloc(7 + filler)])]; let at = parts[0].length
  const frame = value => { const raw = message(value); const bytes = zstdCompressSync(raw); parts.push(bytes); const out = { Offset: at, Size: bytes.length, UncompressedSize: raw.length }; at += bytes.length; return out }
  const rows = Object.entries({ 'sample:definition': entry('ns.definition'), ...entries }).map(([id, item]) => ({ ID: split(id), Kind: item.kind, Meta: item.meta, Data: item.data }))
  const index = { Entries: frame(rows), Resources: Object.entries(trees).map(([id, files]) => ({ ID: split(id), Type: 'tree', Frame: frame({ Files: Object.fromEntries(files.map(name => [name, {}])) }) })) }
  const last = frame(index); const tail = Buffer.alloc(16); tail.writeBigUInt64LE(BigInt(last.Offset)); tail.writeBigUInt64LE(BigInt(last.Size), 8); return Buffer.concat([...parts, tail])
}
