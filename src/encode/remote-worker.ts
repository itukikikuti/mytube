// エンコード用ワーカー (デスクトップ PC 用。サーバーの Web の API を通して、サーバーのワーカーと同じ待ち行列から取り合う)
// PC は NAS に直接アクセスできないので、準備の済んだ元動画をサーバーから受け取り、結果をサーバーへ返す
// - 優先度は低め (BelowNormal。他の作業の邪魔をしない)。ジョブの間は PC がスリープしないようにする
// - 待ちが無くなったら、ほかの iris のセッション (SSH) や人が PC を使っていなければ休止する
// 環境変数: ENCODE_SERVER (例 http://10.0.0.99:3332)、ENCODE_WORKER_TOKEN、ENCODE_WORKER_NAME (既定 pc)、ENCODE_WORK_DIR、ENCODE_HIBERNATE (1 で休止する)
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { evaluateAndEncode, type EncodeOutcome, type JobContext } from "./pipeline.js"
import { CanceledError, run } from "./process.js"
import type { Prepared } from "./repair.js"
import type { EncodeSettings } from "./settings.js"

const SERVER = (process.env.ENCODE_SERVER ?? "http://10.0.0.99:3332").replace(/\/$/, "")
const TOKEN = process.env.ENCODE_WORKER_TOKEN ?? ""
const NAME = process.env.ENCODE_WORKER_NAME ?? "pc"
const WORK_DIR = path.resolve(process.env.ENCODE_WORK_DIR ?? "work")
const HIBERNATE = process.env.ENCODE_HIBERNATE === "1"
const POLL_MS = 30_000
// 待ちが無い状態がこれだけ続いたら休止を考える
const IDLE_BEFORE_SLEEP_MS = 10 * 60_000
// 人が PC を触っていない時間がこれ以上なら休止してよい
const CONSOLE_IDLE_MINUTES = 15

type ClaimedJob = { id: number; file: string; settings: EncodeSettings; prepared: Prepared; sourceSize: number; sourceName: string }

function timestamp() {
  return new Date().toLocaleString("ja-JP", { hour12: false })
}

async function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set("x-encode-token", TOKEN)
  headers.set("x-encode-worker", NAME)
  return fetch(`${SERVER}/encode/worker${pathname}`, { ...init, headers })
}

async function postJson<T>(pathname: string, body: unknown): Promise<{ status: number; data: T | null }> {
  const res = await api(pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, data: text ? (JSON.parse(text) as T) : null }
}

