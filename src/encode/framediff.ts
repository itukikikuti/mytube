// 全コマの壊れの検査 (単純な比較): 元と結果を全コマデコードし、両方を同じ大きさの白黒の絵 (320x180。縦長なら 180x320) に縮めて比べる
// - 結果の1コマごとに、元の近くのコマ (時刻の作り直しや一定間隔への変換で数コマずれることがある) の中で一番近いものを探す
//   (探すのは 1/4 に縮めた絵で行い、速くする)。つなぎ目などで大きくずれたら、広く探して合わせ直す
// - あわせて、元のコマの時刻 (pts) から「結果の n 番目のコマ = n/fps の時刻の元のコマ」(エンコードの fps フィルターと同じ対応) も候補にする
//   (黒い区間や止まった絵では絵から位置が決まらないため。元の時刻が使えないときは、デコードした順番から付け直した時刻を使う)
// - 合わせたコマどうしを、絵全体の PSNR と、画面を 8x4 のマスに区切ったマスごとの PSNR で比べ、一番悪いマスで判定する
//   (一部分だけ崩れたコマを見逃さないため)
import { spawn } from "node:child_process"
import type { RunOptions } from "./process.js"

const GRID_X = 8
const GRID_Y = 4
// 1コマごとに見る元の近くの範囲 (前後のコマ数) と、合わせ直すときに探す範囲
const NEAR = 3
const FAR = 600
// 時刻から見込んだ位置へ合わせ直すときに跳べる最大 (秒)。止まった絵が長く続いて位置が FAR より遅れたときのため
const JUMP_SECONDS = 120

// 壊れの判定の基準 (2026-12-14 に決め直した値)
// 時刻の作り直しで壊れていた結果: 壊れたコマ 10.4 万コマのうち 99.98% は一番悪いマスが 12 dB 未満 (全部 14 dB 未満)
// 合格している普通の結果 15 本 (CRF 25〜49、360p〜1080p、縦長を含む) と、壊れを疑った 2 本: どのコマも一番悪いマスは 14.1 dB 以上
// → 12 dB を境にする (普通の結果の最低から 2 dB の余裕)
export const FRAME_DIFF_LIMITS = {
  // 一番悪いマスの PSNR (dB) がこれより低いコマを「壊れたコマ」とする
  badCellPsnr: 12,
  // 壊れたコマがこれだけ (秒) 続いたら不合格
  failRunSeconds: 0.5,
  // 壊れたコマが全体のこの割合を超えたら不合格
  failRatio: 0.005,
  // 壊れたコマが少しでもあれば要確認
  reviewAny: true,
}

export type FrameDiffCheck = {
  frames: number
  sourceFrames: number
  size: string
  bad: number
  worstRun: number
  worstRunAt: number
  // 絵全体の PSNR
  minPsnr: number
  p1: number
  mean: number
  // 一番悪いマスの PSNR
  cellMin: number
  cellP1: number
  cellMean: number
  cellMinAt: number
  // 一番悪いマスの PSNR がそれぞれの値より低かったコマの数 (基準を決めるときの目安)
  below: Record<string, number>
  status: "pass" | "review" | "fail"
}

// ffmpeg で縮めた白黒の生の絵を順に読む。withTimes なら、各コマの時刻 (秒) も showinfo から読む (times[i] が i 番目のコマ)
function frameReader(file: string, map: string, w: number, h: number, opts: RunOptions, withTimes = false) {
  const size = w * h
  const ff = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-nostats", "-v", withTimes ? "info" : "error", "-i", file, "-map", map, "-an", "-sn", "-dn", "-fps_mode", "passthrough",
    "-vf", `scale=${w}:${h}:flags=area,format=gray${withTimes ? ",showinfo" : ""}`, "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "pipe"] })
  const times: number[] = []
  let line = ""
  let count = 0
  const onAbort = () => ff.kill("SIGKILL")
  opts.signal?.addEventListener("abort", onAbort, { once: true })
  let buf: Buffer = Buffer.alloc(0)
  let ended = false
  let error = ""
  const waiters: (() => void)[] = []
  ff.stdout.on("data", (c: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c
    if (buf.length > size * 32) ff.stdout.pause()
    waiters.splice(0).forEach((x) => x())
  })
  ff.stderr.on("data", (c: Buffer) => {
    if (!withTimes) {
      error = (error + c.toString()).slice(-2000)
      return
    }
    const lines = (line + c.toString()).split("\n")
    line = lines.pop() ?? ""
    for (const l of lines) {
      const m = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*\S+\s+pts_time:(\S+)/.exec(l)
      if (m) times.push(Number(m[1]))
      else if (!/^\s|^(Input|Output|Stream|Press|\[Parsed_showinfo)/.test(l)) error = (error + l + "\n").slice(-2000)
    }
    waiters.splice(0).forEach((x) => x())
  })
  ff.on("close", () => {
    ended = true
    opts.signal?.removeEventListener("abort", onAbort)
    waiters.splice(0).forEach((x) => x())
  })
  return {
    async next(): Promise<Uint8Array | null> {
      for (;;) {
        // 時刻も読むときは、そのコマの時刻が届くまで待つ
        if (buf.length >= size && (!withTimes || times.length > count || ended)) {
          count++
          const f = new Uint8Array(buf.subarray(0, size))
          buf = buf.subarray(size)
          if (buf.length < size * 16) ff.stdout.resume()
          return f
        }
        if (ended) return null
        ff.stdout.resume()
        await new Promise<void>((r) => waiters.push(r))
      }
    },
    error: () => error,
    time: (i: number) => times[i],
  }
}

type Frame = { full: Uint8Array; thumb: Uint8Array }

// 1/4 に縮めた絵 (位置合わせ用)
function thumbOf(full: Uint8Array, w: number, h: number): Uint8Array {
  const tw = w / 4
  const th = h / 4
  const t = new Uint8Array(tw * th)
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      let s = 0
      for (let j = 0; j < 4; j++) {
        const row = (y * 4 + j) * w + x * 4
        s += full[row] + full[row + 1] + full[row + 2] + full[row + 3]
      }
      t[y * tw + x] = s >> 4
    }
  }
  return t
}

