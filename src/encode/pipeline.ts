// 縮める価値の判定とエンコード (サーバーとデスクトップ PC の両方のワーカーで動く)
// - 1秒×8か所のサンプルで、元と比べた VMAF 平均が目標以上になる一番大きい CRF を探し、サンプルからサイズを見積もる
// - 見込みが元の shrinkRatio 以下ならエンコード。大きければ / CRF の下限でも目標に届かなければ元のまま (準備で直したもの)
// - 映像が Web で再生できない形式は必ずエンコード (元の映像ビットレートを上限にして元より大きくしない)
// - 全編デコードの検査は、エンコード結果を採用するときだけ
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { compareFrameDiff, compareSize, type FrameDiffCheck } from "./framediff.js"
import { orderFrameRate, outputFrameRate, packetSummary, decodeErrors, rateValue, type MediaInfo } from "./probe.js"
import { run, runChecked, type RunOptions } from "./process.js"
import { audioArgs, audioDecisionForEncode, type Prepared } from "./repair.js"
import type { EncodeSettings } from "./settings.js"

export type JobContext = {
  signal: AbortSignal
  log: (text: string) => void
  // stage: 画面に出す工程名、progress: 全体の進み具合 0〜1
  progress: (stage: string, progress: number) => void
}

export type Trial = { crf: number; vmaf: number; estimate: number }

// エンコード結果の全体の VMAF (元 (直したもの) と比べる。必ず通す検査)
// worst = 1秒ごとの平均の一番低いところ (どの区間かも記録)
export type VmafCheck = { mean: number; p1: number; min: number; worst: number; worstAt: number; frames: number; status: "pass" | "review" | "fail" }

// 判定の基準: 平均が低い、または 1秒でも極端に低い区間があれば不合格。少し低いところがあれば要確認
export const VMAF_LIMITS = { failMean: 85, failWorst: 50, reviewMean: 92, reviewP1: 75, reviewWorst: 70 }

export type EncodeOutcome = {
  // encoded = エンコード結果を採用 / base = 元のまま (準備で直したものがあればそれ)
  decision: "encoded" | "base"
  reason: string
  crf?: number
  estimate?: number
  trials: Trial[]
  // 採用したエンコード結果 (作業フォルダの中)
  output?: string
  // 検査で採用しなかったエンコード結果 (消さずに _rejected/ に移す。作業フォルダの中のファイル、
  // または PC から受け取って移したあとの置き場所のパス)
  rejected?: string
  encodedSize?: number
  vmaf?: VmafCheck
  // 全コマの壊れの検査 (元と比べる単純な比較)
  frameDiff?: FrameDiffCheck
  frames?: { source: number; encoded: number }
  durations?: { source: number; encoded: number }
  timings: Record<string, number>
}

// 検査で採用しなかったエンコード結果の作業フォルダの中の名前 (失敗したときも、ワーカーがこれを _rejected/ に移す)
export const CANDIDATE_FILE = "out.mp4"

// 探索で最初に試す CRF (tune=0 で VMAF 95 だと多くの動画で 25〜35 に落ち着く)
const START_CRF = 32
// 1 CRF あたり VMAF が下がる量の目安 (次の CRF の見積もりに使う)
const VMAF_PER_CRF = 0.4
const MAX_STEP = 8
const MAX_PROBES = 8
const SEGMENT_SECONDS = 1

function sec(ms: number) {
  return Math.round(ms / 100) / 10
}

function removeQuietly(target: string) {
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {}
}

// フィルタの引数に入れるパスのエスケープ (オプションの値 → フィルタグラフの2段階。Windows の C:\ なども通るように)
function filterPath(p: string): string {
  return p.replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&")
}

// 出力のフレームレート: 元の fps (一定間隔にそろえる)。上限を超えたら半分にしていく (120 → 60、119.88 → 59.94)
function cappedRate(rate: string, maxFps: number): string {
  let [n, d] = rate.split("/").map(Number)
  if (!d) d = 1
  if (!Number.isFinite(n) || n <= 0) return String(Math.min(30, maxFps))
  while (n / d > maxFps + 0.5) d *= 2
  return d === 1 ? String(n) : `${n}/${d}`
}

