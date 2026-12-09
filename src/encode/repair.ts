// エンコードの前の準備 (サーバーだけで行う): 元動画を調べて、画質を落とさずに直せるところを直す
// - 入れ物が MP4 以外で中身が Web で再生できる → MP4 に詰め直す
// - H.264 で時刻が壊れている → 再エンコードせず、MP4Box で POC から表示時刻 (ctts) を作り直す
// - 映像が Web で再生できない形式 → 直さずに「必ずエンコード」にする
// 直したものは作業フォルダの base.mp4 になり、エンコードするかの判定はこれを元にして行う
import fs from "node:fs"
import path from "node:path"
import type { JobContext } from "./pipeline.js"
import { packetSummary, probeMedia, timestampProblem, videoPackets, type AudioTrack, type MediaInfo } from "./probe.js"
import { run, runChecked, type RunOptions } from "./process.js"
import { rewriteTiming } from "./mp4time.js"

// Web (ブラウザ) でそのまま再生できる映像・音声 (ユーザーと決めたルール)
export const WEB_VIDEO_CODECS = new Set(["h264", "hevc", "av1", "vp9"])
export const WEB_AUDIO_CODECS = new Set(["aac", "opus", "mp3"])

export type Prepared = {
  sourceSize: number
  // 元動画の情報 (表示用)
  source: { codec: string; width: number; height: number; fps: number; formatName: string; videoBitRate: number; audio: string[]; duration: number }
  // 判定・エンコードの元にするファイル: source = 元のまま (NAS の元はローカルのコピー) / repaired = 作業フォルダの base.mp4
  base: "source" | "repaired"
  baseSize: number
  // base の情報
  info: MediaInfo
  // 行った直し: remux = MP4 に詰め直し / ctts = 時刻を作り直し / audio = 音声を Opus に
  repairs: ("remux" | "ctts" | "audio")[]
  notes: string[]
  // 必ずエンコードするときの理由 (映像が Web で再生できない・解像度が上限を超える)
  mustEncode: string | null
  // 元の映像ビットレートを上限にする (再生できない形式のとき。解像度の上限で縮めるときは付けない)
  mustEncodeCap?: boolean
  // エンコードのとき、元の時刻を使わずデコードした順番から付け直す (時刻が壊れていて直せなかったとき)
  byOrder: boolean
  timestampProblem: string | null
  // 直したもの (base) のフレームの中身を元と全部比べた結果 (必ず通す検査)
  frameCheck?: FrameCheck
}

export type FrameCheck = { source: number; output: number; missing: number; extra: number; allowedMissing: number; allowedExtra: number; ok: boolean }

export const BASE_FILE = "base.mp4"

// 時刻を直せずエンコードするとき、元の表示時刻がまったく使えないか (B フレームがあるのに表示時刻 = 復号時刻、表示時刻が無い)
// 使えないときだけデコードした順番から一定間隔で付け直す。重複・逆行が少しだけなら元の時刻のまま一定間隔にそろえ、
// 元のコマ落ちの抜けはコマを繰り返して埋める (付け直すと抜けが詰まって音ズレするため)
function timesUnusable(problem: string | null): boolean {
  return !!problem && (problem.includes("表示時刻 = 復号時刻") || problem.includes("表示時刻の無い"))
}

function isMp4Container(name: string, info: MediaInfo): boolean {
  const ext = path.extname(name).toLowerCase()
  return (ext === ".mp4" || ext === ".m4v") && info.formatName.includes("mp4")
}

// 詰め直し (映像はそのまま) のときの音声: aac/opus/mp3 はそのまま、それ以外は Opus (上限 kbps・ステレオまで)
export function audioArgs(tracks: AudioTrack[], decide: (t: AudioTrack) => { copy: boolean; kbps: number }): { args: string[]; reencoded: number } {
  const args: string[] = []
  let reencoded = 0
  tracks.forEach((t, i) => {
    const d = decide(t)
    if (d.copy) {
      args.push(`-c:a:${i}`, "copy")
    } else {
      reencoded++
      args.push(`-c:a:${i}`, "libopus", `-b:a:${i}`, `${d.kbps}k`)
      if (t.channels > 2) args.push(`-ac:a:${i}`, "2")
    }
  })
  return { args, reencoded }
}

function audioKbps(t: AudioTrack, maxKbps: number): number {
  return Math.max(16, Math.min(maxKbps, t.bitRate ? Math.round(t.bitRate / 1000) : maxKbps))
}

export function audioDecisionForRepair(maxKbps: number) {
  return (t: AudioTrack) => ({ copy: WEB_AUDIO_CODECS.has(t.codec) && !t.decodeErrors, kbps: audioKbps(t, maxKbps) })
}

