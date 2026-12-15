// エンコード用ワーカー (サーバー。Web とは別のコンテナで動かす)
// - 準備: 待ちのジョブの元動画を調べて、画質を落とさずに直せるところを直す (サーバーだけ。MP4Box を使う)
// - エンコード: 準備の済んだジョブを1本ずつ、低優先度 (nice) で処理する。デスクトップ PC のワーカー (remote-worker.ts) と同じ待ち行列から取り合う
// - PC が連絡してこない間に待ちがあれば Wake-on-LAN で起こす
// - upload の動画を解析 (ffprobe) して一覧用にキャッシュする
import dgram from "node:dgram"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { encodePaths } from "./config.js"
import { runProcess, runVerify } from "./check.js"
import { completeJob, completeVerify } from "./complete.js"
import {
  appendLog, claimNextJob, countQueued, countRunning, encodeDb, finishJob, finishPrepare, getMarker, isCancelRequested, listProbes, loadSettings,
  enforceDeadline, markRestartHandled, noteRejected, pastDeadline, prepareIsAhead, readHeartbeats, requeueJobsOf, requeueOrphanedServerJobs, requeueStaleJobs, saveProbe, setMarker, updateProgress, writeHeartbeat, type Job,
} from "./db.js"
import { CANDIDATE_FILE, checkTools, type JobContext } from "./pipeline.js"
import { probeMedia } from "./probe.js"
import { CanceledError } from "./process.js"
import { BASE_FILE, prepareSource } from "./repair.js"
import { copyToLocal, keepRejected, listUploadFiles, localSourceFor, mediaPath, sourcePath, splitJobFile, workDirFor } from "./sources.js"

const POLL_MS = 3000
const SCAN_MS = 30_000
// 準備 (NAS からのコピー + 直し) を先に済ませておく本数。エンコード中のワーカー (サーバー・PC) ごとに1本先読みする
const PREPARE_AHEAD = 2
const PREP_WORKER = "server-prep"
const ENCODE_WORKER = "server"
// PC のワーカー: これだけ連絡が無ければ、持っていたジョブを待ちに戻す
const REMOTE_STALE_MS = 5 * 60_000
// Wake-on-LAN (環境変数 ENCODE_WAKE_MAC があるときだけ)
const WAKE_MAC = process.env.ENCODE_WAKE_MAC ?? ""
const WAKE_ADDRESS = process.env.ENCODE_WAKE_ADDRESS ?? "255.255.255.255"
const REMOTE_WORKER = process.env.ENCODE_REMOTE_WORKER ?? "pc"
const WAKE_INTERVAL_MS = 20 * 60_000

function lowerPriority() {
  try {
    os.setPriority(19)
  } catch {}
}

function timestamp() {
  return new Date().toLocaleString("ja-JP", { hour12: false })
}

// upload の新しいファイル・変わったファイルだけ解析する
async function scanUploads() {
  const probes = listProbes()
  for (const file of listUploadFiles()) {
    const key = `upload/${file.name}`
    const cached = probes.get(key)
    if (cached && cached.size === file.size && cached.mtime === file.mtime) continue
    try {
      const info = await probeMedia(path.join(encodePaths.uploadDir, file.name))
      saveProbe({ file: key, size: file.size, mtime: file.mtime, info, error: null })
    } catch (err) {
      saveProbe({ file: key, size: file.size, mtime: file.mtime, info: null, error: err instanceof Error ? err.message : String(err) })
    }
  }
}

// ログ・進捗・キャンセルを DB に結びつける
function jobContext(job: Job, worker: string): { ctx: JobContext; controller: AbortController; elapsed: () => number; stop: () => void } {
  const controller = new AbortController()
  const runStart = Date.now()
  const elapsed = () => job.elapsedMs + (Date.now() - runStart)
  let lastWrite = 0
  const ctx: JobContext = {
    signal: controller.signal,
    log: (text) => {
      console.log(`[job ${job.id}] ${text}`)
      appendLog(job.id, `[${timestamp()}] ${text}\n`)
    },
    progress: (stage, value) => {
      // 書き込みすぎないよう 2秒に1回まで
      const now = Date.now()
      if (now - lastWrite < 2000 && value < 1) return
      lastWrite = now
      updateProgress(job.id, worker, stage, Math.max(0, Math.min(1, value)), elapsed())
    },
  }
  const watcher = setInterval(() => {
    if (isCancelRequested(job.id)) controller.abort()
  }, 2000)
  return { ctx, controller, elapsed, stop: () => clearInterval(watcher) }
}

