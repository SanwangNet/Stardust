import type { AgentSource } from "./agent-orchestrator.js";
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
import type { IdentityObservation, SpaceMemberObservation } from "./people.js";
import type { PromptBinding, PromptDeclaration } from "./prompt-capability.js";
import type { QQInputRequest } from "./qq-input-flow.js";
import type { SkillBinding, SkillDeclaration } from "./skill-flow.js";
import type { StarcoreFlowContract } from "./starcore-flow.js";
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

export const STARCORE_CONTRACT_VERSION = 1;

export type StarcoreRuntimeState =
  | "stopped"
  | "starting"
  | "running"
  | "degraded"
  | "error"
  | "pending_migration";

export type ChannelConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export type CapabilityKind = "channel" | "tool" | "skill" | "prompt" | "lifecycle";

export type CapabilityUnavailableReason =
  | "uninstalled"
  | "pending_migration"
  | "extension_disabled"
  | "starcore_stopped"
  | "starcore_error"
  | "disabled"
  | "untrusted"
  | "incompatible"
  | "channel_disconnected"
  | "dependency_unavailable"
  | "runtime_uninstalled";

export interface ExtensionField {
  key: string;
  env: string;
  label: string;
  sensitive: boolean;
  required: boolean;
}

export interface ManagementPage {
  pageId: string;
  title: string;
  description: string;
  pageKind: string;
  order?: number;
}

export type ContextTriggerPolicy =
  | { type: "ratio"; value: number }
  | { type: "count"; value: number };

export interface ContextPolicyDefaults {
  shortTermCapacity?: number;
  synthesisTrigger?: ContextTriggerPolicy;
  synthesisTriggerRatio?: number;
  longTermCapacity?: number;
}

export interface ContextScopeRequest {
  scopeKey: string;
  displayName?: string;
  defaults?: ContextPolicyDefaults;
  conversation?: {
    conversationType: "private" | "group" | "web";
    conversationId: string;
  };
}

export interface ContextScopeHandle {
  scopeId: string;
}

export interface ChannelContextDefinition extends ContextPolicyDefaults {
  channelId?: string;
  displayName?: string;
  scopeStrategy?: "channel" | "instance" | "conversation";
}

export type StarcoreContextDeclaration = ChannelContextDefinition;

export interface ChannelMessage {
  channelId: string;
  identityAccountId?: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  conversationId: string;
  conversationType: "private" | "group";
  content: string;
  timestamp: string;
  eventId?: string;
  targetRef?: string;
}

export type ChannelDeliveryResult = {
  status: "delivered" | "unavailable" | "rejected" | "unknown_outcome";
  reason?: string;
};

export type ChannelDeliver = (
  reply: string,
  signal: AbortSignal,
) => Promise<ChannelDeliveryResult>;

export type ChannelResponse = string | { kind: "deferred" };

export type ChannelObservation =
  | { kind: "identity"; value: IdentityObservation }
  | { kind: "space_member"; value: SpaceMemberObservation };

export interface MessageTarget {
  id: string;
  description: string;
  scope: "private" | "group";
  expiresAt: string;
}

export interface ChannelSendResult {
  status: "sent" | "rejected" | "unknown_outcome" | "unavailable" | "completed" | "failed";
  code?: string;
  httpStatus?: number;
  message?: string;
  data?: Record<string, unknown>;
}

export type SendResult = ChannelSendResult;

export type ToolInput = Record<string, unknown>;

export type ToolApprovalPolicy = "required" | "automatic";

export type ToolExecutionStage = "queued" | "preparing" | "executing";

export interface ToolApprovalField {
  key?: string;
  label: string;
  value: string;
}

export interface ToolApproval {
  channel?: string;
  operation: string;
  targetDescription: string;
  content?: string;
  fields?: readonly ToolApprovalField[];
  risk: string;
  expiresAt?: string;
}

export interface ToolAutomaticSummary {
  operation: string;
  targetDescription?: string;
  displayText?: string;
}

export type ToolPreparationResult =
  | { approval: ToolApproval }
  | { automatic: ToolAutomaticSummary }
  | { error: string };