// エンコード結果に付ける音声: min(上限, 元のビットレート)、ステレオまで。元が aac/opus/mp3 で上限以下ならそのまま
export function audioDecisionForEncode(maxKbps: number) {
  return (t: AudioTrack) => ({
    copy: WEB_AUDIO_CODECS.has(t.codec) && !t.decodeErrors && t.bitRate > 0 && t.bitRate <= maxKbps * 1000 * 1.02 && t.channels <= 2,
    kbps: audioKbps(t, maxKbps),
  })
}

export async function prepareSource(src: string, name: string, work: string, audioMaxKbps: number, maxShortSide: number, ctx: JobContext): Promise<Prepared> {
  const opts: RunOptions = { signal: ctx.signal }
  fs.mkdirSync(work, { recursive: true })
  const sourceSize = fs.statSync(src).size
  const info = await probeMedia(src, opts)
  if (!info.video) throw new Error("映像ストリームがありません")
  const v = info.video
  const source: Prepared["source"] = {
    codec: v.codec, width: v.width, height: v.height, fps: v.avgFps, formatName: info.formatName, videoBitRate: v.bitRate,
    audio: info.audios.map((a) => `${a.codec} ${a.channels}ch${a.bitRate ? ` ${Math.round(a.bitRate / 1000)}k` : ""}`),
    duration: info.duration,
  }
  ctx.log(`元動画: ${info.formatName} / ${v.codec} ${v.width}x${v.height} ${v.avgFps.toFixed(3)}fps ${v.pixFmt}${v.bitRate ? ` ${Math.round(v.bitRate / 1000)}kbps` : ""} / ${info.duration.toFixed(2)}秒 ${sourceSize} バイト` +
    (info.audios.length ? ` / 音声 ${source.audio.join(", ")}` : " / 音声なし"))

  const timestamps = await timestampProblem(src, opts, String(v.index))
  if (timestamps) ctx.log(`映像の時刻が壊れている: ${timestamps}`)
  // 音声を全編デコードしてエラーを数える (壊れた音声はコピーせず Opus にエンコードし直す。音声だけなので速い)
  for (const t of info.audios) {
    const r = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", src, "-map", `0:${t.index}`, "-vn", "-sn", "-dn", "-f", "null", "-"], opts)
    t.decodeErrors = r.stderr.split("\n").filter((l) => l.trim()).length + (r.code === 0 ? 0 : 1)
    if (t.decodeErrors) ctx.log(`音声 (ストリーム ${t.index}) のデコードでエラー ${t.decodeErrors} 件: コピーせず Opus にエンコードし直す`)
  }

  // 短辺が上限を超える動画は、縮まない見込みでも必ず上限まで縮めてエンコードする (直せるところは先に直す)
  const shortSide = Math.min(v.width, v.height)
  const oversize = shortSide > maxShortSide ? `短辺 ${shortSide} が上限 ${maxShortSide} を超える` : null
  const base = (fields: Partial<Prepared>): Prepared => {
    const p: Prepared = {
      sourceSize, source, base: "source", baseSize: sourceSize, info, repairs: [], notes: [], mustEncode: null, mustEncodeCap: !!fields.mustEncode, byOrder: false, timestampProblem: timestamps, ...fields,
    }
    if (!p.mustEncode && oversize) {
      ctx.log(`必ずエンコード: ${oversize}`)
      return { ...p, mustEncode: oversize, mustEncodeCap: false }
    }
    return p
  }

  // 映像が Web で再生できない → 直さずに必ずエンコード (時刻が壊れていればデコードした順番から付け直す)
  let mustEncode: string | null = null
  if (!WEB_VIDEO_CODECS.has(v.codec)) mustEncode = `映像 ${v.codec} は Web で再生できない`
  else if (v.codec === "h264" && !["yuv420p", "yuvj420p"].includes(v.pixFmt)) mustEncode = `H.264 の ${v.pixFmt} は Web で再生できない`
  else if (timestamps && v.codec !== "h264") mustEncode = `${v.codec} の時刻が壊れている`
  if (mustEncode) {
    ctx.log(`必ずエンコード: ${mustEncode}`)
    return base({ mustEncode, byOrder: !!timestamps && timesUnusable(timestamps) })
  }

  const containerOk = isMp4Container(name, info)
  const decide = audioDecisionForRepair(audioMaxKbps)
  const audio = audioArgs(info.audios, decide)
  if (!timestamps && containerOk && !audio.reencoded) {
    ctx.log("直すところはない (元のまま判定へ)")
    return base({})
  }

  const out = path.join(work, BASE_FILE)
  const repairs: Prepared["repairs"] = []
  const notes: string[] = []
  // つなぎ目の参照先の無いフレームを抜いた数 (フレームの比較で、元にあって結果に無くてよい枚数)
  let droppedFrames = 0
  let checked: FrameCheck | undefined
  if (timestamps) {
    try {
      const rebuilt = await rebuildTimestamps(src, info, work, out, audio.args, ctx)
      repairs.push("ctts")
      notes.push(rebuilt.note)
      droppedFrames = rebuilt.droppedFrames
      checked = rebuilt.check
    } catch (err) {
      // 直せなければエンコードする (元の時刻は使わず、デコードした順番から付け直す)
      const message = err instanceof Error ? err.message : String(err)
      ctx.log(`時刻を作り直せなかった: ${message}`)
      fs.rmSync(out, { force: true })
      return base({ mustEncode: `時刻が壊れていて直せない (${message.split("\n")[0]})`, byOrder: timesUnusable(timestamps) })
    }
  } else {
    await runChecked("ffmpeg", [
      "-hide_banner", "-nostdin", "-v", "error", "-y", "-i", src,
      "-map", `0:${v.index}`, ...info.audios.map((t) => ["-map", `0:${t.index}`]).flat(),
      "-c:v", "copy", ...(v.codec === "hevc" ? ["-tag:v", "hvc1"] : []), ...audio.args,
      "-sn", "-dn", "-movflags", "+faststart", out,
    ], opts)
  }
  if (!containerOk) repairs.push("remux")
  if (audio.reencoded) repairs.push("audio")

  // 直したものを確かめる (デコードはしない): 映像のパケット数・長さが元と同じで、時刻が壊れていない
  const [srcPackets, outPackets, outInfo, outProblem] = await Promise.all([
    packetSummary(src, opts), packetSummary(out, opts), probeMedia(out, opts), timestampProblem(out, opts),
  ])
  const problems: string[] = []
  if (outProblem) problems.push(`時刻がまだ壊れている (${outProblem})`)
  // (時刻を作り直したときは、元の編集リストで捨てるパケットも残るので、パケットの照合は作り直しの中で済ませている)
  if (!timestamps && srcPackets.video.packets !== outPackets.video.packets) problems.push(`映像のパケット数が違う (元 ${srcPackets.video.packets} / 直したもの ${outPackets.video.packets})`)
  if (info.audios.length && Math.abs(srcPackets.audio.duration - outPackets.audio.duration) > 0.5) problems.push(`音声の長さが違う (元 ${srcPackets.audio.duration.toFixed(2)}秒 / ${outPackets.audio.duration.toFixed(2)}秒)`)
  if (outInfo.audios.length !== info.audios.length) problems.push(`音声トラックの数が違う (元 ${info.audios.length} / ${outInfo.audios.length})`)
  // 直したものの映像と音声の尺が合っているか (元にあるずれ + 0.3 秒まで)
  if (info.audios.length) {
    const sourceGap = Math.abs(srcPackets.video.duration - srcPackets.audio.duration)
    const outGap = Math.abs(outPackets.video.duration - outPackets.audio.duration)
    if (outGap > Math.max(0.5, sourceGap + 0.3)) problems.push(`映像と音声の尺が合わない (映像 ${outPackets.video.duration.toFixed(2)}秒 / 音声 ${outPackets.audio.duration.toFixed(2)}秒、元の差 ${sourceGap.toFixed(2)}秒)`)
  }
  if (problems.length) {
    ctx.log(`直したものに問題: ${problems.join(" / ")}`)
    fs.rmSync(out, { force: true })
    if (timestamps) return base({ mustEncode: `時刻が壊れていて直せない (${problems[0]})`, byOrder: timesUnusable(timestamps) })
    throw new Error(`MP4 への詰め直しに失敗: ${problems.join(" / ")}`)
  }
  // 必ず通す検査: 直したもののフレームの中身を元と全部比べる (ハッシュ)。元にあるフレームが1枚でも無い・違えば採用しない
  // 時刻を作り直したときだけ、元のデコードでは出てこなかったフレームが少し増えるのは許す (中身はそのまま。元が壊れていて出せなかったもの)
  ctx.progress("直したものを元と全部比べている", 0)
  const check = checked ?? await compareFrames(src, `0:${v.index}`, out, opts, droppedFrames, timestamps ? undefined : 0)
  ctx.log(`フレームの比較: 元 ${check.source} 枚 / 直したもの ${check.output} 枚、元にあって無いもの ${check.missing} 枚 (許すのは ${check.allowedMissing})、増えたもの ${check.extra} 枚 (許すのは ${check.allowedExtra}) → ${check.ok ? "合格" : "不合格"}`)
  if (!check.ok) {
    fs.rmSync(out, { force: true })
    const why = `直したもののフレームが元と違う (元にあって無い ${check.missing} 枚、増えた ${check.extra} 枚)`
    if (timestamps) return base({ mustEncode: `時刻が壊れていて直せない (${why})`, byOrder: timesUnusable(timestamps) })
    throw new Error(`MP4 への詰め直しで${why}`)
  }
  const baseSize = fs.statSync(out).size
  ctx.log(`直した: ${repairs.join("+")} → ${baseSize} バイト (元の ${(baseSize / sourceSize * 100).toFixed(1)}%)${notes.length ? ` / ${notes.join(" / ")}` : ""}`)
  return base({ base: "repaired", baseSize, info: outInfo, repairs, notes, frameCheck: check })
}

