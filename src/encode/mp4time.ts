// MP4 (MP4Box が作った映像1本だけのもの) の各サンプルの時刻だけを書き換える。サンプルの中身 (mdat) には一切触らない
// NHML 経由で MP4Box に取り込み直すと、途中で切り替わる SPS/PPS が取り除かれて絵が崩れるため (2026-12-09)、
// 時刻の表 (stts = 復号時刻の間隔、ctts = 表示時刻 - 復号時刻) を直接作り直す。moov が mdat より前にあれば、チャンクの位置 (stco/co64) をずらす
import fs from "node:fs"

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts"])

type Box = { type: string; header: Buffer; body: Buffer; children?: Box[] }

function parseBoxes(buf: Buffer): Box[] {
  const boxes: Box[] = []
  let pos = 0
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos)
    const type = buf.toString("latin1", pos + 4, pos + 8)
    let headerSize = 8
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(pos + 8))
      headerSize = 16
    } else if (size === 0) {
      size = buf.length - pos
    }
    if (size < headerSize || pos + size > buf.length) throw new Error(`MP4 の箱が壊れている (${type})`)
    const box: Box = { type, header: buf.subarray(pos, pos + headerSize), body: buf.subarray(pos + headerSize, pos + size) }
    if (CONTAINERS.has(type)) box.children = parseBoxes(box.body)
    boxes.push(box)
    pos += size
  }
  return boxes
}

function serialize(box: Box): Buffer {
  const body = box.children ? Buffer.concat(box.children.map(serialize)) : box.body
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + body.length, 0)
  header.write(box.type, 4, "latin1")
  return Buffer.concat([header, body])
}

function fullBox(type: string, payload: Buffer): Box {
  return { type, header: Buffer.alloc(8), body: Buffer.concat([Buffer.alloc(4), payload]) }
}

function runLength(values: number[]): [number, number][] {
  const runs: [number, number][] = []
  for (const v of values) {
    const last = runs[runs.length - 1]
    if (last && last[1] === v) last[0]++
    else runs.push([1, v])
  }
  return runs
}

function tableBox(type: string, runs: [number, number][]): Box {
  const payload = Buffer.alloc(4 + runs.length * 8)
  payload.writeUInt32BE(runs.length, 0)
  runs.forEach(([count, value], i) => {
    payload.writeUInt32BE(count, 4 + i * 8)
    payload.writeUInt32BE(value, 8 + i * 8)
  })
  return fullBox(type, payload)
}

function find(boxes: Box[] | undefined, type: string): Box | undefined {
  return boxes?.find((b) => b.type === type)
}