// いまこのワーカーで処理中のジョブ (止まったジョブの見張りで、これ以外は待ちに戻す)
const activeJobs = new Set<number>()

// keepWork: 作業フォルダを消さない (採用しなかったエンコード結果を _rejected/ に移せなかったとき)
function failOrCancel(job: Job, err: unknown, ctx: JobContext, elapsedMs: number, keepWork = false) {
  try {
    failOrCancelUnsafe(job, err, ctx, elapsedMs, keepWork)
  } catch (e) {
    // 記録できなくても枠は空ける (見張りが待ちに戻す)
    console.error(`[job ${job.id}] 失敗の記録に失敗:`, e)
  }
}

function failOrCancelUnsafe(job: Job, err: unknown, ctx: JobContext, elapsedMs: number, keepWork: boolean) {
  if (err instanceof CanceledError) {
    ctx.log("キャンセルしました")
    finishJob(job.id, "canceled", { elapsedMs })
    fs.rmSync(workDirFor(job.id), { recursive: true, force: true })
  } else {
    const message = err instanceof Error ? err.message : String(err)
    ctx.log(`失敗: ${message}`)
    finishJob(job.id, "failed", { error: message, elapsedMs })
    // ローカルのコピーは残さない (再試行のときはコピーからやり直す)。ただし移せなかったエンコード結果があれば消さない
    if (keepWork) ctx.log(`作業フォルダ ${workDirFor(job.id)} は消さずに残した (採用しなかったエンコード結果がある)`)
    else fs.rmSync(workDirFor(job.id), { recursive: true, force: true })
  }
}

async function prepareJob(job: Job) {
  activeJobs.add(job.id)
  try {
    await prepareJobInner(job)
  } finally {
    activeJobs.delete(job.id)
  }
}

async function prepareJobInner(job: Job) {
  const { ctx, elapsed, stop } = jobContext(job, PREP_WORKER)
  const work = workDirFor(job.id)
  if (job.restart) {
    // 前のエンコード結果が残っていれば、消さずに _rejected/ へ移してから作業フォルダを消す
    if (!(await keepCandidates(job, work, ctx))) {
      failOrCancel(job, new Error("前のエンコード結果を _rejected/ に移せない"), ctx, 0, true)
      stop()
      return
    }
    fs.rmSync(work, { recursive: true, force: true })
    markRestartHandled(job.id)
  }
  ctx.log(`準備を開始: ${job.file} (${job.attempts} 回目)`)
  try {
    const src = sourcePath(job.file)
    const local = localSourceFor(job.file, job.id)
    if (!src || !local || !fs.existsSync(src)) throw new Error(`元動画がありません: ${job.file}`)
    // NAS の元は1回だけローカルにコピーし、以後の処理はすべてコピーで行う (NAS はハードディスクで遅いので何度も読まない)
    if (local !== src && !fs.existsSync(local)) {
      // 速さを測るときだけ、次の1本は上限なしでコピーする (encode_settings の copy_unlimited_once。使ったら消す)
      const unlimited = getMarker("copy_unlimited_once") > 0
      if (unlimited) setMarker("copy_unlimited_once", 0)
      const t = Date.now()
      const size = await copyToLocal(src, local, ctx.signal, (copied, total) => ctx.progress(`NAS からコピー中 ${Math.floor((copied / total) * 100)}%`, 0), unlimited ? 0 : undefined)
      const seconds = (Date.now() - t) / 1000
      ctx.log(`NAS からコピーした (${size} バイト、${Math.round(seconds)} 秒、${(size / 1024 / 1024 / seconds).toFixed(1)}MB/秒${unlimited ? "、上限なし" : ""})`)
    }
    ctx.progress("元動画を調べて直す", 0)
    const prepared = await prepareSource(local, splitJobFile(job.file)!.rel, work, job.settings!.audioMaxKbps, job.settings!.maxShortSide, ctx)
    finishPrepare(job.id, prepared, elapsed())
    ctx.log(`準備が終わった (${Math.round(elapsed() / 1000)} 秒)`)
  } catch (err) {
    failOrCancel(job, err, ctx, elapsed())
  } finally {
    stop()
  }
}

async function encodeJob(job: Job) {
  activeJobs.add(job.id)
  try {
    await encodeJobInner(job)
  } finally {
    activeJobs.delete(job.id)
  }
}

