import type { LogDetails, LogLevel } from "./logger.js";
import type { StarcoreFlowContract } from "./starcore-flow.js";
import type { QQInputRequest } from "./qq-input-flow.js";
import type { SkillDeclaration } from "./skill-flow.js";
import type { IdentityObservation, SpaceMemberObservation } from "./people.js";
import type {
  LifecycleDefinition,
  LifecycleExecutionResult,
  LifecycleHost,
  LifecycleSchedule,
  LifecycleTaskHandle,
  LifecycleTaskRequest,
  LifecycleTaskStatus,
  LifecycleTaskUpdate,
  LifecycleTaskView,
} from "./lifecycle-store.js";
import type {
  StarcoreStorageHost,
  StarcoreStorageWriteOptions,
  StorageEntryInfo,
  StorageListResult,
  StorageOperation,
  StoragePermissionDeclaration,
} from "./storage-service.js";

export type {
  LifecycleDefinition,
  LifecycleExecutionResult,
  LifecycleHost,
  LifecycleSchedule,
  LifecycleTaskHandle,
  LifecycleTaskRequest,
  LifecycleTaskStatus,
  LifecycleTaskUpdate,
  LifecycleTaskView,
  StarcoreStorageHost,
  StarcoreStorageWriteOptions,
  StorageEntryInfo,
  StorageListResult,
  StorageOperation,
  StoragePermissionDeclaration,
};

export interface ChannelMessage {
  channelId: string;
  /** Injected by ExtensionManager from the running QQ configuration. */
  identityAccountId?: string;
  messageId: string;
  senderId: string;
  /** Display name observed on this event, when supplied by the trusted adapter. */
  senderName?: string;
  conversationId: string;
  conversationType: "private" | "group";
  content: string;
  timestamp: string;
  eventId?: string;
  /** Opaque reference created by the channel adapter for this accepted message. */
  targetRef?: string;
}
export type ChannelDeliveryResult = { status: "delivered" | "unavailable" | "rejected" | "unknown_outcome"; reason?: string };
export type ChannelDeliver = (reply: string, signal: AbortSignal) => Promise<ChannelDeliveryResult>;
export type ChannelResponse = string | { kind: "deferred" };
/** Metadata only, submitted by a running trusted channel adapter. */
export type ChannelObservation = { kind: "identity"; value: IdentityObservation } | { kind: "space_member"; value: SpaceMemberObservation };

export type ExtensionStatus = "disconnected" | "connecting" | "connected" | "error";
export interface ExtensionField { key: string; env: string; label: string; sensitive: boolean; required: boolean }
export type ContextTriggerPolicy =
  | { type: "ratio"; value: number }
  | { type: "count"; value: number };

export interface ContextPolicyDefaults {
  /** Default active short-term window capacity (1-200 records) declared by this starcore or scope. */
  shortTermCapacity?: number;
  /** Default short-term synthesis trigger policy (mutually exclusive ratio or fixed count). */
  synthesisTrigger?: ContextTriggerPolicy;
  /** Shorthand for { type: "ratio", value } when synthesisTrigger is omitted. */
  synthesisTriggerRatio?: number;
  /** Default long-term context organize threshold (UTF-8 bytes). */
  longTermCapacity?: number;
}

export interface ContextScopeRequest {
  /** Stable starcore-owned scope identifier (never a mutable display name). Use "default" for the starcore default scope. */
  scopeKey: string;
  /** Display label metadata (e.g. group name); never used as scope identity. */
  displayName?: string;
  /** Optional starcore-declared default policy for this specific scope. */
  defaults?: ContextPolicyDefaults;
  /** Optional trusted source conversation binding owned by this starcore. */
  conversation?: {
    conversationType: "private" | "group" | "web";
    conversationId: string;
  };
}

export interface ContextScopeHandle {
  scopeId: string;
}

