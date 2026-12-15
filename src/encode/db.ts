import fs from "node:fs"
import path from "node:path"
import Database from "better-sqlite3"
import { z } from "zod"
import { encodePaths } from "./config.js"
import type { Trial } from "./pipeline.js"
import type { MediaInfo } from "./probe.js"
import type { Prepared } from "./repair.js"
import type { PlayCheck, Verify } from "./verify.js"
import { defaultEncodeSettings, encodeSettingsSchema, type EncodeSettings } from "./settings.js"

// エンコードの状態は既存の db.sqlite とは別のファイルに持つ (既存テーブルには触れない)
// Web とワーカーの2プロセスから開くので WAL にする
let db: Database.Database | null = null

export function encodeDb(): Database.Database {
  if (db) return db
  fs.mkdirSync(path.dirname(encodePaths.dbPath), { recursive: true })
  db = new Database(encodePaths.dbPath)
  db.pragma("journal_mode = WAL")
  db.pragma("busy_timeout = 5000")
  db.exec(`
    CREATE TABLE IF NOT EXISTS encode_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT '',
      progress REAL NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      restart INTEGER NOT NULL DEFAULT 1,
      attempts INTEGER NOT NULL DEFAULT 0,
      settings TEXT,
      result TEXT,
      error TEXT,
      log TEXT NOT NULL DEFAULT '',
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS encode_probes (
      file TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL,
      info TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS encode_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
  // 2026-12: NAS の動画とデスクトップ PC のワーカーに対応 (準備 → エンコードの2段階、どのワーカーが持っているか)
  const columns = new Set((db.prepare("PRAGMA table_info(encode_jobs)").all() as { name: string }[]).map((c) => c.name))
  const add = (name: string, def: string) => {
    if (!columns.has(name)) db!.exec(`ALTER TABLE encode_jobs ADD COLUMN ${name} ${def}`)
  }
  add("phase", "TEXT NOT NULL DEFAULT 'prepare'")
  add("prepared", "TEXT")
  add("worker", "TEXT")
  add("lease_at", "INTEGER")
  // process = 通常の処理 / verify = すでにある結果の確かめ直し (2026-12-11)
  add("kind", "TEXT NOT NULL DEFAULT 'process'")
  return db
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "canceled"
export type JobPhase = "prepare" | "encode"
export type JobKind = "process" | "verify"

export type JobResult = {
  // encoded = AV1 にエンコード / repaired = 直しただけ (詰め直し・時刻の作り直し) / original = 元のまま (出力なし)
  decision: "encoded" | "repaired" | "original"
  reason: string
  repairs: Prepared["repairs"]
  mustEncode: string | null
  sourceSize: number
  // 出力の大きさ (repaired・encoded)
  outputSize?: number
  // 出力のパス (upload/… または videos/… の形。見比べ・配信用)
  outputFile?: string
  crf?: number
  estimate?: number
  trials?: Trial[]
  frames?: { source: number; encoded: number }
  durations?: { source: number; encoded: number }
  worker?: string
  timings?: Record<string, number>
  // 必ず通す検査の記録 (無いものは検査を強くする前の結果)
  verify?: Verify
  // 再生の確認で不合格になり、見比べ用に置き場所を移した結果 (採用しない)
  rejectedFile?: string
  // 準備の記録 (時刻の作り直しのやり方・落としたフレームの数など。確かめ直しで使う)
  prepNotes?: string[]
}

export type Job = {
  id: number
  file: string
  status: JobStatus
  phase: JobPhase
  kind: JobKind
  stage: string
  progress: number
  cancelRequested: boolean
  restart: boolean
  attempts: number
  settings: EncodeSettings | null
  prepared: Prepared | null
  result: JobResult | null
  error: string | null
  log: string
  elapsedMs: number
  worker: string | null
  leaseAt: number | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

const jobRowSchema = z.object({
  id: z.number(),
  file: z.string(),
  status: z.enum(["queued", "running", "done", "failed", "canceled"]),
  phase: z.enum(["prepare", "encode"]),
  kind: z.enum(["process", "verify"]),
  stage: z.string(),
  progress: z.number(),
  cancel_requested: z.number(),
  restart: z.number(),
  attempts: z.number(),
  settings: z.string().nullable(),
  prepared: z.string().nullable(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  log: z.string(),
  elapsed_ms: z.number(),
  worker: z.string().nullable(),
  lease_at: z.number().nullable(),
  created_at: z.number(),
  started_at: z.number().nullable(),
  finished_at: z.number().nullable(),
})

function parseSettings(text: string | null): EncodeSettings | null {
  if (!text) return null
  const parsed = encodeSettingsSchema.safeParse(JSON.parse(text))
  return parsed.success ? parsed.data : defaultEncodeSettings
}

function toJob(row: unknown): Job {
  const r = jobRowSchema.parse(row)
  return {
    id: r.id,
    file: r.file,
    status: r.status,
    phase: r.phase,
    kind: r.kind,
    stage: r.stage,
    progress: r.progress,
    cancelRequested: r.cancel_requested === 1,
    restart: r.restart === 1,
    attempts: r.attempts,
    settings: parseSettings(r.settings),
    prepared: r.prepared ? (JSON.parse(r.prepared) as Prepared) : null,
    result: r.result ? (JSON.parse(r.result) as JobResult) : null,
    error: r.error,
    log: r.log,
    elapsedMs: r.elapsed_ms,
    worker: r.worker,
    leaseAt: r.lease_at,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  }
}

export function getJob(id: number): Job | null {
  const row = encodeDb().prepare("SELECT * FROM encode_jobs WHERE id = ?").get(id)
  return row ? toJob(row) : null
}

// 一覧用 (ログ・準備の情報は重いので含めない)
export function listJobs(): Job[] {
  return encodeDb().prepare("SELECT *, '' AS log, NULL AS prepared FROM encode_jobs").all().map(toJob)
}

const RESET_FIELDS = `
  status = 'queued', phase = 'prepare', kind = 'process', stage = '', progress = 0, cancel_requested = 0, restart = 1,
  prepared = NULL, result = NULL, error = NULL, log = '', elapsed_ms = 0, worker = NULL, lease_at = NULL,
  created_at = excluded.created_at, started_at = NULL, finished_at = NULL
`

// エンコード待ちに入れる。既に待ち・実行中なら何もしない。終わったもの (完了・失敗・キャンセル) はやり直す
export function enqueueJob(file: string): void {
  encodeDb().prepare(`
    INSERT INTO encode_jobs (file, status, created_at) VALUES (?, 'queued', ?)
    ON CONFLICT(file) DO UPDATE SET ${RESET_FIELDS}
    WHERE status IN ('done', 'failed', 'canceled')
  `).run(file, Date.now())
}

// まだジョブの無いファイルだけ待ちに入れる (まとめて追加。並びは渡した順)
export function enqueueNewJobs(files: string[]): number {
  const d = encodeDb()
  const insert = d.prepare("INSERT INTO encode_jobs (file, status, created_at) VALUES (?, 'queued', ?) ON CONFLICT(file) DO NOTHING")
  return d.transaction(() => {
    let added = 0
    const now = Date.now()
    for (const file of files) added += insert.run(file, now).changes
    return added
  })()
}

// すでにある結果の確かめ直しを待ちに入れる (結果の記録はそのまま残す)
export function enqueueVerify(id: number): boolean {
  return encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'queued', phase = 'prepare', kind = 'verify', stage = '確かめ直し待ち', progress = 0, cancel_requested = 0, restart = 1,
      prepared = NULL, error = NULL, worker = NULL, lease_at = NULL, created_at = ?, started_at = NULL, finished_at = NULL
    WHERE id = ? AND status = 'done'
  `).run(Date.now(), id).changes > 0
}