// 結果のファイルをサーバーへ送る (大きいのでストリームで)
function putFile(pathname: string, file: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${SERVER}/encode/worker${pathname}`)
    const req = http.request(url, {
      method: "PUT",
      signal,
      headers: { "x-encode-token": TOKEN, "x-encode-worker": NAME, "content-type": "video/mp4", "content-length": fs.statSync(file).size },
    }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`結果を送れませんでした (${res.statusCode} ${text})`))))
    })
    req.on("error", reject)
    fs.createReadStream(file).on("error", reject).pipe(req)
  })
}

// ジョブの間、PC がスリープしないようにする (SetThreadExecutionState を持ち続ける PowerShell)
function keepAwake(): ChildProcess | null {
  if (process.platform !== "win32") return null
  const script = `Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; while ($true) { [W.P]::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep 30 }`
  return spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true })
}

async function processJob(job: ClaimedJob) {
  const controller = new AbortController()
  const start = Date.now()
  let pendingLog = ""
  let stage = "開始"
  let progress = 0
  let lost = false
  const log = (text: string) => {
    console.log(`[job ${job.id}] ${text}`)
    pendingLog += `[${timestamp()}] [${NAME}] ${text}\n`
  }
  // 進捗とログは 5秒ごとにまとめて送る。キャンセル・取り上げられた (待ちに戻された) ときは止める
  const flush = async () => {
    const body = { stage, progress, log: pendingLog }
    pendingLog = ""
    try {
      const r = await postJson<{ cancel: boolean }>(`/jobs/${job.id}/progress`, body)
      if (r.status === 409 || r.status === 404) {
        lost = true
        controller.abort()
      } else if (r.data?.cancel) {
        controller.abort()
      }
    } catch {
      // 送れなかったログは次に回す
      pendingLog = body.log + pendingLog
    }
  }
  const timer = setInterval(() => void flush(), 5000)
  const ctx: JobContext = {
    signal: controller.signal,
    log,
    progress: (s, p) => {
      stage = s
      progress = Math.max(0, Math.min(1, p))
    },
  }
  const work = path.join(WORK_DIR, `job-${job.id}`)
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(work, { recursive: true })
  const awake = keepAwake()
  try {
    log(`判定・エンコードを開始 (${os.hostname()})`)
    // 1. 元 (準備で直したもの) を受け取る
    const base = path.join(work, `source${path.extname(job.sourceName) || ".mp4"}`)
    const t = Date.now()
    const res = await api(`/jobs/${job.id}/source`, { signal: controller.signal })
    if (!res.ok || !res.body) throw new Error(`元を受け取れませんでした (${res.status})`)
    let received = 0
    const body = Readable.fromWeb(res.body as never)
    body.on("data", (chunk: Buffer) => {
      received += chunk.length
      ctx.progress(`元を受け取り中 ${Math.round((received / job.sourceSize) * 100)}%`, 0)
    })
    await pipeline(body, fs.createWriteStream(base), { signal: controller.signal })
    if (fs.statSync(base).size !== job.sourceSize) throw new Error(`受け取った大きさが違います (${fs.statSync(base).size} / ${job.sourceSize})`)
    const downloadSeconds = Math.round((Date.now() - t) / 100) / 10
    log(`元を受け取った (${job.sourceSize} バイト、${downloadSeconds} 秒)`)
    // 2. 判定・エンコード
    const outcome = await evaluateAndEncode(base, job.prepared, job.settings, path.join(work, "enc"), ctx)
    outcome.timings["受け取り"] = downloadSeconds
    // 3. 結果を返す
    if (outcome.decision === "encoded" && outcome.output) {
      ctx.progress("結果を送信中", 0.98)
      await flush()
      await putFile(`/jobs/${job.id}/output`, outcome.output, controller.signal)
    }
    const { output: _output, ...rest } = outcome
    await flush()
    const fin = await postJson<{ error?: string }>(`/jobs/${job.id}/finish`, { status: "done", outcome: rest, elapsedMs: Date.now() - start, log: pendingLog })
    if (fin.status !== 200) throw new Error(`完了を伝えられませんでした (${fin.status} ${fin.data?.error ?? ""})`)
    console.log(`[job ${job.id}] 完了: ${outcome.reason}`)
  } catch (err) {
    if (lost) {
      console.log(`[job ${job.id}] サーバーで待ちに戻された・消されたので中断しました`)
    } else {
      const canceled = err instanceof CanceledError || controller.signal.aborted
      const message = err instanceof Error ? err.message : String(err)
      log(canceled ? "キャンセルしました" : `失敗: ${message}`)
      await postJson(`/jobs/${job.id}/finish`, { status: canceled ? "canceled" : "failed", error: message, elapsedMs: Date.now() - start, log: pendingLog }).catch(() => {})
    }
  } finally {
    clearInterval(timer)
    awake?.kill()
    fs.rmSync(work, { recursive: true, force: true })
  }
}

// 休止してよいか: ほかの iris のセッション (SSH) が無く、人が PC を触っておらず、画面・システムを起こしておく要求も無い
async function canSleep(): Promise<string | null> {
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$ssh = @(Get-NetTCPConnection -LocalPort 22 -State Established).Count",
    "$q = (quser 2>$null) -join \"`n\"",
    "$req = (powercfg /requests) -join \"`n\"",
    "[pscustomobject]@{ ssh = $ssh; quser = $q; requests = $req } | ConvertTo-Json -Compress",
  ].join("; ")
  const r = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script])
  const info = JSON.parse(r.stdout.trim() || "{}") as { ssh?: number; quser?: string; requests?: string }
  if ((info.ssh ?? 0) > 0) return `SSH の接続が ${info.ssh} 本ある (ほかのセッションが使用中)`
  // quser: 「ユーザー名 セッション名 ID 状態 アイドル時間 ログオン時刻」。Active の人が最近触っていれば休止しない
  for (const line of (info.quser ?? "").split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/)
    const stateIndex = cols.findIndex((c) => c === "Active" || c === "アクティブ")
    if (stateIndex < 0) continue
    const idle = cols[stateIndex + 1] ?? ""
    const minutes = idle === "none" || idle === "なし" || idle === "." ? 0
      : /^\d+$/.test(idle) ? Number(idle)
      : /^(\d+):(\d+)$/.test(idle) ? Number(idle.split(":")[0]) * 60 + Number(idle.split(":")[1])
      : /^\d+\+/.test(idle) ? 24 * 60 : 0
    if (minutes < CONSOLE_IDLE_MINUTES) return `人が PC を使っている (最後の操作から ${minutes} 分)`
  }
  // 動画の再生などで画面・システムを起こしておく要求があれば休止しない
  // (オーディオのドライバーの要求は、つないだ機器だけで出続けることがあるので見ない)
  for (const section of (info.requests ?? "").split(/\r?\n\s*\r?\n/)) {
    const [head, ...rest] = section.trim().split(/\r?\n/)
    if (!/^(DISPLAY|SYSTEM|AWAYMODE|EXECUTION|実行):/.test(head?.trim() ?? "")) continue
    const entries = rest.map((l) => l.trim()).filter((l) => l.startsWith("["))
    const active = entries.filter((l) => !l.startsWith("[DRIVER]"))
    if (active.length) return `${head.trim()} の要求がある (${active[0]})`
  }
  return null
}

