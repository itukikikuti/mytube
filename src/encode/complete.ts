// ジョブの仕上げ (サーバー側): 結果を置き場所に移し、画面に出す結果を記録する
// サーバーのワーカーと、PC のワーカーから結果を受け取った Web の両方で使う
import fs from "node:fs"
import path from "node:path"
import type { ProcessOutcome, VerifyOutcome } from "./check.js"
import { appendLog, finishJob, requeueAsProcess, saveVerified, type Job, type JobResult } from "./db.js"
import { metadataLine, writeMetadata } from "./meta.js"
import { BASE_FILE, type Prepared } from "./repair.js"
import { assertOutputPath, keepRejected, mediaPath, moveFileInto, moveToRejected, placeOutput, workDirFor } from "./sources.js"

export const REPAIR_LABELS: Record<Prepared["repairs"][number], string> = {
  remux: "MP4 に詰め直し",
  ctts: "時刻を作り直し",
  audio: "音声を Opus に",
}

export function repairText(repairs: Prepared["repairs"]): string {
  return repairs.map((r) => REPAIR_LABELS[r]).join("・")
}

function stamp() {
  return new Date().toLocaleString("ja-JP", { hour12: false })
}

// outcome.output (エンコード結果) は作業フォルダか、PC から受け取ったファイル
// 結果のファイルには、置く前に処理の記録 (1行のメタデータ) を書き込む (映像・音声のデータが同じことを確かめてから)
export async function completeJob(job: Job, outcome: Omit<ProcessOutcome, "output">, encodedFile: string | null, worker: string, elapsedMs: number): Promise<JobResult> {
  const prep0 = job.prepared
  if (!prep0) throw new Error("準備の結果がありません")
  // 直したものが検査で不合格になり、元からエンコードし直したとき
  const prep: Prepared = outcome.fallback ? { ...prep0, base: "source", repairs: [], mustEncode: outcome.fallback.mustEncode, byOrder: outcome.fallback.byOrder } : prep0
  const work = workDirFor(job.id)
  const common = {
    repairs: prep.repairs, mustEncode: prep.mustEncode, sourceSize: prep.sourceSize, crf: outcome.crf, estimate: outcome.estimate,
    trials: outcome.trials, worker, timings: outcome.timings, prepNotes: prep.notes,
    // 必ず通す検査の記録 (再生の確認はあとで PC が行う)
    verify: { frames: outcome.frameCheck ?? prep.frameCheck, vmaf: outcome.vmaf, frameDiff: outcome.frameDiff },
  }
  const stamped = async (file: string, r: Pick<JobResult, "decision" | "repairs" | "crf" | "verify" | "trials">) => {
    const line = metadataLine(r, prep, job.settings ?? undefined)
    const out = path.join(work, "stamped.mp4")
    await writeMetadata(file, out, line)
    appendLog(job.id, `[${stamp()}] 処理の記録を書き込んだ: ${line}\n`)
    return out
  }
  // 検査で採用しなかったエンコード結果は消さずに _rejected/ へ (PC の結果は、受け取ったときにもう移してある)
  let rejectedFile: string | undefined
  if (outcome.rejected) {
    rejectedFile = path.isAbsolute(outcome.rejected) ? (await keepRejected(job.file, outcome.rejected))?.file : outcome.rejected
    if (rejectedFile) appendLog(job.id, `[${stamp()}] 採用しなかったエンコード結果を ${rejectedFile} に移した (消さない)\n`)
  }
  // 前の結果があれば、消さずに _rejected/ へ移してから置く
  const place = async (file: string | null) => {
    const r = await placeOutput(job.file, file)
    if (r.replaced) appendLog(job.id, `[${stamp()}] 前の結果を ${r.replaced} に移した (消さない)\n`)
    return r.placed
  }
  let result: JobResult
  if (outcome.decision === "encoded") {
    if (!encodedFile || !fs.existsSync(encodedFile)) throw new Error("エンコード結果のファイルがありません")
    const r = { ...common, decision: "encoded" as const }
    const placed = (await place(await stamped(encodedFile, r)))!
    result = { ...r, reason: outcome.reason, outputFile: placed.file, outputSize: placed.size, frames: outcome.frames, durations: outcome.durations }
  } else if (prep.base === "repaired") {
    const r = { ...common, decision: "repaired" as const }
    const placed = (await place(await stamped(path.join(work, BASE_FILE), r)))!
    result = { ...r, reason: `${repairText(prep.repairs)}だけ (${outcome.reason})`, outputFile: placed.file, outputSize: placed.size }
  } else {
    await place(null)
    result = { ...common, decision: "original", reason: outcome.reason }
  }
  if (rejectedFile) result.rejectedFile = rejectedFile
  finishJob(job.id, "done", { result, elapsedMs })
  fs.rmSync(work, { recursive: true, force: true })
  return result
}

// すでにある結果の確かめ直しの仕上げ
// - 合格: 結果に処理の記録 (メタデータ) を書き込み、検査の記録を残す
// - 不合格・要確認: 結果を _rejected/ に移し (消さない)、やり直しのジョブにする
export async function completeVerify(job: Job, v: VerifyOutcome, worker: string, elapsedMs: number): Promise<string> {
  const old = job.result
  if (!old?.outputFile) throw new Error("確かめる結果がありません")
  const work = workDirFor(job.id)
  const verify = { ...old.verify, frames: v.frames ?? old.verify?.frames, vmaf: v.vmaf ?? old.verify?.vmaf, frameDiff: v.frameDiff ?? old.verify?.frameDiff, av: v.av }
  if (v.status === "pass") {
    const nasFile = mediaPath(old.outputFile)
    if (!nasFile) throw new Error(`結果のパスが不正: ${old.outputFile}`)
    assertOutputPath(nasFile)
    const local = path.join(work, "verify-in.mp4")
    const out = path.join(work, "stamped.mp4")
    fs.mkdirSync(work, { recursive: true })
    await fs.promises.copyFile(nasFile, local)
    const line = metadataLine({ ...old, verify }, job.prepared!, job.settings ?? undefined)
    await writeMetadata(local, out, line)
    await moveFileInto(out, nasFile)
    const size = fs.statSync(nasFile).size
    saveVerified(job.id, { ...old, verify, outputSize: size }, elapsedMs)
    appendLog(job.id, `[${stamp()}] 確かめ直し: 合格 (${worker})。処理の記録を書き込んだ: ${line}\n`)
    fs.rmSync(work, { recursive: true, force: true })
    return "合格"
  }
  const moved = await moveToRejected(old.outputFile)
  appendLog(job.id, `[${stamp()}] 確かめ直し: ${v.status === "fail" ? "不合格" : "要確認"} (${v.notes.join(" / ")})。結果を ${moved?.file ?? "(無し)"} に移し、やり直す\n`)
  fs.rmSync(work, { recursive: true, force: true })
  requeueAsProcess(job.id, { ...old, verify, rejectedFile: moved?.file, outputFile: undefined })
  return v.status === "fail" ? "不合格 → やり直し" : "要確認 → やり直し"
}
