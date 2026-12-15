// 結果の必ず通す検査の記録と、合格 / 要確認 / 不合格 の判定
// - frames: 直したもの (詰め直し・時刻の作り直し) のフレームの中身を元と全部比べた結果
// - vmaf: AV1 にしたものの全体の VMAF
// - play: Chrome (PC のヘッドレス) で、始め・途中・終わりから実際に再生した結果
import type { FrameCheck } from "./repair.js"
import type { VmafCheck } from "./pipeline.js"
import type { AvCheck } from "./check.js"
import type { FrameDiffCheck } from "./framediff.js"

export type PlayCheck = { ok: boolean; at: number; positions: { s: number; ok: boolean; note?: string }[]; error?: string }

export type Verify = { frames?: FrameCheck; vmaf?: VmafCheck; frameDiff?: FrameDiffCheck; play?: PlayCheck; av?: AvCheck }

export type VerifyStatus = "pass" | "review" | "fail" | "unchecked"

export const VERIFY_LABELS: Record<VerifyStatus, string> = { pass: "合格", review: "要確認", fail: "不合格", unchecked: "未確認" }

// decision: encoded (AV1) / repaired (直しただけ) / original (出力なし)
export function verifyStatus(decision: string, verify: Verify | undefined): { status: VerifyStatus; notes: string[] } {
  if (decision === "original") return { status: "pass", notes: ["出力なし (元のまま)"] }
  const notes: string[] = []
  if (!verify) return { status: "unchecked", notes: ["検査の記録なし (検査を強くする前の結果)"] }
  let fail = false
  let review = false
  // フレームの比較は、直しただけの結果を置いたときだけ見る
  // (AV1 の結果に残っている frames は、途中のファイル (直したもの) の比較の記録で、使わなかったものもある。AV1 の結果は全コマの検査で見る)
  if (decision === "repaired") {
    if (!verify.frames) { review = true; notes.push("フレームの比較なし") }
    else if (!verify.frames.ok) { fail = true; notes.push("フレームが元と違う") }
  }
  if (decision === "encoded") {
    // 全コマの壊れの検査 (2026-12-14 から。それより前の結果は全体の VMAF)
    const c = verify.frameDiff ?? verify.vmaf
    if (!c) { review = true; notes.push("全コマの検査なし") }
    else if (c.status === "fail") { fail = true; notes.push("全コマの検査で不合格") }
    else if (c.status === "review") { review = true; notes.push("全コマの検査で要確認") }
  }
  if (verify.av && !verify.av.ok) { fail = true; notes.push("映像と音声の尺が合わない") }
  if (!verify.play) { review = true; notes.push("再生の確認待ち") }
  else if (!verify.play.ok) { fail = true; notes.push("再生できない") }
  return { status: fail ? "fail" : review ? "review" : "pass", notes }
}
