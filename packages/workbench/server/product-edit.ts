import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import {
  isPersonLayerKind,
  MAX_LAYER_REF_IMAGES,
  type LayerKind,
  type ReplacementLayerSpec,
} from '../shared/recipe.ts';
import { sourceEditPrompt, type EditTrack } from '../shared/types.ts';
import { parseLastJsonObject } from './child-output.ts';
import { sha256File } from './file-hash.ts';
import type { ChildRunner, ChildRunOptions } from './pipeline.ts';

export const PRODUCT_LAYER_RULES: Readonly<Record<LayerKind, string>> = {
  person_head:
    '只替换指定人物的脸、发型和眼镜，匹配参考图。保留原服装、体态、表情、口型和手部动作，背面不出现正脸。沿新发际线自然衔接原背景，不残留旧发丝或双重轮廓。手或物体经过脸部时保持原有层次和运动模糊，露出后延续同一张脸。',
  person_full:
    '只替换指定人物的整体外观与服装，匹配参考图。保留原片场景、道具及其他人物，保持肢体姿态、运动轨迹与遮挡层次连贯，不残留旧轮廓。',
  product_handheld:
    '只替换指定手持商品或礼盒，严格还原参考图的造型、配色、材质、比例与正面包装文字/Logo，不镜像反转或涂抹文字。完整保留原片人物、手指抓握遮挡层次、手部阴影与拿放运动轨迹，不引入参考图背景。',
  product_static:
    '只替换指定桌面静物或道具，严格还原参考图的外观、材质、比例与透视关系。自然贴合原场景光影、桌面反射与接触阴影，完整保留原片人物与其余环境。',
  screen_billboard:
    '只替换指定屏幕、灯箱或广告牌内的显示画面，严格匹配原屏幕四边框透视、景深虚化与环境反光。完整保留经过屏幕前景的人物、遮挡层次与原片文字角标。',
};

const COEDIT_PRODUCT_LAYER_RULES: Readonly<Record<LayerKind, string>> = {
  person_head:
    '替换指定主角人物的脸、发型和眼镜，匹配对应参考图。保留原服装、体态、表情、口型与手部动作，沿新发际线自然衔接原背景。',
  person_full:
    '替换指定主角人物的整体外观与服装，匹配对应参考图。保持原片肢体姿态、运动轨迹与遮挡层次连贯。',
  product_handheld:
    '替换指定手持商品或礼盒，严格还原参考图的造型、配色、材质、比例与正面包装文字/Logo，不镜像反转或涂抹文字；保持手指抓握遮挡层次、手部阴影与拿放运动轨迹，不引入参考图背景。',
  product_static:
    '替换指定桌面静物或道具，严格还原参考图的外观、材质、比例与透视关系，自然贴合原场景光影、桌面反射与接触阴影。',
  screen_billboard:
    '替换指定屏幕、灯箱或广告牌内的显示画面，严格匹配原屏幕四边框透视、景深虚化与环境反光，保留经过屏幕前景的遮挡层次。',
};

