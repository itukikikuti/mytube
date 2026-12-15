import fs from "node:fs"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { Hono, type Context } from "hono"
import { serveStatic } from "@hono/node-server/serve-static"
import { completeJob, completeVerify, repairText } from "./complete.js"
import type { VerifyOutcome } from "./check.js"
import {
  appendLog, cancelAllQueued, pastDeadline, workerDeadline, claimNextJob, countQueued, countRunning, enqueueJob, enqueueNewJobs, finishJob, getJob, getMarker, listJobs, listProbes,
  loadSettings, readHeartbeats, requestCancel, retryJob, saveSettings, updateProgress, writeHeartbeat, type Job, type ProbeRow,
  nextPlayCheck, noteRejected, savePlayCheck,
} from "./db.js"
import { VERIFY_LABELS, verifyStatus, type PlayCheck } from "./verify.js"
import { encodePathSegments, sendFile } from "./files.js"
import { escapeHtml, formatDuration, formatSize } from "./html.js"
import type { EncodeOutcome } from "./pipeline.js"
import { BASE_FILE } from "./repair.js"
import { encodeSettingsSchema, type EncodeSettings } from "./settings.js"
import { keepRejected, listUploadFiles, loadNasClasses, localSourceFor, mediaPath, moveToRejected, sourcePath, workDirFor, type NasClass } from "./sources.js"

// エンコード確認画面 (/encode)。既存の一覧・DB とは独立している
export const encodeApp = new Hono()

encodeApp.get("/", serveStatic({ path: "./static/encode.html" }))

const STATUS_LABELS: Record<string, string> = {
  none: "未登録",
  queued: "待ち",
  running: "実行中",
  done: "完了",
  failed: "失敗",
  canceled: "キャンセル",
}

const WORKER_LABELS: Record<string, string> = { server: "サーバー", "server-prep": "サーバー (準備)", pc: "PC" }

function workerLabel(name: string | null | undefined) {
  return name ? WORKER_LABELS[name] ?? name : ""
}

function formatElapsed(ms: number): string {
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return `${h}時間${m}分`
  if (m) return `${m}分${s % 60}秒`
  return `${s}秒`
}

function percentOf(from: number, to: number): string {
  return `${((to / from) * 100).toFixed(1)}%`
}

function mediaUrl(file: string) {
  return `/encode/media/${encodePathSegments(file)}`
}

