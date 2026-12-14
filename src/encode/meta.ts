// 結果のファイルに、処理の記録を短い1行のメタデータ (comment) として書き込む
// 書き込むのは結果のファイルだけ。書き込んだあと、映像と音声のデータ (パケットの中身) が変わっていないことをハッシュで確かめる
import fs from "node:fs"
import type { JobResult } from "./db.js"
import { runChecked, type RunOptions } from "./process.js"
import { audioDecisionForEncode, type Prepared } from "./repair.js"
import type { EncodeSettings } from "./settings.js"

export const ENCODE_VERSION = process.env.ENCODE_VERSION || "dev"

const CODEC_NAMES: Record<string, string> = { h264: "H.264", hevc: "HEVC", av1: "AV1", vp9: "VP9", mpeg4: "MPEG-4", vp8: "VP8" }

function gb(bytes: number) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)}GB` : `${Math.round(bytes / 1e6)}MB`
}

// 例: MyTube 2026-12-11 / ctts fix + AV1 / CRF 32 / VMAF 94.9 (1% low 91.4) / source H.264 1920x1080 10.8GB / commit c8975b2
// 見出しは短い英語の技術用語。エンコードしていないものは CRF・VMAF を書かない
export function metadataLine(result: Pick<JobResult, "decision" | "repairs" | "crf" | "verify" | "trials">, prep: Prepared, settings?: EncodeSettings, date = new Date()): string {
  const day = date.toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" })
  const names: Record<string, string> = { ctts: "ctts fix", remux: "remux", audio: "audio Opus" }
  const steps = result.repairs.map((r) => names[r] ?? r)
  const encoded = result.decision === "encoded"
  if (encoded) {
    steps.push("AV1")
    const info = prep.info
    const maxShort = settings?.maxShortSide ?? 1080
    if (info.video && Math.min(info.video.width, info.video.height) > maxShort) steps.push(`downscale ${maxShort}p`)
    // エンコードのときに音声を Opus にした (上限より大きい・壊れている・aac/opus/mp3 以外)
    const decide = audioDecisionForEncode(settings?.audioMaxKbps ?? 96)
    if (!steps.includes("audio Opus") && info.audios.some((t) => !decide(t).copy && t.codec !== "opus")) steps.push("audio Opus")
  }
  const parts = [`MyTube ${day}`, steps.join(" + ") || "copy"]
  if (encoded) {
    if (result.crf !== undefined) parts.push(`CRF ${result.crf}`)
    // VMAF は CRF を決めたときのサンプルの値 (全体の VMAF は測らない)。前に全体を測った結果はその値
    const v = result.verify?.vmaf
    const sample = result.trials?.find((t) => t.crf === result.crf)
    if (v) parts.push(`VMAF ${v.mean.toFixed(1)} (1% low ${v.p1.toFixed(1)})`)
    else if (sample) parts.push(`VMAF ${sample.vmaf.toFixed(1)} (sample)`)
  }
  const s = prep.source
  parts.push(`source ${CODEC_NAMES[s.codec] ?? s.codec} ${s.width}x${s.height} ${gb(prep.sourceSize)}`)
  parts.push(`commit ${ENCODE_VERSION}`)
  return parts.join(" / ")
}

// 各ストリームのパケットの中身のハッシュ (と、コーデックの設定 extradata)。時間の単位 (#tb) は入れ物を作り直すと変わることがあるので比べない
async function streamHash(file: string, opts: RunOptions): Promise<string> {
  const { stdout } = await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0", "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-"], opts)
  return stdout.split("\n").map((l) => l.trim()).filter((l) => l && (!l.startsWith("#") || l.startsWith("#extradata"))).join("\n")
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
