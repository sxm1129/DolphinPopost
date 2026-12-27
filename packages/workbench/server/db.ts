import { chmodSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type {
  AnchorStrategy,
  AssetRole,
  CostEstimate,
  EditTarget,
  EditBox,
  JobAsset,
  JobEvent,
  JobModels,
  JobPlan,
  JobRecord,
  JobResult,
  JobStage,
  JobStatus,
  VoiceMode,
} from '../shared/types.ts';

interface RawJobRow {
  id: string;
  title: string;
  status: string;
  stage: string;
  auto_run: number;
  voice_mode: string;
  topic: string;
  trim_start_sec: number;
  trim_end_sec: number;
  ref_video_duration_sec: number | null;
  anchor_strategy: string;
  edit_target: EditTarget;
  edit_box_json: string | null;
  recipe_json?: string | null;
  ref_audio_text: string;
  language?: string;
  models_json: string;
  plan_json: string | null;
  estimate_json: string | null;
  result_json: string | null;
  error_message: string | null;
  work_dir: string;
  created_at: string;
  updated_at: string;
}

interface RawAssetRow {
  id: string;
  job_id: string;
  role: string;
  filename: string;
  rel_path: string;
  mime: string;
  size_bytes: number;
  created_at: string;
}

interface RawEventRow {
  id: number;
  job_id: string;
  level: string;
  stage: string;
  message: string;
  created_at: string;
}

export interface CreateJobInput {
  id: string;
  title: string;
  topic: string;
  voiceMode: VoiceMode;
  autoRun: boolean;
  trimStartSec: number;
  trimEndSec: number;
  anchorStrategy: AnchorStrategy;
  editTarget?: EditTarget;
  recipe?: ReplicationRecipe | null;
  refAudioText: string;
  language?: string;
  models: JobModels;
  workDir: string;
}

export interface UpdateJobPatch {
  title?: string;
  status?: JobStatus;
  stage?: JobStage;
  autoRun?: boolean;
  voiceMode?: VoiceMode;
  topic?: string;
  trimStartSec?: number;
  trimEndSec?: number;
  refVideoDurationSec?: number | null;
  anchorStrategy?: AnchorStrategy;
  editTarget?: EditTarget;
  editBox?: EditBox | null;
  recipe?: ReplicationRecipe | null;
  refAudioText?: string;
  language?: string;
  models?: JobModels;
  plan?: JobPlan | null;
  estimate?: CostEstimate | null;
  result?: JobResult | null;
  errorMessage?: string | null;
}

const SINGLE_SLOT_ROLES = new Set<AssetRole>([
  'ref_video',
  'ref_clip',
  'person_image',
  'ref_audio',
  'cloned_preview',
  'voice_track',
  'anchor_image',
  'final_mp4',
  'separated_vocals',
  'separated_bgm',
  'caption_erased_clip',
  'mixed_audio',
]);

const MAX_EVENTS_PER_JOB = 2000;

function safeChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore chmod failures on non-POSIX filesystems
  }
}