function shortName(file: string) {
  return file.replace(/^(upload|videos)\//, "")
}

// ===== 結果の一言 (一覧・詳細) =====
function methodText(job: Job): string {
  const r = job.result
  if (!r) return ""
  if (r.decision === "encoded") return `AV1 CRF ${r.crf}${r.repairs.length ? ` (${repairText(r.repairs)}してから)` : ""}`
  if (r.decision === "repaired") return repairText(r.repairs)
  return "元のまま"
}

function resultSummary(job: Job): string {
  const r = job.result
  if (!r) return ""
  const parts: string[] = []
  const cls = r.decision === "original" ? "encode-decision-original" : "encode-decision-encoded"
  const v = verifyStatus(r.decision, r.verify)
  // やり直し待ち・やり直し中 (前の結果を _rejected/ に移した) は不合格と出す。終わったジョブは結果の検査で決める
  // (終わったジョブの rejectedFile は、採用しなかったエンコード結果を移した記録のこともある)
  if (r.rejectedFile && job.status !== "done") v.status = "fail"
  parts.push(`<span class="encode-verify" data-verify="${v.status}" title="${escapeHtml(v.notes.join(" / "))}">${VERIFY_LABELS[v.status]}</span>`)
  parts.push(`<span class="${cls}">${escapeHtml(methodText(job))}</span>`)
  if (r.outputSize) parts.push(`<span>${formatSize(r.sourceSize)} → <strong>${formatSize(r.outputSize)}</strong> (${percentOf(r.sourceSize, r.outputSize)})</span>`)
  else parts.push(`<span>${formatSize(r.sourceSize)}</span>`)
  if (r.decision !== "encoded" && r.crf) parts.push(`<span>CRF ${r.crf}${r.estimate ? ` 見込み ${(r.estimate * 100).toFixed(0)}%` : ""}</span>`)
  parts.push(`<span>${formatElapsed(job.elapsedMs)}${r.worker ? ` (${escapeHtml(workerLabel(r.worker))})` : ""}</span>`)
  return `<div class="encode-item-result">${parts.join("")}</div><div class="encode-item-reason">${escapeHtml(r.reason)}</div>`
}

// 見比べを開くボタン (詳細だけでも開ける)
function compareButton(job: Job, fps: number) {
  const encodedSrc = job.result?.outputFile ? mediaUrl(job.result.outputFile) : ""
  return `
    <button type="button" class="encode-btn" data-compare-open
      data-encoded-src="${escapeHtml(encodedSrc)}"
      data-original-src="${escapeHtml(mediaUrl(job.file))}"
      data-fps="${fps}"
      data-detail-url="/encode/jobs/${job.id}">${encodedSrc ? "確認" : "詳細"}</button>
  `
}

function jobButtons(job: Job, fps: number): string {
  const buttons: string[] = []
  if (job.status === "queued" || job.status === "running") {
    buttons.push(`<button type="button" class="encode-btn" hx-post="/encode/jobs/${job.id}/cancel" hx-swap="none" ${job.cancelRequested ? "disabled" : ""}>キャンセル</button>`)
  } else {
    buttons.push(`<button type="button" class="encode-btn" hx-post="/encode/jobs/${job.id}/retry" hx-swap="none" hx-confirm="もう一度処理しますか？ (前回の結果は上書きされます)">${job.status === "done" ? "やり直す" : "再試行"}</button>`)
  }
  buttons.push(compareButton(job, fps))
  return buttons.join("")
}

function addButton(file: string): string {
  return `<button type="button" class="encode-btn encode-btn-primary" hx-post="/encode/jobs" hx-vals='${escapeHtml(JSON.stringify({ file }))}' hx-swap="none">追加</button>`
}

function statusBadge(job: Job | undefined): string {
  const status = job?.status ?? "none"
  let text = (job?.kind === "verify" && status !== "done" ? "確かめ直し " : "") + STATUS_LABELS[status]
  if (job && status === "running") text += ` ${escapeHtml(job.stage)} ${Math.floor(job.progress * 100)}%${job.worker ? ` (${escapeHtml(workerLabel(job.worker))})` : ""}`
  if (job && status === "queued") text += job.phase === "encode" ? " (準備済み)" : ""
  return `<span class="encode-status" data-status="${status}">${text}</span>`
}

function jobItem(job: Job, meta: string, fps: number): string {
  const active = job.status === "running" || job.status === "queued"
  return `
    <div class="encode-item">
      <div>
        <p class="encode-item-name">${escapeHtml(shortName(job.file))}</p>
        <div class="encode-item-meta">${statusBadge(job)}${meta}</div>
        ${resultSummary(job)}
        ${job.status === "failed" && job.error ? `<div class="encode-item-reason">${escapeHtml(job.error.split("\n")[0])}</div>` : ""}
      </div>
      <div class="encode-item-actions">${jobButtons(job, fps)}</div>
      ${active ? `<div class="encode-progress"><div style="width: ${(job.status === "running" ? job.progress * 100 : 0).toFixed(1)}%"></div></div>` : ""}
    </div>
  `
}

function classMeta(c: NasClass | undefined): string {
  if (!c) return `<span>未分類</span>`
  const reason = [c.web, c.ts].filter(Boolean).join(" ")
  return `<span class="encode-cat">${escapeHtml(c.cat)}</span><span>${formatDuration(c.duration)}</span><span>${escapeHtml(c.vcodec)} ${c.width}×${c.height} ${Math.round(c.fps * 100) / 100}fps ${c.videoKbps}kbps</span>${reason ? `<span>${escapeHtml(reason)}</span>` : ""}`
}

function probeMeta(probe: ProbeRow | undefined): string {
  if (!probe) return `<span>解析待ち</span>`
  if (!probe.info) return `<span>解析失敗: ${escapeHtml(probe.error ?? "")}</span>`
  const { info } = probe
  const parts = [`<span>${formatDuration(info.duration)}</span>`]
  if (info.video) parts.push(`<span>${escapeHtml(info.video.codec)} ${info.video.width}×${info.video.height} ${Math.round(info.video.avgFps * 100) / 100}fps</span>`)
  parts.push(`<span>${info.audios.length ? info.audios.map((a) => `${escapeHtml(a.codec)} ${a.channels}ch`).join(", ") : "音声なし"}</span>`)
  return parts.join("")
}

// ===== 上の集計 (本数・状態・ワーカー) =====
function summaryHtml(jobs: Job[]): string {
  const counts: Record<string, number> = {}
  for (const job of jobs) counts[job.status] = (counts[job.status] ?? 0) + 1
  const done = jobs.filter((j) => j.status === "done" && j.result)
  const totalSource = done.reduce((s, j) => s + j.result!.sourceSize, 0)
  const totalFinal = done.reduce((s, j) => s + (j.result!.outputSize ?? j.result!.sourceSize), 0)
  const byDecision: Record<string, number> = {}
  for (const j of done) byDecision[j.result!.decision] = (byDecision[j.result!.decision] ?? 0) + 1
  const workers = readHeartbeats().filter((b) => b.name !== "server-prep").map((b) => {
    const alive = Date.now() - b.at < 90_000
    return `${workerLabel(b.name)} ${alive ? b.state || "稼働中" : `停止中 (最終 ${new Date(b.at).toLocaleString("ja-JP")})`}`
  })
  return [
    `ジョブ ${jobs.length} 件`,
    ...["running", "queued", "done", "failed", "canceled"].filter((s) => counts[s]).map((s) => `${STATUS_LABELS[s]} ${counts[s]}`),
    done.length ? `完了の内訳: AV1 ${byDecision.encoded ?? 0} / 直しただけ ${byDecision.repaired ?? 0} / 元のまま ${byDecision.original ?? 0}` : "",
    totalSource ? `完了分 ${formatSize(totalSource)} → ${formatSize(totalFinal)} (${percentOf(totalSource, totalFinal)})` : "",
    workers.length ? `ワーカー: ${workers.join("、")}` : "⚠ ワーカーの記録なし",
  ].filter(Boolean).join("・")
}

// ===== ジョブの一覧 =====
const JOB_LIMIT = 300

encodeApp.get("/list", (c) => {
  const filter = c.req.query("status") ?? "all"
  const jobs = listJobs()
  const probes = listProbes()
  const classes = loadNasClasses()
  const rank: Record<string, number> = { running: 0, queued: 1, failed: 2, done: 3, canceled: 4 }
  const shown = jobs
    .filter((j) => filter === "all" || (filter === "active" ? j.status === "running" || j.status === "queued" : j.status === filter))
    .sort((a, b) => rank[a.status] - rank[b.status] || (a.status === "queued" ? a.createdAt - b.createdAt || a.id - b.id : (b.finishedAt ?? 0) - (a.finishedAt ?? 0)))
  const items = shown.slice(0, JOB_LIMIT).map((job) => {
    const isVideos = job.file.startsWith("videos/")
    const cls = isVideos ? classes.get(shortName(job.file)) : undefined
    const probe = isVideos ? undefined : probes.get(job.file)
    const fps = cls?.fps || probe?.info?.video?.avgFps || 30
    return jobItem(job, `<span>${isVideos ? "NAS" : "upload"}</span>${isVideos ? classMeta(cls) : probeMeta(probe)}`, fps)
  })
  return c.html(`
    <div id="encode-summary" hx-swap-oob="true">${escapeHtml(summaryHtml(jobs))}</div>
    ${items.length ? items.join("") : `<p class="encode-empty">ジョブがありません。「NAS」「upload」から追加してください</p>`}
    ${shown.length > JOB_LIMIT ? `<p class="encode-empty">ほか ${shown.length - JOB_LIMIT} 件</p>` : ""}
  `)
})

// ===== NAS (Videos の直下) =====
type NasFilter = { cat: string; reason: string; res: string; job: string; q: string; sort: string }

function nasFilter(source: Record<string, unknown>): NasFilter {
  const s = (k: string) => (typeof source[k] === "string" ? (source[k] as string) : "")
  return { cat: s("cat") || "A", reason: s("reason"), res: s("res"), job: s("job") || "none", q: s("q").trim(), sort: s("sort") || "class" }
}

const RES_RANGES: Record<string, [number, number]> = { "400": [0, 400], "480": [401, 576], "720": [577, 800], "1080": [801, 1100], "2160": [1101, 99999] }

function nasMatches(f: NasFilter, jobs: Map<string, Job>): { name: string; cls: NasClass | undefined; job: Job | undefined }[] {
  const classes = loadNasClasses()
  // NAS は読まず、分類の一覧 (調査時の全本) から出す
  const rows = [...classes.keys()].map((name) => ({ name, cls: classes.get(name), job: jobs.get(`videos/${name}`) }))
  const q = f.q.toLowerCase()
  const filtered = rows.filter(({ name, cls, job }) => {
    if (f.cat === "none" ? cls : f.cat !== "all" && cls?.cat !== f.cat) return false
    if (f.reason) {
      const text = `${cls?.web ?? ""} ${cls?.ts ?? ""}`
      if (f.reason === "ptsdts" && !text.includes("pts=dts")) return false
      if (f.reason === "dup" && !text.includes("pts重複")) return false
      if (f.reason === "mkv" && !text.includes("mkv")) return false
      if (f.reason === "mpeg4" && !text.includes("mpeg4")) return false
    }
    if (f.res) {
      const range = RES_RANGES[f.res]
      const short = cls ? Math.min(cls.width, cls.height) : -1
      if (!range || short < range[0] || short > range[1]) return false
    }
    if (f.job === "none" && job) return false
    if (f.job === "has" && !job) return false
    if (q && !name.toLowerCase().includes(q)) return false
    return true
  })
  const sorters: Record<string, (a: (typeof rows)[number], b: (typeof rows)[number]) => number> = {
    class: (a, b) => (a.cls?.order ?? 1e9) - (b.cls?.order ?? 1e9),
    short: (a, b) => (a.cls?.duration ?? 1e9) - (b.cls?.duration ?? 1e9),
    long: (a, b) => (b.cls?.duration ?? 0) - (a.cls?.duration ?? 0),
    big: (a, b) => (b.cls?.size ?? 0) - (a.cls?.size ?? 0),
    name: (a, b) => a.name.localeCompare(b.name, "ja"),
  }
  return filtered.sort(sorters[f.sort] ?? sorters.class)
}

const NAS_LIMIT = 200

encodeApp.get("/nas", (c) => {
  const f = nasFilter(c.req.query())
  const jobs = new Map(listJobs().map((j) => [j.file, j]))
  const rows = nasMatches(f, jobs)
  const total = rows.reduce((s, r) => s + (r.cls?.size ?? 0), 0)
  const hours = rows.reduce((s, r) => s + (r.cls?.duration ?? 0), 0) / 3600
  const addable = rows.filter((r) => !r.job).length
  const items = rows.slice(0, NAS_LIMIT).map(({ name, cls, job }) => {
    const file = `videos/${name}`
    if (job) return jobItem(job, `${classMeta(cls)}<span>${cls ? formatSize(cls.size) : ""}</span>`, cls?.fps || 30)
    return `
      <div class="encode-item">
        <div>
          <p class="encode-item-name">${escapeHtml(name)}</p>
          <div class="encode-item-meta">${statusBadge(undefined)}${classMeta(cls)}<span>${cls ? formatSize(cls.size) : ""}</span></div>
        </div>
        <div class="encode-item-actions">${addButton(file)}</div>
      </div>
    `
  })
  const vals = escapeHtml(JSON.stringify(f))
  return c.html(`
    <div class="encode-nas-summary">
      <span>${rows.length} 本・${formatSize(total)}・${hours.toFixed(1)} 時間 (分類の調査時の値)</span>
      <button type="button" class="encode-btn encode-btn-primary" hx-post="/encode/nas/enqueue" hx-vals='${vals}' hx-swap="none"
        hx-confirm="絞り込んだ ${addable} 本 (ジョブの無いもの) をまとめて待ちに入れますか？" ${addable ? "" : "disabled"}>まとめて追加 (${addable} 本)</button>
    </div>
    ${items.join("") || `<p class="encode-empty">当てはまる動画がありません</p>`}
    ${rows.length > NAS_LIMIT ? `<p class="encode-empty">先頭 ${NAS_LIMIT} 本を表示 (ほか ${rows.length - NAS_LIMIT} 本)</p>` : ""}
  `)
})

encodeApp.post("/nas/enqueue", async (c) => {
  const f = nasFilter(await c.req.parseBody())
  const jobs = new Map(listJobs().map((j) => [j.file, j]))
  const files = nasMatches(f, jobs).filter((r) => !r.job).map((r) => `videos/${r.name}`)
  enqueueNewJobs(files)
  return changed(c)
})

// ===== upload =====
encodeApp.get("/upload", (c) => {
  const files = listUploadFiles()
  const probes = listProbes()
  const jobs = new Map(listJobs().map((j) => [j.file, j]))
  const items = files.map((file) => {
    const key = `upload/${file.name}`
    const job = jobs.get(key)
    const probe = probes.get(key)
    const meta = `<span>${formatSize(file.size)}</span>${probeMeta(probe)}`
    if (job) return jobItem(job, meta, probe?.info?.video?.avgFps ?? 30)
    return `
      <div class="encode-item">
        <div>
          <p class="encode-item-name">${escapeHtml(file.name)}</p>
          <div class="encode-item-meta">${statusBadge(undefined)}${meta}</div>
        </div>
        <div class="encode-item-actions">${addButton(key)}</div>
      </div>
    `
  })
  const addable = files.filter((f) => !jobs.has(`upload/${f.name}`)).length
  return c.html(`
    <div class="encode-nas-summary">
      <span>upload に ${files.length} 本</span>
      <button type="button" class="encode-btn encode-btn-primary" hx-post="/encode/jobs" hx-vals='{"all": "upload"}' hx-swap="none"
        hx-confirm="ジョブの無い ${addable} 本をまとめて待ちに入れますか？" ${addable ? "" : "disabled"}>まとめて追加 (${addable} 本)</button>
    </div>
    ${items.join("") || `<p class="encode-empty">upload フォルダに動画がありません</p>`}
  `)
})

// ===== ジョブ操作 (結果は一覧・詳細のポーリングに任せ、すぐ反映させるためにイベントを返す) =====
function changed(c: Context) {
  c.header("HX-Trigger", "encode-changed")
  return c.body(null, 204)
}

encodeApp.post("/jobs", async (c) => {
  const form = await c.req.parseBody()
  if (form.all === "upload") {
    enqueueNewJobs(listUploadFiles().map((f) => `upload/${f.name}`))
    return changed(c)
  }
  const file = typeof form.file === "string" ? form.file : ""
  const src = sourcePath(file)
  if (!src || !fs.existsSync(src)) return c.text("ファイルが見つかりません", 404)
  enqueueJob(file)
  return changed(c)
})

encodeApp.post("/jobs/:id{[0-9]+}/cancel", (c) => {
  requestCancel(Number(c.req.param("id")))
  return changed(c)
})

encodeApp.post("/jobs/:id{[0-9]+}/retry", (c) => {
  retryJob(Number(c.req.param("id")))
  return changed(c)
})

encodeApp.post("/jobs/cancel-queued", (c) => {
  cancelAllQueued()
  return changed(c)
})

// ===== 詳細 (確認モーダルの右側) =====
function detailRows(job: Job): string {
  const rows: [string, string][] = []
  const p = job.prepared
  const r = job.result
  if (p) {
    const s = p.source
    rows.push(["元動画", `${escapeHtml(s.formatName)} / ${escapeHtml(s.codec)} ${s.width}×${s.height} ${s.fps.toFixed(2)}fps${s.videoBitRate ? ` ${Math.round(s.videoBitRate / 1000)}kbps` : ""} / ${formatDuration(s.duration)} / ${formatSize(p.sourceSize)}<br>音声: ${escapeHtml(s.audio.join(", ") || "なし")}`])
    rows.push(["準備", p.mustEncode ? `必ずエンコード: ${escapeHtml(p.mustEncode)}` : p.repairs.length ? `${escapeHtml(repairText(p.repairs))} (${formatSize(p.baseSize)})${p.notes.length ? `<br>${escapeHtml(p.notes.join(" / "))}` : ""}` : "直すところなし"])
    if (p.timestampProblem) rows.push(["元の時刻", escapeHtml(p.timestampProblem)])
  }
  if (r) {
    rows.push(["直し方", `<strong>${escapeHtml(methodText(job))}</strong>`])
    const v = verifyStatus(r.decision, r.verify)
    if (r.rejectedFile) v.status = "fail"
    const vf = r.verify?.frames
    const vm = r.verify?.vmaf
    const vp = r.verify?.play
    rows.push(["検査", [
      `<strong class="encode-verify" data-verify="${v.status}">${VERIFY_LABELS[v.status]}</strong>${v.notes.length ? ` (${escapeHtml(v.notes.join(" / "))})` : ""}`,
      vf ? `フレームの比較${r.decision === "repaired" ? "" : " (途中の直したもの。AV1 の結果の合否には使わない)"}: 元 ${vf.source} 枚 / ${r.decision === "repaired" ? "結果" : "直したもの"} ${vf.output} 枚、元にあって無い ${vf.missing} 枚、増えた ${vf.extra} 枚 → ${vf.ok ? "合格" : "合わない"}` : "",
      r.verify?.frameDiff ? `全コマの比較 (元と結果、${r.verify.frameDiff.size ?? "80x45"}): ${r.verify.frameDiff.frames} コマ、PSNR 平均 ${r.verify.frameDiff.mean.toFixed(1)} / 最低 ${r.verify.frameDiff.minPsnr.toFixed(1)} dB${r.verify.frameDiff.cellMin !== undefined ? `、8x4 のマスの一番悪いところ 最低 ${r.verify.frameDiff.cellMin.toFixed(1)} dB` : ""}、壊れたコマ ${r.verify.frameDiff.bad} 枚 → ${VERIFY_LABELS[r.verify.frameDiff.status]}` : "",
      vm ? `全体の VMAF: 平均 ${vm.mean.toFixed(2)} / 下位1% ${vm.p1.toFixed(2)} / 最小 ${vm.min.toFixed(2)} / 一番低い1秒 ${vm.worst.toFixed(2)} (${formatDuration(vm.worstAt)}) → ${VERIFY_LABELS[vm.status]}` : "",
      vp ? `再生 (Chrome): ${vp.ok ? "合格" : "不合格"} ${vp.positions.map((p) => `${formatDuration(p.s)}${p.ok ? "○" : "×"}`).join(" ")}${vp.error ? ` ${escapeHtml(vp.error)}` : ""}` : "",
      r.rejectedFile ? `不合格のため結果を ${escapeHtml(r.rejectedFile)} に移した (採用しない)` : "",
    ].filter(Boolean).join("<br>")])
    rows.push(["理由", escapeHtml(r.reason)])
    rows.push(["サイズ", r.outputSize ? `${formatSize(r.sourceSize)} → ${formatSize(r.outputSize)} (${percentOf(r.sourceSize, r.outputSize)})` : `${formatSize(r.sourceSize)} (出力なし)`])
    if (r.trials?.length) rows.push(["探索", r.trials.map((t) => `CRF ${t.crf}: VMAF ${t.vmaf.toFixed(2)} 見込み ${(t.estimate * 100).toFixed(0)}%`).join("<br>")])
    rows.push(["所要時間", `${formatElapsed(job.elapsedMs)}${r.worker ? ` (${escapeHtml(workerLabel(r.worker))})` : ""}`])
    if (r.timings) rows.push(["内訳", Object.entries(r.timings).map(([k, v]) => `${escapeHtml(k)} ${formatElapsed(v * 1000)}`).join(" / ")])
    if (r.frames) rows.push(["フレーム数", `元 ${r.frames.source} / 結果 ${r.frames.encoded}`])
    if (r.outputFile) rows.push(["出力", escapeHtml(r.outputFile)])
  }
  return rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")
}

function settingsSummary(s: EncodeSettings): string {
  return `VMAF ${s.targetQuality} (${s.sampleSeconds}秒のサンプルの平均) を満たす一番大きい CRF (${s.crfMin}〜${s.crfMax})、見込み ${Math.round(s.shrinkRatio * 100)}% 以下ならエンコード。SVT-AV1 preset ${s.preset}、10bit、${s.svtParams || "追加なし"}、短辺 ${s.maxShortSide} まで、${s.maxFps}fps まで。音声 ${s.audioMaxKbps}k まで`
}

encodeApp.get("/jobs/:id{[0-9]+}", (c) => {
  const job = getJob(Number(c.req.param("id")))
  if (!job) return c.notFound()
  const active = job.status === "running" || job.status === "queued"
  return c.html(`
    <div class="encode-detail" hx-get="/encode/jobs/${job.id}" hx-trigger="${active ? "every 3s, " : ""}encode-changed from:body" hx-swap="outerHTML">
      <h2>${escapeHtml(shortName(job.file))}</h2>
      <div class="encode-detail-actions">
        ${statusBadge(job)}
        ${active
          ? `<button type="button" class="encode-btn" hx-post="/encode/jobs/${job.id}/cancel" hx-swap="none">キャンセル</button>`
          : `<button type="button" class="encode-btn" hx-post="/encode/jobs/${job.id}/retry" hx-swap="none" hx-confirm="もう一度処理しますか？">${job.status === "done" ? "やり直す" : "再試行"}</button>`}
      </div>
      ${job.error ? `<p>${escapeHtml(job.error)}</p>` : ""}
      <dl>${detailRows(job)}</dl>
      ${job.settings ? `<h3>設定</h3><p>${escapeHtml(settingsSummary(job.settings))}</p>` : ""}
      <h3>ログ</h3>
      <pre class="encode-log">${escapeHtml(job.log || "(まだありません)")}</pre>
    </div>
  `)
})

// ===== 設定 =====
const SETTING_FIELDS: { key: keyof EncodeSettings; label: string; hint: string }[] = [
  { key: "targetQuality", label: "目標の VMAF", hint: "元と比べたサンプルの VMAF 平均。これを満たす一番大きい CRF を探す" },
  { key: "crfMin", label: "CRF 下限", hint: "ここでも目標に届かなければ元のまま (再生できない形式は必ずエンコード)" },
  { key: "crfMax", label: "CRF 上限", hint: "" },
  { key: "shrinkRatio", label: "エンコードする見込みの大きさ", hint: "見込み・実際の大きさ (音声も含めた全体) が元のこの倍率以下ならエンコード (0.9 = 90%)" },
  { key: "preset", label: "SVT-AV1 プリセット", hint: "小さいほど遅く高圧縮。探索も本番も同じ" },
  { key: "sampleSeconds", label: "サンプルの長さ (秒)", hint: "全体から1秒ずつ均等に集める" },
  { key: "svtParams", label: "SVT-AV1 追加パラメータ", hint: "例: tune=0 (見た目の画質向け)" },
  { key: "audioMaxKbps", label: "音声の上限 kbps", hint: "これ以下の aac/opus/mp3 はそのまま、それ以外は Opus。ステレオまで" },
  { key: "maxShortSide", label: "解像度の上限 (短辺)", hint: "" },
  { key: "maxFps", label: "fps の上限", hint: "" },
]

function settingsForm(settings: EncodeSettings, message = "") {
  const fields = SETTING_FIELDS.map((f) => {
    const value = String(settings[f.key])
    return `<label>${f.label}<input name="${f.key}" value="${escapeHtml(value)}"${typeof settings[f.key] === "number" ? ` inputmode="decimal"` : ""}>${f.hint ? `<small>${f.hint}</small>` : ""}</label>`
  }).join("")
  return `
    <form class="encode-settings-form" hx-post="/encode/settings" hx-swap="outerHTML">
      ${fields}
      <div class="encode-settings-actions">
        <button type="submit" class="encode-btn encode-btn-primary">保存</button>
        <button type="button" class="encode-btn" hx-post="/encode/settings/reset" hx-target="closest form" hx-swap="outerHTML" hx-confirm="既定値に戻しますか？">既定値に戻す</button>
        <button type="button" class="encode-btn" hx-post="/encode/jobs/cancel-queued" hx-swap="none" hx-confirm="待ちのジョブを全部キャンセルしますか？ (実行中のものはそのまま)">待ちを全部キャンセル</button>
        <span>${escapeHtml(message || "変更は次に始めるジョブから使われます")}</span>
      </div>
    </form>
  `
}

encodeApp.get("/settings", (c) => c.html(settingsForm(loadSettings())))

encodeApp.post("/settings", async (c) => {
  const parsed = encodeSettingsSchema.safeParse(await c.req.parseBody())
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const label = SETTING_FIELDS.find((f) => f.key === issue.path[0])?.label ?? String(issue.path[0])
    return c.html(settingsForm(loadSettings(), `保存できません: ${label} の値が不正です`))
  }
  if (parsed.data.crfMin > parsed.data.crfMax) {
    return c.html(settingsForm(loadSettings(), "保存できません: CRF 下限が上限より大きいです"))
  }
  saveSettings(parsed.data)
  return c.html(settingsForm(parsed.data, "保存しました"))
})

