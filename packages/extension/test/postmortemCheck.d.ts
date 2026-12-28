declare module '*scripts/postmortem-check.mjs' {
  export interface PostmortemMeta {
    readonly id: string;
    readonly title: string;
    readonly severity: string;
    readonly paths: readonly string[];
    readonly antiPatterns: readonly string[];
    readonly file: string;
  }

  export interface PostmortemSummary {
    readonly id: string;
    readonly title: string;
    readonly severity: string;
    readonly file: string;
    readonly paths: readonly string[];
    readonly antiPatternCount: number;
  }

  export interface MatchedPostmortem {
    readonly postmortem: PostmortemMeta;
    readonly matchedFiles: readonly string[];
  }

  export interface MatchedPostmortemReportItem {
    readonly id: string;
    readonly title: string;
    readonly severity: string;
    readonly file: string;
    readonly matchedFiles: readonly string[];
  }

  export interface AntiPatternHit {
    readonly postmortemId: string;
    readonly title: string;
    readonly severity: string;
    readonly file: string;
    readonly line: number;
    readonly pattern: string;
    readonly snippet: string;
  }

  export interface PostmortemCheckReport {
    readonly ok: boolean;
    readonly strict: boolean;
    readonly postmortemCount: number;
    readonly postmortems: readonly PostmortemSummary[];
    readonly checkedFiles: readonly string[];
    readonly matched: readonly MatchedPostmortemReportItem[];
    readonly hits: readonly AntiPatternHit[];
    readonly warnings: readonly string[];
  }

  export function parsePostmortemFile(content: string, filePath?: string): PostmortemMeta | null;
  export function loadPostmortems(postmortemDir: string): PostmortemMeta[];
  export function matchPostmortemsForFiles(
    files: readonly string[],
    postmortems: readonly PostmortemMeta[],
  ): MatchedPostmortem[];
  export function scanFileForAntiPatterns(
    filePath: string,
    content: string,
    postmortems: readonly PostmortemMeta[],
  ): AntiPatternHit[];
  export function runPostmortemCheck(options?: {
    readonly rootDir?: string;
    readonly postmortemDir?: string;
    readonly files?: readonly string[];
    readonly strict?: boolean;
  }): PostmortemCheckReport;
}