export interface ToolResult {
  status: string;
  code?: string;
  httpStatus?: number;
  message?: string;
  data?: Record<string, unknown>;
}

export type LifecycleToolPreparation =
  | { allow: true; externalSideEffect?: boolean }
  | { error: string };

export interface ChannelCapabilityDeclaration {
  id?: string;
  channelId: string;
  name: string;
  description: string;
}

export interface ToolCapabilityDeclaration {
  id?: string;
  name: string;
  title?: string;
  description: string;
  version?: string;
  defaultEnabled?: boolean;
  approvalPolicy?: ToolApprovalPolicy;
  channels?: readonly ("web" | "qq" | "lifecycle")[];
  allowCrossStarcoreLifecycle?: boolean;
  legacyExtensionId?: string;
  parameters: Record<string, unknown>;
}

export interface StarcoreCapabilityDeclarations {
  channel?: ChannelCapabilityDeclaration;
  tools?: readonly ToolCapabilityDeclaration[];
  skills?: readonly SkillDeclaration[];
  prompts?: readonly PromptDeclaration[];
  lifecycles?: readonly LifecycleDefinition[];
}

export type StarcoreServiceKind = "storage" | "lifecycle" | "channel" | "sandbox";

export type StorageServicePermission = "storage_access";
export type LifecycleServicePermission = "task_management";
export type ChannelServicePermission =
  | "inbound_dispatch"
  | "people_observation"
  | "directory_portrait"
  | "passive_observation"
  | "context_scope"
  | "input_flow";
export type SandboxServicePermission = "status_read" | "command_exec";

export type StarcoreServiceRequirement =
  | { service: "storage"; permissions: readonly StorageServicePermission[]; optional?: boolean }
  | { service: "lifecycle"; permissions: readonly LifecycleServicePermission[]; optional?: boolean }
  | { service: "channel"; permissions: readonly ChannelServicePermission[]; optional?: boolean }
  | { service: "sandbox"; permissions: readonly SandboxServicePermission[]; optional?: boolean };

export interface StarcoreMigrationNotice {
  status: "pending_migration";
  reason: string;
  targetContractVersion?: number;
}

export interface StarcoreManifest {
  id: string;
  name: string;
  version: string;
  contractVersion?: number;
  description: string;
  builtin?: boolean;
  migration?: StarcoreMigrationNotice;
  fields: readonly ExtensionField[];
  capabilities?: StarcoreCapabilityDeclarations;
  services?: readonly StarcoreServiceRequirement[];
  storage?: readonly StoragePermissionDeclaration[];
  privateStorage?: boolean;
  context?: ChannelContextDefinition;
  managementPages?: readonly ManagementPage[];
  directory?: import("./people-directory.js").DirectoryDeclaration;
}

export interface StarcoreChannelService {
  publishDirectoryPortrait: import("./people-directory.js").PublishDirectoryPortrait;
  resolveDirectoryIdentity: import("./people-directory.js").ResolveDirectoryIdentity;
  dispatchInbound(
    message: ChannelMessage,
    signal: AbortSignal,
    deliver?: ChannelDeliver,
  ): Promise<ChannelResponse>;
  observeParticipant(observation: ChannelObservation, signal: AbortSignal): void;
  observeMessage(message: ChannelMessage, signal: AbortSignal): Promise<void>;
  hasPassiveObservation(): boolean;
  ensureContextScope(
    request: ContextScopeRequest,
    signal?: AbortSignal,
  ): Promise<ContextScopeHandle>;
  runInputFlow(request: QQInputRequest): Promise<"allow" | "skip">;
}

export type SandboxInfrastructureState =
  | "unsupported_platform"
  | "runtime_unconfigured"
  | "scheduler_not_ready"
  | "unavailable"
  | "ready";

export type SandboxStatusReasonCode =
  | "PLATFORM_UNSUPPORTED"
  | "RUNTIME_NOT_INSTALLED"
  | "SCHEDULER_NOT_INITIALIZED"
  | "WORKER_UNREACHABLE"
  | "RUNTIME_UNAVAILABLE"
  | "RUNTIME_CAPABILITY_DEGRADED"
  | "SCHEDULER_DEGRADED"
  | "COMMAND_EXEC_NOT_EXPOSED"
  | "READY";