// 出力の大きさ: 短辺が上限を超えたら縮める (縦横比はそのまま、偶数にそろえる)
function scaledSize(w: number, h: number, maxShort: number): { w: number; h: number } | null {
  const short = Math.min(w, h)
  if (short <= maxShort) return null
  const k = maxShort / short
  const even = (x: number) => Math.max(2, Math.round((x * k) / 2) * 2)
  return w <= h ? { w: maxShort, h: even(h) } : { w: even(w), h: maxShort }
}

// ソースの色情報を SVT-AV1 に引き継ぐ (BT.709 などのタグが落ちると色が変わって見えるため)
function colorParams(info: MediaInfo): string[] {
  const v = info.video!
  const map: Record<string, string> = { bt709: "1", bt470bg: "5", smpte170m: "6", bt2020: "9", bt2020nc: "9", "bt2020-10": "14", smpte2084: "16", "arib-std-b67": "18" }
  const out: string[] = []
  if (v.colorPrimaries && map[v.colorPrimaries]) out.push(`color-primaries=${map[v.colorPrimaries]}`)
  if (v.colorTransfer && map[v.colorTransfer]) out.push(`transfer-characteristics=${map[v.colorTransfer]}`)
  const matrix: Record<string, string> = { bt709: "1", bt470bg: "5", smpte170m: "6", bt2020nc: "9" }
  if (v.colorSpace && matrix[v.colorSpace]) out.push(`matrix-coefficients=${matrix[v.colorSpace]}`)
  if (v.colorRange === "pc") out.push("color-range=1")
  return out
}

// "tune=0 enable-overlays=1" / "--tune 0" → ["tune=0", ...]
function userParams(params: string): string[] {
  const tokens = params.split(/[\s:]+/).filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^--?/, "")
    if (t.includes("=")) out.push(t)
    else if (tokens[i + 1] && !tokens[i + 1].includes("=") && !tokens[i + 1].startsWith("-")) out.push(`${t}=${tokens[++i]}`)
    else out.push(`${t}=1`)
  }
  return out
}

function aggregateMean(values: number[]): number {
  return values.length ? values.reduce((s, x) => s + x, 0) / values.length : 0
}

// 出力の形: 時刻は一定間隔 (rate) に作り直し、短辺・fps に上限。filter は元 (直したもの) から出力と同じ絵を作るフィルタ
// 時刻が壊れていて直せなかったとき (byOrder) は、元の時刻を使わずデコードした順番から、実際の割合 (コマ数 ÷ 尺) で付け直し、
// そのあと fps で決まった値にそろえる (元が 30.065 コマ/秒なら、30 にそろえるときに余分なコマを均等に落とす。映像と音声の尺が合う)
export function outputShape(info: MediaInfo, settings: EncodeSettings, byOrder: boolean): { rate: string; size: { w: number; h: number } | null; filter: string } {
  const v = info.video!
  const rate = cappedRate(outputFrameRate(info), settings.maxFps)
  const size = scaledSize(v.width, v.height, settings.maxShortSide)
  const reorder = byOrder ? `setpts=${v.startTime.toFixed(6)}/TB+N/(${orderFrameRate(info)})/TB` : ""
  const filter = [reorder, `fps=${rate}`, size ? `scale=${size.w}:${size.h}:flags=lanczos` : ""].filter(Boolean).join(",")
  return { rate, size, filter }
}

// 全体の VMAF: distorted (結果) を、reference (元) に filter を掛けたものとフレームごとに比べる
export async function fullVmaf(distorted: string, reference: string, refMap: string, filter: string, fps: number, work: string, opts: RunOptions): Promise<VmafCheck> {
  const threads = os.availableParallelism()
  const log = path.join(work, "full-vmaf.json")
  const align = "settb=1/1000,setpts=N,format=yuv420p10le"
  await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-noautorotate", "-i", distorted, "-noautorotate", "-i", reference, "-lavfi",
    `[0:v:0]${align}[d];[${refMap}]${filter},${align}[r];[d][r]libvmaf=n_threads=${threads}:log_fmt=json:log_path=${filterPath(log)}`,
    "-f", "null", "-"], opts)
  const scores = (JSON.parse(fs.readFileSync(log, "utf8")) as { frames: { metrics: { vmaf: number } }[] }).frames.map((x) => x.metrics.vmaf)
  removeQuietly(log)
  return summarizeVmaf(scores, fps)
}

