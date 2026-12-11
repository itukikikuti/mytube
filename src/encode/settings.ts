import { z } from "zod"

// エンコード設定 (画面から変更でき、ジョブ開始時の値がジョブに記録される)
// 既定値は 2026-12 にユーザーと決めたルール:
// 元と比べた VMAF 95 (1秒×8か所のサンプルの平均) を満たす一番大きい CRF (10〜55) を探し、見込みが元の 90% 以下ならエンコード
export const encodeSettingsSchema = z.object({
  // 目標画質 (元と比べたサンプルの VMAF 平均)
  targetQuality: z.coerce.number().min(0).max(100).default(95),
  // SVT-AV1 のプリセット (小さいほど遅くて高圧縮)。探索も本番も同じプリセット
  preset: z.coerce.number().int().min(0).max(13).default(6),
  crfMin: z.coerce.number().int().min(1).max(63).default(10),
  crfMax: z.coerce.number().int().min(1).max(63).default(55),
  // CRF を決めるサンプルの長さ (秒)。全体から 1秒ずつ均等に集める
  sampleSeconds: z.coerce.number().int().min(2).max(120).default(8),
  // SVT-AV1 に追加で渡すパラメータ (key=value をコロンか空白で区切る)。tune=0 は見た目の画質 (VQ) 向け
  svtParams: z.string().trim().max(500).regex(/^[\w\s.:=,+-]*$/).default("tune=0"),
  // 見込みのサイズ (音声も含めた全体) が元のこの倍率以下ならエンコードする (2026-12-11 に 70% → 90%)
  shrinkRatio: z.coerce.number().min(0.1).max(1).default(0.9),
  // 音声の上限 kbps (これ以下の aac/opus/mp3 はそのまま、それ以外は Opus)
  audioMaxKbps: z.coerce.number().int().min(16).max(512).default(96),
  // 出力の解像度 (短辺) と fps の上限
  maxShortSide: z.coerce.number().int().min(144).max(4320).default(1080),
  maxFps: z.coerce.number().min(10).max(240).default(60),
})

export type EncodeSettings = z.infer<typeof encodeSettingsSchema>

export const defaultEncodeSettings: EncodeSettings = encodeSettingsSchema.parse({})