export type SandboxCommandExecReasonCode =
  | SandboxStatusReasonCode
  | "EXECUTION_PERMISSION_DENIED";

export interface SandboxServiceCapacitySummary {
  readonly maxConcurrentRunning: number;
  readonly occupiedSlots: number;
  readonly availableSlots: number;
  readonly queuedRequests: number;
}

export interface SandboxServiceStatusProjection {
  readonly state: SandboxInfrastructureState;
  readonly platformSupported: boolean;
  readonly runtimeConfigured: boolean;
  readonly runtimeReady: boolean;
  readonly schedulerReady: boolean;
  readonly statusReadAvailable: true;
  readonly commandExecAvailable: boolean;
  readonly agentExposureEnabled: boolean;
  readonly executionInterfaceOpen: boolean;
  readonly requestExecutionAuthorized: boolean;
  readonly reasonCode: SandboxStatusReasonCode;
  readonly commandExecReasonCode: SandboxCommandExecReasonCode;
  readonly capacity: SandboxServiceCapacitySummary | null;
}

export interface SandboxCallerIdentity {
  readonly agentId: string;
  readonly starcoreId: string;
  readonly capabilityId?: string;
  readonly generationId: string;
  readonly source: Readonly<AgentSource>;
  readonly requestId?: string;
  readonly isCapabilityAuthorized?: (capabilityId: string) => boolean;
}

