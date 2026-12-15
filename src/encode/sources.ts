// エンコード元の場所: ジョブのファイルは「upload/<相対パス>」か「videos/<ファイル名>」の形で持つ
// - upload: ~/mytube2/upload (サブフォルダも見る)。結果は encoded/<相対パス>.mp4
// - videos: NAS の Videos の直下 (MyTube の一覧と同じ)。結果は Videos/encoded/<ファイル名>.mp4
// どちらも元の動画は消さない・動かさない
//
// 【大事な決まり (2026-12-09 ユーザー指示)】
// - 元の動画を消す処理は作らない。このコードの中で、書き込み・削除・移動をしてよいのは結果の置き場所 (encoded/ と Videos/encoded/) の中だけ
//   (assertOutputPath で必ず確かめる)。元のフォルダ (upload/ と Videos の直下) には何もしない
// - 将来、元を片づける機能を作るときも、消すのではなく NAS の別のフォルダ (例: Videos/_originals/) に移すだけにする。
//   それもユーザーの明示的な指示があるまで作らない・行わない
import fs from "node:fs"
import path from "node:path"
import { CanceledError } from "./process.js"
import { VIDEO_EXTS, VIDEOS_OUTPUT_DIR_NAME, WORK_DIR_NAME, encodePaths } from "./config.js"

export type Root = "upload" | "videos"

export type SourceFile = { name: string; size: number; mtime: number }

// 相対パスを dir の中に限定して解決する (.. などで外に出るものは null)
export function resolveInside(dir: string, rel: string): string | null {
  if (!rel || rel.includes("\0")) return null
  const full = path.resolve(dir, rel)
  return full.startsWith(dir + path.sep) ? full : null
}

export function splitJobFile(file: string): { root: Root; rel: string } | null {
  const m = /^(upload|videos)\/(.+)$/.exec(file)
  return m ? { root: m[1] as Root, rel: m[2] } : null
}

// ジョブのファイル → 元動画の実際のパス
export function sourcePath(file: string): string | null {
  const s = splitJobFile(file)
  if (!s) return null
  if (s.root === "upload") return resolveInside(encodePaths.uploadDir, s.rel)
  // NAS は直下のファイルだけ (encoded の中の結果などは元にしない)
  if (s.rel.includes("/")) return null
  return resolveInside(encodePaths.videosDir, s.rel)
}

// ジョブのファイル → 結果の置き場所 (表示・配信用の「upload/… / videos/…」の形と、実際のパス)
export function outputFor(file: string): { file: string; path: string } | null {
  const s = splitJobFile(file)
  if (!s) return null
  const parsed = path.posix.parse(s.rel)
  const name = path.posix.join(parsed.dir, `${parsed.name}.mp4`)
  if (s.root === "upload") {
    const full = resolveInside(encodePaths.outputDir, name)
    return full ? { file: `encoded/${name}`, path: full } : null
  }
  const rel = path.posix.join(VIDEOS_OUTPUT_DIR_NAME, name)
  const full = resolveInside(encodePaths.videosDir, rel)
  return full ? { file: `videos/${rel}`, path: full } : null
}

// 配信用: 「upload/… / encoded/… / videos/…」→ 実際のパス
export function mediaPath(file: string): string | null {
  const m = /^(upload|encoded|videos)\/(.+)$/.exec(file)
  if (!m) return null
  const dir = m[1] === "upload" ? encodePaths.uploadDir : m[1] === "encoded" ? encodePaths.outputDir : encodePaths.videosDir
  return resolveInside(dir, m[2])
}

export function workDirFor(jobId: number): string {
  return path.join(encodePaths.outputDir, WORK_DIR_NAME, `job-${jobId}`)
}

// upload フォルダ内の動画を (サブフォルダも含めて) 列挙する。name は upload からの相対パス
export function listUploadFiles(): SourceFile[] {
  const dir = encodePaths.uploadDir
  const result: SourceFile[] = []
  const walk = (rel: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(childRel)
      } else if (entry.isFile() && VIDEO_EXTS.has(path.extname(entry.name).toLowerCase())) {
        try {
          const stat = fs.statSync(path.join(dir, childRel))
          result.push({ name: childRel, size: stat.size, mtime: Math.floor(stat.mtimeMs) })
        } catch {}
      }
    }
  }
  walk("")
  return result.sort((a, b) => a.name.localeCompare(b.name, "ja"))
}

// ===== NAS の動画の分類 (2026-11-30 の調査の一覧 TSV) =====
export type NasClass = {
  name: string
  cat: string
  size: number
  duration: number
  vcodec: string
  width: number
  height: number
  fps: number
  videoKbps: number
  // A の理由 (映像mpeg4 / コンテナmkv など) と時刻の壊れ方
  web: string
  ts: string
  order: number
}

