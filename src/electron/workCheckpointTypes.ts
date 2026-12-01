import type { PreparationCoverage } from "./preparationTypes";
import type { WorkRoute } from "./workTypes";
import type { WorkAnswerOutput } from "./workAnswerTypes";

export interface WorkCheckpointPacket {
  schema:1;
  id:string;
  parentId?:string;
  projectId:string;
  taskId:string;
  sessionId:string;
  branchId:string;
  taskRevision:number;
  createdAt:string;
  objective:string;
  completionCriterion:string;
  instructionHash:string;
  source:{id:string;revisionId:string;name:string;sha256:string;resultSha256:string;firstLine:number;lastLine:number;totalLines:number;
    coverage:PreparationCoverage;readUnitIds:string[];citedUnitIds:string[]};
  output:WorkAnswerOutput & {versionId:string;sequence:number;sha256:string;route:WorkRoute;question:string};
  prefix:{firstMessageId:string;lastMessageId:string;count:number;branchRevision:number;sha256:string};
  decisions:string[];
  openQuestion?:string;
  steps:{id:"prepare"|"answer"|"check";state:"completed";reference:string}[];
  pendingEffects:CheckpointEffect[];
  recent:{messageId:string;role:"user"|"assistant";content:string}[];
}

export interface CheckpointEffect {runId:string;key:string;state:string}
export interface WorkCheckpointView {packet:WorkCheckpointPacket;ready:boolean;reason:string;livePending:CheckpointEffect[]}
export interface WorkCheckpointAnnotation {taskId:string;checkpointId:string;clientIntentId:string;decision?:string;openQuestion?:string}
export interface WorkContinueInput {taskId:string;checkpointId:string;clientIntentId:string;connectionId:string;modelId:string;routeGeneration:string;question:string}
