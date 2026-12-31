/**
 * `popost video draft`: inspect local Jianying Pro / CapCut installations and export a project directly to an
 * editable native desktop draft without launching Studio.
 */
import { printJson } from '../../core/util';
import { failureText, isExpectedFailure } from '../../workflow/errors';
import { BrowserUnavailableError } from '../../render/browser';
import { openNativeDraft } from '../draft/lifecycle';
import { exportNativeDraft } from '../draft/native';
import { detectDraftApplication, readTarget } from '../draft/targets';
import type { DraftTarget } from '../draft/schema';
import { VideoUnavailableError } from '../host';
import { FfmpegError } from '../media/ffmpeg';
import { parseProject } from '../project/schema';
import { command, userPath, VideoCommandError, type Commands } from './shared';

const TARGETS: readonly DraftTarget[] = ['jianying', 'capcut'];
const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

const asCommandError = (error: unknown): never => {
  if (
    error instanceof VideoCommandError ||
    error instanceof VideoUnavailableError ||
    error instanceof BrowserUnavailableError ||
    error instanceof FfmpegError ||
    isExpectedFailure(error)
  ) {
    throw error;
  }
  throw new VideoCommandError(failureText(error));
};

const targets = command(
  'detect installed Jianying Pro and CapCut desktop apps and their draft folders',
  {},
  async (_args, rt) => {
    const applications = await Promise.all(
      TARGETS.map(async (target) => {
        try {
          return await detectDraftApplication(rt, target);
        } catch (error) {
          return {
            target,
            label: target === 'jianying' ? '剪映专业版' : 'CapCut',
            supported: true,
            usable: false,
            running: false,
            error: failureText(error),
          };
        }
      }),
    );
    printJson(rt, { ok: true, applications });
  },
);

const exportDraft = command(
  'export a video project directly into a Jianying Pro or CapCut draft folder without launching Studio',
  {
    positionals: [{ name: 'project-dir', help: 'the directory that holds video.json' }],
    options: [
      { flag: '--target', metavar: 'APP', help: 'target desktop editor: jianying or capcut' },
      { flag: '--request-id', metavar: 'UUID', help: 'idempotent export receipt id (UUID)' },
      { flag: '--open', kind: 'flag', help: 'open or restart the target editor after saving the draft' },
    ],
  },
  async (args, rt) => {
    let target: DraftTarget;
    try {
      target = readTarget(args.string('target'));
    } catch (error) {
      throw new VideoCommandError(failureText(error));
    }
    const requestId = args.string('request-id')?.trim() ?? '';
    if (!UUID_RE.test(requestId)) {
      throw new VideoCommandError('Invalid --request-id: pass a valid UUID.');
    }
    const typedDir = args.req('project-dir');
    const dir = userPath(rt, typedDir);
    const projectFile = rt.path.join(dir, 'video.json');
    if (!(await rt.fs.stat(projectFile))?.isFile) {
      throw new VideoCommandError('"' + typedDir + '" is not a video project: it has no video.json.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await rt.fs.readText(projectFile));
    } catch (error) {
      throw new VideoCommandError('video.json is not valid JSON: ' + failureText(error));
    }
    const parsed = parseProject(raw);
    if (!parsed.project) {
      const detail = parsed.problems.map((p) => p.message).join(' ');
      throw new VideoCommandError(detail || 'video.json is not a valid project.');
    }
    const result = await exportNativeDraft(rt, dir, parsed.project, target, requestId).catch(asCommandError);
    let open: Awaited<ReturnType<typeof openNativeDraft>> | undefined;
    if (args.flag('open')) {
      try {
        open = await openNativeDraft(rt, dir, result.receiptId);
      } catch (error) {
        open = { ok: false, restarted: false, message: failureText(error) };
      }
    }
    printJson(rt, { ok: true, ...result, ...(open ? { open } : {}) });
  },
);

export const draftCommands: Commands = { targets, export: exportDraft };
