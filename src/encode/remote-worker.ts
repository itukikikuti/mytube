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
import { runProcess, runVerify } from "./check.js"
import { CANDIDATE_FILE, type JobContext } from "./pipeline.js"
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

type FileInfo = { size: number; name: string } | null
type ClaimedJob = {
  id: number; file: string; kind: "process" | "verify"; settings: EncodeSettings; prepared: Prepared
  files: { original: FileInfo; base: FileInfo; output: FileInfo }
  old: { decision: string; reason: string; prepNotes: string[] } | null
}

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
function putFile(pathname: string, file: string, signal: AbortSignal): Promise<string> {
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
      res.on("end", () => (res.statusCode === 200 ? resolve(text) : reject(new Error(`結果を送れませんでした (${res.statusCode} ${text})`))))
    })
    req.on("error", reject)
    fs.createReadStream(file).on("error", reject).pipe(req)
  })
}

// 採用しなかったエンコード結果をサーバーに送り、_rejected/ に移した先を返す
async function sendRejected(jobId: number, file: string, signal: AbortSignal): Promise<string> {
  const text = await putFile(`/jobs/${jobId}/rejected`, file, signal)
  const moved = (JSON.parse(text) as { file?: string }).file
  if (!moved) throw new Error(`移した先が返ってこない (${text})`)
  console.log(`[job ${jobId}] 採用しなかったエンコード結果を ${moved} に移した`)
  fs.rmSync(file, { force: true })
  return moved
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
  let keepWork = false
  // 前に送れなかったエンコード結果が残っていれば、別の名前にして残す (消さない)
  if (fs.existsSync(work) && fs.readdirSync(work).some((d) => fs.existsSync(path.join(work, d, CANDIDATE_FILE)))) {
    fs.renameSync(work, `${work}-kept-${Date.now()}`)
  }
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(work, { recursive: true })
  const awake = keepAwake()
  try {
    log(`${job.kind === "verify" ? "結果の確かめ直し" : "判定・エンコード"}を開始 (${os.hostname()})`)
    // 1. 元・直したもの・(確かめ直しなら) 結果をサーバーから受け取る
    const t = Date.now()
    const fetchFile = async (what: "original" | "base" | "output", info: { size: number; name: string }) => {
      const dest = path.join(work, `${what}${path.extname(info.name) || ".mp4"}`)
      const res = await api(`/jobs/${job.id}/source?what=${what}`, { signal: controller.signal })
      if (!res.ok || !res.body) throw new Error(`${what} を受け取れませんでした (${res.status})`)
      let received = 0
      const body = Readable.fromWeb(res.body as never)
      body.on("data", (chunk: Buffer) => {
        received += chunk.length
        ctx.progress(`${what === "original" ? "元" : what === "base" ? "直したもの" : "結果"}を受け取り中 ${Math.round((received / info.size) * 100)}%`, 0)
      })
      await pipeline(body, fs.createWriteStream(dest), { signal: controller.signal })
      if (fs.statSync(dest).size !== info.size) throw new Error(`受け取った大きさが違います (${what} ${fs.statSync(dest).size} / ${info.size})`)
      return dest
    }
    const original = await fetchFile("original", job.files.original!)
    const base = job.files.base ? await fetchFile("base", job.files.base) : null
    const output = job.kind === "verify" && job.files.output ? await fetchFile("output", job.files.output) : null
    const downloadSeconds = Math.round((Date.now() - t) / 100) / 10
    log(`受け取った (${[job.files.original, job.files.base, job.files.output].filter(Boolean).map((x) => x!.size).join(" + ")} バイト、${downloadSeconds} 秒)`)
    if (job.kind === "verify") {
      if (!output || !job.old) throw new Error("確かめる結果がありません")
      const v = await runVerify(original, base, output, job.prepared, job.old.decision as "encoded" | "repaired", [job.old.reason, ...job.old.prepNotes], job.settings, path.join(work, "verify"), ctx)
      await flush()
      const fin = await postJson<{ error?: string }>(`/jobs/${job.id}/finish`, { status: "done", verify: v, elapsedMs: Date.now() - start, log: pendingLog })
      if (fin.status !== 200) throw new Error(`完了を伝えられませんでした (${fin.status} ${fin.data?.error ?? ""})`)
      console.log(`[job ${job.id}] 確かめ直し: ${v.status}`)
      return
    }
    // 2. 判定・エンコード (直したものは、まず元とフレームを全部比べる)
    const outcome = await runProcess(original, base, job.prepared, job.settings, work, ctx)
    outcome.timings["受け取り"] = downloadSeconds
    // 3. 結果を返す
    if (outcome.decision === "encoded" && outcome.output) {
      ctx.progress("結果を送信中", 0.98)
      await flush()
      await putFile(`/jobs/${job.id}/output`, outcome.output, controller.signal)
    }
    // 検査で採用しなかったエンコード結果は、サーバーに送って _rejected/ へ移してもらう (消さない)
    if (outcome.rejected) {
      ctx.progress("採用しなかった結果を送信中", 0.98)
      outcome.rejected = await sendRejected(job.id, outcome.rejected, controller.signal)
    }
    const { output: _output, ...rest } = outcome
    await flush()
    const fin = await postJson<{ error?: string }>(`/jobs/${job.id}/finish`, { status: "done", outcome: rest, elapsedMs: Date.now() - start, log: pendingLog })
    if (fin.status !== 200) throw new Error(`完了を伝えられませんでした (${fin.status} ${fin.data?.error ?? ""})`)
    console.log(`[job ${job.id}] 完了: ${outcome.reason}`)
  } catch (err) {
    // 失敗したとき (必ずエンコードするものが検査で不合格など) も、エンコード結果が残っていればサーバーの _rejected/ へ送る
    if (!lost && !controller.signal.aborted && job.kind !== "verify") {
      for (const dir of ["enc", "enc2"]) {
        const candidate = path.join(work, dir, CANDIDATE_FILE)
        if (!fs.existsSync(candidate)) continue
        try {
          await sendRejected(job.id, candidate, new AbortController().signal)
        } catch (e) {
          keepWork = true
          log(`採用しなかったエンコード結果をサーバーに送れなかった (${e instanceof Error ? e.message : e})。${work} に残した`)
        }
      }
    }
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
    // 送れなかったエンコード結果があれば、作業フォルダを消さない
    if (!keepWork) fs.rmSync(work, { recursive: true, force: true })
  }
}