export function buildLayerPrompt(layer: ReplacementLayerSpec, fallbackTopic = ''): string {
  const rule = PRODUCT_LAYER_RULES[layer.kind];
  const userInstruction = layer.instruction.trim() || fallbackTopic.trim();
  const protectClause = layer.protectNote?.trim()
    ? `保留${layer.protectNote.trim().replace(/^保留/, '').replace(/不变$/, '')}不变。`
    : '';
  return [
    '编辑视频1。',
    rule,
    userInstruction,
    protectClause,
    '各镜保持目标外观一致，保留原视频的构图、切点、运镜、动作方向、遮挡关系和时长。只改变指定主体，不添加字幕或水印。',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildJointMultiLayerPrompt(
  layers: readonly ReplacementLayerSpec[],
  layerTracks?: Record<string, EditTrack>,
  extraInstruction = '',
): string {
  const hasPerson = layers.some((l) => isPersonLayerKind(l.kind));
  const lines: string[] = ['编辑视频1，按顺序同时完成以下指定主体替换，互不串扰：'];
  let imageIdx = 1;
  for (const [i, layer] of layers.entries()) {
    const refCount = Math.max(1, layer.refAssetIds.length);
    const refRange =
      refCount === 1 ? `图片${imageIdx}` : `图片${imageIdx}–图片${imageIdx + refCount - 1}`;
    imageIdx += refCount;
    const track = layerTracks?.[layer.id];
    const targetKind = isPersonLayerKind(layer.kind) ? 'person' : 'object';
    const guide = track ? sourceEditPrompt(targetKind, '', track).split('\n')[1] ?? '' : '';
    const rule = hasPerson ? COEDIT_PRODUCT_LAYER_RULES[layer.kind] : PRODUCT_LAYER_RULES[layer.kind];
    const detail = [
      `【主体${i + 1} · ${layer.label}（参考${refRange}）】`,
      rule,
      layer.instruction.trim(),
      layer.protectNote?.trim() ? `保护：${layer.protectNote.trim()}` : '',
      guide,
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(detail);
  }
  if (extraInstruction.trim()) lines.push(extraInstruction.trim());
  lines.push('其余未指定人物、物品与背景全部保持原样，保留原片构图、切点、运镜与时长，不添加字幕或水印。');
  return lines.join('\n');
}

const MAX_NORMALIZED_REF_BYTES = 2 * 1024 * 1024;
const MAX_REF_LONG_SIDE = 1536;

export interface PrepareLayerRefsInput {
  imagePaths: string[];
  maxGatewayImages?: number | null;
  /** Upper bound on returned images (defaults to MAX_LAYER_REF_IMAGES=3 per single layer; pass total length for joint multi-layer). */
  maxImages?: number;
  workDir: string;
  ffmpeg: string;
  runner: ChildRunner;
  options: ChildRunOptions;
}

async function probeImageLongSide(
  file: string,
  ffmpeg: string,
  runner: ChildRunner,
  options: ChildRunOptions,
): Promise<number | null> {
  const ffprobe = join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  try {
    const res = await runner(
      ffprobe,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file],
      options,
    );
    options.signal?.throwIfAborted();
    if (res.code !== 0) return null;
    const parsed = parseLastJsonObject<{ streams?: Array<{ width?: number; height?: number }> }>(res.stdout);
    const s = parsed?.streams?.[0];
    if (typeof s?.width === 'number' && typeof s?.height === 'number' && s.width > 0 && s.height > 0) {
      return Math.max(s.width, s.height);
    }
    return null;
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
}

/**
 * Normalizes 1-3 product/portrait reference images to stay within gateway byte
 * and long-side dimension budgets (atomic writes), and stitches 2-3 product
 * angles into a single multi-view sheet whenever a gateway declares max_images === 1.
 */
export async function prepareLayerReferenceImages(input: PrepareLayerRefsInput): Promise<{
  images: string[];
  stitched: boolean;
}> {
  const { imagePaths, maxGatewayImages, maxImages, workDir, ffmpeg, runner, options } = input;
  if (imagePaths.length === 0) {
    throw new Error('缺少图层参考图，请先上传目标参考图。');
  }
  const cap = typeof maxImages === 'number' && maxImages > 0 ? maxImages : MAX_LAYER_REF_IMAGES;
  const bounded = imagePaths.slice(0, cap);
  for (const file of bounded) {
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new Error(`参考图文件缺失：${file}`);
    }
  }

  const cacheDir = join(workDir, 'project/assets/ref-cache');

  // Stitch multiple angles into one multi-view JPEG when gateway only accepts 1 image.
  if (bounded.length > 1 && maxGatewayImages === 1) {
    mkdirSync(cacheDir, { recursive: true });
    const key = createHash('sha256')
      .update(JSON.stringify(['stitch-v1', ...bounded.map((f) => [extname(f), sha256File(f)])]))
      .digest('hex')
      .slice(0, 16);
    const outPath = join(cacheDir, `multiview-${key}.jpg`);
    if (existsSync(outPath) && statSync(outPath).size > 0) {
      return { images: [outPath], stitched: true };
    }
    const tmpPath = join(cacheDir, `.multiview-${key}-${randomUUID().slice(0, 8)}.tmp.jpg`);
    const args: string[] = ['-y', '-v', 'error'];
    for (const file of bounded) args.push('-i', file);
    const filters = bounded.map(
      (_f, idx) => `[${idx}:v]scale=-2:720:flags=lanczos,setsar=1[v${idx}]`,
    );
    const inputs = bounded.map((_f, idx) => `[v${idx}]`).join('');
    filters.push(`${inputs}hstack=inputs=${bounded.length},scale='min(1920,iw)':-2[out]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3', tmpPath);
    try {
      const res = await runner(ffmpeg, args, options);
      options.signal?.throwIfAborted();
      if (res.code !== 0 || !existsSync(tmpPath) || statSync(tmpPath).size === 0) {
        throw new Error('多角度商品参考图合成失败，请检查参考图格式或单独保留 1 张主图。');
      }
      renameSync(tmpPath, outPath);
      return { images: [outPath], stitched: true };
    } finally {
      rmSync(tmpPath, { force: true });
    }
  }

  // Pre-resize any oversized (>2MB or long side >1536px) image to a bounded JPEG atomically.
  const prepared: string[] = [];
  for (const file of bounded) {
    const size = statSync(file).size;
    const longSide = size <= MAX_NORMALIZED_REF_BYTES ? await probeImageLongSide(file, ffmpeg, runner, options) : null;
    if (size <= MAX_NORMALIZED_REF_BYTES && (longSide === null || longSide <= MAX_REF_LONG_SIDE)) {
      prepared.push(file);
      continue;
    }
    const key = sha256File(file).slice(0, 16);
    mkdirSync(cacheDir, { recursive: true });
    const outPath = join(cacheDir, `norm-${key}.jpg`);
    if (existsSync(outPath) && statSync(outPath).size > 0) {
      prepared.push(outPath);
      continue;
    }
    const tmpPath = join(cacheDir, `.norm-${key}-${randomUUID().slice(0, 8)}.tmp.jpg`);
    try {
      const res = await runner(
        ffmpeg,
        [
          '-y',
          '-v',
          'error',
          '-i',
          file,
          '-vf',
          `scale='if(gt(iw,ih),min(${MAX_REF_LONG_SIDE},iw),-2)':'if(gt(iw,ih),-2,min(${MAX_REF_LONG_SIDE},ih))':flags=lanczos`,
          '-frames:v',
          '1',
          '-q:v',
          '3',
          tmpPath,
        ],
        options,
      );
      options.signal?.throwIfAborted();
      if (res.code === 0 && existsSync(tmpPath) && statSync(tmpPath).size > 0) {
        renameSync(tmpPath, outPath);
        prepared.push(outPath);
      } else {
        prepared.push(file);
      }
    } finally {
      rmSync(tmpPath, { force: true });
    }
  }
  return { images: prepared, stitched: false };
}

function normalizeOcrToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

/**
 * Computes ordered contiguous / bounded-gap match ratio for keyword `needle` inside `haystack`.
 * Unlike unordered character-bag membership, reversed/mirrored strings (e.g. "tsopop" vs "popost")
 * or scattered single characters score low.
 */
function orderedKeywordSimilarity(needle: string, haystack: string): number {
  const a = Array.from(needle);
  const b = Array.from(haystack);
  if (a.length === 0) return 1;
  if (b.length === 0) return 0;
  if (haystack.includes(needle)) return 1;
  // Detect horizontally mirrored packaging/brand text explicitly (e.g. "POPOST" -> "TSOPOP").
  const reversed = [...a].reverse().join('');
  if (reversed !== needle && haystack.includes(reversed)) return 0;

  // Longest common substring length (strictly preserves character order and adjacency).
  let bestLcs = 0;
  const prev = new Uint16Array(b.length + 1);
  const curr = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr.fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        const len = prev[j - 1]! + 1;
        curr[j] = len;
        if (len > bestLcs) bestLcs = len;
      }
    }
    prev.set(curr);
  }
  // Single isolated character hit cannot prove multi-character brand retention.
  if (bestLcs <= 1) return 0;
  return bestLcs / a.length;
}

export interface ProductTextEvidence {
  available: boolean;
  refKeywords: string[];
  matchedRatio: number;
  missingKeywords: string[];
}

/**
 * Evaluates whether legible packaging/brand keywords from reference product OCR
 * survive cleanly on the rendered product region without garbling or mirroring.
 */
export function evaluateProductTextPreservation(
  refLines: readonly string[],
  outputLines: readonly string[],
): ProductTextEvidence {
  const refKeywords = Array.from(
    new Set(
      refLines
        .map((line) => normalizeOcrToken(line))
        .filter((token) => Array.from(token).length >= 2),
    ),
  );
  if (refKeywords.length === 0) {
    return { available: false, refKeywords: [], matchedRatio: 1, missingKeywords: [] };
  }
  const normalizedOutLines = outputLines.map((line) => normalizeOcrToken(line)).filter(Boolean);
  const outputJoined = normalizedOutLines.join('');
  if (!outputJoined) {
    return {
      available: true,
      refKeywords,
      matchedRatio: 0,
      missingKeywords: [...refKeywords],
    };
  }
  const missingKeywords: string[] = [];
  let weightedScore = 0;
  let totalChars = 0;
  for (const kw of refKeywords) {
    const len = Array.from(kw).length;
    totalChars += len;
    const sim = Math.max(
      orderedKeywordSimilarity(kw, outputJoined),
      ...normalizedOutLines.map((line) => orderedKeywordSimilarity(kw, line)),
    );
    weightedScore += sim * len;
    if (sim < 0.7) {
      missingKeywords.push(kw);
    }
  }
  const matchedRatio = totalChars > 0 ? Number((weightedScore / totalChars).toFixed(4)) : 1;
  return {
    available: true,
    refKeywords,
    matchedRatio,
    missingKeywords,
  };
}
