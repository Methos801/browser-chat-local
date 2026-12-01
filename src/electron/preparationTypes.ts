import type { WorkMimeType } from "./workTypes";

export type ModulePackageForm = "instruction-skill" | "native-function" | "model-job" | "connector" | "isolated-executable" | "workflow";
export type ModuleExecutionBackend = "native" | "model" | "connector" | "isolated-executable";

export interface PreparationScope {
  projectId:string;
  taskId:string;
  sourceId:string;
  revisionId:string;
}

export interface PreparationRevision extends PreparationScope {
  name:string;
  mimeType:WorkMimeType;
  size:number;
  sha256:string;
}

export type PreparationSkipReason = "invalid-utf8" | "binary-control" | "line-byte-limit" | "unit-limit";

interface RawExtent {
  /** Stable within the owning source revision, including repeated identical lines. */
  unitId:string;
  /** One-based, inclusive logical line locators. */
  firstLine:number;
  lastLine:number;
  /** Zero-based raw bytes, excluding the last line terminator. SHA-256 covers exactly these bytes. */
  byteStart:number;
  byteEnd:number;
  sha256:string;
}

export type PreparationUnit = RawExtent & (
  {status:"extracted";text:string;reason?:never} |
  {status:"blank";text?:never;reason?:never} |
  {status:"skipped";text?:never;reason:PreparationSkipReason}
);

export interface PreparationCoverage {
  totalLines:number;
  extractedLines:number;
  blankLines:number;
  skippedLines:number;
}

export interface PreparedContent {
  sourceSha256:string;
  byteLength:number;
  status:"success" | "partial";
  coverage:PreparationCoverage;
  units:PreparationUnit[];
}

export interface PreparationResult extends PreparedContent {
  format:1;
  moduleId:"source.prepare";
  moduleVersion:string;
  moduleDigest:string;
  scope:PreparationScope;
  mimeType:WorkMimeType;
}
