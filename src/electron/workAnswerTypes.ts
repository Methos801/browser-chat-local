import type { WorkCitationCheck } from "./answerTypes";
import type { WorkRoute } from "./workTypes";
import type { PreparationPolicyDraft } from "./preparationPolicyTypes";

export interface WorkAnswerOutput {
  markdown:string;
  finishReason?:"length";
  budget?:WorkAnswerBudget;
}

export interface WorkAnswerBudget {
  inputTokens:number;
  contextTokens:number;
  outputTokens:number;
  configuredContextTokens?:number;
  configuredOutputTokens?:number;
  automaticLimits?:boolean;
  loadedContextTokens?:number;
  catalogContextTokens?:number;
  modelOutputTokens?:number;
  primaryInputBytes?:number;
  primaryOutputTokens?:number;
  requestBytes?:number;
}

export interface WorkAskInput {
  taskId:string;
  branchId:string;
  expectedRevision:number;
  clientIntentId:string;
  revisionId:string;
  routeGeneration:string;
  question:string;
  firstLine:number;
  lastLine:number;
}

export interface WorkReplaceInput {
  taskId:string;
  expectedRevisionId:string;
  clientIntentId:string;
  selectionId:string;
  allowLocalPreparation:boolean;
  prepareOnAttach:boolean;
  preparationPolicy?:PreparationPolicyDraft;
}

export interface WorkAnswerRun extends WorkAskInput {
  projectId:string;
  sessionId:string;
  runId:string;
  sourceId:string;
  duplicate:boolean;
  versionId?:string;
  checkpointId?:string;
  checkpointSha256?:string;
  resultSha256?:string;
}

export interface WorkAnswerCheckView {
  id:string;
  createdAt:string;
  origin:"draft"|"on-demand";
  checkerId:string;
  checkerVersion:string;
  checkerDigest:string;
  check:WorkCitationCheck;
}

export interface WorkAnswerVersionSummary {
  id:string;
  sequence:number;
  createdAt:string;
  revisionId:string;
  stale:boolean;
  question:string;
  sha256:string;
  qaStatus:WorkCitationCheck["status"];
  finishReason?:WorkAnswerOutput["finishReason"];
}

export interface WorkAnswerVersionView extends WorkAnswerVersionSummary {
  taskId:string;
  runId:string;
  fileName:string;
  markdown:string;
  budget?:WorkAnswerBudget;
  canReviewSource:boolean;
  route:WorkRoute;
  source:{id:string;revisionId:string;name:string;sha256:string};
  read:{firstLine:number;lastLine:number;totalLines:number;unitIds:string[];resultSha256:string;
    units:{unitId:string;firstLine:number;lastLine:number;sha256:string;status:"extracted"|"blank"|"skipped"|"omitted"}[];citedUnitIds:string[]};
  checks:WorkAnswerCheckView[];
}

export interface WorkAnswerState {
  taskId:string;
  branchId:string;
  headRevision:number;
  activeRunId?:string;
  latestVersionId?:string;
  versions:WorkAnswerVersionSummary[];
  attempts:{runId:string;state:string;createdAt:string;question:string;versionId?:string}[];
  totalVersions:number;
}