// 確かめ直しで合格: 検査の記録を残して完了に戻す
export function saveVerified(id: number, result: JobResult, elapsedMs: number): void {
  encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'done', kind = 'process', stage = '完了 (確かめ直し 合格)', progress = 1, result = ?, worker = NULL, lease_at = NULL, finished_at = ?, elapsed_ms = elapsed_ms + ?
    WHERE id = ?
  `).run(JSON.stringify(result), Date.now(), elapsedMs, id)
}

// 確かめ直しで不合格・要確認: 通常の処理としてやり直す (前の結果の記録は残す)
export function requeueAsProcess(id: number, result: JobResult): void {
  encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'queued', phase = 'prepare', kind = 'process', stage = 'やり直し待ち', progress = 0, cancel_requested = 0, restart = 1,
      prepared = NULL, result = ?, error = NULL, worker = NULL, lease_at = NULL, created_at = ?, started_at = NULL, finished_at = NULL
    WHERE id = ?
  `).run(JSON.stringify(result), Date.now(), id)
}

// 待ちならすぐキャンセル、実行中ならワーカーに中断を頼む
export function requestCancel(id: number): void {
  const d = encodeDb()
  d.prepare("UPDATE encode_jobs SET status = 'canceled', stage = 'キャンセル', finished_at = ? WHERE id = ? AND status = 'queued'").run(Date.now(), id)
  d.prepare("UPDATE encode_jobs SET cancel_requested = 1 WHERE id = ? AND status = 'running'").run(id)
}

