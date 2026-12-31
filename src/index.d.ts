/** Options for check(). Omitting mode checks the current branch. */
export type CheckOptions = {
  /** A folder in the repository. Defaults to the current folder. */
  cwd?: string;
  /** Files or folders to include, as with --path. */
  paths?: readonly string[];
} & (
  | { mode?: 'branch'; base?: string; diffText?: never }
  | { mode: 'staged' | 'all'; base?: never; diffText?: never }
  | { mode: 'stdin'; base?: never; diffText: string }
);

type Severity = 'low' | 'medium' | 'high';

export type Finding = {
  rule: string;
  weight: number;
  severity: Severity;
  message: string;
  level?: 'warn';
} & (
  | { file: string; line: number; cell?: number }
  | { commit: string }
);

export interface CheckResult {
  score: number;
  label: string;
  maxScore: number | null;
  maxFindings: number | null;
  failOn: Severity | null;
  passed: boolean;
  base: string | null;
  range?: string;
  mode: NonNullable<CheckOptions['mode']>;
  files: number;
  skippedLarge: number;
  skippedBinary: number;
  suppressedFiles: number;
  baselined?: number;
  staleBaseline?: number;
  suppressed: number;
  addedLines: number;
  findings: Finding[];
  warnings: string[];
}

export class SlopCheckError extends Error {}

/** Run a synchronous check. Invalid options, config or Git input throw SlopCheckError. */
export function check(options?: CheckOptions): CheckResult;