// ===== 時刻の作り直し (再エンコードなし) =====
// 1. 映像を生の H.264 に取り出し、MP4Box に取り込む (POC から表示時刻を作る。フレームの間隔は一定)
// 2. 元の時刻の流れ (1秒を超える空白 = つなぎ目) に合わせて、区間ごとに各フレームの時刻をずらす (NHML を書き換えて取り込み直す)
// 3. 元の音声と合わせて MP4 にする
// FC2-PPV-3144079・IPTD-400 で、デコードしたフレームが元と全部一致することを確かめたやり方 (2026-11-30)
async function rebuildTimestamps(src: string, info: MediaInfo, work: string, out: string, audioArgList: string[], ctx: JobContext): Promise<{ note: string; droppedFrames: number; check?: FrameCheck }> {
  const opts: RunOptions = { signal: ctx.signal, cwd: work }
  const v = info.video!
  const dir = path.join(work, "ctts")
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const orig = await videoPackets(src, String(v.index), opts)
  if (orig.length < 2) throw new Error("映像のパケットが少なすぎる")
  // フレームの間隔: 元の復号時刻の間隔の中央値 (一般的な fps に近ければそれにそろえる)
  const diffs = orig.slice(1).map((p, i) => p.dts - orig[i].dts).filter((d) => d > 0).sort((a, b) => a - b)
  if (!diffs.length) throw new Error("元の復号時刻が進んでいない")
  const step0 = diffs[Math.floor(diffs.length / 2)]
  const rate = snapRate(1 / step0)
  const step = 1 / rateNumber(rate)
  ctx.log(`時刻の作り直し: ${orig.length} フレーム、${rate}fps`)

  const h264 = path.join(dir, "v.h264")
  await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-y", "-i", src, "-map", `0:${v.index}`, "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "h264", h264], opts)
  // 途中で切り替わる SPS/PPS も取り除かずに残す (先頭の1組だけにすると、切り替わったあとが崩れた絵になる。2026-12-09 に実際に起きた)
  await runChecked("MP4Box", ["-quiet", "-add", `${h264}:fps=${rate}:xps_inband=all`, "-new", path.join(dir, "v1.mp4")], opts)
  fs.rmSync(h264, { force: true })
  await runChecked("MP4Box", ["-quiet", "-nhml", "1", "v1.mp4"], { ...opts, cwd: dir })
  const nhml = fs.readdirSync(dir).find((f) => f.endsWith(".nhml"))
  if (!nhml) throw new Error("MP4Box が NHML を出さなかった")
  const nhmlText = fs.readFileSync(path.join(dir, nhml), "utf8")
  // MP4Box が取り込まなかったパケット (中身がほぼ空のもの) を除いて、元のパケットと対応させる
  const kept = alignPackets(orig.map((p) => p.size), parseNhml(nhmlText).map((sm) => Number(sm.attrs.get("dataLength"))))
  const used = kept.map((i) => orig[i])
  const dropped = orig.length - used.length
  if (dropped) ctx.log(`MP4Box が取り込まなかった空に近いパケット: ${dropped} 個`)
  // times が無ければ MP4Box が POC から作った一定間隔の時刻 (v1.mp4) をそのまま使う
  type Fixed = { text: string; delay: number; splices: number; drift99: number; method: string; dropped?: number[]; times?: Times }
  const note = (fixed: Fixed) => `時刻を作り直し (${fixed.method}、${rate}fps、つなぎ目 ${fixed.splices} か所、元の時刻とのずれ 99% が ${fixed.drift99.toFixed(2)}秒以内${dropped ? `、空に近いパケット ${dropped} 個を除く` : ""}${fixed.dropped?.length ? `、つなぎ目の参照先の無いフレーム ${fixed.dropped.length} 枚を除く` : ""})`
  // 1. 区間ごとにずらすやり方 (FC2・IPTD で確かめたもの)
  // 2. (元の時刻が少しずつ縮んで音ズレしている動画だけ) MP4Box の一定間隔のまま使う。中身と尺を確かめてから採用
  // 3. 表示の順番を元の時刻の流れに当てはめるやり方 (抜けをそのまま残す)
  let fixed: Fixed
  try {
    fixed = { ...fixNhml(nhmlText, used.map((p) => p.dts), step), method: "区間ごと" }
  } catch (err) {
    ctx.log(`区間ごとの作り直しができなかった (${err instanceof Error ? err.message : err})`)
    const why = await constantRateApplies(src, info, used.map((p) => p.dts), step, opts)
    if (why === null) {
      ctx.log("元の映像の時刻が音声より縮んでいる (音声は抜けなくつながり、一定間隔なら音声の尺と合う)。一定間隔のまま作り直して確かめる")
      // 映像と音声を同じ 0 始まりにそろえる (元の最初の時刻がマイナスのとき、ずらすと最初のフレームが表示されなくなる)
      const constant: Fixed = { text: nhmlText, delay: info.startTime, splices: 0, drift99: 0, method: "一定間隔 (音声に合わせる)" }
      try {
        await build(constant)
        const check = await verifySameFrames(src, out, used.length, info, opts, ctx)
        fs.rmSync(dir, { recursive: true, force: true })
        return { note: note(constant), droppedFrames: 0, check }
      } catch (e2) {
        ctx.log(`一定間隔の作り直しは採用しない (${e2 instanceof Error ? e2.message : e2})`)
      }
    } else {
      ctx.log(`一定間隔の作り直しの条件に当てはまらない (${why})`)
    }
    ctx.log("元の時刻の流れに当てはめて作り直す")
    fixed = { ...slotNhml(nhmlText, used.map((p) => p.dts)), method: "元の時刻の流れに当てはめ" }
  }
  await build(fixed)
  fs.rmSync(dir, { recursive: true, force: true })
  return { note: note(fixed), droppedFrames: fixed.dropped?.length ?? 0 }

  // NHML から映像を作って元の音声と合わせ、映像の中身が元のパケットと対応しているかを確かめる
  async function build(fixed: Fixed) {
    // NHML を MP4Box に取り込み直すと途中の SPS/PPS が消えるので、v1.mp4 の時刻の表だけを書き換える (中身はそのまま)
    const v2 = path.join(dir, "v2.mp4")
    fs.rmSync(v2, { force: true })
    if (fixed.times) rewriteTiming(path.join(dir, "v1.mp4"), v2, fixed.times.dts, fixed.times.cts, fixed.times.timescale)
    else fs.copyFileSync(path.join(dir, "v1.mp4"), v2)
    // つなぎ目の参照先の無いフレームは、音声と合わせるときに落とす (サンプルの番号で指定)
    const dropExpr = (fixed.dropped ?? []).map((i) => `eq(n\\,${i})`).join("+")
    // 元の時刻の流れに合わせて映像を遅らせる量 (ffmpeg は入力ごとに最初の時刻を 0 にそろえるので、元の最初の時刻を引く)
    const delay = fixed.delay - info.startTime
    await runChecked("ffmpeg", [
      "-hide_banner", "-nostdin", "-v", "error", "-y",
      ...(Math.abs(delay) > 0.0005 ? ["-itsoffset", delay.toFixed(6)] : []), "-i", path.join(dir, "v2.mp4"), "-i", src,
      "-map", "0:v:0", ...info.audios.map((t) => ["-map", `1:${t.index}`]).flat(),
      "-c:v", "copy", ...(dropExpr ? ["-bsf:v", `noise=drop=${dropExpr}`] : []), ...audioArgList, "-sn", "-dn", "-movflags", "+faststart", out,
    ], opts)
    // 映像の中身をそのまま使っているか: パケットの数が同じで、各パケットは元と同じか少しだけ小さい
    // (MP4Box はフレームごとの区切り (AUD 6バイト) と、キーフレームに入っているパラメータセット (SPS/PPS。avcC に移る) を取り除く)
    const outPackets = await videoPackets(out, "v:0", opts)
    // つなぎ目の参照先の無いフレームを抜いたときは、それを除いて比べる
    const drop = new Set(fixed.dropped ?? [])
    const expect = used.filter((_, i) => !drop.has(i))
    if (outPackets.length !== expect.length) throw new Error(`映像のパケット数が元と違う (${expect.length}/${outPackets.length})`)
    const bad = expect.findIndex((p, i) => p.size - outPackets[i].size < 0 || p.size - outPackets[i].size > 512)
    if (bad >= 0) throw new Error(`映像の中身が元と違う (${bad + 1} 番目のパケット: 元 ${expect[bad].size} / ${outPackets[bad].size} バイト)`)
  }
}

