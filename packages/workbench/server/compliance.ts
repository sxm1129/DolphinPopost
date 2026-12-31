import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createEmptyConsentManifest,
  findForbiddenBiometricField,
  MAX_CONSENT_DECLARATION_LEN,
  MAX_CONSENT_ENTRIES,
  MAX_CONSENT_LABEL_LEN,
  MAX_CONSENT_NOTE_LEN,
  sanitizeAigcBadgeLabel,
  type AigcBadgeConfig,
  type AigcBadgePosition,
  type ConsentManifest,
  type ConsentManifestEntry,
  type ConsentSubjectKind,
} from '../shared/compliance.ts';
import type { JobRecord, JobResult } from '../shared/types.ts';
import { parseLastJsonObject } from './child-output.ts';
import type { ResolvedToolPaths } from './config.ts';
import { probeMediaInfo, readSafeMarkerFile } from './pipeline-media-probe.ts';
import type { ChildRunOptions, ChildRunner } from './pipeline.ts';
import { resolveInside, writeFileAtomicNoSymlink } from './router-files.ts';

export const CONSENT_MANIFEST_FILENAME = 'consent-manifest.json';
const MAX_CONSENT_MANIFEST_BYTES = 256 * 1024;

export class ConsentValidationError extends Error {
  readonly status = 400;
}

const VALID_SUBJECT_KINDS = new Set<string>(['portrait', 'voice']);
const SAFE_ENTRY_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const CJK_FONT_CANDIDATES = [
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Hiragino Sans GB.ttc',
  '/System/Library/Fonts/STHeiti Medium.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc',
  'C:/Windows/Fonts/msyhbd.ttc',
  'C:/Windows/Fonts/msyh.ttc',
];
const LATIN_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
];

const BADGE_PILL_SCRIPT = [
  'import json, sys',
  'from pathlib import Path',
  'from PIL import Image, ImageDraw, ImageFont',
  'req = json.loads(sys.argv[1])',
  'label = str(req["label"])[:32]',
  'font_size = max(14, min(48, int(req["fontSize"])))',
  'out = Path(req["output"])',
  'need_cjk = any(ord(c) > 127 for c in label)',
  'font = None',
  'for p in req["fonts"]:',
  '    if Path(p).is_file():',
  '        try:',
  '            font = ImageFont.truetype(p, font_size)',
  '            break',
  '        except Exception:',
  '            pass',
  'if font is None:',
  '    if need_cjk:',
  '        print(json.dumps({"ok": False, "error": "missing_cjk_font"}))',
  '        raise SystemExit(0)',
  '    font = ImageFont.load_default()',
  'tmp = Image.new("RGBA", (8, 8), (0, 0, 0, 0))',
  'd = ImageDraw.Draw(tmp)',
  'bb = d.textbbox((0, 0), label, font=font)',
  'tw, th = max(1, bb[2] - bb[0]), max(1, bb[3] - bb[1])',
  'px, py = max(10, font_size // 2), max(6, font_size // 3)',
  'w, h = tw + px * 2, th + py * 2',
  'img = Image.new("RGBA", (w, h), (0, 0, 0, 0))',
  'draw = ImageDraw.Draw(img)',
  'r = max(6, min(14, h // 3))',
  'draw.rounded_rectangle([0, 0, w - 1, h - 1], radius=r, fill=(15, 20, 30, 178), outline=(255, 255, 255, 96), width=1)',
  'draw.text((px - bb[0], py - bb[1]), label, font=font, fill=(248, 250, 252, 240))',
  'out.parent.mkdir(parents=True, exist_ok=True)',
  'img.save(out, format="PNG")',
  'print(json.dumps({"ok": True, "width": w, "height": h}))',
].join('\n');

function safeRm(path: string | null | undefined): void {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // best-effort cleanup
  }
}