// original: 元の動画 (全コマの壊れの検査は、途中のファイルではなく元と比べる。省くと base)
export async function evaluateAndEncode(base: string, prep: Prepared, settings: EncodeSettings, work: string, ctx: JobContext, original = base): Promise<EncodeOutcome> {
  const opts: RunOptions = { signal: ctx.signal }
  const info = prep.info
  const v = info.video!
  const threads = os.availableParallelism()
  const timings: Record<string, number> = {}
  const t0 = Date.now()
  fs.mkdirSync(work, { recursive: true })

  // ===== 出力の形 (時刻は一定間隔に作り直す、短辺・fps に上限) =====
  const { rate, size, filter } = outputShape(info, settings, prep.byOrder)
  ctx.log(`出力: ${size ? `${size.w}x${size.h}` : `${v.width}x${v.height}`} ${rate}fps の一定間隔${prep.byOrder ? " (元の時刻が壊れているため、デコードした順番から付け直す)" : ""}`)
  const svt = (crf: number, maxKbps?: number) => [
    "-c:v", "libsvtav1", "-preset", String(settings.preset), "-crf", String(crf), "-pix_fmt", "yuv420p10le",
    "-svtav1-params", [`lp=${threads}`, ...colorParams(info), ...userParams(settings.svtParams), ...(maxKbps ? [`mbr=${maxKbps}`] : [])].join(":"),
  ]

  // ===== 1. サンプル: 全体に均等に散らばった 1秒の区間を、出力と同じ形にして可逆 (FFV1) で1つのファイルにする =====
  ctx.progress("サンプルを作成中", 0)
  const duration = info.duration
  const whole = duration <= settings.sampleSeconds * 1.5
  const sample = path.join(work, "sample.mkv")
  const sampleFormat = "yuv420p10le"
  const vmap = `0:${v.index}`
  // デコードした順番から付け直すときは、途中で絵の情報 (色など) が変わってもフィルターを作り直さない
  // (作り直すと順番の番号 N が 0 に戻り、時刻が重なる。つなぎ目で色の情報が変わる動画がある)
  const keepFilter = prep.byOrder ? ["-reinit_filter", "0"] : []
  if (whole || prep.byOrder) {
    // 短い動画は全編、時刻が壊れたものは途中から読めないので全編を読んで区間を選ぶ
    const count = Math.max(1, Math.round(settings.sampleSeconds / SEGMENT_SECONDS))
    const ranges: string[] = []
    for (let i = 0; i < count; i++) {
      const start = v.startTime + (duration * (i + 0.5)) / count - SEGMENT_SECONDS / 2
      ranges.push(`between(t,${start.toFixed(3)},${(start + SEGMENT_SECONDS).toFixed(3)})`)
    }
    const select = whole ? "" : `,select='${ranges.join("+")}',setpts=N/FRAME_RATE/TB`
    await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", ...keepFilter, "-noautorotate", "-i", base, "-map", vmap, "-an", "-sn", "-dn",
      "-vf", `${filter}${select},format=${sampleFormat}`, "-c:v", "ffv1", "-threads", String(threads), sample], opts)
  } else {
    // 区間ごとに直前のキーフレームから読む (全編はデコードしない)
    const count = Math.max(1, Math.round(settings.sampleSeconds / SEGMENT_SECONDS))
    const inputs: string[] = []
    const chains: string[] = []
    for (let i = 0; i < count; i++) {
      const start = Math.max(0, (duration * (i + 0.5)) / count - SEGMENT_SECONDS / 2)
      inputs.push("-noautorotate", "-ss", start.toFixed(3), "-t", String(SEGMENT_SECONDS), "-i", base)
      chains.push(`[${i}:${v.index}]${filter},format=${sampleFormat},setsar=1[s${i}]`)
    }
    await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", ...inputs,
      "-filter_complex", `${chains.join(";")};${chains.map((_, i) => `[s${i}]`).join("")}concat=n=${count}:v=1:a=0[out]`,
      "-map", "[out]", "-c:v", "ffv1", "-threads", String(threads), sample], opts)
  }
  const sampleFrames = (await packetSummary(sample, opts)).video.packets
  if (!sampleFrames) throw new Error("サンプルを作れませんでした")
  const sampleSeconds = sampleFrames / rateValue(rate)
  ctx.log(`サンプル: ${whole ? "全編" : `${Math.round(settings.sampleSeconds / SEGMENT_SECONDS)} 区間 × ${SEGMENT_SECONDS}秒`} (${sampleFrames} フレーム)`)
  timings["サンプル"] = sec(Date.now() - t0)

  // ===== 2. 探索 =====
  const sourceSize = prep.sourceSize
  const decideAudio = audioDecisionForEncode(settings.audioMaxKbps)
  const audioBytesPerSecond = info.audios.reduce((sum, t) => {
    const d = decideAudio(t)
    return sum + (d.copy ? t.bitRate : d.kbps * 1000) / 8
  }, 0)
  const trialFile = path.join(work, "trial.mkv")
  const vmafLog = path.join(work, "trial-vmaf.json")
  const trials = new Map<number, Trial>()
  const estimateFor = (bytes: number) => ((bytes / Math.max(sampleSeconds, 0.1)) + audioBytesPerSecond) * duration / sourceSize
  const tSearch = Date.now()
  const scoreAt = async (crf: number) => {
    await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", "-i", sample, ...svt(crf), trialFile], opts)
    const align = "settb=1/1000,setpts=N,format=yuv420p10le"
    await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", trialFile, "-i", sample, "-lavfi",
      `[0:v]${align}[d];[1:v]${align}[r];[d][r]libvmaf=n_threads=${threads}:n_subsample=2:log_fmt=json:log_path=${filterPath(vmafLog)}`,
      "-f", "null", "-"], opts)
    const data = JSON.parse(fs.readFileSync(vmafLog, "utf8")) as { frames: { metrics: { vmaf: number } }[] }
    const trial = { crf, vmaf: aggregateMean(data.frames.map((f) => f.metrics.vmaf)), estimate: estimateFor(fs.statSync(trialFile).size) }
    trials.set(crf, trial)
    ctx.log(`  CRF ${crf} → VMAF ${trial.vmaf.toFixed(2)}、見込み 元の ${(trial.estimate * 100).toFixed(0)}%`)
    return trial
  }
  const target = settings.targetQuality
  const clamp = (x: number) => Math.min(settings.crfMax, Math.max(settings.crfMin, Math.round(x)))
  const mustEncode = prep.mustEncode
  let crf = clamp(START_CRF)
  let worthless: string | null = null
  for (let i = 0; i < MAX_PROBES; i++) {
    ctx.progress(`CRF を探索中 (CRF ${crf})`, 0.05 + (0.25 * i) / MAX_PROBES)
    await scoreAt(crf)
    const all = [...trials.values()]
    const passing = all.filter((t) => t.vmaf >= target).sort((a, b) => b.crf - a.crf)[0]
    const failing = all.filter((t) => t.vmaf < target).sort((a, b) => a.crf - b.crf)[0]
    // 目標に届かない CRF で見込みがもう線を超えるなら、合格する (より小さい) CRF はさらに大きくなるので、ここでやめる
    if (!mustEncode && failing && failing.estimate > settings.shrinkRatio) {
      worthless = `目標の VMAF ${target} に届かない CRF ${failing.crf} でも見込みが元の ${(failing.estimate * 100).toFixed(0)}% (${(settings.shrinkRatio * 100).toFixed(0)}% を超える)`
      break
    }
    let next: number
    if (passing && failing) {
      if (failing.crf - passing.crf <= 1) break
      const t = (passing.vmaf - target) / (passing.vmaf - failing.vmaf)
      next = Math.min(failing.crf - 1, Math.max(passing.crf + 1, Math.round(passing.crf + t * (failing.crf - passing.crf))))
    } else if (passing) {
      if (passing.crf >= settings.crfMax) break
      next = clamp(passing.crf + Math.min(MAX_STEP, Math.max(1, Math.ceil((passing.vmaf - target) / VMAF_PER_CRF))))
    } else {
      if (failing.crf <= settings.crfMin) break
      // 届かないときは最後に必ず下限を試す (下限でも届かなければ元のまま)
      next = i >= MAX_PROBES - 2 ? settings.crfMin : clamp(failing.crf - Math.min(MAX_STEP, Math.max(1, Math.ceil((target - failing.vmaf) / VMAF_PER_CRF))))
    }
    if (trials.has(next)) break
    crf = next
  }
  removeQuietly(trialFile)
  removeQuietly(vmafLog)
  timings["探索"] = sec(Date.now() - tSearch)
  const trialList = [...trials.values()].sort((a, b) => a.crf - b.crf)
  const best = trialList.filter((t) => t.vmaf >= target).sort((a, b) => b.crf - a.crf)[0]
  const keep = (reason: string): EncodeOutcome => {
    removeQuietly(sample)
    timings["合計"] = sec(Date.now() - t0)
    ctx.log(`判定: 元のまま (${reason})`)
    return { decision: "base", reason, trials: trialList, crf: best?.crf, estimate: best?.estimate, timings }
  }

  // ===== 3. 判定 =====
  let maxKbps: number | undefined
  if (mustEncode) {
    crf = best?.crf ?? settings.crfMin
    // 元より大きくしない: 元の映像ビットレートを上限にする
    const sourceKbps = Math.round((prep.source.videoBitRate || v.bitRate) / 1000)
    maxKbps = sourceKbps && prep.mustEncodeCap !== false ? Math.max(50, sourceKbps) : undefined
    ctx.log(`必ずエンコード (${mustEncode}): CRF ${crf}${best ? "" : ` (CRF ${settings.crfMin} でも VMAF ${target} に届かない)`}${maxKbps ? `、上限 ${maxKbps}kbps (元の映像ビットレート)` : ""}`)
  } else if (worthless) {
    return keep(worthless)
  } else if (!best) {
    return keep(`CRF ${settings.crfMin} でも VMAF ${target} に届かない`)
  } else if (best.estimate > settings.shrinkRatio) {
    return keep(`CRF ${best.crf} の見込みが元の ${(best.estimate * 100).toFixed(0)}% (${(settings.shrinkRatio * 100).toFixed(0)}% を超える)`)
  } else {
    crf = best.crf
    ctx.log(`エンコードする: CRF ${crf}、見込み 元の ${(best.estimate * 100).toFixed(0)}%`)
  }
  removeQuietly(sample)

  // ===== 4. 本番 =====
  const tEncode = Date.now()
  const videoFile = path.join(work, "video.mp4")
  const limiter = new AbortController()
  const abortLimiter = () => limiter.abort()
  ctx.signal.addEventListener("abort", abortLimiter, { once: true })
  let exceeded = 0
  try {
    await runChecked("ffmpeg", [
      "-hide_banner", "-nostdin", "-v", "error", "-y", "-progress", "pipe:1", ...keepFilter, "-noautorotate", "-i", base,
      "-map", vmap, "-an", "-sn", "-dn", "-vf", filter, "-fps_mode", "passthrough", ...svt(crf, maxKbps), videoFile,
    ], {
      signal: limiter.signal,
      onStdout: (line) => {
        const m = line.match(/^out_time_us=(\d+)/)
        if (m) ctx.progress(`映像をエンコード中 (CRF ${crf})`, 0.3 + 0.62 * Math.min(1, Number(m[1]) / 1e6 / (duration || 1)))
        // 映像だけで元より大きくなったら、続けても意味がないので打ち切る
        const total = line.match(/^total_size=(\d+)/)
        if (total && !mustEncode && !exceeded && Number(total[1]) > sourceSize) {
          exceeded = Number(total[1])
          limiter.abort()
        }
      },
    })
  } catch (err) {
    if (exceeded && !ctx.signal.aborted) {
      removeQuietly(videoFile)
      return keep(`エンコード中に映像だけで元の大きさを超えた (見込み ${((best?.estimate ?? 0) * 100).toFixed(0)}% が外れた)`)
    }
    throw err
  } finally {
    ctx.signal.removeEventListener("abort", abortLimiter)
  }
  timings["エンコード"] = sec(Date.now() - tEncode)

  // ===== 5. 結合 (音声: 上限以下の aac/opus/mp3 はそのまま、それ以外は Opus。全トラック残す。字幕は残さない) =====
  const muxed = path.join(work, CANDIDATE_FILE)
  const audioOffset = info.audios.length ? -(v.startTime - info.startTime) : 0
  const audio = audioArgs(info.audios, decideAudio)
  await runChecked("ffmpeg", [
    "-hide_banner", "-nostdin", "-v", "error", "-y",
    ...(v.rotation ? ["-display_rotation", String(v.rotation)] : []),
    "-i", videoFile,
    ...(info.audios.length ? [...(Math.abs(audioOffset) > 0.001 ? ["-itsoffset", audioOffset.toFixed(6)] : []), "-i", base] : []),
    "-map", "0:v:0", ...info.audios.map((t) => ["-map", `1:${t.index}`]).flat(),
    "-c:v", "copy", ...audio.args, "-sn", "-dn", "-movflags", "+faststart", muxed,
  ], opts)
  removeQuietly(videoFile)

  // ===== 6. 採用するので検査 (フレーム数・尺・全編のデコード) =====
  ctx.progress("変換結果を検査中", 0.94)
  const tVerify = Date.now()
  const [basePackets, outPackets, outErrors] = await Promise.all([packetSummary(base, opts), packetSummary(muxed, opts), decodeErrors(muxed, opts)])
  const srcDuration = prep.byOrder ? basePackets.video.packets / rateValue(orderFrameRate(info)) : basePackets.video.duration
  const expected = Math.round(srcDuration * rateValue(rate))
  // フレーム数は尺の照合と同じゆるさ (0.2 秒分まで) で比べる (時刻が大きく壊れた元は、一定間隔にしたときの数が数枚ずれることがある)
  const problems: string[] = []
  if (Math.abs(outPackets.video.packets - expected) > Math.max(2, Math.round(rateValue(rate) * 0.2))) problems.push(`フレーム数が合わない (一定間隔にすると ${expected} / 結果 ${outPackets.video.packets})`)
  if (Math.abs(srcDuration - outPackets.video.duration) > Math.max(0.2, 2 / rateValue(rate))) problems.push(`映像の尺が合わない (元 ${srcDuration.toFixed(3)}秒 / 結果 ${outPackets.video.duration.toFixed(3)}秒)`)
  if (info.audios.length && Math.abs(basePackets.audio.duration - outPackets.audio.duration) > 0.5) problems.push(`音声の尺が合わない (元 ${basePackets.audio.duration.toFixed(2)}秒 / 結果 ${outPackets.audio.duration.toFixed(2)}秒)`)
  if (outErrors.length) problems.push(`結果のデコードでエラー ${outErrors.length} 件 (${outErrors[0]})`)
  // 結果の映像と音声の尺が合っているか (元にあるずれ + 0.3 秒まで)。デコードした順に付け直すと、元の抜けや詰まりで映像の尺が変わり音ズレするため
  if (info.audios.length) {
    const sourceGap = Math.abs(basePackets.video.duration - basePackets.audio.duration)
    const outGap = Math.abs(outPackets.video.duration - outPackets.audio.duration)
    const limit = Math.max(0.5, sourceGap + 0.3)
    if (outGap > limit) problems.push(`結果の映像と音声の尺が合わない (映像 ${outPackets.video.duration.toFixed(2)}秒 / 音声 ${outPackets.audio.duration.toFixed(2)}秒、元の差 ${sourceGap.toFixed(2)}秒)`)
  }
  timings["検査"] = sec(Date.now() - tVerify)
  ctx.log(`検査: フレーム ${outPackets.video.packets} (一定間隔にすると ${expected})、映像 ${outPackets.video.duration.toFixed(3)}秒 (元 ${srcDuration.toFixed(3)}秒)` +
    (info.audios.length ? `、音声 ${outPackets.audio.duration.toFixed(2)}秒 (元 ${basePackets.audio.duration.toFixed(2)}秒)` : "") +
    (problems.length ? `\n問題: ${problems.join(" / ")}` : "、問題なし"))
  // 検査で採用しないエンコード結果は消さない (作業フォルダに残し、ワーカーが _rejected/ に移す)
  if (problems.length) {
    if (mustEncode) throw new Error(`エンコード結果の検査で問題 (必ずエンコードするものなので元のままにはしない): ${problems.join(" / ")}`)
    return { ...keep(`エンコード結果の検査で問題: ${problems.join(" / ")}`), rejected: muxed }
  }
  // ===== 7. 必ず通す検査: 全コマの壊れ (元と比べる単純な比較)。壊れたコマが続けば採用しない =====
  // (全体の VMAF は重いので測らない。VMAF は CRF を決めるサンプルの比較だけに使う)
  ctx.progress("全コマを元と比べている", 0.96)
  const tDiff = Date.now()
  const origInfo = prep.sourceInfo ?? info
  const frameDiff = await compareFrameDiff(original, `0:${origInfo.video!.index}`, muxed, rateValue(rate), opts, compareSize(origInfo.video!), { sourceFps: origInfo.video!.avgFps || rateValue(rate), byOrder: prep.byOrder, orderRate: rateValue(orderFrameRate(info)) })
  timings["全コマの比較"] = sec(Date.now() - tDiff)
  ctx.log(frameDiffText(frameDiff))
  if (frameDiff.status !== "pass") {
    const why = `全コマの比較で${frameDiff.status === "fail" ? "不合格" : "要確認"} (壊れたコマ ${frameDiff.bad} 枚、続いた最長 ${frameDiff.worstRun} 枚)`
    if (mustEncode) throw new Error(`エンコード結果の検査で問題 (必ずエンコードするものなので元のままにはしない): ${why}`)
    return { ...keep(`エンコード結果の検査で問題: ${why}`), frameDiff, rejected: muxed }
  }
  const encodedSize = fs.statSync(muxed).size
  // 実際の大きさ (音声も含めた全体) で判定する。見込みが外れて元の shrinkRatio 倍を超えたら採用しない (必ずエンコードするものは別)
  if (!mustEncode && encodedSize > sourceSize * settings.shrinkRatio) {
    return { ...keep(`エンコード結果が元の ${(encodedSize / sourceSize * 100).toFixed(1)}% (音声込み) で、${(settings.shrinkRatio * 100).toFixed(0)}% を超える`), frameDiff, rejected: muxed }
  }
  timings["合計"] = sec(Date.now() - t0)
  const ratio = encodedSize / sourceSize
  const reason = mustEncode
    ? `${mustEncode}ため必ずエンコード (元の ${(ratio * 100).toFixed(1)}%)`
    : `元の ${(ratio * 100).toFixed(1)}% に縮小 (見込み ${((best?.estimate ?? 0) * 100).toFixed(0)}%)`
  ctx.log(`判定: エンコード結果を採用 (${reason})`)
  return {
    decision: "encoded", reason, crf, estimate: best?.estimate, trials: trialList, output: muxed, encodedSize,
    frames: { source: basePackets.video.packets, encoded: outPackets.video.packets },
    durations: { source: srcDuration, encoded: outPackets.video.duration },
    frameDiff,
    timings,
  }
}

