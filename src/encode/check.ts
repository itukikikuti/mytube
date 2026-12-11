// 判定・エンコードの段階 (ワーカー: サーバー・PC の両方) で行う処理と、必ず通す検査
// - 直したもの (base) は、まず元の動画とフレームの中身を全部比べる。1枚でも違えば使わず、元からエンコードし直す
// - すでにある結果の確かめ直し: 元の動画と比べる (直したもの = フレームの比較、AV1 = 全体の VMAF、全部 = 映像と音声の尺)
import fs from "node:fs"
import path from "node:path"
import { evaluateAndEncode, fullVmaf, outputShape, type EncodeOutcome, type JobContext, type VmafCheck } from "./pipeline.js"
import { packetSummary, rateValue } from "./probe.js"
import type { RunOptions } from "./process.js"
import { compareFrames, timesUnusable, type FrameCheck, type Prepared } from "./repair.js"
import type { EncodeSettings } from "./settings.js"

// 映像と音声の尺の確かめ (元にあるずれ + 0.3 秒、最低 0.5 秒まで)
export type AvCheck = { video: number; audio: number; sourceGap: number; ok: boolean }

export async function checkAv(original: string, result: string, opts: RunOptions): Promise<AvCheck | undefined> {
  const [a, b] = await Promise.all([packetSummary(original, opts), packetSummary(result, opts)])
  if (!a.audio.packets || !b.audio.packets) return undefined
  const sourceGap = Math.abs(a.video.duration - a.audio.duration)
  const gap = Math.abs(b.video.duration - b.audio.duration)
  return { video: b.video.duration, audio: b.audio.duration, sourceGap, ok: gap <= Math.max(0.5, sourceGap + 0.3) }
}

// 直したもののフレームを元と比べる。時刻を作り直したときだけ、元のデコードで出なかったフレームが少し増えるのを許す
export async function checkBaseFrames(original: string, base: string, prep: Prepared, opts: RunOptions): Promise<FrameCheck> {
  const map = `0:${(prep.sourceInfo ?? prep.info).video!.index}`
  return compareFrames(original, map, base, opts, prep.droppedFrames ?? 0, prep.repairs.includes("ctts") ? undefined : 0)
}

// 直したものが検査で不合格のとき: 元からエンコードし直す準備 (時刻が壊れていればその扱いも)
export function fallbackToSource(prep: Prepared, why: string): Prepared {
  const info = prep.sourceInfo ?? prep.info
  return {
    ...prep, base: "source", baseSize: prep.sourceSize, info, repairs: [], notes: [...prep.notes, why], frameCheck: undefined, droppedFrames: 0,
    mustEncode: prep.timestampProblem ? `時刻が壊れていて直せない (${why})` : `直したものが元と違う (${why})`,
    mustEncodeCap: !info.video || !["h264", "hevc", "av1", "vp9"].includes(info.video.codec),
    byOrder: timesUnusable(prep.timestampProblem),
  }
}

export type ProcessOutcome = Omit<EncodeOutcome, "output"> & { output?: string; frameCheck?: FrameCheck; fallback?: { mustEncode: string; byOrder: boolean } }

// 通常のジョブ: 直したものを元と比べてから、判定・エンコード
export async function runProcess(original: string, base: string | null, prep: Prepared, settings: EncodeSettings, work: string, ctx: JobContext): Promise<ProcessOutcome> {
  const opts: RunOptions = { signal: ctx.signal }
  if (prep.base === "repaired" && base) {
    let check = prep.frameCheck
    if (!check) {
      ctx.progress("直したものを元と全部比べている", 0.01)
      check = await checkBaseFrames(original, base, prep, opts)
    }
    ctx.log(`フレームの比較 (元と直したもの): 元 ${check.source} 枚 / ${check.output} 枚、元にあって無い ${check.missing} 枚 (許すのは ${check.allowedMissing})、増えた ${check.extra} 枚 (許すのは ${check.allowedExtra}) → ${check.ok ? "合格" : "不合格"}`)
    if (check.ok) {
      const outcome = await evaluateAndEncode(base, prep, settings, path.join(work, "enc"), ctx)
      return { ...outcome, frameCheck: check }
    }
    const why = `直したもののフレームが元と違う (元にあって無い ${check.missing} 枚、増えた ${check.extra} 枚)`
    const p2 = fallbackToSource(prep, why)
    ctx.log(`${why}。直したものは使わず、元からエンコードし直す`)
    const outcome = await evaluateAndEncode(original, p2, settings, path.join(work, "enc2"), ctx)
    return { ...outcome, frameCheck: check, fallback: { mustEncode: p2.mustEncode!, byOrder: p2.byOrder } }
  }
  return evaluateAndEncode(original, prep, settings, path.join(work, "enc"), ctx)
}

