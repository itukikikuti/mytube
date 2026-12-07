import fs from "node:fs"
import path from "node:path"
import { Readable } from "node:stream"
import type { Context } from "hono"
import { getMimeType } from "hono/utils/mime"

// URL 用に相対パスの各要素をエンコードする (# や ? を含むファイル名でも壊れないように)
export function encodePathSegments(rel: string): string {
  return rel.split("/").map(encodeURIComponent).join("/")
}

const EXTRA_MIME: Record<string, string> = {
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".ts": "video/mp2t",
  ".avi": "video/x-msvideo",
}

// Range 対応でファイルを返す (動画のシーク用)
export function sendFile(c: Context, file: string) {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
    if (!stat.isFile()) return c.notFound()
  } catch {
    return c.notFound()
  }
  const ext = path.extname(file).toLowerCase()
  c.header("Content-Type", EXTRA_MIME[ext] ?? getMimeType(file) ?? "application/octet-stream")
  c.header("Accept-Ranges", "bytes")
  c.header("Last-Modified", stat.mtime.toUTCString())
  const size = stat.size
  const match = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "")
  if (!match || size === 0) {
    c.header("Content-Length", String(size))
    if (c.req.method === "HEAD") return c.body(null, 200)
    return c.body(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, 200)
  }
  let start = match[1] ? Number(match[1]) : size - Number(match[2])
  let end = match[1] && match[2] ? Number(match[2]) : size - 1
  start = Math.max(0, start)
  end = Math.min(end, size - 1)
  if (start > end) {
    c.header("Content-Range", `bytes */${size}`)
    return c.body(null, 416)
  }
  c.header("Content-Length", String(end - start + 1))
  c.header("Content-Range", `bytes ${start}-${end}/${size}`)
  if (c.req.method === "HEAD") return c.body(null, 206)
  return c.body(Readable.toWeb(fs.createReadStream(file, { start, end })) as ReadableStream, 206)
}