// 元の映像の時刻が少しずつ縮んで (または伸びて) 音ズレしている動画か。当てはまれば null、当てはまらなければ理由
// 全部そろったときだけ: 音声の時刻が抜けなくつながっている / フレーム数 × 一定の間隔 と音声の尺の差が 0.1 秒未満 / 元の映像の尺と音声の尺の差が 0.5 秒以上
async function constantRateApplies(src: string, info: MediaInfo, dts: number[], step: number, opts: RunOptions): Promise<string | null> {
  const a = info.audios[0]
  if (!a) return "音声が無い"
  const packets: { pts: number; dur: number }[] = []
  await runChecked("ffprobe", ["-v", "error", "-select_streams", String(a.index), "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", src], {
    ...opts,
    onStdout: (line) => {
      const [p, d] = line.trim().split(",").map(Number)
      packets.push({ pts: p, dur: d })
    },
  })
  if (packets.length < 2) return "音声のパケットが少ない"
  for (let i = 0; i < packets.length; i++) {
    const p = packets[i]
    if (!Number.isFinite(p.pts) || !Number.isFinite(p.dur) || p.dur <= 0) return `音声の時刻・長さが無いパケットがある (${i + 1} 番目)`
    if (i > 0) {
      const gap = p.pts - (packets[i - 1].pts + packets[i - 1].dur)
      if (Math.abs(gap) > 0.002) return `音声の時刻が途切れている (${packets[i - 1].pts.toFixed(3)}秒で ${gap.toFixed(3)}秒)`
    }
  }
  const audioDur = packets[packets.length - 1].pts + packets[packets.length - 1].dur - packets[0].pts
  const constantDur = dts.length * step
  const origDur = dts[dts.length - 1] - dts[0] + step
  if (!(Math.abs(constantDur - audioDur) < 0.1)) return `一定間隔の尺 ${constantDur.toFixed(2)}秒 と音声の尺 ${audioDur.toFixed(2)}秒 の差が 0.1 秒以上`
  if (!(Math.abs(origDur - audioDur) >= 0.5)) return `元の映像の尺 ${origDur.toFixed(2)}秒 と音声の尺 ${audioDur.toFixed(2)}秒 の差が 0.5 秒未満`
  return null
}

