import { z } from "zod"
import { run, runChecked, type RunOptions } from "./process.js"

const streamSchema = z.object({
  index: z.number(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  pix_fmt: z.string().optional(),
  r_frame_rate: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  nb_frames: z.string().optional(),
  duration: z.string().optional(),
  start_time: z.string().optional(),
  channels: z.number().optional(),
  bit_rate: z.string().optional(),
  tags: z.record(z.string(), z.string()).optional(),
  color_primaries: z.string().optional(),
  color_transfer: z.string().optional(),
  color_space: z.string().optional(),
  color_range: z.string().optional(),
  disposition: z.object({ attached_pic: z.number().optional() }).partial().optional(),
  side_data_list: z.array(z.object({ rotation: z.number().optional() }).passthrough()).optional(),
})

const probeSchema = z.object({
  streams: z.array(streamSchema).default([]),
  format: z.object({
    format_name: z.string().optional(),
    duration: z.string().optional(),
    start_time: z.string().optional(),
    bit_rate: z.string().optional(),
  }).default({}),
})

export type ProbeStream = z.infer<typeof streamSchema>

export type AudioTrack = {
  index: number
  codec: string
  channels: number
  // bps。分からなければ 0
  bitRate: number
  // 準備で全編をデコードしたときのエラーの数 (壊れた音声はコピーせずエンコードし直す)
  decodeErrors?: number
  duration: number
  startTime: number
}

// 画面表示やエンコードに使う動画情報
export type MediaInfo = {
  formatName: string
  duration: number
  startTime: number
  bitRate: number
  video: {
    index: number
    codec: string
    width: number
    height: number
    pixFmt: string
    fps: number
    avgFps: number
    // r_frame_rate / avg_frame_rate の元の書き方 (例: 30000/1001)
    rate: string
    avgRate: string
    frames: number
    // bps。分からなければ 0
    bitRate: number
    startTime: number
    rotation: number
    colorPrimaries?: string
    colorTransfer?: string
    colorSpace?: string
    colorRange?: string
  } | null
  // 最初の音声 (表示用)
  audio: AudioTrack | null
  // すべての音声トラック
  audios: AudioTrack[]
}

// ストリームのビットレート (MKV は mkvmerge が付ける BPS タグから)
function streamBitRate(s: ProbeStream): number {
  const tagged = s.tags ? Number(s.tags.BPS ?? s.tags["BPS-eng"] ?? Object.entries(s.tags).find(([k]) => k.startsWith("BPS"))?.[1]) : 0
  return Number(s.bit_rate) || tagged || 0
}

function parseRate(rate?: string): number {
  if (!rate) return 0
  const [n, d] = rate.split("/").map(Number)
  return d ? n / d : n || 0
}

export async function probeMedia(file: string, options: RunOptions = {}): Promise<MediaInfo> {
  const { stdout } = await runChecked("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], options)
  const data = probeSchema.parse(JSON.parse(stdout))
  const duration = Number(data.format.duration) || 0
  const formatStart = Number(data.format.start_time) || 0
  const v = data.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic)
  const audios: AudioTrack[] = data.streams.filter((s) => s.codec_type === "audio").map((s) => ({
    index: s.index,
    codec: s.codec_name ?? "?",
    channels: s.channels ?? 0,
    bitRate: streamBitRate(s),
    duration: Number(s.duration) || duration,
    startTime: Number(s.start_time) || 0,
  }))
  const formatBitRate = Number(data.format.bit_rate) || 0
  const fps = parseRate(v?.r_frame_rate)
  const avgFps = parseRate(v?.avg_frame_rate) || fps
  return {
    formatName: data.format.format_name ?? "",
    duration,
    startTime: formatStart,
    bitRate: formatBitRate,
    video: v ? {
      index: v.index,
      codec: v.codec_name ?? "?",
      width: v.width ?? 0,
      height: v.height ?? 0,
      pixFmt: v.pix_fmt ?? "",
      fps,
      avgFps,
      rate: v.r_frame_rate ?? "",
      avgRate: v.avg_frame_rate ?? "",
      frames: Number(v.nb_frames) || Math.round((Number(v.duration) || duration) * avgFps),
      // 映像のビットレートが無ければ、全体から音声を引いて見積もる
      bitRate: streamBitRate(v) || Math.max(0, formatBitRate - audios.reduce((sum, t) => sum + t.bitRate, 0)),
      startTime: Number(v.start_time) || 0,
      rotation: Math.round(v.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation ?? 0),
      colorPrimaries: v.color_primaries,
      colorTransfer: v.color_transfer,
      colorSpace: v.color_space,
      colorRange: v.color_range,
    } : null,
    audio: audios[0] ?? null,
    audios,
  }
}

// パケットを1回だけ読んで、最初の映像・音声ストリームのパケット数と実際の長さをまとめて出す
// 編集リストで捨てられるパケット (flags に D) はデコードしても出てこないので数えない
// 長い動画はパケットの行が多く、出力をまとめて受け取ると上限で切れるので1行ずつ処理する
export type StreamPackets = { packets: number; duration: number }

export async function packetSummary(file: string, options: RunOptions = {}): Promise<{ video: StreamPackets; audio: StreamPackets }> {
  const types = new Map<number, string>()
  const stats = new Map<number, { packets: number; first: number; last: number }>()
  const onLine = (line: string) => {
    const parts = line.trim().split(",")
    const index = Number(parts[0])
    if (!parts[0] || !Number.isInteger(index)) return
    // ストリームの行は「番号,種類」、パケットの行は「番号,時刻,長さ,flags」
    if (parts.length === 2 && Number.isNaN(Number(parts[1]))) {
      types.set(index, parts[1])
      return
    }
    if (parts[3]?.includes("D")) return
    const s = stats.get(index) ?? { packets: 0, first: Infinity, last: -Infinity }
    s.packets++
    const pts = Number(parts[1])
    const dur = Number(parts[2])
    if (parts[1] && Number.isFinite(pts)) {
      s.first = Math.min(s.first, pts)
      s.last = Math.max(s.last, pts + (parts[2] && Number.isFinite(dur) ? dur : 0))
    }
    stats.set(index, s)
  }
  await runChecked("ffprobe", ["-v", "error", "-show_entries", "packet=stream_index,pts_time,duration_time,flags:stream=index,codec_type", "-of", "csv=p=0", file], { ...options, onStdout: onLine })
  const of = (type: string): StreamPackets => {
    const index = [...types].filter(([, t]) => t === type).map(([i]) => i).sort((a, b) => a - b)[0]
    const s = index === undefined ? undefined : stats.get(index)
    if (!s) return { packets: 0, duration: 0 }
    return { packets: s.packets, duration: Number.isFinite(s.first) ? s.last - s.first : 0 }
  }
  return { video: of("video"), audio: of("audio") }
}

// 全編をデコードしてエラーの行を集める (エラーが無ければ空配列)。streams で映像だけ・音声だけにもできる
export async function decodeErrors(file: string, options: RunOptions = {}, streams: "all" | "video" | "audio" = "all"): Promise<string[]> {
  const maps = [...(streams !== "audio" ? ["-map", "0:v:0?"] : []), ...(streams !== "video" ? ["-map", "0:a:0?"] : [])]
  const result = await run("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, ...maps, "-f", "null", "-"], options)
  const errors = result.stderr.split("\n").map((l) => l.trim()).filter(Boolean)
  if (result.code !== 0) errors.push(`ffmpeg が終了コード ${result.code} で終了`)
  return errors
}

// 出力のフレームレート (この一定間隔で時刻を作り直す)。
// r_frame_rate が平均と合っていればそれを、合わなければ (可変フレームレート・時刻が壊れている) 平均に近い一般的な値を使う
const COMMON_RATES = ["24000/1001", "24", "25", "30000/1001", "30", "48", "50", "60000/1001", "60", "120"]

// 時刻が壊れていてデコードした順番から時刻を付け直すときの割合: 実際のコマ数 ÷ 尺 (音声があれば音声の尺に合わせる)
// 決まった値 (outputFrameRate) と 0.1% 以内なら決まった値をそのまま使う (ふつうの動画は今までと同じ)
export function orderFrameRate(info: MediaInfo): string {
  const common = outputFrameRate(info)
  const v = info.video!
  const duration = info.audios[0]?.duration || info.duration
  if (!(v.frames > 0 && duration > 0)) return common
  const actual = v.frames / duration
  return Math.abs(actual - parseRate(common)) <= 0.001 * parseRate(common) ? common : actual.toFixed(6)
}

export function outputFrameRate(info: MediaInfo): string {
  const v = info.video!
  const avg = v.avgFps || v.fps || 30
  if (v.rate && v.fps > 0 && Math.abs(v.fps - avg) <= 0.001 * avg) return v.rate
  // 時刻が壊れていると平均もずれるので、1% 以内で一番近いものにそろえる
  const common = COMMON_RATES.filter((r) => Math.abs(parseRate(r) - avg) <= 0.01 * avg)
    .sort((a, b) => Math.abs(parseRate(a) - avg) - Math.abs(parseRate(b) - avg))[0]
  return common ?? String(Math.round(avg * 1000) / 1000)
}

export function rateValue(rate: string): number {
  return parseRate(rate)
}

// 映像のパケットの時刻が壊れていないかを調べる (デコードしないので速い)。壊れていれば理由を返す
// - B フレームがあるのに全パケットで表示時刻 = 復号時刻 (MP4 の ctts が無い): 表示の順番が狂う
// - 表示時刻が無い・重複している・(B フレームが無いのに) 逆行している・復号時刻より前
export async function timestampProblem(file: string, options: RunOptions = {}, stream = "v:0"): Promise<string | null> {
  let hasBFrames = 0
  const pts: number[] = []
  let missing = 0
  let backwards = 0
  let beforeDts = 0
  let differs = false
  const onLine = (line: string) => {
    const parts = line.trim().split(",")
    if (!parts[0]) return
    // ストリームの行は has_b_frames の1つだけ、パケットの行は「pts,dts」
    if (parts.length === 1) {
      hasBFrames = Number(parts[0]) || 0
      return
    }
    const p = Number(parts[0])
    const d = Number(parts[1])
    if (!Number.isFinite(p)) {
      missing++
      return
    }
    if (pts.length && p <= pts[pts.length - 1]) backwards++
    if (Number.isFinite(d)) {
      if (p !== d) differs = true
      if (p < d) beforeDts++
    }
    pts.push(p)
  }
  // 長い動画は出力をまとめて受け取ると上限で切れるので1行ずつ処理する
  await runChecked("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", "packet=pts,dts:stream=has_b_frames", "-of", "csv=p=0", file], { ...options, onStdout: onLine })
  if (!pts.length) return null
  const problems: string[] = []
  if (missing) problems.push(`表示時刻の無いパケット ${missing} 個`)
  if (hasBFrames > 0 && !differs && pts.length > 1) problems.push("B フレームがあるのに全パケットで表示時刻 = 復号時刻")
  const sorted = [...pts].sort((a, b) => a - b)
  let duplicates = 0
  for (let i = 1; i < sorted.length; i++) if (sorted[i] === sorted[i - 1]) duplicates++
  if (duplicates) problems.push(`表示時刻の重複 ${duplicates} 個`)
  if (hasBFrames === 0 && backwards) problems.push(`表示時刻の逆行 ${backwards} 個`)
  if (beforeDts) problems.push(`表示時刻が復号時刻より前 ${beforeDts} 個`)
  return problems.length ? problems.join("、") : null
}

// 映像のパケットの時刻 (秒) と大きさを、復号の順番 (ファイル内の順番) で読む。時刻を作り直すときの元の時刻の流れに使う
export type VideoPacket = { dts: number; pts: number; size: number }

export async function videoPackets(file: string, stream: string, options: RunOptions = {}): Promise<VideoPacket[]> {
  const packets: VideoPacket[] = []
  await runChecked("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", "packet=dts_time,pts_time,size", "-of", "csv=p=0", file], {
    ...options,
    onStdout: (line) => {
      const [p, d, size] = line.trim().split(",")
      if (size === undefined) return
      const pts = Number(p)
      const dts = Number(d)
      packets.push({ pts, dts: Number.isFinite(dts) ? dts : pts, size: Number(size) || 0 })
    },
  })
  return packets
}