export function frameDiffText(d: FrameDiffCheck): string {
  return `全コマの比較 (元と結果、${d.size} の白黒): ${d.frames} コマ (元 ${d.sourceFrames})、PSNR 平均 ${d.mean.toFixed(1)} / 下位1% ${d.p1.toFixed(1)} / 最低 ${d.minPsnr.toFixed(1)} dB、8x4 のマスの一番悪いところ 平均 ${d.cellMean.toFixed(1)} / 下位1% ${d.cellP1.toFixed(1)} / 最低 ${d.cellMin.toFixed(1)} dB (${d.cellMinAt.toFixed(1)}秒)、壊れたコマ ${d.bad} 枚 (続いた最長 ${d.worstRun} 枚) → ${d.status === "pass" ? "合格" : d.status === "review" ? "要確認" : "不合格"}`
}

export function summarizeVmaf(scores: number[], fps: number): VmafCheck {
  const n = scores.length
  if (!n) return { mean: 0, p1: 0, min: 0, worst: 0, worstAt: 0, frames: 0, status: "fail" }
  const sorted = [...scores].sort((a, b) => a - b)
  const mean = scores.reduce((a, b) => a + b, 0) / n
  const p1 = sorted[Math.min(n - 1, Math.floor(n * 0.01))]
  const win = Math.max(1, Math.round(fps))
  let worst = Infinity
  let worstAt = 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    sum += scores[i]
    if (i >= win) sum -= scores[i - win]
    if (i >= Math.min(win, n) - 1) {
      const avg = sum / Math.min(win, i + 1)
      if (avg < worst) {
        worst = avg
        worstAt = (i + 1 - Math.min(win, i + 1)) / fps
      }
    }
  }
  const L = VMAF_LIMITS
  const status = mean < L.failMean || worst < L.failWorst ? "fail" : mean < L.reviewMean || p1 < L.reviewP1 || worst < L.reviewWorst ? "review" : "pass"
  return { mean, p1, min: sorted[0], worst, worstAt, frames: n, status }
}

// 外部コマンドが使えるか (ワーカー起動時の確認)
export async function checkTools(tools: string[]): Promise<string[]> {
  const missing: string[] = []
  for (const tool of tools) {
    try {
      await run(tool, ["-version"])
    } catch {
      missing.push(tool)
    }
  }
  return missing
}
