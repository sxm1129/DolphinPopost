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

export function redactSecret(text: string, secret: string): string;
export function normalizeBaseUrl(raw: string | undefined): string | null;
export function toDataUri(filePath: string): string;
export function runGenerator(
  argv: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  deps?: GeneratorDeps,
): Promise<GeneratorResult>;