export function validateConsentManifestInput(raw: unknown, job: Pick<JobRecord, 'id' | 'assets'>): ConsentManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConsentValidationError('授权清单格式无效，应为 JSON 对象。');
  }
  const biometricHit = findForbiddenBiometricField(raw);
  if (biometricHit) {
    throw new ConsentValidationError(`授权清单严禁存储生物特征向量或原始图片/音频（检测到非法字段：${biometricHit}）。`);
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) {
    throw new ConsentValidationError('授权清单 entries 必须为数组。');
  }
  if (obj.entries.length > MAX_CONSENT_ENTRIES) {
    throw new ConsentValidationError(`单任务授权声明最多保留 ${MAX_CONSENT_ENTRIES} 条记录。`);
  }
  const validAssetIds = new Set((job.assets ?? []).map((a) => a.id));
  const seenIds = new Set<string>();
  const now = new Date().toISOString();
  const entries: ConsentManifestEntry[] = obj.entries.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ConsentValidationError(`第 ${idx + 1} 条授权记录格式无效。`);
    }
    const row = item as Record<string, unknown>;
    const rawId = typeof row.id === 'string' ? row.id.trim() : '';
    const id = rawId && SAFE_ENTRY_ID_RE.test(rawId) ? rawId : `consent-${randomUUID().slice(0, 8)}`;
    if (seenIds.has(id)) {
      throw new ConsentValidationError(`授权记录标识重复：${id}`);
    }
    seenIds.add(id);
    if (typeof row.subjectKind !== 'string' || !VALID_SUBJECT_KINDS.has(row.subjectKind)) {
      throw new ConsentValidationError(`第 ${idx + 1} 条授权记录的主体类型无效（仅支持 portrait / voice）。`);
    }
    const subjectLabel = typeof row.subjectLabel === 'string' ? row.subjectLabel.trim().slice(0, MAX_CONSENT_LABEL_LEN) : '';
    if (!subjectLabel) {
      throw new ConsentValidationError(`第 ${idx + 1} 条授权记录请填写主体名称或标识。`);
    }
    if (row.declarationAccepted !== true) {
      throw new ConsentValidationError(`授权记录「${subjectLabel}」必须勾选确认授权声明后才能保存。`);
    }
    const declarationText =
      typeof row.declarationText === 'string' ? row.declarationText.trim().slice(0, MAX_CONSENT_DECLARATION_LEN) : '';
    if (!declarationText) {
      throw new ConsentValidationError(`授权记录「${subjectLabel}」缺少确认声明正文。`);
    }
    const confirmedBy = typeof row.confirmedBy === 'string' ? row.confirmedBy.trim().slice(0, MAX_CONSENT_LABEL_LEN) : '';
    if (!confirmedBy) {
      throw new ConsentValidationError(`授权记录「${subjectLabel}」请填写确认人姓名或团队标识。`);
    }
    const assetIdsRaw = Array.isArray(row.assetIds) ? row.assetIds : [];
    const assetIds: string[] = [];
    for (const rawAid of assetIdsRaw) {
      if (typeof rawAid !== 'string' || !rawAid.trim()) continue;
      const aid = rawAid.trim();
      if (!validAssetIds.has(aid)) {
        throw new ConsentValidationError(`授权记录「${subjectLabel}」引用了不属于当前任务的素材 ID：${aid}`);
      }
      if (!assetIds.includes(aid)) assetIds.push(aid);
    }
    const rawTime = typeof row.confirmedAt === 'string' ? row.confirmedAt.trim() : '';
    const confirmedAt = rawTime && Number.isFinite(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : now;
    const evidenceNote =
      typeof row.evidenceNote === 'string' && row.evidenceNote.trim()
        ? row.evidenceNote.trim().slice(0, MAX_CONSENT_NOTE_LEN)
        : undefined;
    return {
      id,
      subjectKind: row.subjectKind as ConsentSubjectKind,
      subjectLabel,
      assetIds,
      declarationAccepted: true,
      declarationText,
      confirmedBy,
      confirmedAt,
      ...(evidenceNote ? { evidenceNote } : {}),
    };
  });
  return {
    version: 1,
    jobId: job.id,
    updatedAt: now,
    biometricDataStored: false,
    entries,
  };
}

