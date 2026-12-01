export interface EffectUsage {
  inputTokens?: number;
  outputTokens?: number;
  outputBytes?: number;
}

export interface EffectDetails {
  kind: "model" | "connector" | "fetch" | "file";
  operation: string;
  destination: string;
  external: boolean;
  key?: string;
  authorize?: () => boolean;
  usage?: () => EffectUsage;
}

export interface ChatWait {
  readonly timeoutMs: number;
  readonly source: import("./features").ChatTimeoutSource;
}

/** Main-owned; never accept a control, budget reservation or lease from IPC. */
export interface RunControl {
  readonly signal: AbortSignal;
  /** The owning run already enforces this wait across all of its work. */
  readonly chatWait?: ChatWait;
  assertLive(): void;
  effect<T>(details: EffectDetails, start: () => Promise<T>): Promise<T>;
}

export type FinalState = "completed" | "failed" | "cancelled";
export type RunState = "queued" | "claimed" | "running" | FinalState | "interrupted";
export type EffectState = "prepared" | "submitted" | "confirmed" | "failed" | "unknown";
export interface EffectReceipt extends EffectUsage {
  key: string;
  kind: EffectDetails["kind"];
  operation: string;
  destination: string;
  state: EffectState;
  preparedAt: string;
  submittedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  reconciliation?: {outcome: "confirmed" | "no-effect"; verifiedBy: "user" | "local-artifact"; verifiedAt: string};
  reason: string;
  cost: "unknown";
}
export interface RunActivity {
  effectiveChatTimeoutMs?:number;
  effectiveChatTimeoutSource?:import("./features").ChatTimeoutSource;
  rolePin?:import("./modelRoleTypes").RolePin;
  requestedRoute?:import("./workTypes").WorkRoute;
  reportedModel?:string;
  runId: string;
  branchId: string;
  kind: "chat" | "compaction" | "work-answer" | "work-preparation-proposal" | "role-review" | "role-worker";
  state: RunState;
  startedAt: string;
  endedAt?: string;
  reason: string;
  cost: "unknown";
  effects: EffectReceipt[];
}