// center, center+1, center-1, center+2, ... の順
function around(center: number, range: number): number[] {
  const list = [center]
  for (let d = 1; d <= range; d++) list.push(center + d, center - d)
  return list
}

function mse(a: Uint8Array, b: Uint8Array): number {
  let s = 0
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i]
    s += d * d
  }
  return s / a.length
}

function toPsnr(m: number): number {
  return m === 0 ? 99 : 10 * Math.log10((255 * 255) / m)
}

// 絵全体とマスごとの PSNR
function compare(a: Uint8Array, b: Uint8Array, w: number, h: number): { whole: number; cell: number } {
  const cw = w / GRID_X
  const ch = h / GRID_Y
  const cells = new Float64Array(GRID_X * GRID_Y)
  let total = 0
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / ch) * GRID_X
    const row = y * w
    for (let x = 0; x < w; x++) {
      const d = a[row + x] - b[row + x]
      const dd = d * d
      total += dd
      cells[cy + Math.floor(x / cw)] += dd
    }
  }
  let worst = 0
  for (const c of cells) worst = Math.max(worst, c)
  return { whole: toPsnr(total / (w * h)), cell: toPsnr(worst / (cw * ch)) }
}

// 縦長の動画は 180x320 で比べる (向きを合わせる。デコードすると回転の指定が効くので、表示の向きで見る)
export function compareSize(v: { width: number; height: number; rotation?: number }): { w: number; h: number } {
  const turned = Math.abs(v.rotation ?? 0) % 180 === 90
  const tall = turned ? v.width > v.height : v.height > v.width
  return tall ? { w: 180, h: 320 } : { w: 320, h: 180 }
}

// 元のコマと結果のコマの時刻の対応
// - fps: 結果 (一定間隔) のフレームレート
// - sourceFps: 元の平均のフレームレート (時刻の見込みに使う)
// - byOrder: 結果を、元の時刻を使わずデコードした順番から付け直して作ったとき (このときの元の i 番目の時刻は i / orderRate)
export type FrameTiming = { sourceFps?: number; byOrder?: boolean; orderRate?: number }