// 待ちのものを全部キャンセル
export function cancelAllQueued(): number {
  return encodeDb().prepare("UPDATE encode_jobs SET status = 'canceled', stage = 'キャンセル', finished_at = ? WHERE status = 'queued'").run(Date.now()).changes
}

export function retryJob(id: number): void {
  const job = getJob(id)
  if (job) enqueueJob(job.file)
}

// ===== ワーカー用 =====

// ワーカーが止まったときに実行中だったものを待ちに戻す (準備は最初から、エンコードは準備の結果を使ってやり直す)
export function requeueJobsOf(worker: string): number {
  return encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'queued', stage = '再開待ち', worker = NULL, lease_at = NULL,
      restart = CASE WHEN phase = 'prepare' THEN 1 ELSE restart END
    WHERE status = 'running' AND worker = ?
  `).run(worker).changes
}

// サーバーのワーカーが持っているはずなのに、いま処理していない実行中のジョブを待ちに戻す (失敗のあと残ったもの・中断されたもの)
// active: いまサーバーで処理中のジョブの番号。準備は最初から、エンコード (判定) は準備の結果を使ってやり直す
export function requeueOrphanedServerJobs(active: Set<number>, olderThanMs: number): number[] {
  const d = encodeDb()
  const rows = d.prepare("SELECT id, phase FROM encode_jobs WHERE status = 'running' AND worker IN ('server', 'server-prep') AND (lease_at IS NULL OR lease_at < ?)").all(Date.now() - olderThanMs) as { id: number; phase: string }[]
  const ids: number[] = []
  for (const r of rows) {
    if (active.has(r.id)) continue
    d.prepare(`UPDATE encode_jobs SET status = 'queued', stage = '再開待ち (止まっていたので待ちに戻した)', worker = NULL, lease_at = NULL,
      restart = CASE WHEN phase = 'prepare' THEN 1 ELSE restart END WHERE id = ? AND status = 'running'`).run(r.id)
    ids.push(r.id)
  }
  return ids
}

// 外のワーカー (PC) が長く連絡してこない実行中のジョブを待ちに戻す (休止・電源断など)
export function requeueStaleJobs(olderThanMs: number): number {
  return encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'queued', stage = '再開待ち (ワーカーから連絡なし)', worker = NULL, lease_at = NULL
    WHERE status = 'running' AND phase = 'encode' AND worker IS NOT NULL AND worker != 'server' AND lease_at < ?
  `).run(Date.now() - olderThanMs).changes
}

export function claimNextJob(phase: JobPhase, worker: string, settings: EncodeSettings): Job | null {
  const d = encodeDb()
  return d.transaction(() => {
    const row = d.prepare("SELECT * FROM encode_jobs WHERE status = 'queued' AND phase = ? ORDER BY created_at, id LIMIT 1").get(phase)
    if (!row) return null
    const job = toJob(row)
    // 最初から始めるときは今の設定を記録する。準備のあとのエンコードは記録した設定のまま
    const jobSettings = job.restart || !job.settings ? settings : job.settings
    d.prepare(`
      UPDATE encode_jobs SET status = 'running', cancel_requested = 0, settings = ?, worker = ?, lease_at = ?,
        attempts = attempts + ?, started_at = COALESCE(started_at, ?)
      WHERE id = ?
    `).run(JSON.stringify(jobSettings), worker, Date.now(), job.restart ? 1 : 0, Date.now(), job.id)
    return getJob(job.id)
  })()
}