async function main() {
  // 優先度は BelowNormal (ユーザーのアプリ (Normal) より低いが、Idle のように止まりきらない)。子の ffmpeg も同じ優先度になる
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {}
  fs.mkdirSync(WORK_DIR, { recursive: true })
  console.log(`PC エンコードワーカー起動: server=${SERVER} name=${NAME} work=${WORK_DIR} hibernate=${HIBERNATE}`)
  let idleSince: number | null = null
  let worked = false
  for (;;) {
    let pending = 0
    try {
      const r = await postJson<{ job: ClaimedJob | null; pending: number; wakeSentAt?: number }>("/claim", { host: os.hostname() })
      if (r.status !== 200) throw new Error(`claim ${r.status}`)
      if (r.data?.job) {
        idleSince = null
        worked = true
        await processJob(r.data.job)
        continue
      }
      pending = r.data?.pending ?? 0
      // サーバーが Wake-on-LAN で起こした (この 3 時間以内) なら、自分で仕事をしていなくても休止してよい
      if (r.data?.wakeSentAt && Date.now() - r.data.wakeSentAt < 3 * 3600_000) worked = true
    } catch (err) {
      console.error(`${timestamp()} サーバーに接続できません:`, err instanceof Error ? err.message : err)
      pending = -1
    }
    // 待ちが無い (サーバーで準備中のものも無い) 状態が続いたら休止する。仕事をしたあとか、サーバーが起こしたときだけ (人が使うために起こしたときは休止しない)
    if (pending === 0) {
      idleSince ??= Date.now()
      if (HIBERNATE && worked && Date.now() - idleSince > IDLE_BEFORE_SLEEP_MS) {
        const reason = await canSleep().catch((err) => `確認に失敗 (${err instanceof Error ? err.message : err})`)
        if (reason) {
          console.log(`${timestamp()} 待ちが無いが休止しない: ${reason}`)
        } else {
          console.log(`${timestamp()} 待ちが無いので休止します`)
          // 待たずに投げる (休止から戻ったらこのまま続く)
          spawn("shutdown", ["/h"], { detached: true, stdio: "ignore", windowsHide: true }).unref()
          worked = false
        }
        idleSince = Date.now()
      }
    } else {
      idleSince = null
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