export async function compareFrameDiff(original: string, originalMap: string, result: string, fps: number, opts: RunOptions = {}, size = { w: 320, h: 180 }, timing: FrameTiming = {}): Promise<FrameDiffCheck> {
  const { w, h } = size
  const sourceFps = timing.sourceFps || fps
  const src = frameReader(original, originalMap, w, h, opts, !timing.byOrder)
  // 元の i 番目のコマの時刻 (最初のコマからの秒)。読めなかったコマは前のコマ + 1コマ分
  const srcTimes: number[] = []
  const srcTime = (i: number) => {
    while (srcTimes.length <= i) {
      const j = srcTimes.length
      const raw = timing.byOrder ? j / (timing.orderRate || sourceFps) : src.time(j)
      const prev = j ? srcTimes[j - 1] : 0
      srcTimes.push(Number.isFinite(raw) ? raw : prev + 1 / sourceFps)
    }
    return srcTimes[i] - srcTimes[0]
  }
  // fps フィルターと同じ対応: 結果の n 番目には、時刻を 1/fps 単位に丸めて n 以下になる最後の元のコマが入る
  let timePtr = 0
  const slotOf = (i: number) => Math.round(srcTime(i) * fps)
  // (元の時刻が壊れていても、いまの位置から JUMP_SECONDS より先へは読み進めない)
  const byTime = async (n: number) => {
    while (timePtr + 1 <= pos + JUMP_SECONDS * sourceFps && (await need(timePtr + 1)) && slotOf(timePtr + 1) <= n) timePtr++
    return timePtr
  }
  const out = frameReader(result, "0:v:0", w, h, opts)
  const ref: Frame[] = []
  let base = 0 // ref[0] の番号
  let srcDone = false
  const need = async (index: number) => {
    while (!srcDone && base + ref.length <= index) {
      const f = await src.next()
      if (!f) srcDone = true
      else ref.push({ full: f, thumb: thumbOf(f, w, h) })
    }
    return index - base < ref.length
  }
  const at = (index: number) => ref[index - base]
  const L = FRAME_DIFF_LIMITS
  const wholeScores: number[] = []
  const cellScores: number[] = []
  let pos = 0
  let bad = 0
  let run = 0
  let worstRun = 0
  let worstRunAt = 0
  let cellMin = 99
  let cellMinAt = 0
  let lastResync = -Infinity
  let n = 0
  // 位置合わせの「合っている」の目安 (1/4 の絵の PSNR)
  const ALIGN_OK = 18
  for (;;) {
    const full = await out.next()
    if (!full) break
    const thumb = thumbOf(full, w, h)
    // 同じくらい近いコマが並ぶとき (止まった絵) は、いまの位置に近いものを採る (位置が後ろへずれていかないように)
    let best = -1
    let bestIdx = pos
    for (const k of around(pos, NEAR)) {
      if (k < base || !(await need(k))) continue
      const p = toPsnr(mse(thumb, at(k).thumb))
      if (p > best) { best = p; bestIdx = k }
    }
    // 合わせたコマどうしを細かく比べる (近くの数コマの中で一番悪いマスが良いものを採る)
    const refine = async (center: number) => {
      let r = { whole: -1, cell: -1, k: center }
      for (const k of around(center, 1)) {
        if (k < base || !(await need(k))) continue
        const s = compare(full, at(k).full, w, h)
        if (s.cell > r.cell) r = { ...s, k }
      }
      return r
    }
    let score = await refine(bestIdx)
    // 時刻から決まる元のコマとも比べ、そちらが合っていれば移る
    // (黒い区間・止まった絵・ゆっくり変わる絵で、絵から位置が決まらずずれていくのを直す)
    const expected = await byTime(n)
    const drift = Math.abs(expected - bestIdx)
    if (drift > 1 && drift <= JUMP_SECONDS * sourceFps) {
      const s = await refine(expected)
      if (s.cell > score.cell) score = s
    }
    // 合っていないようなら、広く探して合わせ直す (1秒に1回まで)
    if ((best < ALIGN_OK || score.cell < L.badCellPsnr) && n - lastResync >= fps) {
      lastResync = n
      let far = -1
      let farIdx = bestIdx
      // いまの位置の前後と、時刻から見込んだ元の位置の前後を探す
      const list = around(pos, FAR)
      if (Math.abs(expected - pos) > FAR && Math.abs(expected - pos) <= JUMP_SECONDS * sourceFps) list.push(...around(expected, Math.ceil(sourceFps)))
      for (const k of list) {
        if (k < base || !(await need(k))) continue
        const p = toPsnr(mse(thumb, at(k).thumb))
        if (p > far) { far = p; farIdx = k }
      }
      if (farIdx !== bestIdx) {
        const s = await refine(farIdx)
        if (s.cell > score.cell) score = s
      }
    }
    bestIdx = score.k
    wholeScores.push(score.whole)
    cellScores.push(score.cell)
    if (score.cell < cellMin) { cellMin = score.cell; cellMinAt = n }
    if (score.cell < L.badCellPsnr) {
      bad++
      run++
      if (run > worstRun) { worstRun = run; worstRunAt = n - run + 1 }
      pos++
    } else {
      run = 0
      pos = bestIdx + 1
    }
    n++
    // 時刻から決まる位置が遅れていても、JUMP_SECONDS より前のコマは持たない
    const keepFrom = Math.min(pos, Math.max(timePtr, pos - JUMP_SECONDS * sourceFps)) - FAR - NEAR
    if (keepFrom - base > 1200) {
      ref.splice(0, keepFrom - base)
      base = keepFrom
    }
  }
  while (!srcDone) {
    const f = await src.next()
    if (!f) srcDone = true
    else base++
  }
  if (!n) throw new Error(`結果をデコードできない ${out.error()}`)
  const sortedWhole = [...wholeScores].sort((a, b) => a - b)
  const sortedCell = [...cellScores].sort((a, b) => a - b)
  const runSec = worstRun / fps
  const status = runSec >= L.failRunSeconds || bad / n > L.failRatio ? "fail" : bad > 0 && L.reviewAny ? "review" : "pass"
  return {
    frames: n, sourceFrames: base + ref.length, size: `${w}x${h}`, bad, worstRun, worstRunAt: worstRunAt / fps,
    minPsnr: sortedWhole[0], p1: sortedWhole[Math.floor(n * 0.01)], mean: wholeScores.reduce((a, b) => a + b, 0) / n,
    cellMin, cellP1: sortedCell[Math.floor(n * 0.01)], cellMean: cellScores.reduce((a, b) => a + b, 0) / n, cellMinAt: cellMinAt / fps,
    below: Object.fromEntries([8, 10, 12, 14, 16, 18, 20].map((t) => [t, cellScores.filter((x) => x < t).length])),
    status,
  }
}