// フレームの中身 (デコードした絵のハッシュ) を元と結果で全部比べる
// allowedExtra を省くと、元の 0.1% (最低 2 枚) まで増えるのを許す (元のデコードで出てこなかったフレーム)
export async function frameHashes(file: string, map: string, opts: RunOptions): Promise<{ counts: Map<string, number>; total: number }> {
  const counts = new Map<string, number>()
  let total = 0
  await runChecked("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", map, "-fps_mode", "passthrough", "-f", "framemd5", "-"], {
    ...opts,
    onStdout: (line) => {
      if (line.startsWith("#")) return
      const hash = line.split(",").pop()?.trim()
      if (!hash) return
      counts.set(hash, (counts.get(hash) ?? 0) + 1)
      total++
    },
  })
  return { counts, total }
}

export async function compareFrames(src: string, srcMap: string, out: string, opts: RunOptions, allowedMissing = 0, allowedExtra?: number): Promise<FrameCheck> {
  const [a, b] = await Promise.all([frameHashes(src, srcMap, opts), frameHashes(out, "0:v:0", opts)])
  let missing = 0
  for (const [hash, n] of a.counts) missing += Math.max(0, n - (b.counts.get(hash) ?? 0))
  const extra = b.total - (a.total - missing)
  const extraLimit = allowedExtra ?? Math.max(2, Math.ceil(a.total * 0.001))
  return { source: a.total, output: b.total, missing, extra, allowedMissing, allowedExtra: extraLimit, ok: a.total > 0 && missing <= allowedMissing && extra >= 0 && extra <= extraLimit }
}

