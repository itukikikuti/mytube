// 結果のファイルに、処理の記録を短い1行のメタデータ (comment) として書き込む
// 書き込むのは結果のファイルだけ。書き込んだあと、映像と音声のデータ (パケットの中身) が変わっていないことをハッシュで確かめる
import fs from "node:fs"
import type { JobResult } from "./db.js"
import { runChecked, type RunOptions } from "./process.js"
import type { Prepared } from "./repair.js"

export const ENCODE_VERSION = process.env.ENCODE_VERSION || "dev"

const CODEC_NAMES: Record<string, string> = { h264: "H.264", hevc: "HEVC", av1: "AV1", vp9: "VP9", mpeg4: "MPEG-4", vp8: "VP8" }

function gb(bytes: number) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)}GB` : `${Math.round(bytes / 1e6)}MB`
}

// 例: MyTube 2026-12-11 / 処理: 時刻の作り直し + AV1 / CRF 32 / VMAF 94.9 (下位1% 91.4) / 元: H.264 1920x1080 10.8GB / c8975b2
export function metadataLine(result: Pick<JobResult, "decision" | "repairs" | "crf" | "verify">, prep: Prepared, date = new Date()): string {
  const day = date.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" })
  const names: Record<string, string> = { ctts: "時刻の作り直し", remux: "MP4 への詰め直し", audio: "音声を Opus に" }
  const steps = result.repairs.map((r) => names[r] ?? r)
  if (result.decision === "encoded") steps.push("AV1")
  const parts = [`MyTube ${day}`, `処理: ${steps.join(" + ") || "なし"}`]
  if (result.decision === "encoded") {
    if (result.crf !== undefined) parts.push(`CRF ${result.crf}`)
    const v = result.verify?.vmaf
    if (v) parts.push(`VMAF ${v.mean.toFixed(1)} (下位1% ${v.p1.toFixed(1)})`)
  } else if (result.verify?.frames?.ok) {
    parts.push("フレーム 元と一致")
  }
  const s = prep.source
  parts.push(`元: ${CODEC_NAMES[s.codec] ?? s.codec} ${s.width}x${s.height} ${gb(prep.sourceSize)}`)
  parts.push(ENCODE_VERSION)
  return parts.join(" / ")
}

async function streamHash(file: string, opts: RunOptions): Promise<string> {
  const { stdout } = await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0", "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-"], opts)
  return stdout.trim()
}

// input に line を書き込んだものを output に作る (input はそのまま)。映像・音声のパケットが同じでなければ例外
export async function writeMetadata(input: string, output: string, line: string, opts: RunOptions = {}): Promise<void> {
  fs.rmSync(output, { force: true })
  await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", "-i", input, "-map", "0", "-c", "copy", "-map_metadata", "0", "-metadata", `comment=${line}`, "-movflags", "+faststart", output], opts)
  const [a, b] = await Promise.all([streamHash(input, opts), streamHash(output, opts)])
  if (!a || a !== b) {
    fs.rmSync(output, { force: true })
    throw new Error("メタデータを書き込むと映像・音声のデータが変わってしまう")
  }
}