let classesCache: { mtime: number; map: Map<string, NasClass> } | null = null

export function loadNasClasses(): Map<string, NasClass> {
  let mtime = 0
  try {
    mtime = fs.statSync(encodePaths.classesFile).mtimeMs
  } catch {
    return new Map()
  }
  if (classesCache && classesCache.mtime === mtime) return classesCache.map
  const map = new Map<string, NasClass>()
  const lines = fs.readFileSync(encodePaths.classesFile, "utf8").split("\n")
  const header = lines[0].split("\t")
  const col = (name: string) => header.indexOf(name)
  const c = { cat: col("cat"), file: col("file"), size: col("size"), dur: col("dur"), vcodec: col("vcodec"), w: col("w"), h: col("h"), fps: col("fps"), vk: col("vk"), web: col("web"), ts: col("ts") }
  lines.slice(1).forEach((line, i) => {
    const f = line.split("\t")
    if (f.length < header.length || !f[c.file]) return
    map.set(f[c.file], {
      name: f[c.file], cat: f[c.cat].replace(/^D_av1$/, "D"), size: Number(f[c.size]) || 0, duration: Number(f[c.dur]) || 0,
      vcodec: f[c.vcodec], width: Number(f[c.w]) || 0, height: Number(f[c.h]) || 0, fps: Number(f[c.fps]) || 0, videoKbps: Number(f[c.vk]) || 0,
      web: f[c.web] ?? "", ts: f[c.ts] ?? "", order: i,
    })
  })
  classesCache = { mtime, map }
  return map
}

// ===== 結果を置く =====

// 書き込み・削除・移動をしてよい場所か (結果の置き場所の中だけ)。外なら例外にする
export function assertOutputPath(p: string): void {
  const full = path.resolve(p)
  const roots = [encodePaths.outputDir, path.join(encodePaths.videosDir, VIDEOS_OUTPUT_DIR_NAME)]
  if (!roots.some((root) => full.startsWith(root + path.sep))) throw new Error(`結果の置き場所の外には書き込まない: ${full}`)
}

// 結果 (「encoded/… / videos/encoded/…」) に対応する _rejected/ の中の、まだ使われていない名前
// 同じ名前がもうあれば「名前 (2).mp4」「名前 (3).mp4」… にする (前に移したものを上書きしない)
function rejectedNameFor(outputFile: string): { file: string; path: string } {
  const m = /^(encoded|videos\/encoded)\/(.+)$/.exec(outputFile)
  if (!m) throw new Error(`結果のパスではない: ${outputFile}`)
  const parsed = path.posix.parse(m[2])
  for (let n = 1; ; n++) {
    const file = `${m[1]}/_rejected/${path.posix.join(parsed.dir, `${parsed.name}${n > 1 ? ` (${n})` : ""}${parsed.ext}`)}`
    const full = mediaPath(file)
    if (!full) throw new Error(`_rejected の置き場所が決められない: ${file}`)
    assertOutputPath(full)
    if (!fs.existsSync(full)) return { file, path: full }
  }
}

// 検査で不合格になった結果を、見比べ用に _rejected へ移す (消さない)。戻り値は「encoded/… / videos/…」の形
export async function moveToRejected(outputFile: string): Promise<{ file: string } | null> {
  const from = mediaPath(outputFile)
  if (!from || !fs.existsSync(from)) return null
  assertOutputPath(from)
  const to = rejectedNameFor(outputFile)
  fs.mkdirSync(path.dirname(to.path), { recursive: true })
  await withRetry("不合格の結果の移動", async () => fs.renameSync(from, to.path))
  return { file: to.file }
}

// 検査で採用しなかったエンコード結果 (作業フォルダの中のファイル) を、そのジョブの結果の名前で _rejected へ移す (消さない)
export async function keepRejected(jobFile: string, candidate: string): Promise<{ file: string } | null> {
  if (!fs.existsSync(candidate)) return null
  const dest = outputFor(jobFile)
  if (!dest) throw new Error(`出力先が決められません: ${jobFile}`)
  const to = rejectedNameFor(dest.file)
  await moveFile(candidate, to.path)
  return { file: to.file }
}

