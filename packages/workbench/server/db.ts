import { chmodSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { ReplicationRecipe } from '../shared/recipe.ts';
import type {
  AnchorStrategy,
  AssetRole,
  BudgetCurrencyUsage,
  BudgetLimits,
  BudgetReservationRecord,
  BudgetReservationStatus,
  BudgetSummary,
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

export class BudgetLimitError extends Error {
  readonly status = 429;
  readonly code = 'BUDGET_LIMIT_EXCEEDED';
  readonly details: {
    track: 'daily_amount' | 'job_units' | 'daily_units';
    currency?: string;
    used: number;
    adding: number;
    limit: number;
    jobId?: string;
  };
  constructor(
    message: string,
    details: BudgetLimitError['details'],
  ) {
    super(message);
    this.name = 'BudgetLimitError';
    this.details = details;
  }
}

export interface BudgetReservationItem {
  id?: string;
  jobId: string;
  unitId: string;
  quoteId?: string | null;
  amount?: number | null;
  currency?: string | null;
  billableUnits?: number;
}

interface RawBudgetReservationRow {
  id: string;
  job_id: string;
  unit_id: string;
  quote_id: string | null;
  amount: number | null;
  currency: string | null;
  billable_units: number;
  status: string;
  created_at: string;
  updated_at: string;
}

const rowToBudgetReservation = (row: RawBudgetReservationRow): BudgetReservationRecord => ({
  id: row.id,
  jobId: row.job_id,
  unitId: row.unit_id,
  quoteId: row.quote_id,
  amount: row.amount,
  currency: row.currency,
  billableUnits: Number(row.billable_units),
  status: row.status as BudgetReservationStatus,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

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
  'dub_target',
  'voice_track',
  'anchor_image',
  'cta_image',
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

      CREATE TABLE IF NOT EXISTS budget_reservations (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        quote_id TEXT,
        amount REAL,
        currency TEXT,
        billable_units INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_assets_job ON job_assets(job_id, role);
      CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id);
      CREATE INDEX IF NOT EXISTS idx_budget_res_job ON budget_reservations(job_id, status);
      CREATE INDEX IF NOT EXISTS idx_budget_res_day ON budget_reservations(created_at, status);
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
    if (version < 5) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS budget_reservations (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          unit_id TEXT NOT NULL,
          quote_id TEXT,
          amount REAL,
          currency TEXT,
          billable_units INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_budget_res_job ON budget_reservations(job_id, status);
        CREATE INDEX IF NOT EXISTS idx_budget_res_day ON budget_reservations(created_at, status);
        PRAGMA user_version = 5;
      `);
    }
  }

  /** Marks jobs that were mid-flight during a previous server shutdown as failed so users can resume safely, and flags in-flight budget reservations as orphaned_unknown. */
  recoverInterruptedJobs(): number {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const info = this.db.prepare(`
        UPDATE jobs
        SET status = 'failed',
            error_message = '任务因工作台服务重启中断，可点击重试从已完成阶段断点继续（不会重复扣费已提交的视频任务）。',
            updated_at = ?
        WHERE status IN ('queued', 'analyzing', 'generating', 'rendering')
      `).run(now);
      this.db.prepare(`
        UPDATE budget_reservations
        SET status = 'orphaned_unknown',
            updated_at = ?
        WHERE status = 'reserved'
      `).run(now);
      this.db.exec('COMMIT;');
      return Number(info.changes ?? 0);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    }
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

  reserveBudgetBatch(
    items: readonly BudgetReservationItem[],
    limits?: BudgetLimits,
    now: Date = new Date(),
  ): BudgetReservationRecord[] {
    if (items.length === 0) return [];
    const nowIso = now.toISOString();
    const dayUtc = nowIso.slice(0, 10);
    const dayStartIso = `${dayUtc}T00:00:00.000Z`;
    const nextDay = new Date(`${dayUtc}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const dayEndIso = nextDay.toISOString();
    const activeStatuses = "('reserved', 'committed', 'orphaned_unknown')";
    const normalizedDailyLimits = new Map<string, number>();
    if (limits?.maxDailyAmountByCurrency) {
      for (const [k, v] of Object.entries(limits.maxDailyAmountByCurrency)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          normalizedDailyLimits.set(k.trim().toUpperCase(), v);
        }
      }
    }
    const normalizedItems = items.map((item) => {
      const billableUnits = item.billableUnits === undefined ? 1 : item.billableUnits;
      if (!Number.isInteger(billableUnits) || billableUnits < 1) {
        throw new Error(`Invalid billableUnits for ${item.unitId}: ${String(billableUnits)}`);
      }
      let amount: number | null = null;
      let currency: string | null = null;
      if (item.amount !== undefined && item.amount !== null) {
        if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0) {
          throw new Error(`Invalid budget amount for ${item.unitId}: ${String(item.amount)}`);
        }
        amount = item.amount;
        currency = typeof item.currency === 'string' && item.currency.trim()
          ? item.currency.trim().toUpperCase()
          : null;
        if (!currency) {
          throw new Error(`Missing currency for priced budget unit ${item.unitId}`);
        }
      }
      return {
        id: item.id ?? `bres-${randomUUID()}`,
        jobId: item.jobId,
        unitId: item.unitId,
        quoteId: item.quoteId ?? null,
        amount,
        currency,
        billableUnits,
      };
    });

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result: BudgetReservationRecord[] = [];
      const toInsert: typeof normalizedItems = [];
      const seenNewKey = new Set<string>();
      const findReserved = this.db.prepare(
        "SELECT * FROM budget_reservations WHERE job_id = ? AND unit_id = ? AND status = 'reserved' ORDER BY created_at DESC LIMIT 1",
      );
      const releaseStmt = this.db.prepare(
        "UPDATE budget_reservations SET status = 'released', updated_at = ? WHERE id = ? AND status = 'reserved'",
      );

      for (const item of normalizedItems) {
        const key = `${item.jobId}\0${item.unitId}`;
        if (seenNewKey.has(key)) {
          throw new Error(`Duplicate budget reservation unit in batch: ${item.jobId}/${item.unitId}`);
        }
        seenNewKey.add(key);
        const existing = findReserved.get(item.jobId, item.unitId) as unknown as RawBudgetReservationRow | undefined;
        if (existing) {
          const sameDay = existing.created_at.slice(0, 10) === dayUtc;
          const sameCurrency = (existing.currency ? existing.currency.toUpperCase() : null) === item.currency;
          const sameQuote = (existing.quote_id ?? null) === item.quoteId;
          const sameAmount =
            item.amount === null
              ? existing.amount === null
              : existing.amount !== null && Math.abs(Number(existing.amount) - item.amount) <= (item.amount === 0 ? 0 : 1e-9);
          const enoughUnits = Number(existing.billable_units) >= item.billableUnits;
          if (sameDay && sameCurrency && sameQuote && sameAmount && enoughUnits) {
            result.push(rowToBudgetReservation(existing));
            continue;
          }
          // Release stale/mismatched reservation before re-evaluating caps with the fresh item.
          releaseStmt.run(nowIso, existing.id);
        }
        toInsert.push(item);
      }

      if (toInsert.length > 0) {
        // Track 1: Per-currency daily amount cap (amount IS NOT NULL)
        const addingByCurrency = new Map<string, number>();
        for (const item of toInsert) {
          if (item.amount !== null && item.currency !== null) {
            addingByCurrency.set(item.currency, (addingByCurrency.get(item.currency) ?? 0) + item.amount);
          }
        }
        if (addingByCurrency.size > 0 && normalizedDailyLimits.size > 0) {
          const rows = this.db
            .prepare(
              `SELECT UPPER(currency) AS currency, COALESCE(SUM(amount), 0) AS total
               FROM budget_reservations
               WHERE created_at >= ? AND created_at < ?
                 AND status IN ${activeStatuses}
                 AND amount IS NOT NULL
                 AND currency IS NOT NULL
               GROUP BY UPPER(currency)`,
            )
            .all(dayStartIso, dayEndIso) as Array<{ currency?: string; total?: number }>;
          const usedByCurrency = new Map<string, number>();
          for (const r of rows) {
            if (r.currency) usedByCurrency.set(r.currency.toUpperCase(), Number(r.total ?? 0));
          }
          for (const [currency, adding] of addingByCurrency.entries()) {
            const limit = normalizedDailyLimits.get(currency);
            if (limit !== undefined) {
              const used = usedByCurrency.get(currency) ?? 0;
              const exceeded = limit === 0 ? used + adding > 0 : used + adding > limit + 1e-9;
              if (exceeded) {
                throw new BudgetLimitError(
                  `已触发每日 ${currency} 金额预算上限：当前已占用/预留 ${used.toFixed(4)} ${currency}，本次需预留 ${adding.toFixed(4)} ${currency}，上限 ${limit.toFixed(4)} ${currency}（可在设置中调整或核对中断预留）。`,
                  { track: 'daily_amount', currency, used, adding, limit },
                );
              }
            }
          }
        }

        // Track 2: Per-job & daily billable unit count caps (covers legacy unquoted gateways)
        const maxJobUnits = limits?.maxBillableUnitsPerJob;
        if (typeof maxJobUnits === 'number' && Number.isFinite(maxJobUnits) && maxJobUnits >= 0) {
          const addingByJob = new Map<string, number>();
          for (const item of toInsert) {
            addingByJob.set(item.jobId, (addingByJob.get(item.jobId) ?? 0) + item.billableUnits);
          }
          const jobSumStmt = this.db.prepare(
            `SELECT COALESCE(SUM(billable_units), 0) AS total
             FROM budget_reservations
             WHERE job_id = ? AND status IN ${activeStatuses}`,
          );
          for (const [jobId, adding] of addingByJob.entries()) {
            const row = jobSumStmt.get(jobId) as { total?: number } | undefined;
            const used = Number(row?.total ?? 0);
            if (used + adding > maxJobUnits) {
              throw new BudgetLimitError(
                `已触发单任务计费单元上限：本任务已占用/预留 ${used} 个单元，本次需 ${adding} 个，上限 ${maxJobUnits} 个（可在设置中调整或核对中断预留）。`,
                { track: 'job_units', jobId, used, adding, limit: maxJobUnits },
              );
            }
          }
        }

        const maxDailyUnits = limits?.maxDailyBillableUnits;
        if (typeof maxDailyUnits === 'number' && Number.isFinite(maxDailyUnits) && maxDailyUnits >= 0) {
          const addingTotal = toInsert.reduce((sum, item) => sum + item.billableUnits, 0);
          const row = this.db
            .prepare(
              `SELECT COALESCE(SUM(billable_units), 0) AS total
               FROM budget_reservations
               WHERE created_at >= ? AND created_at < ? AND status IN ${activeStatuses}`,
            )
            .get(dayStartIso, dayEndIso) as { total?: number } | undefined;
          const used = Number(row?.total ?? 0);
          if (used + addingTotal > maxDailyUnits) {
            throw new BudgetLimitError(
              `已触发每日计费单元上限：今日已占用/预留 ${used} 个单元，本次需 ${addingTotal} 个，上限 ${maxDailyUnits} 个（可在设置中调整或核对中断预留）。`,
              { track: 'daily_units', used, adding: addingTotal, limit: maxDailyUnits },
            );
          }
        }

        const insertStmt = this.db.prepare(`
          INSERT INTO budget_reservations (
            id, job_id, unit_id, quote_id, amount, currency, billable_units, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
        `);
        for (const item of toInsert) {
          insertStmt.run(
            item.id,
            item.jobId,
            item.unitId,
            item.quoteId,
            item.amount,
            item.currency,
            item.billableUnits,
            nowIso,
            nowIso,
          );
          result.push({
            id: item.id,
            jobId: item.jobId,
            unitId: item.unitId,
            quoteId: item.quoteId,
            amount: item.amount,
            currency: item.currency,
            billableUnits: item.billableUnits,
            status: 'reserved',
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }

      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  settleBudgetReservation(
    id: string,
    status: Exclude<BudgetReservationStatus, 'reserved'>,
    actualAmount?: number | null,
  ): BudgetReservationRecord | null {
    const nowIso = new Date().toISOString();
    if (actualAmount !== undefined && actualAmount !== null) {
      if (typeof actualAmount !== 'number' || !Number.isFinite(actualAmount) || actualAmount < 0) {
        throw new Error(`Invalid actualAmount: ${String(actualAmount)}`);
      }
      this.db
        .prepare("UPDATE budget_reservations SET status = ?, amount = ?, updated_at = ? WHERE id = ? AND status IN ('reserved', 'orphaned_unknown')")
        .run(status, actualAmount, nowIso, id);
    } else {
      this.db
        .prepare("UPDATE budget_reservations SET status = ?, updated_at = ? WHERE id = ? AND status IN ('reserved', 'orphaned_unknown')")
        .run(status, nowIso, id);
    }
    const row = this.db
      .prepare('SELECT * FROM budget_reservations WHERE id = ?')
      .get(id) as unknown as RawBudgetReservationRow | undefined;
    return row ? rowToBudgetReservation(row) : null;
  }

  releaseJobReservedBudget(jobId: string, unitIds?: readonly string[]): number {
    const nowIso = new Date().toISOString();
    if (unitIds && unitIds.length > 0) {
      const placeholders = unitIds.map(() => '?').join(', ');
      const info = this.db
        .prepare(`UPDATE budget_reservations SET status = 'released', updated_at = ? WHERE job_id = ? AND status = 'reserved' AND unit_id IN (${placeholders})`)
        .run(nowIso, jobId, ...unitIds);
      return Number(info.changes ?? 0);
    }
    const info = this.db
      .prepare("UPDATE budget_reservations SET status = 'released', updated_at = ? WHERE job_id = ? AND status = 'reserved'")
      .run(nowIso, jobId);
    return Number(info.changes ?? 0);
  }

  resolveOrphanedBudgetReservations(jobId: string, resolution: 'released' | 'committed'): number {
    const nowIso = new Date().toISOString();
    const info = this.db
      .prepare("UPDATE budget_reservations SET status = ?, updated_at = ? WHERE job_id = ? AND status = 'orphaned_unknown'")
      .run(resolution, nowIso, jobId);
    return Number(info.changes ?? 0);
  }

  listOrphanedBudgetReservationsWithJobStatus(): Array<{
    id: string;
    jobId: string;
    unitId: string;
    quoteId: string | null;
    amount: number | null;
    currency: string | null;
    billableUnits: number;
    createdAt: string;
    updatedAt: string;
    jobExists: boolean;
  }> {
    const rows = this.db
      .prepare(
        `SELECT b.*, CASE WHEN j.id IS NOT NULL THEN 1 ELSE 0 END AS job_exists
         FROM budget_reservations b
         LEFT JOIN jobs j ON j.id = b.job_id
         WHERE b.status = 'orphaned_unknown'
         ORDER BY b.created_at DESC, b.id DESC`,
      )
      .all() as unknown as Array<RawBudgetReservationRow & { job_exists?: number }>;
    return rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      unitId: row.unit_id,
      quoteId: row.quote_id ?? null,
      amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
      currency: row.currency ?? null,
      billableUnits: Number(row.billable_units),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      jobExists: Number(row.job_exists ?? 0) === 1,
    }));
  }

  resolveOrphanedBudgetReservationsGlobal(
    resolution: 'released' | 'committed',
    filter?: { reservationId?: string; jobId?: string },
  ): { resolvedCount: number; affectedJobIds: string[] } {
    const nowIso = new Date().toISOString();
    const clauses: string[] = ["status = 'orphaned_unknown'"];
    const whereParams: string[] = [];
    if (filter?.reservationId) {
      clauses.push('id = ?');
      whereParams.push(filter.reservationId);
    }
    if (filter?.jobId) {
      clauses.push('job_id = ?');
      whereParams.push(filter.jobId);
    }
    const whereSql = clauses.join(' AND ');
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const affectedRows = this.db
        .prepare(`SELECT DISTINCT job_id FROM budget_reservations WHERE ${whereSql}`)
        .all(...whereParams) as Array<{ job_id?: string }>;
      const info = this.db
        .prepare(`UPDATE budget_reservations SET status = ?, updated_at = ? WHERE ${whereSql}`)
        .run(resolution, nowIso, ...whereParams);
      this.db.exec('COMMIT;');
      return {
        resolvedCount: Number(info.changes ?? 0),
        affectedJobIds: affectedRows.map((r) => r.job_id).filter((id): id is string => typeof id === 'string' && id.length > 0),
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure so the original error is never masked.
      }
      throw err;
    }
  }

  countOrphanedBudgetReservations(jobId?: string): number {
    const row = jobId
      ? (this.db
          .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE job_id = ? AND status = 'orphaned_unknown'")
          .get(jobId) as { cnt?: number } | undefined)
      : (this.db
          .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE status = 'orphaned_unknown'")
          .get() as { cnt?: number } | undefined);
    return Number(row?.cnt ?? 0);
  }

  listBudgetReservations(filter?: { jobId?: string; status?: BudgetReservationStatus }): BudgetReservationRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.jobId) {
      clauses.push('job_id = ?');
      params.push(filter.jobId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM budget_reservations ${where} ORDER BY created_at DESC, id DESC`)
      .all(...params) as unknown as RawBudgetReservationRow[];
    return rows.map(rowToBudgetReservation);
  }

  getBudgetSummary(limits?: BudgetLimits, options?: { jobId?: string; now?: Date }): BudgetSummary {
    const dayUtc = (options?.now ?? new Date()).toISOString().slice(0, 10);
    const dayStartIso = `${dayUtc}T00:00:00.000Z`;
    const nextDay = new Date(`${dayUtc}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const dayEndIso = nextDay.toISOString();
    const activeStatuses = "('reserved', 'committed', 'orphaned_unknown')";
    const normalizedDailyLimits = new Map<string, number>();
    if (limits?.maxDailyAmountByCurrency) {
      for (const [k, v] of Object.entries(limits.maxDailyAmountByCurrency)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          normalizedDailyLimits.set(k.trim().toUpperCase(), v);
        }
      }
    }
    const dailyUnitsRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(billable_units), 0) AS total
         FROM budget_reservations
         WHERE created_at >= ? AND created_at < ? AND status IN ${activeStatuses}`,
      )
      .get(dayStartIso, dayEndIso) as { total?: number } | undefined;
    const byCurrencyRows = this.db
      .prepare(
        `SELECT UPPER(currency) AS currency, status, COALESCE(SUM(amount), 0) AS total
         FROM budget_reservations
         WHERE created_at >= ? AND created_at < ?
           AND status IN ${activeStatuses}
           AND amount IS NOT NULL
           AND currency IS NOT NULL
         GROUP BY UPPER(currency), status`,
      )
      .all(dayStartIso, dayEndIso) as Array<{ currency?: string; status?: string; total?: number }>;

    const currencyMap = new Map<string, BudgetCurrencyUsage>();
    const ensureCurrency = (cur: string): BudgetCurrencyUsage => {
      let entry = currencyMap.get(cur);
      if (!entry) {
        const rawLimit = normalizedDailyLimits.get(cur);
        entry = {
          currency: cur,
          used: 0,
          reserved: 0,
          committed: 0,
          orphanedUnknown: 0,
          limit: rawLimit !== undefined ? rawLimit : null,
        };
        currencyMap.set(cur, entry);
      }
      return entry;
    };
    for (const row of byCurrencyRows) {
      if (!row.currency) continue;
      const entry = ensureCurrency(row.currency.toUpperCase());
      const total = Number(row.total ?? 0);
      if (row.status === 'reserved') entry.reserved += total;
      else if (row.status === 'committed') entry.committed += total;
      else if (row.status === 'orphaned_unknown') entry.orphanedUnknown += total;
      entry.used = entry.reserved + entry.committed + entry.orphanedUnknown;
    }
    for (const cur of normalizedDailyLimits.keys()) {
      ensureCurrency(cur);
    }

    const orphanedCount = this.countOrphanedBudgetReservations();
    const summary: BudgetSummary = {
      dayUtc,
      limits: limits ?? {},
      dailyBillableUnitsUsed: Number(dailyUnitsRow?.total ?? 0),
      dailyBillableUnitsLimit:
        typeof limits?.maxDailyBillableUnits === 'number' &&
        Number.isFinite(limits.maxDailyBillableUnits) &&
        limits.maxDailyBillableUnits >= 0
          ? limits.maxDailyBillableUnits
          : null,
      dailyByCurrency: [...currencyMap.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
      orphanedCount,
    };
    if (options?.jobId) {
      const jobUnitsRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(billable_units), 0) AS total
           FROM budget_reservations
           WHERE job_id = ? AND status IN ${activeStatuses}`,
        )
        .get(options.jobId) as { total?: number } | undefined;
      summary.jobOrphanedCount = this.countOrphanedBudgetReservations(options.jobId);
      summary.jobBillableUnitsUsed = Number(jobUnitsRow?.total ?? 0);
      summary.jobBillableUnitsLimit =
        typeof limits?.maxBillableUnitsPerJob === 'number' &&
        Number.isFinite(limits.maxBillableUnitsPerJob) &&
        limits.maxBillableUnitsPerJob >= 0
          ? limits.maxBillableUnitsPerJob
          : null;
    }
    return summary;
  }

  close(): void {
    this.db.close();
  }
}