encodeApp.post("/settings/reset", (c) => {
  const settings = encodeSettingsSchema.parse({})
  saveSettings(settings)
  return c.html(settingsForm(settings, "既定値に戻しました"))
})

// 元動画・結果の配信 (Range 対応)。upload/… encoded/… videos/…
encodeApp.get("/media/:path{.+}", (c) => {
  // param は Hono がデコード済み
  const file = mediaPath(c.req.param("path"))
  return file ? sendFile(c, file) : c.notFound()
})

// ===== デスクトップ PC のワーカー用の API (トークンが必要) =====
const WORKER_TOKEN = process.env.ENCODE_WORKER_TOKEN ?? ""

encodeApp.use("/worker/*", async (c, next) => {
  if (!WORKER_TOKEN || c.req.header("x-encode-token") !== WORKER_TOKEN) return c.json({ error: "forbidden" }, 403)
  const name = c.req.header("x-encode-worker") ?? ""
  if (!/^[a-z0-9-]{1,32}$/.test(name) || name.startsWith("server")) return c.json({ error: "bad worker name" }, 400)
  await next()
})

function workerName(c: Context) {
  return c.req.header("x-encode-worker")!
}

// ワーカーの持っている実行中のジョブ (無ければ null)
function ownedJob(c: Context): Job | null {
  const job = getJob(Number(c.req.param("id")))
  return job && job.status === "running" && job.phase === "encode" && job.worker === workerName(c) ? job : null
}