export interface ManagementPage { pageId: string; title: string; description: string; pageKind: string }
export interface ChannelContextDefinition extends ContextPolicyDefaults {
  /** Trusted channel identifier stored on conversations; defaults to manifest.id. */
  channelId?: string;
  /** Short channel label for overview cards; defaults to manifest.name. */
  displayName?: string;
  /** Scope partitioning strategy owned by this starcore. Omit or "channel" means default channel scope unless dynamic scopes are requested. */
  scopeStrategy?: "channel" | "instance" | "conversation";
}
export interface ExtensionManifest { id: string; name: string; version: string; description: string; type: "channel" | "tool"; fields: ExtensionField[]; builtin?: boolean; managementPages?: ManagementPage[]; skills?: SkillDeclaration[]; context?: ChannelContextDefinition; lifecycles?: LifecycleDefinition[]; storage?: StoragePermissionDeclaration[] }
export interface ChannelHost {
  message(message: ChannelMessage, signal: AbortSignal, deliver?: ChannelDeliver): Promise<ChannelResponse>;
  observeMessage?(message: ChannelMessage, signal: AbortSignal): Promise<void>;
  ensureContextScope?(request: ContextScopeRequest, signal?: AbortSignal): Promise<ContextScopeHandle>;
  lifecycle?: LifecycleHost;
  storage?: StarcoreStorageHost;
  observe?(observation: ChannelObservation, signal: AbortSignal): void;
  qqInputFlow?(request: QQInputRequest): Promise<"allow" | "skip">;
  status(state: ExtensionStatus, error?: string): void;
  reportError(code: "MODEL_FAILED" | "SEND_FAILED"): void;
  log(level: LogLevel, message: string, details?: LogDetails): void;
}
export interface CapabilityTarget { id: string; scope: "private" | "group"; receivedAt: string; replyExpiresAt: string | null }
export interface CapabilityTestInput { targetId: string; kind: string; requestId: string; mode?: "active" | "passive"; stream?: boolean; imageUrl1?: string; imageUrl2?: string; imageFiles?: [Buffer, Buffer] }
export interface CapabilityFrameResult { index: number; inputState: 1 | 10; state: "success" | "rejected" | "network_failure" | "unknown_outcome"; httpStatus?: number; businessCode?: string; responseId?: string }
export interface CapabilityStageResult { stage: "direct_send" | "upload" | "send"; state: "success" | "rejected" | "network_failure" | "unknown_outcome"; httpStatus?: number; businessCode?: string; message?: string; messageIdReturned?: boolean }
export interface CapabilityImageUploadResult { image: 1 | 2; phase?: "prepare" | "put" | "complete"; state: "not_started" | "success" | "rejected" | "network_failure" | "unknown_outcome"; httpStatus?: number; businessCode?: string; message?: string; imageId?: string }
export interface CapabilityTestResult {
  state: "success" | "partial_success" | "rejected" | "network_failure" | "unknown_outcome" | "unavailable";
  interface: string; requestedAt: string; stage: string; httpStatus?: number; businessCode?: string; message?: string;
  serverAccepted: boolean; clientReceived: "unconfirmed"; mode?: "active" | "passive"; stream?: boolean;
  frameCount?: number; streamMsgId?: string; durationMs?: number; completion?: "complete" | "partial" | "not_started" | "unknown";
  frames?: CapabilityFrameResult[];
  stages?: CapabilityStageResult[]; messageIdReturned?: boolean;
  imageUploads?: CapabilityImageUploadResult[];
  messageId?: string; requestMessageId?: string;
}
export interface ChannelInstance {
  start(): void;
  stop(): void | Promise<void>;
  getCapabilityTargets?(): CapabilityTarget[];
  runCapabilityTest?(input: CapabilityTestInput): Promise<CapabilityTestResult>;
  listMessageTargets?(): MessageTarget[];
  sendMessage?(target: string, content: string, signal: AbortSignal): Promise<ChannelSendResult>;
  onLifecycleResult?(result: LifecycleExecutionResult, signal: AbortSignal): void | Promise<void>;
}
export interface MessageTarget { id: string; description: string; scope: "private" | "group"; expiresAt: string }
export interface ChannelSendResult { status: "sent" | "rejected" | "unknown_outcome" | "unavailable"; code?: string; httpStatus?: number; message?: string }
export interface ToolHost {
  targets(channel: string): MessageTarget[];
  send(channel: string, target: string, content: string, signal: AbortSignal): Promise<ChannelSendResult>;
}
export type ToolInput = Record<string, unknown>;
export interface ToolApproval { operation: string; targetDescription: string; channel?: string; content?: string; risk: string; expiresAt?: string }
export interface ToolResult { status: string; code?: string; httpStatus?: number; message?: string }
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  legacyExtensionId?: string;
  validate(input: unknown): ToolInput | null;
  prepare(input: Readonly<ToolInput>, host: ToolHost): { approval: ToolApproval } | { error: string };
  /** Opt-in check for unattended Lifecycle execution; tools requiring interactive human approval omit this. */
  prepareLifecycle?(input: Readonly<ToolInput>, host: ToolHost): { allow: true; externalSideEffect?: boolean } | { error: string };
  execute(input: Readonly<ToolInput>, host: ToolHost, signal: AbortSignal): Promise<ToolResult>;
}
/** Public metadata only: no runtime adapters, parameters, targets or Skill content. */
export interface CapabilityDescriptor {
  id: string;
  providerId: string;
  kind: "tool" | "skill";
  name: string;
  description: string;
  version?: string;
  channels?: string[];
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
}
/** Supplied by trusted server code, never derived from AgentSource or request text. */
export interface CapabilityPolicy {
  channel: "web" | "qq" | "lifecycle";
  allowTool(name: string): boolean;
  allowSkill(id: string): boolean;
}
export interface ExtensionPackage {
  manifest: ExtensionManifest;
  flow?: StarcoreFlowContract;
  create(config: Record<string, string>, host: ChannelHost): ChannelInstance;
  tool?: ToolDefinition;
  tools?: ToolDefinition[];
}