async function encodeJobInner(job: Job) {
  const { ctx, elapsed, stop } = jobContext(job, ENCODE_WORKER)
  const work = workDirFor(job.id)
  const encWork = path.join(work, `enc-${ENCODE_WORKER}`)
  // 前に中断したときのエンコード結果が残っていれば、消さずに _rejected/ へ移してから始める
  if (!(await keepCandidates(job, encWork, ctx))) {
    failOrCancel(job, new Error("前のエンコード結果を _rejected/ に移せない"), ctx, 0, true)
    stop()
    return
  }
  fs.rmSync(encWork, { recursive: true, force: true })
  ctx.log(job.kind === "verify" ? "結果の確かめ直しを開始 (サーバー)" : "判定・エンコードを開始 (サーバー)")
  try {
    const prep = job.prepared!
    const original = localSourceFor(job.file, job.id)
    const base = prep.base === "repaired" ? path.join(work, BASE_FILE) : null
    if (!original || !fs.existsSync(original) || (base && !fs.existsSync(base))) throw new Error("準備したファイルがありません (再試行してください)")
    if (job.kind === "verify") {
      const old = job.result!
      const output = old.outputFile ? mediaPath(old.outputFile) : null
      if (!output || !fs.existsSync(output)) throw new Error("確かめる結果のファイルがありません")
      const v = await runVerify(original, base, output, prep, old.decision as "encoded" | "repaired", [old.reason, ...(old.prepNotes ?? [])], job.settings!, encWork, ctx)
      const said = await completeVerify(job, v, ENCODE_WORKER, Date.now() - (job.startedAt ?? Date.now()))
      ctx.log(`確かめ直し: ${said}`)
    } else {
      const outcome = await runProcess(original, base, prep, job.settings!, encWork, ctx)
      const result = await completeJob(job, outcome, outcome.output ?? null, ENCODE_WORKER, elapsed())
      ctx.log(`完了: ${result.reason}${result.outputFile ? ` → ${result.outputFile}` : ""} (${Math.round(elapsed() / 1000)} 秒)`)
    }
  } catch (err) {
    // 検査で採用しなかった (必ずエンコードするもので失敗にした) エンコード結果などは、消さずに _rejected/ へ移す
    const kept = err instanceof CanceledError || (await keepCandidates(job, encWork, ctx))
    failOrCancel(job, err, ctx, elapsed(), !kept)
    if (kept) fs.rmSync(encWork, { recursive: true, force: true })
  } finally {
    stop()
  }
}

// 作業フォルダ (dir) の中に残ったエンコード結果: サーバーのエンコード (enc・enc2 の中)、PC から受け取ったもの
function candidatesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const found: string[] = []
  const walk = (d: string, depth: number) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.isDirectory() && depth < 3) walk(full, depth + 1)
      else if (e.isFile() && (e.name === CANDIDATE_FILE || /^remote-(output|rejected)/.test(e.name))) found.push(full)
    }
  }
  walk(dir, 0)
  return found
}

// 作業フォルダ (dir) に残ったエンコード結果を _rejected/ へ移す (消さない)。移せなければ false (そのときは作業フォルダを消さない)
async function keepCandidates(job: Job, dir: string, ctx: JobContext): Promise<boolean> {
  let ok = true
  for (const candidate of candidatesIn(dir)) {
    try {
      const kept = await keepRejected(job.file, candidate)
      if (kept) {
        ctx.log(`採用しなかったエンコード結果を ${kept.file} に移した (消さない)`)
        noteRejected(job.id, kept.file)
      }
    } catch (e) {
      ctx.log(`採用しなかったエンコード結果を _rejected/ に移せなかった: ${e instanceof Error ? e.message : e}`)
      ok = false
    }
  }
  return ok
}

function sendWake(mac: string, address: string): Promise<void> {
  const hex = mac.replace(/[^0-9a-f]/gi, "")
  if (hex.length !== 12) return Promise.reject(new Error(`MAC アドレスが不正: ${mac}`))
  const macBytes = Buffer.from(hex, "hex")
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => macBytes)])
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4")
    socket.once("error", reject)
    socket.bind(() => {
      socket.setBroadcast(true)
      socket.send(packet, 9, address, (err) => {
        socket.close()
        if (err) reject(err)
        else resolve()
      })
    })
  })
}