// PC が受け取るファイル: original = 元 (サーバーのコピー) / base = 直したもの / output = 確かめ直す結果
function workerFile(job: Job, what: string): string | null {
  if (what === "original") return localSourceFor(job.file, job.id)
  if (what === "base") return job.prepared?.base === "repaired" ? path.join(workDirFor(job.id), BASE_FILE) : null
  if (what === "output") return job.kind === "verify" && job.result?.outputFile ? mediaPath(job.result.outputFile) : null
  return null
}

function fileInfo(file: string | null) {
  return file && fs.existsSync(file) ? { size: fs.statSync(file).size, name: path.basename(file) } : null
}

// ワーカーを止めておく (encode_settings の worker_paused:<名前> が 1 のとき、新しいジョブ・再生の確認を渡さない)
// worker_until:<名前> (使ってよい期限) を過ぎたときも止める
function workerPaused(name: string) {
  return getMarker(`worker_paused:${name}`) > 0 || pastDeadline(name)
}

encodeApp.post("/worker/claim", (c) => {
  const name = workerName(c)
  if (workerPaused(name)) {
    // 期限を過ぎたときは、PC のワーカーに止まるように伝える (stop、stopAt = 期限)
    const deadline = pastDeadline(name) ? workerDeadline(name) : 0
    writeHeartbeat(name, deadline ? "期限を過ぎたので停止" : "停止中 (新しいジョブを取らない)")
    return c.json({ job: null, pending: 0, wakeSentAt: 0, paused: true, stop: deadline > 0, stopAt: deadline })
  }
  writeHeartbeat(name, "待機中")
  const job = claimNextJob("encode", name, loadSettings())
  if (!job) return c.json({ job: null, pending: countQueued() + countRunning("prepare"), wakeSentAt: getMarker("wake_sent_at") })
  const files = { original: fileInfo(workerFile(job, "original")), base: fileInfo(workerFile(job, "base")), output: fileInfo(workerFile(job, "output")) }
  if (!files.original || (job.prepared?.base === "repaired" && !files.base) || (job.kind === "verify" && !files.output)) {
    finishJob(job.id, "failed", { error: "準備したファイルがありません (再試行してください)", elapsedMs: job.elapsedMs })
    return c.json({ job: null, pending: countQueued(), wakeSentAt: 0 })
  }
  writeHeartbeat(name, `#${job.id} を処理中`)
  appendLog(job.id, `[${new Date().toLocaleString("ja-JP", { hour12: false })}] ${workerLabel(name)} が${job.kind === "verify" ? "確かめ直し" : "判定・エンコード"}を担当\n`)
  const old = job.result ? { decision: job.result.decision, reason: job.result.reason, prepNotes: job.result.prepNotes ?? [] } : null
  return c.json({ job: { id: job.id, file: job.file, kind: job.kind, settings: job.settings, prepared: job.prepared, files, old }, pending: 0 })
})