// すでにある結果の確かめ直し (元の動画と比べる)
export type VerifyOutcome = { status: "pass" | "review" | "fail"; notes: string[]; frames?: FrameCheck; vmaf?: VmafCheck; av?: AvCheck }

export async function runVerify(
  original: string, base: string | null, output: string, prep: Prepared, decision: "encoded" | "repaired", oldNotes: string[], settings: EncodeSettings, work: string, ctx: JobContext,
): Promise<VerifyOutcome> {
  const opts: RunOptions = { signal: ctx.signal }
  fs.mkdirSync(work, { recursive: true })
  const notes: string[] = []
  let status: VerifyOutcome["status"] = "pass"
  const worse = (s: VerifyOutcome["status"]) => {
    if (s === "fail" || (s === "review" && status === "pass")) status = s
  }
  const out: VerifyOutcome = { status, notes }
  if (decision === "repaired") {
    // 結果そのものを元と比べる。前の処理でわざと落とした つなぎ目の参照先の無いフレーム の数は記録から読む
    const dropped = Number(/参照先の無いフレーム (\d+) 枚/.exec(oldNotes.join(" "))?.[1] ?? 0)
    ctx.progress("結果を元と全部比べている (フレーム)", 0.1)
    const ctts = /時刻を作り直し/.test(oldNotes.join(" "))
    out.frames = await compareFrames(original, `0:${(prep.sourceInfo ?? prep.info).video!.index}`, output, opts, dropped, ctts ? undefined : 0)
    ctx.log(`フレームの比較 (元と結果): 元 ${out.frames.source} 枚 / 結果 ${out.frames.output} 枚、元にあって無い ${out.frames.missing} 枚 (許すのは ${out.frames.allowedMissing})、増えた ${out.frames.extra} 枚 (許すのは ${out.frames.allowedExtra}) → ${out.frames.ok ? "合格" : "不合格"}`)
    if (!out.frames.ok) { worse("fail"); notes.push("結果のフレームが元と違う") }
  } else {
    // AV1: 比べる基準は元の動画 (時刻を作り直したものから作った結果は、作り直したもの (元とフレームが全部同じと確かめたもの) を基準にする)
    let reference = original
    let refInfo = prep.sourceInfo ?? prep.info
    let byOrder = prep.base === "source" ? prep.byOrder : timesUnusable(prep.timestampProblem)
    if (prep.base === "repaired" && base) {
      ctx.progress("基準 (直したもの) を元と全部比べている", 0.05)
      const check = await checkBaseFrames(original, base, prep, opts)
      out.frames = check
      ctx.log(`フレームの比較 (元と基準): 元 ${check.source} 枚 / ${check.output} 枚、元にあって無い ${check.missing} 枚、増えた ${check.extra} 枚 → ${check.ok ? "合格" : "不合格"}`)
      if (check.ok) {
        reference = base
        refInfo = prep.info
        byOrder = false
      } else {
        notes.push("基準を元と同じに作り直せない (元と直接比べる)")
      }
    }
    const shape = outputShape(refInfo, settings, byOrder)
    ctx.progress("全体の画質を測っている (VMAF)", 0.4)
    out.vmaf = await fullVmaf(output, reference, `1:${refInfo.video!.index}`, shape.filter, rateValue(shape.rate), work, opts)
    ctx.log(`全体の VMAF (元と結果): 平均 ${out.vmaf.mean.toFixed(2)} / 下位1% ${out.vmaf.p1.toFixed(2)} / 最小 ${out.vmaf.min.toFixed(2)} / 一番低い1秒 ${out.vmaf.worst.toFixed(2)} (${out.vmaf.worstAt.toFixed(0)}秒あたり) → ${out.vmaf.status}`)
    worse(out.vmaf.status)
    if (out.vmaf.status !== "pass") notes.push(`VMAF ${out.vmaf.status === "fail" ? "不合格" : "要確認"}`)
  }
  ctx.progress("映像と音声の尺を確かめている", 0.95)
  out.av = await checkAv(original, output, opts)
  if (out.av) {
    ctx.log(`映像と音声の尺: 映像 ${out.av.video.toFixed(2)}秒 / 音声 ${out.av.audio.toFixed(2)}秒 (元の差 ${out.av.sourceGap.toFixed(2)}秒) → ${out.av.ok ? "合格" : "不合格"}`)
    if (!out.av.ok) { worse("fail"); notes.push("映像と音声の尺が合わない") }
  }
  out.status = status
  return out
}
