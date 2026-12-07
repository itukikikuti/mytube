import path from "node:path"

// エンコード画面・ワーカー共通のパス設定 (環境変数で変更可能)
// upload: エンコード元の動画を置くフォルダ (読み取りのみ。元の動画は消さない・動かさない)
// encoded: upload の動画の結果の出力先 (videos とは別。一覧・DB には登録しない)
// videos: NAS の動画 (MyTube の一覧と同じフォルダ)。結果は videos/encoded/ に出す (元は消さない・動かさない)
export const encodePaths = {
  uploadDir: path.resolve(process.env.ENCODE_UPLOAD_DIR ?? "upload"),
  outputDir: path.resolve(process.env.ENCODE_OUTPUT_DIR ?? "encoded"),
  videosDir: path.resolve(process.env.ENCODE_VIDEOS_DIR ?? "videos"),
  dbPath: path.resolve(process.env.ENCODE_DB ?? "data/encode.sqlite"),
  // NAS の動画の分類 (A/B1/B2/C/D。2026-11-30 の調査結果の一覧 TSV)
  classesFile: path.resolve(process.env.ENCODE_NAS_CLASSES ?? "data/nas-classes.tsv"),
}

// videos の中で結果を置くフォルダ (MyTube の一覧は videos の直下しか読まないので、ここは一覧に出ない)
export const VIDEOS_OUTPUT_DIR_NAME = "encoded"

export const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".wmv", ".flv", ".ts", ".m2ts", ".mpg", ".mpeg", ".3gp"])

// encoded 内の作業用フォルダ (一覧には出さない)
export const WORK_DIR_NAME = ".work"
