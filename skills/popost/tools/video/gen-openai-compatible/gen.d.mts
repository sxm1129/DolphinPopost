export interface GeneratorResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface GeneratorDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  randomImpl?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  deadline?: number;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
}

export interface JobLockOptions {
  staleAgeMs?: number;
  heartbeat?: boolean;
  nowImpl?: () => number;
}

export interface SafeRedirectOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  deadline?: number;
  nowImpl?: () => number;
  maxRedirects?: number;
  isDownload?: boolean;
  resolveDns?: boolean;
  lookupImpl?: (host: string) => Promise<Array<string | { address?: string; family?: number }>>;
}

export const MIME_BY_EXT: Readonly<Record<string, string>>;
export function redactSecret(text: string, secret: string): string;
export function safeSnippetFromBuffer(buf: Buffer, maxLen: number, secret?: string): string;
export function normalizeBaseUrl(raw: string | undefined): string | null;
export function resolveDownloadUrl(rawUrl: string, baseUrl?: string): string;
export function isPrivateOrMetadataHost(rawHost: string): boolean;
export function fetchWithSafeRedirects(
  fetchImpl: typeof fetch,
  rawUrl: string,
  init?: RequestInit,
  opts?: SafeRedirectOptions,
): Promise<Response>;
export function acquireJobLock(lockPath: string, opts?: JobLockOptions): () => void;
export function registerSignalCleanup(): void;
export function extractJobId(obj: unknown): string;
export function extractMediaUrl(obj: unknown, primaryKey: string): string;
export function extractCredits(obj: unknown): number | undefined;
export function decodeBase64MediaLimited(rawB64: string, maxBytes?: number): Buffer;
export function isMainModule(importMetaUrl: string, argv1?: string): boolean;
export function isSameOrigin(targetUrl: string, baseUrl: string): boolean;
export function isTransientHttpStatus(status: number): boolean;
export function isTransientNetworkError(err: unknown): boolean;
export function parseRetryAfterMs(headerValue: string | number | null | undefined, nowMs?: number): number | null;
export function readResponseBytesLimited(res: Response, maxBytes?: number): Promise<Buffer>;
export function readResponseTextLimited(res: Response, maxBytes?: number): Promise<string>;
export function withTransientRetry<T>(fn: (attempt: number) => Promise<T>, opts?: RetryOptions): Promise<T>;
export function toDataUri(
  filePath: string,
  fallbackMime?: string | { maxBytes?: number },
  opts?: { maxBytes?: number },
): string;
export function stripDataUriBase64(b64: string): string;
export function validateMediaResponse(
  res: { status?: number; headers?: { get(name: string): string | null } } | null,
  buf: Buffer,
  kind?: string,
  secret?: string,
): void;
export function sha256File(filePath: string): string;
export function writeFileAtomic(destPath: string, buf: Buffer): void;
export function runGenerator(
  argv: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  deps?: GeneratorDeps,
): Promise<GeneratorResult>;