// dts / cts: 各サンプルの復号時刻・表示時刻 (timescale 単位の整数)。サンプルの数は元と同じでなければならない
export function rewriteTiming(input: string, output: string, dts: number[], cts: number[], timescale: number): void {
  const fd = fs.openSync(input, "r")
  const fileSize = fs.fstatSync(fd).size
  // 一番上の箱の並びを読む
  const tops: { type: string; pos: number; size: number }[] = []
  const hdr = Buffer.alloc(16)
  for (let pos = 0; pos < fileSize;) {
    fs.readSync(fd, hdr, 0, 16, pos)
    let size = hdr.readUInt32BE(0)
    const type = hdr.toString("latin1", 4, 8)
    if (size === 1) size = Number(hdr.readBigUInt64BE(8))
    else if (size === 0) size = fileSize - pos
    if (size < 8) throw new Error("MP4 の箱が壊れている")
    tops.push({ type, pos, size })
    pos += size
  }
  const moovTop = tops.find((t) => t.type === "moov")
  const mdatTop = tops.find((t) => t.type === "mdat")
  if (!moovTop || !mdatTop) throw new Error("MP4 に moov / mdat が無い")
  const moovBuf = Buffer.alloc(moovTop.size)
  fs.readSync(fd, moovBuf, 0, moovTop.size, moovTop.pos)
  const moov = parseBoxes(moovBuf)[0]
  const traks = moov.children!.filter((b) => b.type === "trak")
  if (traks.length !== 1) throw new Error(`映像1本だけの MP4 ではない (trak ${traks.length} 個)`)
  const trak = traks[0]
  const mdia = find(trak.children, "mdia")!
  const mdhd = find(mdia.children, "mdhd")!
  const stbl = find(find(mdia.children, "minf")?.children, "stbl")
  if (!stbl) throw new Error("MP4 に stbl が無い")
  const stsz = find(stbl.children, "stsz")!
  const sampleCount = stsz.body.readUInt32BE(8)
  if (sampleCount !== dts.length || cts.length !== dts.length) throw new Error(`サンプルの数が違う (MP4 ${sampleCount} / 時刻 ${dts.length})`)
  // stts は間隔だけを持つので、復号時刻は 0 始まりで渡す
  if (dts[0] !== 0) throw new Error("復号時刻は 0 から始めて渡す")
  for (let i = 1; i < dts.length; i++) if (!(dts[i] > dts[i - 1])) throw new Error("復号時刻が増えていない")
  const offsets = cts.map((c, i) => {
    if (c < dts[i]) throw new Error("表示時刻が復号時刻より前")
    return c - dts[i]
  })
  const deltas = dts.map((d, i) => (i + 1 < dts.length ? dts[i + 1] - d : dts.length > 1 ? d - dts[i - 1] : 1))
  // stts / ctts を作り直す
  stbl.children = stbl.children!.filter((b) => b.type !== "stts" && b.type !== "ctts")
  const stsdIndex = stbl.children.findIndex((b) => b.type === "stsd")
  stbl.children.splice(stsdIndex + 1, 0, tableBox("stts", runLength(deltas)), tableBox("ctts", runLength(offsets)))
  // mdhd の timescale と長さ
  const duration = dts[dts.length - 1] + deltas[deltas.length - 1]
  const v1 = mdhd.body[0] === 1
  const mdhdBody = Buffer.from(mdhd.body)
  if (v1) {
    mdhdBody.writeUInt32BE(timescale, 20)
    mdhdBody.writeBigUInt64BE(BigInt(duration), 24)
  } else {
    mdhdBody.writeUInt32BE(timescale, 12)
    mdhdBody.writeUInt32BE(duration, 16)
  }
  mdhd.body = mdhdBody
  // 編集リストは外す (表示の始まりは、あとで音声と合わせるときに ffmpeg が一番早い表示時刻にそろえる)
  const edts = find(trak.children, "edts")
  if (edts) trak.children = trak.children!.filter((b) => b !== edts)
  // チャンクの位置: moov が mdat より前なら、moov の大きさが変わった分だけずらす
  let newMoov = serialize(moov)
  const delta = newMoov.length - moovTop.size
  if (moovTop.pos < mdatTop.pos && delta !== 0) {
    const stco = find(stbl.children, "stco")
    const co64 = find(stbl.children, "co64")
    if (stco) {
      const body = Buffer.from(stco.body)
      const n = body.readUInt32BE(4)
      for (let i = 0; i < n; i++) {
        const v = body.readUInt32BE(8 + i * 4) + delta
        if (v > 0xffffffff || v < 0) throw new Error("チャンクの位置が 32 ビットに収まらない")
        body.writeUInt32BE(v, 8 + i * 4)
      }
      stco.body = body
    } else if (co64) {
      const body = Buffer.from(co64.body)
      const n = body.readUInt32BE(4)
      for (let i = 0; i < n; i++) body.writeBigUInt64BE(body.readBigUInt64BE(8 + i * 8) + BigInt(delta), 8 + i * 8)
      co64.body = body
    } else {
      throw new Error("MP4 にチャンクの位置の表が無い")
    }
    newMoov = serialize(moov)
    if (newMoov.length - moovTop.size !== delta) throw new Error("moov の大きさが合わない")
  }
  // 書き出す: moov の前 → 新しい moov → moov の後ろ (mdat などはそのまま写す)
  const out = fs.openSync(output, "w")
  const copyRange = (start: number, end: number) => {
    const chunk = Buffer.alloc(4 * 1024 * 1024)
    for (let p = start; p < end;) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - p), p)
      if (!n) throw new Error("MP4 を読めない")
      fs.writeSync(out, chunk, 0, n)
      p += n
    }
  }
  copyRange(0, moovTop.pos)
  fs.writeSync(out, newMoov)
  copyRange(moovTop.pos + moovTop.size, fileSize)
  fs.closeSync(out)
  fs.closeSync(fd)
}