encodeApp.get("/worker/jobs/:id{[0-9]+}/source", (c) => {
  const job = ownedJob(c)
  const file = job && workerFile(job, c.req.query("what") ?? "original")
  return file ? sendFile(c, file) : c.json({ error: "not yours" }, 409)
})

encodeApp.post("/worker/jobs/:id{[0-9]+}/progress", async (c) => {
  const job = ownedJob(c)
  if (!job) return c.json({ error: "not yours" }, 409)
  const body = (await c.req.json()) as { stage?: string; progress?: number; log?: string }
  if (body.log) appendLog(job.id, body.log)
  updateProgress(job.id, job.worker!, String(body.stage ?? "").slice(0, 200), Math.max(0, Math.min(1, Number(body.progress) || 0)), job.elapsedMs)
  writeHeartbeat(job.worker!, `#${job.id} を処理中`)
  return c.json({ cancel: job.cancelRequested })
})

encodeApp.put("/worker/jobs/:id{[0-9]+}/output", async (c) => {
  const job = ownedJob(c)
  if (!job) return c.json({ error: "not yours" }, 409)
  const body = c.req.raw.body
  if (!body) return c.json({ error: "empty" }, 400)
  const dest = path.join(workDirFor(job.id), `remote-output.mp4`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(body as never), fs.createWriteStream(dest))
  const expected = Number(c.req.header("content-length"))
  if (expected && fs.statSync(dest).size !== expected) {
    fs.rmSync(dest, { force: true })
    return c.json({ error: "size mismatch" }, 400)
  }
  return c.json({ ok: true })
})