// 一定間隔で作り直したものを採用する前の確かめ: デコードしたフレームの中身が元と全部同じで、映像と音声の尺が合う
async function verifySameFrames(src: string, out: string, packets: number, info: MediaInfo, opts: RunOptions, ctx: JobContext): Promise<FrameCheck> {
  ctx.log("確かめ: 元と作り直したものを全部デコードして、フレームの中身を比べる")
  const check = await compareFrames(src, `0:${info.video!.index}`, out, opts)
  if (!check.ok || check.output > packets) throw new Error(`フレームが元と違う (元 ${check.source} 枚 / ${check.output} 枚、元にあって無い ${check.missing} 枚、増えた ${check.extra} 枚)`)
  const s = await packetSummary(out, opts)
  if (!(Math.abs(s.video.duration - s.audio.duration) < 0.2)) throw new Error(`映像と音声の尺が合わない (映像 ${s.video.duration.toFixed(2)}秒 / 音声 ${s.audio.duration.toFixed(2)}秒)`)
  ctx.log(`確かめた: フレーム 元 ${check.source} 枚がすべて同じ (作り直したもの ${check.output} 枚)、映像 ${s.video.duration.toFixed(2)}秒 / 音声 ${s.audio.duration.toFixed(2)}秒`)
  return check
}

const COMMON_RATES = ["24000/1001", "24", "25", "30000/1001", "30", "48", "50", "60000/1001", "60", "120"]

function rateNumber(rate: string): number {
  const [n, d] = rate.split("/").map(Number)
  return d ? n / d : n
}

function snapRate(fps: number): string {
  const common = COMMON_RATES.filter((r) => Math.abs(rateNumber(r) - fps) <= 0.005 * fps)
    .sort((a, b) => Math.abs(rateNumber(a) - fps) - Math.abs(rateNumber(b) - fps))[0]
  return common ?? String(Math.round(fps * 1000) / 1000)
}

type NhmlSample = { attrs: Map<string, string>; start: number; end: number; close: string }