// NAS (CIFS) の一時的なエラー: 間を置いて何回かやり直す
const TRANSIENT_CODES = new Set(["EIO", "EAGAIN", "EBUSY", "ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "EHOSTDOWN", "EHOSTUNREACH", "ENETUNREACH", "ESTALE", "EPIPE"])
const RETRY_WAITS_MS = [10_000, 30_000, 60_000, 120_000, 300_000]

async function withRetry<T>(label: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ""
      if (err instanceof CanceledError || signal?.aborted || !TRANSIENT_CODES.has(code) || attempt >= RETRY_WAITS_MS.length) throw err
      const wait = RETRY_WAITS_MS[attempt]
      console.warn(`${label}: 一時的なエラー (${code})、${wait / 1000} 秒後にやり直す (${attempt + 1}/${RETRY_WAITS_MS.length})`)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

async function moveFile(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    fs.renameSync(from, to)
  } catch (err) {
    // 別のディスク (NAS) へは名前の変更で移せないので、途中のファイル名でコピーしてから入れ替える
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err
    const partial = `${to}.partial`
    await withRetry("NAS への書き込み", async () => {
      try {
        await fs.promises.copyFile(from, partial)
        fs.renameSync(partial, to)
      } catch (err) {
        fs.rmSync(partial, { force: true })
        throw err
      }
    })
    fs.rmSync(from, { force: true })
  }
}

// 作業フォルダのファイルを、結果の置き場所の中のファイルと入れ替える (途中のファイル名で書いてから入れ替える)
export async function moveFileInto(from: string, to: string): Promise<void> {
  assertOutputPath(to)
  await moveFile(from, to)
}

// 結果 (output) を置き場所に移す。前回の結果があれば、消さずに _rejected へ移す (replaced)
// output が無ければ (元のまま) 前回の結果を _rejected へ移すだけ
export async function placeOutput(jobFile: string, output: string | null): Promise<{ placed?: { file: string; size: number }; replaced?: string }> {
  const dest = outputFor(jobFile)
  const src = sourcePath(jobFile)
  if (!dest || !src) throw new Error(`出力先が決められません: ${jobFile}`)
  // 念のため: 元動画を上書きしない
  if (path.resolve(dest.path) === path.resolve(src)) throw new Error(`出力先が元動画と同じです: ${dest.path}`)
  assertOutputPath(dest.path)
  const replaced = fs.existsSync(dest.path) ? (await moveToRejected(dest.file))?.file : undefined
  if (!output) return { replaced }
  await moveFile(output, dest.path)
  return { placed: { file: dest.file, size: fs.statSync(dest.path).size }, replaced }
}

// 処理に使う元動画のローカルのコピー (NAS の元は1回だけコピーして、以後はこれだけを読む)
// upload はもともとサーバーのディスクにあるのでそのまま使う
export function localSourceFor(jobFile: string, jobId: number): string | null {
  const s = splitJobFile(jobFile)
  if (!s) return null
  if (s.root === "upload") return sourcePath(jobFile)
  return path.join(workDirFor(jobId), `source${path.extname(s.rel).toLowerCase()}`)
}

// NAS からのコピーの速さの上限 (MB/秒)。NAS はハードディスクで遅く (全部で 10MB/秒ほど)、
// 全力でコピーすると MyTube の再生や一覧の読み込みが止まるので、余裕を残す
export const COPY_MBPS = Number(process.env.ENCODE_COPY_MBPS) || 5

// NAS の元をローカルにコピーする (途中のファイル名で書いてから入れ替える。中断・キャンセル可)
// mbps = 0 なら上限なし (速さを測るとき)
export async function copyToLocal(src: string, dest: string, signal: AbortSignal, onProgress: (copied: number, total: number) => void, mbps = COPY_MBPS): Promise<number> {
  return withRetry("NAS からのコピー", () => copyOnce(src, dest, signal, onProgress, mbps), signal)
}

async function copyOnce(src: string, dest: string, signal: AbortSignal, onProgress: (copied: number, total: number) => void, mbps: number): Promise<number> {
  const total = fs.statSync(src).size
  const partial = `${dest}.partial`
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  let copied = 0
  const start = Date.now()
  const buffer = Buffer.alloc(1024 * 1024)
  const input = await fs.promises.open(src, "r")
  const output = await fs.promises.open(partial, "w")
  try {
    for (;;) {
      if (signal.aborted) throw new CanceledError()
      const { bytesRead } = await input.read(buffer, 0, buffer.length, copied)
      if (!bytesRead) break
      await output.write(buffer, 0, bytesRead)
      copied += bytesRead
      onProgress(copied, total)
      // 速さが上限を超えたら、その分だけ待つ
      const ahead = mbps > 0 ? (copied / (mbps * 1024 * 1024)) * 1000 - (Date.now() - start) : 0
      if (ahead > 0) await new Promise((resolve) => setTimeout(resolve, ahead))
    }
  } catch (err) {
    await output.close().catch(() => {})
    fs.rmSync(partial, { force: true })
    throw err
  } finally {
    await input.close().catch(() => {})
  }
  await output.close()
  if (fs.statSync(partial).size !== total) {
    fs.rmSync(partial, { force: true })
    throw new Error(`コピーの大きさが違います (${fs.statSync(partial).size} / ${total})`)
  }
  fs.renameSync(partial, dest)
  return total
}