export function readConsentManifest(job: Pick<JobRecord, 'id' | 'workDir' | 'assets'>): ConsentManifest {
  const rawAbs = join(job.workDir, CONSENT_MANIFEST_FILENAME);
  const readRes = readSafeMarkerFile(rawAbs, MAX_CONSENT_MANIFEST_BYTES);
  if (!readRes.exists) {
    return createEmptyConsentManifest(job.id);
  }
  if (readRes.error) {
    throw new ConsentValidationError('授权清单文件异常（不允许符号链接、非普通文件或超过大小上限）。');
  }
  const abs = resolveInside(job.workDir, CONSENT_MANIFEST_FILENAME);
  if (!abs) {
    throw new ConsentValidationError('授权清单路径非法。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.content);
  } catch {
    throw new ConsentValidationError('授权清单文件损坏，无法解析 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConsentValidationError('授权清单文件格式无效。');
  }
  const hit = findForbiddenBiometricField(parsed);
  if (hit) {
    throw new ConsentValidationError(`授权清单检测到非法生物特征字段：${hit}`);
  }
  const obj = parsed as { updatedAt?: unknown; entries?: unknown };
  const safeEntries: ConsentManifestEntry[] = Array.isArray(obj.entries)
    ? obj.entries
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)))
        .slice(0, MAX_CONSENT_ENTRIES)
        .flatMap((row) => {
          const id = typeof row.id === 'string' && SAFE_ENTRY_ID_RE.test(row.id.trim()) ? row.id.trim() : '';
          const kind = typeof row.subjectKind === 'string' && VALID_SUBJECT_KINDS.has(row.subjectKind) ? (row.subjectKind as ConsentSubjectKind) : null;
          const subjectLabel = typeof row.subjectLabel === 'string' ? row.subjectLabel.trim().slice(0, MAX_CONSENT_LABEL_LEN) : '';
          const declarationText = typeof row.declarationText === 'string' ? row.declarationText.trim().slice(0, MAX_CONSENT_DECLARATION_LEN) : '';
          const confirmedBy = typeof row.confirmedBy === 'string' ? row.confirmedBy.trim().slice(0, MAX_CONSENT_LABEL_LEN) : '';
          if (!id || !kind || !subjectLabel || !declarationText || !confirmedBy || row.declarationAccepted !== true) return [];
          const assetIds = Array.isArray(row.assetIds)
            ? row.assetIds.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim())
            : [];
          const confirmedAt =
            typeof row.confirmedAt === 'string' && Number.isFinite(Date.parse(row.confirmedAt))
              ? new Date(row.confirmedAt).toISOString()
              : new Date().toISOString();
          const evidenceNote =
            typeof row.evidenceNote === 'string' && row.evidenceNote.trim()
              ? row.evidenceNote.trim().slice(0, MAX_CONSENT_NOTE_LEN)
              : undefined;
          return [{
            id,
            subjectKind: kind,
            subjectLabel,
            assetIds,
            declarationAccepted: true,
            declarationText,
            confirmedBy,
            confirmedAt,
            ...(evidenceNote ? { evidenceNote } : {}),
          }];
        })
    : [];
  return {
    version: 1,
    jobId: job.id,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    biometricDataStored: false,
    entries: safeEntries,
  };
}