export function countQueued(phase?: JobPhase): number {
  const row = phase
    ? encodeDb().prepare("SELECT COUNT(*) AS n FROM encode_jobs WHERE status = 'queued' AND phase = ?").get(phase)
    : encodeDb().prepare("SELECT COUNT(*) AS n FROM encode_jobs WHERE status = 'queued'").get()
  return (row as { n: number }).n
}

// 準備待ちの一番古いジョブが、準備済み (エンコード待ち) の一番古いジョブより順番が先か
export function prepareIsAhead(): boolean {
  const q = (phase: string) => (encodeDb().prepare("SELECT MIN(created_at) AS t FROM encode_jobs WHERE status = 'queued' AND phase = ?").get(phase) as { t: number | null }).t
  const p = q("prepare")
  const e = q("encode")
  return p !== null && (e === null || p < e)
}

export function countRunning(phase: JobPhase): number {
  return (encodeDb().prepare("SELECT COUNT(*) AS n FROM encode_jobs WHERE status = 'running' AND phase = ?").get(phase) as { n: number }).n
}

export function markRestartHandled(id: number): void {
  encodeDb().prepare("UPDATE encode_jobs SET restart = 0 WHERE id = ?").run(id)
}

// 準備が終わったら、エンコード待ちに戻す (並びは最初に入れた順のまま)
export function finishPrepare(id: number, prepared: Prepared, elapsedMs: number): void {
  encodeDb().prepare(`
    UPDATE encode_jobs SET status = 'queued', phase = 'encode', stage = 'エンコード待ち', progress = 0, prepared = ?, worker = NULL, lease_at = NULL, elapsed_ms = ?
    WHERE id = ? AND status = 'running'
  `).run(JSON.stringify(prepared), elapsedMs, id)
}

// 進捗を書く。ワーカーがまだこのジョブを持っていれば true
export function updateProgress(id: number, worker: string, stage: string, progress: number, elapsedMs: number): boolean {
  return encodeDb().prepare("UPDATE encode_jobs SET stage = ?, progress = ?, elapsed_ms = ?, lease_at = ? WHERE id = ? AND status = 'running' AND worker = ?")
    .run(stage, progress, elapsedMs, Date.now(), id, worker).changes > 0
}

const LOG_LIMIT = 300_000

export function appendLog(id: number, text: string): void {
  encodeDb().prepare("UPDATE encode_jobs SET log = substr(log || ?, -?) WHERE id = ?").run(text, LOG_LIMIT, id)
}

export function isCancelRequested(id: number): boolean {
  const row = encodeDb().prepare("SELECT cancel_requested FROM encode_jobs WHERE id = ?").get(id) as { cancel_requested: number } | undefined
  return row?.cancel_requested === 1
}

export function finishJob(id: number, status: "done" | "failed" | "canceled", fields: { result?: JobResult; error?: string; elapsedMs: number }): void {
  encodeDb().prepare(`
    UPDATE encode_jobs SET status = @status, stage = @stage, progress = @progress,
      result = CASE WHEN @result IS NULL THEN result ELSE @result END,
      error = @error, elapsed_ms = @elapsed, finished_at = @finished, cancel_requested = 0, lease_at = NULL
    WHERE id = @id
  `).run({
    status,
    stage: status === "done" ? "完了" : status === "failed" ? "失敗" : "キャンセル",
    progress: status === "done" ? 1 : 0,
    // 失敗・キャンセルしたときは、前の結果の記録 (_rejected/ に移したものなど) を残す
    result: fields.result ? JSON.stringify(fields.result) : null,
    error: fields.error ?? null,
    elapsed: fields.elapsedMs,
    finished: Date.now(),
    id,
  })
}

// 採用しなかった結果を _rejected/ に移したことを、ジョブの結果の記録に書く (記録が無ければログだけ)
export function noteRejected(id: number, file: string): void {
  encodeDb().prepare("UPDATE encode_jobs SET result = json_set(result, '$.rejectedFile', ?) WHERE id = ? AND result IS NOT NULL").run(file, id)
}

// ===== 再生の確認 (PC の Chrome) =====

// まだ再生を確かめていない、出力のある完了ジョブを1つ (新しく終わったものから)
export function nextPlayCheck(): Job | null {
  const rows = encodeDb().prepare("SELECT *, '' AS log FROM encode_jobs WHERE status = 'done' AND result IS NOT NULL ORDER BY finished_at DESC").all().map(toJob)
  return rows.find((j) => j.result?.outputFile && !j.result.verify?.play) ?? null
}