// MP4Box が POC から作った時刻 (一定間隔) を、元の時刻の流れに合わせて区間ごとにずらす
// (~/work/fc2fix/fixnhml.py を移したもの)
// - 元で 1秒を超えて飛んでいるところをつなぎ目とし、つなぎ目のあとの最初のキーフレームから新しい区間にする
// - 区間ごとに、元の時刻に一番合うずれ (フレーム単位、中央値) を足す
// - つなぎ目とキーフレームの間のフレーム (参照先が切れている) は、次の区間の表示の直前の空き時刻に置く
function parseNhml(text: string): NhmlSample[] {
  const samples: NhmlSample[] = []
  for (const m of text.matchAll(/<NHNTSample\b([^>]*?)\s*(\/?>)/g)) {
    const attrs = new Map<string, string>()
    for (const a of m[1].matchAll(/(\w+)="([^"]*)"/g)) attrs.set(a[1], a[2])
    samples.push({ attrs, start: m.index!, end: m.index! + m[0].length, close: m[2] })
  }
  return samples
}

function writeNhml(text: string, samples: NhmlSample[]): string {
  let result = ""
  let pos = 0
  for (const s of samples) {
    result += text.slice(pos, s.start) + `<NHNTSample ${[...s.attrs].map(([k, val]) => `${k}="${val}"`).join(" ")} ${s.close}`
    pos = s.end
  }
  return result + text.slice(pos)
}

// 元のパケットと MP4Box が取り込んだサンプルを順番に対応させる。MP4Box は区切り (AUD) やパラメータセットを除くので
// 大きさは元と同じか 512 バイトまで小さい。対応しない元のパケットは、中身がほぼ空 (1KB 以下) のものだけ許す
export function alignPackets(origSizes: number[], nhmlSizes: number[]): number[] {
  const kept: number[] = []
  let j = 0
  for (let i = 0; i < origSizes.length; i++) {
    const diff = j < nhmlSizes.length ? origSizes[i] - nhmlSizes[j] : -1
    if (diff >= 0 && diff <= 512) {
      kept.push(i)
      j++
    } else if (origSizes[i] <= 1024) {
      continue
    } else {
      throw new Error(`MP4Box のサンプルが元と対応しない (${i + 1} 番目: 元 ${origSizes[i]} バイト)`)
    }
  }
  if (j !== nhmlSizes.length) throw new Error(`MP4Box のサンプルが余った (${nhmlSizes.length - j} 個)`)
  if (origSizes.length - kept.length > Math.max(5, origSizes.length * 0.01)) throw new Error(`取り込まれなかったパケットが多すぎる (${origSizes.length - kept.length} 個)`)
  return kept
}

// 表示の順番を、元の時刻の流れに当てはめて作り直す: k 番目に表示するフレームに、元で k 番目に来るパケットの時刻 (+ 並べ替えの遅れ) を付ける
// 区間に分けないので、元のコマ落ちの抜けや細かい時刻の揺れもそのまま残る (中身・音声との位置は元どおり)
export type Times = { dts: number[]; cts: number[]; timescale: number }

export function slotNhml(text: string, origDts: number[]): { text: string; delay: number; splices: number; drift99: number; times: Times } {
  const samples = parseNhml(text)
  const n = samples.length
  if (n !== origDts.length) throw new Error(`フレーム数が元と違う (MP4Box ${n} / 元 ${origDts.length})`)
  const TS = 90000
  const slot = origDts.map((d) => Math.round((d - origDts[0]) * TS))
  for (let i = 1; i < n; i++) if (!(slot[i] > slot[i - 1])) throw new Error("元の復号時刻が増えていない")
  // MP4Box が POC から作った表示時刻の順位 = 表示の順番
  const cts = samples.map((s) => Number(s.attrs.get("DTS")) + Number(s.attrs.get("CTSOffset") ?? 0))
  const order = cts.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i)
  const rank = new Array<number>(n)
  order.forEach((i, k) => (rank[i] = k))
  let delay = 0
  for (let i = 0; i < n; i++) delay = Math.max(delay, slot[i] - slot[rank[i]])
  const times: Times = { dts: slot.slice(), cts: slot.map((_, i) => slot[rank[i]] + delay), timescale: TS }
  samples.forEach((s, i) => {
    s.attrs.set("DTS", String(slot[i]))
    s.attrs.set("CTSOffset", String(slot[rank[i]] + delay - slot[i]))
  })
  const out = writeNhml(text.replace(/timeScale="\d+"/, `timeScale="${TS}"`), samples)
  const gaps = slot.filter((t, i) => i > 0 && t - slot[i - 1] > TS).length
  return { text: out, delay: origDts[0], splices: gaps, drift99: delay / TS, times }
}