// PC が検査で採用しなかったエンコード結果: 受け取って、消さずに _rejected/ へ移す (戻り値 file = 移した先)
encodeApp.put("/worker/jobs/:id{[0-9]+}/rejected", async (c) => {
  const job = ownedJob(c)
  if (!job) return c.json({ error: "not yours" }, 409)
  const body = c.req.raw.body
  if (!body) return c.json({ error: "empty" }, 400)
  const dest = path.join(workDirFor(job.id), `remote-rejected-${Date.now()}.mp4`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(body as never), fs.createWriteStream(dest))
  const expected = Number(c.req.header("content-length"))
  if (expected && fs.statSync(dest).size !== expected) {
    // 途中までしか届いていないもの (PC にはまだ元がある)
    fs.rmSync(dest, { force: true })
    return c.json({ error: "size mismatch" }, 400)
  }
  try {
    const kept = await keepRejected(job.file, dest)
    if (!kept) return c.json({ error: "no file" }, 500)
    appendLog(job.id, `[${new Date().toLocaleString("ja-JP", { hour12: false })}] 採用しなかったエンコード結果を ${kept.file} に移した (消さない)\n`)
    noteRejected(job.id, kept.file)
    return c.json({ file: kept.file })
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})

encodeApp.post("/worker/jobs/:id{[0-9]+}/finish", async (c) => {
  const job = ownedJob(c)
  if (!job) return c.json({ error: "not yours" }, 409)
  const body = (await c.req.json()) as { status: "done" | "failed" | "canceled"; outcome?: Omit<EncodeOutcome, "output">; verify?: VerifyOutcome; error?: string; elapsedMs?: number; log?: string }
  if (body.log) appendLog(job.id, body.log)
  const elapsedMs = job.elapsedMs + (Number(body.elapsedMs) || 0)
  writeHeartbeat(job.worker!, "待機中")
  // 確かめ直しの結果 (outcome は無い)
  if (job.kind === "verify" && body.verify) {
    try {
      const said = await completeVerify(job, body.verify, job.worker!, Number(body.elapsedMs) || 0)
      appendLog(job.id, `[${new Date().toLocaleString("ja-JP", { hour12: false })}] 確かめ直し: ${said}\n`)
      return c.json({ ok: true })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      finishJob(job.id, "failed", { error: message, elapsedMs })
      return c.json({ error: message }, 500)
    }
  }
  if (body.status !== "done" || !body.outcome) {
    finishJob(job.id, body.status === "canceled" ? "canceled" : "failed", { error: body.error ?? "PC のワーカーで失敗", elapsedMs })
    if (body.status === "canceled") fs.rmSync(workDirFor(job.id), { recursive: true, force: true })
    return c.json({ ok: true })
  }
  try {
    const remote = path.join(workDirFor(job.id), "remote-output.mp4")
    const result = await completeJob(job, body.outcome, body.outcome.decision === "encoded" ? remote : null, job.worker!, elapsedMs)
    appendLog(job.id, `[${new Date().toLocaleString("ja-JP", { hour12: false })}] 完了: ${result.reason}${result.outputFile ? ` → ${result.outputFile}` : ""}\n`)
    return c.json({ ok: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    finishJob(job.id, "failed", { error: message, elapsedMs })
    return c.json({ error: message }, 500)
  }
})

// ===== 再生の確認 (PC のワーカーが Chrome で行う) =====
encodeApp.post("/worker/playcheck/claim", (c) => {
  if (workerPaused(workerName(c))) return c.json({ job: null })
  const job = nextPlayCheck()
  if (!job?.result?.outputFile) return c.json({ job: null })
  return c.json({ job: { id: job.id, url: `/encode/media/${encodePathSegments(job.result.outputFile)}`, outputFile: job.result.outputFile, duration: job.prepared?.source.duration ?? 0 } })
})

encodeApp.post("/worker/playcheck/:id{[0-9]+}", async (c) => {
  const id = Number(c.req.param("id"))
  const job = getJob(id)
  const body = (await c.req.json()) as { outputFile: string; play: PlayCheck }
  if (!job?.result?.outputFile || job.result.outputFile !== body.outputFile) return c.json({ error: "stale" }, 409)
  const play: PlayCheck = { ok: !!body.play.ok, at: Date.now(), positions: (body.play.positions ?? []).slice(0, 20), error: body.play.error?.slice(0, 300) }
  // 再生できなければ採用しない: 結果を _rejected へ移す (消さない)
  const moved = play.ok ? undefined : (await moveToRejected(job.result.outputFile)) ?? undefined
  savePlayCheck(id, play, moved)
  appendLog(id, `[${new Date().toLocaleString("ja-JP", { hour12: false })}] 再生の確認 (Chrome): ${play.ok ? "合格" : `不合格${moved ? ` → ${moved.file} に移した` : ""}`} ${play.positions.map((p) => `${Math.round(p.s)}秒${p.ok ? "○" : "×"}${p.note ? `(${p.note})` : ""}`).join(" ")}${play.error ? ` ${play.error}` : ""}\n`)
  return c.json({ ok: true })
})