// ===== 再生の確認 (必ず通す検査): Chrome (ヘッドレス) で、始め・途中・終わりから実際に再生して、エラーや止まりがないか =====
const CHROME = process.env.ENCODE_CHROME ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"

type PlayResult = { ok: boolean; positions: { s: number; ok: boolean; note?: string }[]; error?: string }

async function playCheck(url: string, duration: number): Promise<PlayResult> {
  const port = 9300 + Math.floor(Math.random() * 500)
  const profile = path.join(WORK_DIR, "chrome-profile")
  const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--no-first-run", "about:blank"], { stdio: "ignore", windowsHide: true })
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  try {
    let target: { webSocketDebuggerUrl: string } | undefined
    for (let i = 0; i < 40 && !target; i++) {
      await sleep(500)
      try { target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === "page") } catch {}
    }
    if (!target) return { ok: false, positions: [], error: "Chrome を起動できない" }
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let id = 0
    const pending = new Map<number, (v: unknown) => void>()
    ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); pending.get(d.id)?.(d); pending.delete(d.id) }
    const evaluate = (expression: string) => new Promise<{ result?: { result?: { value?: string } } }>((resolve) => {
      const i = ++id
      pending.set(i, resolve as (v: unknown) => void)
      ws.send(JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    const positions = [0, duration * 0.25, duration * 0.5, duration * 0.75, Math.max(0, duration - 8)].map((x) => Math.max(0, Math.floor(x)))
    const script = `(async () => {
      const v = document.createElement("video"); v.muted = true; document.body.appendChild(v)
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const out = { positions: [] }
      v.src = ${JSON.stringify(SERVER + url)}
      await new Promise((r) => { v.onloadedmetadata = r; v.onerror = r; setTimeout(r, 30000) })
      if (v.error || !(v.duration > 0)) return JSON.stringify({ ok: false, positions: [], error: "読み込めない " + (v.error ? v.error.code + " " + v.error.message : "") })
      for (const s of ${JSON.stringify(positions)}) {
        v.currentTime = s
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 20000) })
        const p = await Promise.race([v.play().then(() => "ok", (e) => "err " + e), wait(15000).then(() => "timeout")])
        const t0 = v.currentTime
        await wait(3000)
        const moved = v.currentTime - t0
        const ended = v.ended
        const ok = !v.error && p === "ok" && (moved >= 1.5 || ended)
        out.positions.push({ s, ok, note: ok ? undefined : (v.error ? v.error.code + " " + v.error.message : p !== "ok" ? p : "進まない " + moved.toFixed(2)) })
        v.pause()
        if (!ok) break
      }
      out.ok = out.positions.length === ${positions.length} && out.positions.every((x) => x.ok)
      return JSON.stringify(out)
    })()`
    const r = await Promise.race([evaluate(script), sleep(240000).then(() => null)])
    ws.close()
    const value = r?.result?.result?.value
    if (!value) return { ok: false, positions: [], error: "Chrome の確認が時間内に終わらない" }
    return JSON.parse(value) as PlayResult
  } finally {
    chrome.kill()
  }
}

// 手が空いているときに、まだ再生を確かめていない結果を1本確かめる。確かめたら true
async function doPlayCheck(): Promise<boolean> {
  const r = await postJson<{ job: { id: number; url: string; outputFile: string; duration: number } | null }>("/playcheck/claim", {})
  const job = r.data?.job
  if (!job) return false
  const awake = keepAwake()
  try {
    const play = await playCheck(job.url, job.duration)
    console.log(`${timestamp()} 再生の確認 #${job.id}: ${play.ok ? "合格" : "不合格"} ${JSON.stringify(play)}`)
    const saved = await postJson(`/playcheck/${job.id}`, { outputFile: job.outputFile, play })
    // 記録できなかったら続けて取りに行かない (同じものを繰り返さないように)
    return saved.status === 200
  } finally {
    awake?.kill()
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

// 使ってよい期限を過ぎた (サーバーが stop を返した): 起動時のタスク (ワーカー・省電力の制限を外すもの) を無効にして終わる
// 期限から 1 時間以内なら、ほかの iris のセッション (SSH) や人が使っていないのを待って休止する (それより後に起動されたときは休止しない)
const STOP_TASKS = ["MyTubeEncoder", "MyTubeEncoderNoThrottle"]
const SLEEP_AFTER_DEADLINE_MS = 60 * 60_000

async function stopForDeadline(stopAt: number) {
  console.log(`${timestamp()} 使ってよい期限 (${new Date(stopAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false })}) を過ぎたので止まります`)
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    ...STOP_TASKS.map((t) => `Disable-ScheduledTask -TaskName ${t} | Out-Null`),
    "Stop-ScheduledTask -TaskName MyTubeEncoderNoThrottle",
    `Get-CimInstance Win32_Process | ? { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -match 'nothrottle' } | Invoke-CimMethod -MethodName Terminate | Out-Null`,
    `(Get-ScheduledTask -TaskName ${STOP_TASKS.join(",")} | % { $_.TaskName + '=' + $_.State }) -join ' '`,
  ].join("; ")
  const r = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]).catch((err) => ({ stdout: `失敗 ${err instanceof Error ? err.message : err}` }))
  console.log(`${timestamp()} 起動時のタスクを無効にした: ${r.stdout.trim()}`)
  while (Date.now() - stopAt < SLEEP_AFTER_DEADLINE_MS) {
    const reason = await canSleep().catch((err) => `確認に失敗 (${err instanceof Error ? err.message : err})`)
    if (!reason) {
      console.log(`${timestamp()} 休止します`)
      spawn("shutdown", ["/h"], { detached: true, stdio: "ignore", windowsHide: true }).unref()
      break
    }
    console.log(`${timestamp()} まだ休止しない: ${reason}`)
    await new Promise((resolve) => setTimeout(resolve, 5 * 60_000))
  }
  process.exit(0)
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
      const r = await postJson<{ job: ClaimedJob | null; pending: number; wakeSentAt?: number; stop?: boolean; stopAt?: number }>("/claim", { host: os.hostname() })
      if (r.status !== 200) throw new Error(`claim ${r.status}`)
      if (r.data?.stop) await stopForDeadline(r.data.stopAt ?? 0)
      if (r.data?.job) {
        idleSince = null
        worked = true
        await processJob(r.data.job)
        continue
      }
      pending = r.data?.pending ?? 0
      // エンコードの仕事が無いときは、結果の再生の確認をする
      if (await doPlayCheck().catch((err) => { console.error(`${timestamp()} 再生の確認に失敗:`, err instanceof Error ? err.message : err); return false })) continue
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
