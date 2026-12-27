import { spawnSync } from 'node:child_process';
import { detectTools, resolveRepoRoot } from '../config.ts';

// Keep the interpreter used for the probe and the isolated script execution identical.
const configured = detectTools(resolveRepoRoot()).vision?.python;
const candidates = new Set([configured, 'python3']);
export const visionPy = [...candidates].find(python =>
  python && spawnSync(python, ['-I', '-c', 'import cv2, numpy'], { stdio: 'ignore' }).status === 0,
) ?? '';