export function savePlayCheck(id: number, play: PlayCheck, moved?: { file: string }): void {
  const job = getJob(id)
  if (!job?.result) return
  const result: JobResult = { ...job.result, verify: { ...job.result.verify, play } }
  if (moved) {
    result.rejectedFile = moved.file
    delete result.outputFile
  }
  encodeDb().prepare("UPDATE encode_jobs SET result = ? WHERE id = ?").run(JSON.stringify(result), id)
}

// ===== 解析結果 (ffprobe) のキャッシュ (upload の一覧用) =====

export type ProbeRow = { file: string; size: number; mtime: number; info: MediaInfo | null; error: string | null }

export function listProbes(): Map<string, ProbeRow> {
  const rows = encodeDb().prepare("SELECT * FROM encode_probes").all() as { file: string; size: number; mtime: number; info: string | null; error: string | null }[]
  return new Map(rows.map((r) => [r.file, { ...r, info: r.info ? (JSON.parse(r.info) as MediaInfo) : null }]))
}

export function saveProbe(row: ProbeRow): void {
  encodeDb().prepare(`
    INSERT INTO encode_probes (file, size, mtime, info, error) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(file) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, info = excluded.info, error = excluded.error
  `).run(row.file, row.size, row.mtime, row.info ? JSON.stringify(row.info) : null, row.error)
}

// ===== 設定 =====

export function loadSettings(): EncodeSettings {
  const row = encodeDb().prepare("SELECT value FROM encode_settings WHERE key = 'settings'").get() as { value: string } | undefined
  return row ? parseSettings(row.value)! : defaultEncodeSettings
}

export function saveSettings(settings: EncodeSettings): void {
  setValue("settings", JSON.stringify(settings))
}

function setValue(key: string, value: string) {
  encodeDb().prepare(`
    INSERT INTO encode_settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

function getValue(key: string): string | null {
  const row = encodeDb().prepare("SELECT value FROM encode_settings WHERE key = ?").get(key) as { value: string } | undefined
  return row?.value ?? null
}

// ===== ワーカーの生存確認 (server / pc など。state は画面に出す一言) =====

export type WorkerBeat = { name: string; at: number; state: string }

export function writeHeartbeat(name: string, state: string): void {
  setValue(`worker_heartbeat:${name}`, JSON.stringify({ at: Date.now(), state }))
}

export function readHeartbeats(): WorkerBeat[] {
  const rows = encodeDb().prepare("SELECT key, value FROM encode_settings WHERE key LIKE 'worker_heartbeat:%'").all() as { key: string; value: string }[]
  return rows.map((r) => {
    try {
      const v = JSON.parse(r.value) as { at: number; state: string }
      return { name: r.key.slice("worker_heartbeat:".length), at: v.at, state: v.state }
    } catch {
      return { name: r.key.slice("worker_heartbeat:".length), at: 0, state: "" }
    }
  })
}

export function getMarker(key: string): number {
  return Number(getValue(key)) || 0
}

export function setMarker(key: string, value: number): void {
  setValue(key, String(value))
}

// ワーカーを使ってよい期限 (encode_settings の worker_until:<名前>、ミリ秒。0 なら期限なし)
export function workerDeadline(name: string): number {
  return getMarker(`worker_until:${name}`)
}

export function pastDeadline(name: string, now = Date.now()): boolean {
  const until = workerDeadline(name)
  return until > 0 && now >= until
}

// 自動で起こさない印 (wake_sent_at をずっと先にする)
export const NEVER_WAKE = 4102444800000

// 期限を過ぎたワーカーを止める: 新しいジョブを渡さない・処理中のジョブを待ちに戻す・自動で起こさない (1回だけ)
export function enforceDeadline(name: string, now = Date.now()): number | null {
  const until = workerDeadline(name)
  if (!(until > 0 && now >= until) || getMarker(`worker_until_done:${name}`) >= until) return null
  setMarker(`worker_paused:${name}`, 1)
  setMarker("wake_sent_at", NEVER_WAKE)
  const requeued = requeueJobsOf(name)
  setMarker(`worker_until_done:${name}`, until)
  return requeued
}