// 待ちがあるのに PC が連絡してこない (休止中) なら起こす。PC が持ったまま連絡の無いジョブは待ちに戻す
async function superviseRemote() {
  const stale = requeueStaleJobs(REMOTE_STALE_MS)
  if (stale) console.log(`連絡の無い PC のジョブ ${stale} 件を待ちに戻しました`)
  // サーバーのジョブも、処理していないのに「処理中」のまま 10 分以上残っていれば待ちに戻す
  const orphaned = requeueOrphanedServerJobs(activeJobs, 10 * 60_000)
  if (orphaned.length) console.log(`止まっていたサーバーのジョブを待ちに戻しました: ${orphaned.join(", ")}`)
  // PC を使ってよい期限を過ぎたら止める (ジョブを渡さない・処理中のジョブを待ちに戻す・自動で起こさない)
  const requeued = enforceDeadline(REMOTE_WORKER)
  if (requeued !== null) console.log(`${REMOTE_WORKER} を使ってよい期限を過ぎたので止めました (処理中だったジョブ ${requeued} 件を待ちに戻した。自動で起こすのもやめた)`)
  if (!WAKE_MAC) return
  if (getMarker(`worker_paused:${REMOTE_WORKER}`) > 0 || pastDeadline(REMOTE_WORKER)) return
  const pending = countQueued()
  if (!pending) return
  const beat = readHeartbeats().find((b) => b.name === REMOTE_WORKER)
  if (beat && Date.now() - beat.at < 3 * 60_000) return
  if (Date.now() - getMarker("wake_sent_at") < WAKE_INTERVAL_MS) return
  try {
    await sendWake(WAKE_MAC, WAKE_ADDRESS)
    setMarker("wake_sent_at", Date.now())
    console.log(`${REMOTE_WORKER} に Wake-on-LAN を送りました (${WAKE_ADDRESS}、待ち ${pending} 件)`)
  } catch (err) {
    console.error("Wake-on-LAN の送信に失敗:", err)
  }
}

let stopping = false

async function loop(name: string, step: () => Promise<boolean>) {
  while (!stopping) {
    let worked = false
    try {
      worked = await step()
    } catch (err) {
      console.error(`${name} で失敗:`, err)
    }
    if (!worked) await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

async function main() {
  lowerPriority()
  encodeDb()
  fs.mkdirSync(encodePaths.outputDir, { recursive: true })
  console.log(`エンコードワーカー起動: upload=${encodePaths.uploadDir} videos=${encodePaths.videosDir} encoded=${encodePaths.outputDir} db=${encodePaths.dbPath}`)
  const missing = await checkTools(["ffmpeg", "ffprobe", "MP4Box"])
  if (missing.length) console.error(`見つからないコマンド: ${missing.join(", ")}`)
  const resumed = requeueJobsOf(PREP_WORKER) + requeueJobsOf(ENCODE_WORKER)
  if (resumed) console.log(`前回中断したジョブ ${resumed} 件を待ちに戻しました`)

  // 解析はエンコード中も並行して行う (新しく置いた動画がすぐ一覧に出るように)
  let scanning = false
  const scan = () => {
    if (scanning) return
    scanning = true
    scanUploads()
      .catch((err) => console.error("upload の解析に失敗:", err))
      .finally(() => {
        scanning = false
      })
  }
  scan()
  setInterval(scan, SCAN_MS)
  let state = "待機中"
  const beat = () => writeHeartbeat(ENCODE_WORKER, state)
  beat()
  setInterval(beat, 10_000)
  const supervise = () => superviseRemote().catch((err) => console.error(err))
  setTimeout(supervise, 10_000)
  setInterval(supervise, 60_000)

  // 準備とエンコードは別々に回す (準備は読み書きが主で、エンコード中でも PC の分を先に用意できる)
  void loop("準備", async () => {
    // 準備済みが十分あれば待つ。ただし、準備待ちの方が順番が先なら準備する (準備済みの長いジョブに後ろが詰まらないように)
    if (countQueued("encode") >= PREPARE_AHEAD && !prepareIsAhead()) return false
    const job = claimNextJob("prepare", PREP_WORKER, loadSettings())
    if (!job) return false
    await prepareJob(job)
    return true
  })
  void loop("エンコード", async () => {
    const job = claimNextJob("encode", ENCODE_WORKER, loadSettings())
    if (!job) {
      state = countRunning("prepare") ? "準備中" : "待機中"
      return false
    }
    state = `#${job.id} を処理中`
    beat()
    await encodeJob(job)
    state = "待機中"
    return true
  })
}

// 停止時 (docker stop) は実行中のジョブを「実行中」のまま残し、次の起動時に待ちに戻す
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true
    console.log("停止します (実行中のジョブは次回起動時に待ちに戻します)")
    process.exit(0)
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