export function fixNhml(text: string, origDts: number[], step: number): { text: string; delay: number; splices: number; drift99: number; dropped: number[]; times: Times } {
  const samples = parseNhml(text)
  const n = samples.length
  if (n !== origDts.length) throw new Error(`フレーム数が元と違う (MP4Box ${n} / 元 ${origDts.length})`)
  const dts = samples.map((s) => Number(s.attrs.get("DTS")))
  const unit = dts[1] - dts[0]
  if (!(unit > 0) || dts.some((d, i) => d !== i * unit)) throw new Error("MP4Box の復号時刻が一定間隔になっていない")
  const ctsOffset = samples.map((s) => Number(s.attrs.get("CTSOffset") ?? 0))
  if (ctsOffset.some((c) => c % unit !== 0)) throw new Error("MP4Box の表示時刻がフレームの間隔の倍数になっていない")
  const cts = ctsOffset.map((c, i) => i + c / unit)
  const key = samples.map((s) => s.attrs.get("isRAP") === "yes")

  const splices: number[] = []
  for (let i = 1; i < n; i++) if (origDts[i] - origDts[i - 1] > 1) splices.push(i)
  let starts = [0]
  let orphans: number[] = []
  for (const k of splices) {
    let K = k
    while (K < n && !key[K]) K++
    if (K >= n || K === starts[starts.length - 1]) continue
    for (let j = k; j < K; j++) orphans.push(j)
    starts.push(K)
  }
  starts = [...new Set(starts)].sort((a, b) => a - b)
  const startSet = new Set(starts)
  orphans = [...new Set(orphans)].filter((i) => !startSet.has(i)).sort((a, b) => a - b)
  const bounds = [...starts, n]
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.floor(s.length / 2)]
  }
  const off: number[] = []
  const seg = new Array<number>(n).fill(0)
  for (let si = 0; si < starts.length; si++) {
    const [a, b] = [bounds[si], bounds[si + 1]]
    const values: number[] = []
    for (let i = a; i < b; i++) {
      values.push((origDts[i] - origDts[0]) / step - i)
      seg[i] = si
    }
    off.push(Math.round(median(values)))
  }
  const base0 = off[0]
  const newd = dts.map((_, i) => i + off[seg[i]] - base0)
  const newc = cts.map((c, i) => c + off[seg[i]] - base0)
  for (let si = 1; si < starts.length; si++) {
    const K = starts[si]
    const group = orphans.filter((i) => i < K && i > starts[si - 1] && newd[i] < newd[K])
    if (!group.length) continue
    let firstDisp = Infinity
    for (let j = K; j < bounds[si + 1]; j++) firstDisp = Math.min(firstDisp, newc[j])
    group.forEach((i, r) => {
      newd[i] = newd[K] - (group.length - r)
      newc[i] = Math.max(firstDisp - (group.length - r), newd[i])
    })
  }
  for (let i = 1; i < n; i++) if (!(newd[i] > newd[i - 1])) throw new Error("作り直した復号時刻が増えていない")
  for (let i = 0; i < n; i++) if (newc[i] < newd[i]) throw new Error("作り直した表示時刻が復号時刻より前")
  if (new Set(newc).size !== n) throw new Error("作り直した表示時刻が重複している")
  // 元の時刻の流れとのずれ (秒)。区間ごとのずらしで追えないほど元の間隔がばらばらなら直せない
  const drift = newd.map((d, i) => Math.abs((d + base0) * step - (origDts[i] - origDts[0]))).sort((a, b) => a - b)
  const drift99 = drift[Math.min(n - 1, Math.floor(n * 0.99))]
  if (drift99 > 0.3) throw new Error(`元の時刻とのずれが大きい (99% 点 ${drift99.toFixed(2)}秒)`)

  // つなぎ目とキーフレームの間のフレーム (参照先がつなぎ目の向こう側にある) は、デコードすると壊れた絵になり、
  // ブラウザ (Chrome) はそこでデコードに失敗して止まるので、結果には入れない (IPTD-400 で確認)。
  // サンプルを抜くので、各サンプルにメディアファイル内の位置 (mediaOffset) を付けて、残りのサンプルの中身がずれないようにする
  const dropped = new Set(orphans)
  let offset = 0
  const elements: string[] = []
  samples.forEach((s, i) => {
    const length = Number(s.attrs.get("dataLength"))
    if (!s.attrs.has("mediaOffset")) s.attrs.set("mediaOffset", String(offset))
    offset += length
    if (dropped.has(i)) return
    s.attrs.set("DTS", String(newd[i] * unit))
    const cto = (newc[i] - newd[i]) * unit
    if (cto || s.attrs.has("CTSOffset")) s.attrs.set("CTSOffset", String(cto))
    elements.push(`<NHNTSample ${[...s.attrs].map(([k, val]) => `${k}="${val}"`).join(" ")} ${s.close}${s.close === ">" ? "\n</NHNTSample>" : ""}`)
  })
  const last = samples[samples.length - 1]
  const tail = text.slice(last.end).replace(/^\s*<\/NHNTSample>/, "")
  const result = text.slice(0, samples[0].start) + elements.join("\n") + tail
  // 区間1を 0 始まりにしたぶん、元の時刻の流れに合わせるには映像をこれだけ遅らせる (秒)
  const timescale = Number(/timeScale="(\d+)"/.exec(text)?.[1])
  if (!(timescale > 0)) throw new Error("NHML の timeScale が無い")
  const times: Times = { dts: newd.map((d) => d * unit), cts: newc.map((c) => c * unit), timescale }
  return { text: result, delay: off[0] * step + origDts[0], splices: starts.length - 1, drift99, dropped: [...dropped], times }
}