export function writeConsentManifest(job: Pick<JobRecord, 'id' | 'workDir' | 'assets'>, raw: unknown): ConsentManifest {
  const manifest = validateConsentManifestInput(raw, job);
  const rawAbs = join(job.workDir, CONSENT_MANIFEST_FILENAME);
  try {
    const rawStat = lstatSync(rawAbs);
    if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
      throw new ConsentValidationError('授权清单文件异常（不允许符号链接或非普通文件）。');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const abs = resolveInside(job.workDir, CONSENT_MANIFEST_FILENAME);
  if (!abs) {
    throw new ConsentValidationError('授权清单路径非法。');
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileAtomicNoSymlink(abs, JSON.stringify(manifest, null, 2), 0o600);
  return manifest;
}

export function buildBadgeOverlayCoords(position: AigcBadgePosition, margin: number): { x: string; y: string } {
  const m = Math.max(8, Math.round(margin));
  switch (position) {
    case 'top_right':
      return { x: `main_w-overlay_w-${m}`, y: `${m}` };
    case 'bottom_left':
      return { x: `${m}`, y: `main_h-overlay_h-${m}` };
    case 'bottom_right':
      return { x: `main_w-overlay_w-${m}`, y: `main_h-overlay_h-${m}` };
    case 'top_left':
    default:
      return { x: `${m}`, y: `${m}` };
  }
}

export function escapeDrawtextPath(p: string): string {
  // FFmpeg parses -vf through two av_get_token passes (graphparser strips one backslash layer,
  // then av_opt_set_from_string splits on ':' and opens quotes on "'").
  return p
    .replace(/\\/g, '/')
    .replace(/:/g, '\\\\:')
    .replace(/'/g, "\\\\\\'")
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function needsCjkFont(text: string): boolean {
  for (const ch of text) {
    if (ch.charCodeAt(0) > 127) return true;
  }
  return false;
}

function fontCandidatesForLabel(label: string): string[] {
  return needsCjkFont(label) ? CJK_FONT_CANDIDATES : [...CJK_FONT_CANDIDATES, ...LATIN_FONT_CANDIDATES];
}

function findUsableFont(label: string): string | null {
  for (const candidate of fontCandidatesForLabel(label)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function applyAigcBadgeOverlay(params: {
  finalMp4Abs: string;
  workDir: string;
  badge: AigcBadgeConfig | undefined;
  width?: number;
  height?: number;
  tools: ResolvedToolPaths;
  runner: ChildRunner;
  options: ChildRunOptions;
}): Promise<{ ok: boolean; report: NonNullable<JobResult['aigcBadgeApplied']> }> {
  const { finalMp4Abs, workDir, badge, tools, runner, options } = params;
  if (!badge?.enabled || !existsSync(finalMp4Abs)) {
    return {
      ok: false,
      report: {
        enabled: false,
        label: sanitizeAigcBadgeLabel(badge?.label),
        position: badge?.position ?? 'top_left',
        method: 'none',
      },
    };
  }
  const label = sanitizeAigcBadgeLabel(badge.label);
  const position: AigcBadgePosition = badge.position ?? 'top_left';
  const probe = await probeMediaInfo(finalMp4Abs, runner, tools.ffmpegBin, options.redact, options.signal);
  const width = probe.width ?? params.width ?? 720;
  const height = probe.height ?? params.height ?? 1280;
  const fontSize = Math.max(16, Math.min(40, Math.round(Math.min(width, height) * 0.036)));
  const margin = Math.max(14, Math.round(Math.min(width, height) * 0.03));
  const coords = buildBadgeOverlayCoords(position, margin);
  const runId = randomUUID().slice(0, 8);
  const tmpOut = `${finalMp4Abs}.aigc-${runId}.tmp`;
  const badgePng = join(workDir, `project/out/aigc-badge-${runId}.png`);
  const textFile = join(workDir, `project/out/aigc-badge-${runId}.txt`);
  mkdirSync(dirname(badgePng), { recursive: true });

  try {
    // 1. Primary: Pillow RGBA pill PNG + FFmpeg overlay (works even when FFmpeg lacks drawtext)
    if (tools.vision?.python) {
      const pyRes = await runner(
        tools.vision.python,
        ['-I', '-c', BADGE_PILL_SCRIPT, JSON.stringify({ label, fontSize, output: badgePng, fonts: fontCandidatesForLabel(label) })],
        options,
      );
      const parsed = parseLastJsonObject<{ ok?: boolean }>(pyRes.stdout);
      if (pyRes.code === 0 && parsed?.ok && existsSync(badgePng)) {
        const ffRes = await runner(
          tools.ffmpegBin,
          [
            '-y', '-loglevel', 'error',
            '-i', finalMp4Abs,
            '-i', badgePng,
            '-filter_complex', `[0:v][1:v]overlay=${coords.x}:${coords.y}:format=auto[v]`,
            '-map', '[v]', '-map', '0:a?',
            '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p',
            '-c:a', 'copy', '-movflags', '+faststart',
            '-f', 'mp4', tmpOut,
          ],
          options,
        );
        if (ffRes.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
          renameSync(tmpOut, finalMp4Abs);
          return { ok: true, report: { enabled: true, label, position, method: 'pillow_overlay' } };
        }
        safeRm(tmpOut);
      }
    }

    // 2. Secondary: FFmpeg drawtext using UTF-8 textfile= + expansion=none (never interpolating raw label text)
    const fontPath = findUsableFont(label);
    const filterProbe = await runner(tools.ffmpegBin, ['-hide_banner', '-filters'], options);
    if (fontPath && filterProbe.code === 0 && /\bdrawtext\b/.test(filterProbe.stdout)) {
      writeFileSync(textFile, label, 'utf8');
      const posX = position.endsWith('right') ? `w-tw-${margin}` : `${margin}`;
      const posY = position.startsWith('bottom') ? `h-th-${margin}` : `${margin}`;
      const vf = `drawtext=fontfile=${escapeDrawtextPath(fontPath)}:textfile=${escapeDrawtextPath(textFile)}:expansion=none:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8:x=${posX}:y=${posY}`;
      const ffRes = await runner(
        tools.ffmpegBin,
        [
          '-y', '-loglevel', 'error',
          '-i', finalMp4Abs,
          '-vf', vf,
          '-map', '0:v', '-map', '0:a?',
          '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p',
          '-c:a', 'copy', '-movflags', '+faststart',
          '-f', 'mp4', tmpOut,
        ],
        options,
      );
      if (ffRes.code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
        renameSync(tmpOut, finalMp4Abs);
        return { ok: true, report: { enabled: true, label, position, method: 'drawtext' } };
      }
    }

    return {
      ok: false,
      report: {
        enabled: true,
        label,
        position,
        method: 'none',
        fallbackReason: '当前环境缺少 Pillow 视觉环境或带 drawtext 的 FFmpeg/中文字体，已保留未叠加角标的原成片。',
      },
    };
  } finally {
    safeRm(tmpOut);
    safeRm(badgePng);
    safeRm(textFile);
  }
}
