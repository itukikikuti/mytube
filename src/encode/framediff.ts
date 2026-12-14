// 全コマの壊れの検査 (単純な比較): 元と結果を全コマデコードし、両方を同じ小さい白黒の絵 (80x45) に縮めて比べる
// 結果の1コマごとに、元の近くのコマ (時刻の作り直しや一定間隔への変換で数コマずれることがある) の中で一番近いものとの PSNR をとる
// つなぎ目などで大きくずれたら、広く探して合わせ直す。壊れたコマ (どの元のコマとも似ていない) が続けば不合格
import { spawn } from "node:child_process"
import type { RunOptions } from "./process.js"

const W = 80
const H = 45
const SIZE = W * H
// 1コマごとに見る元の近くの範囲 (前後のコマ数) と、合わせ直すときに探す範囲
const NEAR = 3
const FAR = 600

// 壊れの判定の基準 (2026-12-14 に決めた): 合格している結果 (CRF 26〜49、4K の縮小、MPEG-4 の元など) のふつうのコマは最低でも 18〜19 dB、
// 時刻の作り直しで壊れていた結果のコマは 1〜15 dB (11 万コマ中 10.4 万コマ)。その間の 15 dB を境にする
export const FRAME_DIFF_LIMITS = {
  // これより低い PSNR (dB) のコマを「壊れたコマ」とする
  badPsnr: 15,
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
  bad: number
  worstRun: number
  worstRunAt: number
  minPsnr: number
  p1: number
  mean: number
  // PSNR がそれぞれの値より低かったコマの数 (基準を決めるときの目安)
  below: Record<string, number>
  status: "pass" | "review" | "fail"
}

// ffmpeg で 80x45 の白黒の生の絵を順に読む
function frameReader(file: string, map: string, opts: RunOptions) {
  const ff = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", map, "-an", "-sn", "-dn", "-fps_mode", "passthrough",
    "-vf", `scale=${W}:${H}:flags=area,format=gray`, "-f", "rawvideo", "-"], { stdio: ["ignore", "pipe", "pipe"] })
  const onAbort = () => ff.kill("SIGKILL")
  opts.signal?.addEventListener("abort", onAbort, { once: true })
  let buf: Buffer = Buffer.alloc(0)
  let ended = false
  let error = ""
  const waiters: (() => void)[] = []
  ff.stdout.on("data", (c: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c
    if (buf.length > SIZE * 64) ff.stdout.pause()
    waiters.splice(0).forEach((w) => w())
  })
  ff.stderr.on("data", (c: Buffer) => { error = (error + c.toString()).slice(-2000) })
  ff.on("close", () => {
    ended = true
    opts.signal?.removeEventListener("abort", onAbort)
    waiters.splice(0).forEach((w) => w())
  })
  return {
    async next(): Promise<Uint8Array | null> {
      for (;;) {
        if (buf.length >= SIZE) {
          const f = new Uint8Array(buf.subarray(0, SIZE))
          buf = buf.subarray(SIZE)
          if (buf.length < SIZE * 32) ff.stdout.resume()
          return f
        }
        if (ended) return null
        ff.stdout.resume()
        await new Promise<void>((r) => waiters.push(r))
      }
    },
    error: () => error,
  }
}

function psnr(a: Uint8Array, b: Uint8Array): number {
  let s = 0
  for (let i = 0; i < SIZE; i++) {
    const d = a[i] - b[i]
    s += d * d
  }
  const mse = s / SIZE
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse)
}

export async function compareFrameDiff(original: string, originalMap: string, result: string, fps: number, opts: RunOptions = {}): Promise<FrameDiffCheck> {
  const src = frameReader(original, originalMap, opts)
  const out = frameReader(result, "0:v:0", opts)
  // 元のコマ (読んだ分を残す。古いものは捨てる)
  const ref: Uint8Array[] = []
  let base = 0 // ref[0] の番号
  let srcDone = false
  const need = async (index: number) => {
    while (!srcDone && base + ref.length <= index) {
      const f = await src.next()
      if (!f) srcDone = true
      else ref.push(f)
    }
    return index - base < ref.length
  }
  const at = (index: number) => ref[index - base]
  const scores: number[] = []
  let pos = 0 // 結果のいまのコマに対応する元のコマの番号 (の見込み)
  let bad = 0
  let run = 0
  let worstRun = 0
  let worstRunAt = 0
  let lastResync = -Infinity
  let n = 0
  for (;;) {
    const f = await out.next()
    if (!f) break
    // 近くを探す
    let best = -1
    let bestIdx = pos
    for (let k = pos - NEAR; k <= pos + NEAR; k++) {
      if (k < base || !(await need(k))) continue
      const p = psnr(f, at(k))
      if (p > best) { best = p; bestIdx = k }
    }
    // 合っていなければ広く探して合わせ直す (壊れたコマが続くときは1秒に1回まで)
    if (best < FRAME_DIFF_LIMITS.badPsnr && n - lastResync >= fps) {
      lastResync = n
      for (let k = Math.max(base, pos - FAR); k <= pos + FAR; k++) {
        if (!(await need(k))) break
        const p = psnr(f, at(k))
        if (p > best) { best = p; bestIdx = k }
      }
    }
    scores.push(best)
    if (best < FRAME_DIFF_LIMITS.badPsnr) {
      bad++
      run++
      if (run > worstRun) { worstRun = run; worstRunAt = n - run + 1 }
      pos++
    } else {
      run = 0
      pos = bestIdx + 1
    }
    n++
    // 使い終わった古い元のコマを捨てる (合わせ直しで戻る分は残す)
    const keepFrom = pos - FAR - NEAR
    if (keepFrom - base > 2000) {
      ref.splice(0, keepFrom - base)
      base = keepFrom
    }
  }
  // 残りの元のコマも数える
  while (!srcDone) {
    const f = await src.next()
    if (!f) srcDone = true
    else ref.push(f)
  }
  if (!n) throw new Error(`結果をデコードできない ${out.error()}`)
  const sorted = [...scores].sort((a, b) => a - b)
  const L = FRAME_DIFF_LIMITS
  const runSec = worstRun / fps
  const status = runSec >= L.failRunSeconds || bad / n > L.failRatio ? "fail" : bad > 0 && L.reviewAny ? "review" : "pass"
  return {
    frames: n, sourceFrames: base + ref.length, bad, worstRun, worstRunAt: worstRunAt / fps,
    minPsnr: sorted[0], p1: sorted[Math.floor(n * 0.01)], mean: scores.reduce((a, b) => a + b, 0) / n,
    below: Object.fromEntries([12, 15, 18, 20, 22, 25].map((t) => [t, scores.filter((x) => x < t).length])), status,
  }
}
