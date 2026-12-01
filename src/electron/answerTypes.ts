import type { PreparationScope, PreparationSkipReason } from "./preparationTypes";

export interface WorkEvidenceRequest extends PreparationScope {
  firstLine:number;
  lastLine:number;
}

export interface WorkEvidenceLine {
  member?:{relativePath:string;firstLine:number;lastLine:number};
  unitId:string;
  firstLine:number;
  lastLine:number;
  byteStart:number;
  byteEnd:number;
  sha256:string;
  status:"extracted"|"blank"|"skipped"|"omitted";
  text?:string;
  reason?:PreparationSkipReason|"read-byte-limit";
}

export interface WorkEvidence extends WorkEvidenceRequest {
  sourceSha256:string;
  resultSha256:string;
  totalLines:number;
  lines:WorkEvidenceLine[];
}

export interface WorkCitation {
  locator:string;
  firstLine:number;
  lastLine:number;
  valid:boolean;
  reason?:string;
  unitIds:string[];
}

export interface WorkCitationCheck {
  status:"valid"|"invalid"|"missing";
  citations:WorkCitation[];
  support:"unassessed";
}

export interface WorkCitationEvidence {
  citation:WorkCitation;
  lines:WorkEvidenceLine[];
}

export interface WorkQuestion {
  objective:string;
  completionCriterion:string;
  question:string;
}
