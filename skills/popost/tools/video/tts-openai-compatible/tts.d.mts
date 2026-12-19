export interface TtsResult {
  exitCode: number;
  stderr: string;
}

export interface TtsDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
}

export function redactSecret(text: string, secret: string): string;
export function normalizeBaseUrl(raw: string | undefined): string | null;
export function toAudioDataUri(filePath: string, opts?: { maxBytes?: number }): string;
export function runTts(
  argv: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  deps?: TtsDeps,
): Promise<TtsResult>;