const parseJsonObject = <T>(raw: string | null, context: string): T | null => {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(`[workbench] Ignoring non-object JSON in ${context}`);
      return null;
    }
    return parsed as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[workbench] Failed to parse JSON in ${context}: ${msg}`);
    return null;
  }
};

const assetUrl = (jobId: string, relPath: string): string =>
  `/api/jobs/${encodeURIComponent(jobId)}/files/${relPath.split('/').map(encodeURIComponent).join('/')}`;

const rowToAsset = (row: RawAssetRow): JobAsset => ({
  id: row.id,
  jobId: row.job_id,
  role: row.role as AssetRole,
  filename: row.filename,
  relPath: row.rel_path,
  mime: row.mime,
  sizeBytes: row.size_bytes,
  url: assetUrl(row.job_id, row.rel_path),
  createdAt: row.created_at,
});

const rowToJob = (row: RawJobRow, assets?: JobAsset[]): JobRecord => ({
  id: row.id,
  title: row.title,
  status: row.status as JobStatus,
  stage: row.stage as JobStage,
  autoRun: row.auto_run === 1,
  voiceMode: row.voice_mode as VoiceMode,
  topic: row.topic,
  trimStartSec: row.trim_start_sec,
  trimEndSec: row.trim_end_sec,
  refVideoDurationSec: row.ref_video_duration_sec,
  anchorStrategy: row.anchor_strategy as AnchorStrategy,
  ...(row.anchor_strategy === 'source_edit' ? { editTarget: row.edit_target } : {}),
  ...(row.anchor_strategy === 'source_edit' && row.edit_box_json
    ? { editBox: parseJsonObject<EditBox>(row.edit_box_json, `jobs(${row.id}).edit_box_json`) ?? undefined } : {}),
  ...(row.recipe_json
    ? { recipe: parseJsonObject<ReplicationRecipe>(row.recipe_json, `jobs(${row.id}).recipe_json`) } : {}),
  refAudioText: row.ref_audio_text,
  ...(row.language ? { language: row.language } : {}),
  models: parseJsonObject<JobModels>(row.models_json, `jobs(${row.id}).models_json`) ?? {
    llm: '',
    image: '',
    video: '',
    videoResolution: '480P',
    tts: '',
  },
  plan: parseJsonObject<JobPlan>(row.plan_json, `jobs(${row.id}).plan_json`),
  estimate: parseJsonObject<CostEstimate>(row.estimate_json, `jobs(${row.id}).estimate_json`),
  result: parseJsonObject<JobResult>(row.result_json, `jobs(${row.id}).result_json`),
  errorMessage: row.error_message,
  workDir: row.work_dir,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(assets ? { assets } : {}),
});

export function assertSupportedNodeVersion(version = process.versions.node): void {
  const match = /^(\d+)\.(\d+)/.exec(version);
  const major = Number(match?.[1] ?? 0);
  const minor = Number(match?.[2] ?? 0);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error(
      `@popost/workbench requires Node.js >= 22.13.0 for unflagged built-in node:sqlite and --experimental-strip-types (current: v${version})`,
    );
  }
}

export class WorkbenchDb {
  private readonly db: DatabaseSyncType;
  private readonly eventCountsSincePrune = new Map<string, number>();

  constructor(dbPath: string) {
    assertSupportedNodeVersion();
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      safeChmod(dirname(dbPath), 0o700);
    }
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    if (dbPath !== ':memory:') {
      safeChmod(dbPath, 0o600);
      safeChmod(`${dbPath}-wal`, 0o600);
      safeChmod(`${dbPath}-shm`, 0o600);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL,
        auto_run INTEGER NOT NULL DEFAULT 0,
        voice_mode TEXT NOT NULL DEFAULT 'native_host',
        topic TEXT NOT NULL DEFAULT '',
        trim_start_sec REAL NOT NULL DEFAULT 0,
        trim_end_sec REAL NOT NULL DEFAULT 10.7,
        ref_video_duration_sec REAL,
        anchor_strategy TEXT NOT NULL DEFAULT 'faithful_bg',
        edit_target TEXT NOT NULL DEFAULT 'auto' CHECK (edit_target IN ('auto', 'person', 'object')),
        edit_box_json TEXT,
        recipe_json TEXT,
        ref_audio_text TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        models_json TEXT NOT NULL,
        plan_json TEXT,
        estimate_json TEXT,
        result_json TEXT,
        error_message TEXT,
        work_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_assets (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        filename TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        mime TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_assets_job ON job_assets(job_id, role);
      CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id);
    `);

    const verRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(verRow?.user_version ?? 0);
    if (version < 1) {
      const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === 'language')) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN language TEXT NOT NULL DEFAULT '';");
      }
      this.db.exec('PRAGMA user_version = 1;');
    }
    if (version < 2) {
      const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: string }>;
      if (!cols.some(c => c.name === 'edit_target')) {
        this.db.exec("ALTER TABLE jobs ADD COLUMN edit_target TEXT NOT NULL DEFAULT 'auto' CHECK (edit_target IN ('auto', 'person', 'object'));");
      }
      this.db.exec('PRAGMA user_version = 2;');
    }
    if (version < 3) {
      const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: string }>;
      if (!cols.some(c => c.name === 'edit_box_json')) this.db.exec('ALTER TABLE jobs ADD COLUMN edit_box_json TEXT;');
      this.db.exec('PRAGMA user_version = 3;');
    }
    if (version < 4) {
      const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: string }>;
      if (!cols.some(c => c.name === 'recipe_json')) this.db.exec('ALTER TABLE jobs ADD COLUMN recipe_json TEXT;');
      this.db.exec('PRAGMA user_version = 4;');
    }
  }

  /** Marks jobs that were mid-flight during a previous server shutdown as failed so users can resume safely. */
  recoverInterruptedJobs(): number {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET status = 'failed',
          error_message = '任务因工作台服务重启中断，可点击重试从已完成阶段断点继续（不会重复扣费已提交的视频任务）。',
          updated_at = ?
      WHERE status IN ('queued', 'analyzing', 'generating', 'rendering')
    `);
    const info = stmt.run(now);
    return Number(info.changes ?? 0);
  }

  createJob(input: CreateJobInput): JobRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO jobs (
          id, title, status, stage, auto_run, voice_mode, topic,
          trim_start_sec, trim_end_sec, ref_video_duration_sec,
          anchor_strategy, edit_target, recipe_json, ref_audio_text, language, models_json, work_dir, created_at, updated_at
        ) VALUES (?, ?, 'draft', 'upload', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.id,
        input.title,
        input.autoRun ? 1 : 0,
        input.voiceMode,
        input.topic,
        input.trimStartSec,
        input.trimEndSec,
        input.anchorStrategy,
        input.editTarget ?? 'auto',
        input.recipe ? JSON.stringify(input.recipe) : null,
        input.refAudioText,
        input.language ?? '',
        JSON.stringify(input.models),
        input.workDir,
        now,
        now,
      );
    const created = this.getJob(input.id);
    if (!created) throw new Error(`Failed to read newly created job ${input.id}`);
    return created;
  }

  listJobs(limit = 50, offset = 0): JobRecord[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?')
      .all(safeLimit, safeOffset) as unknown as RawJobRow[];
    return rows.map((row) => rowToJob(row));
  }

  countJobs(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM jobs').get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as unknown as RawJobRow | undefined;
    if (!row) return null;
    const assets = this.listAssets(id);
    return rowToJob(row, assets);
  }

  updateJob(id: string, patch: UpdateJobPatch): JobRecord | null {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.title !== undefined) add('title', patch.title);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.stage !== undefined) add('stage', patch.stage);
    if (patch.autoRun !== undefined) add('auto_run', patch.autoRun ? 1 : 0);
    if (patch.voiceMode !== undefined) add('voice_mode', patch.voiceMode);
    if (patch.topic !== undefined) add('topic', patch.topic);
    if (patch.trimStartSec !== undefined) add('trim_start_sec', patch.trimStartSec);
    if (patch.trimEndSec !== undefined) add('trim_end_sec', patch.trimEndSec);
    if (patch.refVideoDurationSec !== undefined) add('ref_video_duration_sec', patch.refVideoDurationSec);
    if (patch.anchorStrategy !== undefined) add('anchor_strategy', patch.anchorStrategy);
    if (patch.editTarget !== undefined) add('edit_target', patch.editTarget);
    if (patch.editBox !== undefined) add('edit_box_json', patch.editBox ? JSON.stringify(patch.editBox) : null);
    if (patch.recipe !== undefined) add('recipe_json', patch.recipe ? JSON.stringify(patch.recipe) : null);
    if (patch.refAudioText !== undefined) add('ref_audio_text', patch.refAudioText);
    if (patch.language !== undefined) add('language', patch.language);
    if (patch.models !== undefined) add('models_json', JSON.stringify(patch.models));
    if (patch.plan !== undefined) add('plan_json', patch.plan ? JSON.stringify(patch.plan) : null);
    if (patch.estimate !== undefined) add('estimate_json', patch.estimate ? JSON.stringify(patch.estimate) : null);
    if (patch.result !== undefined) add('result_json', patch.result ? JSON.stringify(patch.result) : null);
    if (patch.errorMessage !== undefined) add('error_message', patch.errorMessage);

    if (sets.length === 0) return this.getJob(id);

    add('updated_at', new Date().toISOString());
    values.push(id);

    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getJob(id);
  }

  cancelJobIfActive(id: string, errorMessage = '任务已取消'): JobRecord | null {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(`
        UPDATE jobs
        SET status = 'cancelled',
            error_message = ?,
            updated_at = ?
        WHERE id = ? AND status IN ('queued', 'analyzing', 'generating', 'rendering')
      `)
      .run(errorMessage, now, id);
    if (Number(info.changes ?? 0) === 0) return null;
    return this.getJob(id);
  }

  deleteJob(id: string): boolean {
    const info = this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    this.eventCountsSincePrune.delete(id);
    return Number(info.changes ?? 0) > 0;
  }

  upsertAsset(input: {
    id: string;
    jobId: string;
    role: AssetRole;
    filename: string;
    relPath: string;
    mime: string;
    sizeBytes: number;
  }): JobAsset {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // Replace prior single-slot roles cleanly inside an atomic transaction
      if (SINGLE_SLOT_ROLES.has(input.role)) {
        this.db.prepare('DELETE FROM job_assets WHERE job_id = ? AND role = ?').run(input.jobId, input.role);
      }
      // Deduplicate legacy/repeated clip rows pointing at the same relative path
      if (input.role === 'ref_clip' || input.role === 'generated_clip') {
        this.db
          .prepare("DELETE FROM job_assets WHERE job_id = ? AND role = 'generated_clip' AND rel_path = ?")
          .run(input.jobId, input.relPath);
      }
      this.db
        .prepare(`
          INSERT INTO job_assets (id, job_id, role, filename, rel_path, mime, size_bytes, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(input.id, input.jobId, input.role, input.filename, input.relPath, input.mime, input.sizeBytes, now);
      this.db.prepare('UPDATE jobs SET updated_at = ? WHERE id = ?').run(now, input.jobId);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }

    return {
      id: input.id,
      jobId: input.jobId,
      role: input.role,
      filename: input.filename,
      relPath: input.relPath,
      mime: input.mime,
      sizeBytes: input.sizeBytes,
      url: assetUrl(input.jobId, input.relPath),
      createdAt: now,
    };
  }

  deleteAssetById(jobId: string, assetId: string): JobAsset | null {
    const now = new Date().toISOString();
    let existing: RawAssetRow | undefined;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      existing = this.db
        .prepare('SELECT * FROM job_assets WHERE job_id = ? AND id = ?')
        .get(jobId, assetId) as unknown as RawAssetRow | undefined;
      if (existing) {
        const info = this.db.prepare('DELETE FROM job_assets WHERE job_id = ? AND id = ?').run(jobId, assetId);
        if (Number(info.changes ?? 0) > 0) {
          this.db.prepare('UPDATE jobs SET updated_at = ? WHERE id = ?').run(now, jobId);
        }
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
    return existing ? rowToAsset(existing) : null;
  }

  deleteAssetsByRoles(jobId: string, roles: readonly AssetRole[]): number {
    if (roles.length === 0) return 0;
    const placeholders = roles.map(() => '?').join(', ');
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const info = this.db
        .prepare(`DELETE FROM job_assets WHERE job_id = ? AND role IN (${placeholders})`)
        .run(jobId, ...roles);
      const deleted = Number(info.changes ?? 0);
      if (deleted > 0) {
        this.db.prepare('UPDATE jobs SET updated_at = ? WHERE id = ?').run(now, jobId);
      }
      this.db.exec('COMMIT;');
      return deleted;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  listAssets(jobId: string): JobAsset[] {
    const rows = this.db
      .prepare('SELECT * FROM job_assets WHERE job_id = ? ORDER BY created_at ASC, id ASC')
      .all(jobId) as unknown as RawAssetRow[];
    return rows.map(rowToAsset);
  }

  getAssetByRole(jobId: string, role: AssetRole): JobAsset | null {
    const row = this.db
      .prepare('SELECT * FROM job_assets WHERE job_id = ? AND role = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(jobId, role) as unknown as RawAssetRow | undefined;
    return row ? rowToAsset(row) : null;
  }

  appendEvent(jobId: string, level: JobEvent['level'], stage: JobStage, message: string): JobEvent {
    const now = new Date().toISOString();
    const info = this.db
      .prepare('INSERT INTO job_events (job_id, level, stage, message, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(jobId, level, stage, message, now);
    const rowId = Number(info.lastInsertRowid);
    const count = (this.eventCountsSincePrune.get(jobId) ?? 0) + 1;
    if (count >= 50) {
      this.eventCountsSincePrune.set(jobId, 0);
      this.db
        .prepare(
          'DELETE FROM job_events WHERE job_id = ? AND id NOT IN (SELECT id FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?)',
        )
        .run(jobId, jobId, MAX_EVENTS_PER_JOB);
    } else {
      this.eventCountsSincePrune.set(jobId, count);
    }
    return {
      id: rowId,
      jobId,
      level,
      stage,
      message,
      createdAt: now,
    };
  }

  listEvents(jobId: string, limit = 100): JobEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM (SELECT * FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
      .all(jobId, limit) as unknown as RawEventRow[];
    return rows.map((r) => ({
      id: r.id,
      jobId: r.job_id,
      level: r.level as JobEvent['level'],
      stage: r.stage as JobStage,
      message: r.message,
      createdAt: r.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