export interface SandboxOwnedInstanceSummary {
  readonly sandboxId: string;
  readonly displayName: string | null;
  readonly purpose: string | null;
  readonly schedulingState: string;
  readonly physicalState: string;
  readonly reusable: boolean;
  readonly activeLeaseCount: number;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

export interface SandboxListResult {
  readonly items: readonly SandboxOwnedInstanceSummary[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly maxOwnedSandboxes: number;
}

export interface SandboxCreateServiceInput {
  readonly displayName?: string;
  readonly purpose?: string;
  readonly onStageChange?: (stage: ToolExecutionStage) => void;
}

export interface SandboxCreateServiceResult {
  readonly sandboxId: string;
  readonly displayName: string | null;
  readonly purpose: string | null;
  readonly schedulingState: string;
  readonly physicalState: string;
  readonly reusable: boolean;
  readonly networkMode: "none";
  readonly createdAt: string;
}

export type SandboxInspectObservationSource = "live" | "cached" | "unknown";

export interface SandboxInspectServiceResult {
  readonly sandboxId: string;
  readonly exists: boolean;
  readonly displayName: string | null;
  readonly purpose: string | null;
  readonly schedulingState: string;
  readonly physicalState: string;
  readonly reusable: boolean;
  readonly observationSource: SandboxInspectObservationSource;
  readonly observedAt: string | null;
  readonly slotHeld: boolean;
  readonly activeLeaseCount: number;
  readonly networkMode: "none" | "unknown";
  readonly limits: {
    readonly cpus: number;
    readonly memoryBytes: number;
    readonly pidsLimit: number;
    readonly shmBytes: number;
  } | null;
  readonly usage: {
    readonly memoryUsageBytes: number | null;
    readonly writableLayerBytes: number | null;
    readonly homeVolumeBytes: number | null;
    readonly outputVolumeBytes: number | null;
    readonly oomKilled: boolean;
  } | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

export interface SandboxExecuteServiceInput {
  readonly sandboxId: string;
  readonly command?: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly onStageChange?: (stage: ToolExecutionStage) => void;
}

export interface SandboxExecuteServiceResult {
  readonly sandboxId: string;
  readonly executionStatus: "succeeded" | "non_zero_exit" | "timed_out" | "cancelled";
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly interrupted: boolean;
  readonly processConverged: boolean;
  readonly stoppedSandboxToConverge: boolean;
  readonly schedulingStateAfter: string;
}

export interface SandboxDestroyServiceResult {
  readonly sandboxId: string;
  readonly destroyed: true;
  readonly physicalState: "absent";
  readonly schedulingState: "destroyed";
  readonly destroyedAt: string;
}

export interface StarcoreSandboxService {
  getExposureStatus(): {
    agentExposureEnabled: boolean;
    available: boolean;
    reason: string;
  };
  getStatus(): SandboxServiceStatusProjection;
  listSandboxes(options?: { limit?: number; offset?: number }): Promise<SandboxListResult>;
  createSandbox(input?: SandboxCreateServiceInput): Promise<SandboxCreateServiceResult>;
  inspectSandbox(sandboxId: string): Promise<SandboxInspectServiceResult>;
  executeCommand(input?: SandboxExecuteServiceInput): Promise<SandboxExecuteServiceResult>;
  destroySandbox(sandboxId: string): Promise<SandboxDestroyServiceResult>;
}

export interface StarcoreAuthorizedServices {
  readonly storage: StarcoreStorageHost;
  readonly lifecycle: LifecycleHost;
  readonly channel: StarcoreChannelService;
  readonly sandbox: StarcoreSandboxService;
  hasService(service: StarcoreServiceKind): boolean;
}

export interface CapabilityAvailabilityOverride {
  available: boolean;
  reason?: string;
  channelState?: ChannelConnectionState;
}

export interface StarcoreRuntimeContext {
  readonly starcoreId: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly config: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly services: StarcoreAuthorizedServices;
  setRuntimeState(
    state: Exclude<StarcoreRuntimeState, "stopped" | "pending_migration">,
    error?: string,
  ): void;
  setCapabilityAvailability(
    capabilityId: string,
    override: CapabilityAvailabilityOverride | null,
  ): void;
  reportOperationalError(code: "MODEL_FAILED" | "SEND_FAILED"): void;
  log(
    level: "DEBUG" | "INFO" | "WARN" | "ERROR",
    message: string,
    details?: Record<string, unknown>,
  ): void;
}

export interface StarcoreInstance {
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  directory?: import("./people-directory.js").DirectoryProvider;
}

export interface ToolInvocationContext {
  readonly agentId: string;
  readonly starcoreId: string;
  readonly capabilityId: string;
  readonly toolName: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly source: Readonly<AgentSource>;
  readonly requestId: string;
  readonly runId?: string;
  readonly toolCallId?: string;
  readonly deadlineMs?: number;
  readonly signal: AbortSignal;
  readonly services: StarcoreAuthorizedServices;
  isCapabilityAuthorized(capabilityId?: string): boolean;
  reportStage?(stage: ToolExecutionStage, displayText?: string): void;
}

export interface ToolHintContext {
  readonly starcoreId: string;
  readonly capabilityId: string;
  readonly toolName: string;
  readonly generationId: string;
  readonly source: Readonly<AgentSource>;
  readonly targetRef?: string;
}

export interface ToolCapabilityBinding {
  id?: string;
  name: string;
  approvalPolicy?: ToolApprovalPolicy;
  validate(input: unknown): ToolInput | null;
  prepare(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): ToolPreparationResult;
  prepareLifecycle?(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): LifecycleToolPreparation;
  execute(
    input: Readonly<ToolInput>,
    context: ToolInvocationContext,
  ): Promise<ToolResult>;
  buildInvocationHint?(context: ToolHintContext): string | undefined;
}

export interface StarcoreLifecycleResultContext {
  readonly starcoreId: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly signal: AbortSignal;
  readonly services: StarcoreAuthorizedServices;
}

export interface StarcoreManagementActionContext {
  readonly starcoreId: string;
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly signal: AbortSignal;
}

export interface StarcoreManagementActionBinding {
  readonly mutating: boolean;
  invoke(input: unknown, context: StarcoreManagementActionContext): Promise<unknown> | unknown;
}

export interface StarcoreBindings {
  directoryCache?: import("./people-directory.js").DirectoryCacheReader;
  createInstance?: (context: StarcoreRuntimeContext) => StarcoreInstance;
  tools?: readonly ToolCapabilityBinding[];
  skills?: readonly SkillBinding[];
  prompts?: readonly PromptBinding[];
  lifecycle?: {
    onResult?: (
      result: LifecycleExecutionResult,
      context: StarcoreLifecycleResultContext,
    ) => Promise<void> | void;
  };
  managementActions?: Readonly<Record<string, StarcoreManagementActionBinding>>;
}

export interface StarcoreDefinition {
  manifest: StarcoreManifest;
  bindings?: StarcoreBindings;
  flow?: StarcoreFlowContract;
}

export interface CapabilityDescriptor {
  id: string;
  starcoreId: string;
  providerId: string;
  kind: CapabilityKind;
  name: string;
  toolName?: string;
  approvalPolicy?: ToolApprovalPolicy;
  description: string;
  version: string;
  contractVersion: number;
  trusted: boolean;
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  channels: string[];
  scopes: string[];
}

export interface CapabilityProviderSummary {
  id: string;
  name: string;
  version: string;
  contractVersion: number;
  bundled: boolean;
  builtin: boolean;
  installed: boolean;
  enabled: boolean;
  loaded: boolean;
  state: StarcoreRuntimeState;
  capabilityKinds: CapabilityKind[];
}

export interface CapabilityCatalog {
  providers: CapabilityProviderSummary[];
  capabilities: CapabilityDescriptor[];
}

export interface CapabilityRequestPolicy {
  channel: string;
  source?: {
    starcoreId?: string;
    channelId?: string;
    scope?: string;
  };
  allowTool?: (toolName: string, descriptor: CapabilityDescriptor) => boolean;
  allowSkill?: (skillId: string, descriptor: CapabilityDescriptor) => boolean;
  allowPrompt?: (promptId: string, descriptor: CapabilityDescriptor) => boolean;
}

export interface CapabilityRequestSnapshot {
  readonly visible: CapabilityDescriptor[];
  isEligible(capabilityId: string): boolean;
}

export interface ChannelCapabilityView {
  id: string;
  channelId: string;
  name: string;
  description: string;
  trusted: boolean;
  enabled: boolean;
  available: boolean;
  state: ChannelConnectionState;
  unavailableReason?: string;
}

export interface ToolCapabilityView {
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  approvalPolicy: ToolApprovalPolicy;
  parameters: Record<string, unknown>;
  trusted: boolean;
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface SkillCapabilityView {
  id: string;
  owner: string;
  name: string;
  description: string;
  version: string;
  channels: string[];
  keywords: string[];
  defaultEnabled: boolean;
  requiredCapabilities: string[];
  requiredAnyCapabilities?: string[];
  trusted: boolean;
  enabled: boolean;
  available: boolean;
  status?: "available" | "disabled" | "unavailable" | "untrusted" | "incompatible";
  unavailableReason?: string;
}

export interface PromptCapabilityView {
  id: string;
  owner: string;
  name: string;
  description: string;
  version: string;
  scopes: string[];
  order: number;
  maxBytes: number;
  defaultEnabled: boolean;
  trusted: boolean;
  enabled: boolean;
  available: boolean;
  status?: "incompatible";
  unavailableReason?: string;
}

export interface LifecycleCapabilityView {
  id: string;
  qualifiedId: string;
  name: string;
  description: string;
  trusted: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface StarcoreView {
  id: string;
  name: string;
  version: string;
  contractVersion: number;
  description: string;
  bundled: boolean;
  builtin: boolean;
  installed: boolean;
  enabled: boolean;
  loaded: boolean;
  configured: boolean;
  state: StarcoreRuntimeState;
  generationId?: string;
  error?: string;
  migration?: StarcoreMigrationNotice;
  capabilityKinds: CapabilityKind[];
  capabilities: CapabilityDescriptor[];
  channel?: ChannelCapabilityView;
  fields: (Omit<ExtensionField, "env"> & { env?: string; configured: boolean; value?: string })[];
  managementPages: ManagementPage[];
  tools: ToolCapabilityView[];
  skills: SkillCapabilityView[];
  prompts: PromptCapabilityView[];
  lifecycles: LifecycleCapabilityView[];
  skillWarnings: string[];
  promptWarnings: string[];
  storageDeclared?: boolean;
}

export class ExtensionError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    message = code,
  ) {
    super(message);
  }
}
