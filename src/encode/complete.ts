// ジョブの仕上げ (サーバー側): 結果を置き場所に移し、画面に出す結果を記録する
// サーバーのワーカーと、PC のワーカーから結果を受け取った Web の両方で使う
import fs from "node:fs"
import path from "node:path"
import { finishJob, type Job, type JobResult } from "./db.js"
import type { EncodeOutcome } from "./pipeline.js"
import { BASE_FILE, type Prepared } from "./repair.js"
import { placeOutput, workDirFor } from "./sources.js"

export const REPAIR_LABELS: Record<Prepared["repairs"][number], string> = {
  remux: "MP4 に詰め直し",
  ctts: "時刻を作り直し",
  audio: "音声を Opus に",
}

export function repairText(repairs: Prepared["repairs"]): string {
  return repairs.map((r) => REPAIR_LABELS[r]).join("・")
}

// outcome.output (エンコード結果) は作業フォルダか、PC から受け取ったファイル
export async function completeJob(job: Job, outcome: Omit<EncodeOutcome, "output">, encodedFile: string | null, worker: string, elapsedMs: number): Promise<JobResult> {
  const prep = job.prepared
  if (!prep) throw new Error("準備の結果がありません")
  const work = workDirFor(job.id)
  const common = {
    repairs: prep.repairs, mustEncode: prep.mustEncode, sourceSize: prep.sourceSize, crf: outcome.crf, estimate: outcome.estimate,
    trials: outcome.trials, worker, timings: outcome.timings,
    // 必ず通す検査の記録 (再生の確認はあとで PC が行う)
    verify: { frames: prep.frameCheck, vmaf: outcome.vmaf },
  }
  let result: JobResult
  if (outcome.decision === "encoded") {
    if (!encodedFile || !fs.existsSync(encodedFile)) throw new Error("エンコード結果のファイルがありません")
    const placed = (await placeOutput(job.file, encodedFile))!
    result = { ...common, decision: "encoded", reason: outcome.reason, outputFile: placed.file, outputSize: placed.size, frames: outcome.frames, durations: outcome.durations }
  } else if (prep.base === "repaired") {
    const placed = (await placeOutput(job.file, path.join(work, BASE_FILE)))!
    result = { ...common, decision: "repaired", reason: `${repairText(prep.repairs)}だけ (${outcome.reason})`, outputFile: placed.file, outputSize: placed.size }
  } else {
    await placeOutput(job.file, null)
    result = { ...common, decision: "original", reason: outcome.reason }
  }
  finishJob(job.id, "done", { result, elapsedMs })
  fs.rmSync(work, { recursive: true, force: true })
  return result
}
