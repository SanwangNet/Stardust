import { randomUUID } from "node:crypto";
import type { DirectoryIdentity, DirectoryProvider } from "./people-directory.js";
import fs from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { WEB_STARCORE_ID } from "./agent-core.js";
import type { AgentSource } from "./agent-orchestrator.js";
import { createEnvLoader, projectConfigRoot } from "./env.js";
import {
  computeStarcoreInstanceFingerprint,
  normalizeLifecycleDefinition,
  scrubSecrets,
  type LifecycleExecutionResult,
  type LifecycleHost,
  type NormalizedLifecycleDefinition,
} from "./lifecycle-store.js";
import { logger, type LogService } from "./logger.js";
import { ModelError, modelService, type ModelService } from "./model.js";
import {
  composeAuthorizedPrompts,
  isValidPromptDeclaration,
  MAX_SINGLE_PROMPT_BYTES,
  promptContractHash,
  promptMatchesScope,
  type PromptBinding,
  type PromptCompositionResult,
  type PromptDeclaration,
  type PromptSnapshot,
} from "./prompt-capability.js";
import { runQQInputFlow, type QQInputRequest } from "./qq-input-flow.js";
import {
  skillContractHash,
  validSkill,
  type SkillBinding,
  type SkillDeclaration,
  type SkillSnapshot,
} from "./skill-flow.js";
import {
  ExtensionError,
  STARCORE_CONTRACT_VERSION,
  type CapabilityAvailabilityOverride,
  type CapabilityCatalog,
  type CapabilityDescriptor,
  type CapabilityKind,
  type CapabilityRequestPolicy,
  type CapabilityRequestSnapshot,
  type ChannelCapabilityView,
  type ChannelConnectionState,
  type ChannelDeliver,
  type ChannelMessage,
  type ChannelObservation,
  type ChannelResponse,
  type ContextScopeHandle,
  type ContextScopeRequest,
  type LifecycleCapabilityView,
  type ManagementPage,
  type PromptCapabilityView,
  type SandboxServiceStatusProjection,
  type SkillCapabilityView,
  type StarcoreAuthorizedServices,
  type StarcoreDefinition,
  type StarcoreInstance,
  type StarcoreManifest,
  type StarcoreRuntimeContext,
  type StarcoreRuntimeState,
  type StarcoreStorageHost,
  type StarcoreView,
  type StorageOperation,
  type StoragePermissionDeclaration,
  type ToolApproval,
  type ToolApprovalPolicy,
  type ToolAutomaticSummary,
  type ToolCapabilityBinding,
  type ToolCapabilityDeclaration,
  type ToolCapabilityView,
  type ToolExecutionStage,
  type ToolInput,
  type ToolInvocationContext,
  type ToolResult,
} from "./starcore.js";
import {
  qqInputDeclaration,
  resolveStarcoreInterfaces,
  StarcoreFlowRegistry,
  validateStarcoreFlow,
} from "./starcore-flow.js";
import {
  createStarcoreServiceBroker,
  validateServiceRequirements,
  type SandboxServiceBackend,
} from "./starcore-services.js";
import { validateStorageEntryName } from "./storage-security.js";
import type { StarcoreDescriptor } from "./storage-service.js";

export { ExtensionError };

export const STARCORE_STATE_SCHEMA_VERSION = 2;

export type PersistedStarcoreRecord = {
  installed?: boolean;
  enabled: boolean;
  tools?: Record<string, boolean>;
  skills?: Record<string, boolean>;
  prompts?: Record<string, boolean>;
  flowFingerprint?: string;
  [extraKey: string]: unknown;
};

export type PersistedStarcoreStateFile = {
  schemaVersion: 2;
  starcores: Record<string, PersistedStarcoreRecord>;
};

const isInstalledRecord = (entry: PersistedStarcoreRecord | undefined): boolean =>
  Boolean(entry && entry.installed !== false);

type RegisteredTool = {
  capabilityId: string;
  starcoreId: string;
  declaration: ToolCapabilityDeclaration;
  binding?: ToolCapabilityBinding;
  approvalPolicy: ToolApprovalPolicy;
  policyError?: "INVALID_APPROVAL_POLICY" | "APPROVAL_POLICY_FORBIDDEN";
  trusted: boolean;
};

type RuntimeGeneration = {
  readonly generationId: string;
  readonly instanceFingerprint: string;
  readonly controller: AbortController;
  readonly pendingWork: Set<Promise<unknown>>;
  readonly leases: Map<string, AbortController>;
  readonly capabilityOverrides: Map<string, CapabilityAvailabilityOverride>;
  readonly configByKey: Readonly<Record<string, string>>;
  services: StarcoreAuthorizedServices;
  instance?: StarcoreInstance;
  directoryUpgrade?: Promise<void>;
  state: Exclude<StarcoreRuntimeState, "stopped" | "pending_migration">;
  error?: string;
  active: boolean;
};

export type ToolExecutionMetadata = {
  agentId?: string;
  source?: AgentSource;
  requestId?: string;
  runId?: string;
  toolCallId?: string;
  deadlineMs?: number;
  allowAutomatic?: boolean;
  isCapabilityAuthorized?: (capabilityId: string) => boolean;
  reportStage?: (stage: ToolExecutionStage, displayText?: string) => void;
};

const KNOWN_C1_QQ_FINGERPRINT =
  "3080cab4a372fa8fd07e295d458d1d6d59a9368adcb927c2b6ad4341a0b975cd";
const STARCORE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function defaultSourceFor(starcoreId: string): AgentSource {
  return Object.freeze({
    starcoreId,
    channelId: starcoreId === WEB_STARCORE_ID ? "web" : starcoreId,
    conversationId: `${starcoreId}:direct`,
  });
}

export class ExtensionManager {
  private readonly packages: Map<string, StarcoreDefinition>;
  private readonly bundledIds: ReadonlySet<string>;
  private readonly runtimes = new Map<string, RuntimeGeneration>();
  private readonly toolsByName = new Map<string, RegisteredTool>();
  private readonly toolsByCapabilityId = new Map<string, RegisteredTool>();
  private readonly toolsByStarcore = new Map<string, RegisteredTool[]>();
  private readonly skillBindings = new Map<string, SkillBinding>();
  private readonly promptBindings = new Map<string, PromptBinding>();
  private readonly lifecycleDefinitions = new Map<
    string,
    Map<string, NormalizedLifecycleDefinition>
  >();
  private readonly storageDeclarations = new Map<string, StoragePermissionDeclaration[]>();
  private readonly retainedSignals = new WeakMap<AbortController, AbortSignal>();
  private readonly dependentSignals = new WeakMap<
    AbortController,
    Set<WeakRef<AbortSignal>>
  >();

  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private channelChat?: (
    message: ChannelMessage,
    signal: AbortSignal,
    deliver?: ChannelDeliver,
  ) => Promise<ChannelResponse>;
  private channelContextObservation?: (
    message: ChannelMessage,
    signal: AbortSignal,
  ) => Promise<void>;
  private channelContextScope?: (
    starcoreId: string,
    channelId: string,
    instanceId: string | undefined,
    request: ContextScopeRequest,
    signal?: AbortSignal,
  ) => Promise<ContextScopeHandle>;
  private channelObserver?: (observation: ChannelObservation, signal: AbortSignal) => void;
  private directoryPortrait?: (providerId: string, accountId: string, identity: DirectoryIdentity, signal: AbortSignal, image?: { body: Uint8Array; id: string }) => Promise<string | undefined>;
  private deletePrivateStorage?: (starcoreId: string) => Promise<void>;
  private directoryUpgrade?: (providerId: string, accountId: string, provider: DirectoryProvider, signal: AbortSignal) => Promise<void>;
  private lifecycleHostBinder?: (
    starcoreId: string,
    instanceFingerprint: string,
    getSignal: () => AbortSignal | undefined,
  ) => LifecycleHost;
  private lifecycleStateListener?: (
    starcoreId: string,
    event: "connected" | "disconnected" | "disabled" | "uninstalled" | "reconfigured",
  ) => void;
  private storageHostBinder?: (
    starcoreId: string,
    getSignal: () => AbortSignal | undefined,
  ) => StarcoreStorageHost;
  private sandboxExposureProvider?: () => {
    agentExposureEnabled: boolean;
    available: boolean;
    reason: string;
  };
  private sandboxStatusProvider?: () => SandboxServiceStatusProjection;
  private sandboxBackend?: SandboxServiceBackend;

  constructor(
    private readonly root = projectConfigRoot,
    private readonly model: Pick<ModelService, "chat"> = modelService,
    packages: readonly StarcoreDefinition[] = [],
    private readonly logs: LogService = logger,
    extraSkillBindings: readonly SkillBinding[] = [],
    extraPromptBindings: readonly PromptBinding[] = [],
    options?: { bundledIds?: Iterable<string> },
  ) {
    if (!isAbsolute(root)) throw new Error("INVALID_ROOT");
    if (new Set(packages.map(item => item?.manifest?.id)).size !== packages.length) {
      throw new Error("DUPLICATE_EXTENSION");
    }
    this.packages = new Map(packages.map(item => [item.manifest.id, item]));
    this.bundledIds = new Set(options?.bundledIds ?? packages.map(pkg => pkg.manifest.id));

    for (const binding of extraSkillBindings) {
      this.registerSkillBinding(binding);
    }
    for (const binding of extraPromptBindings) {
      this.registerPromptBinding(binding);
    }

    for (const [id, pkg] of this.packages.entries()) {
      this.validateId(id);
      if (
        pkg.manifest.contractVersion !== undefined &&
        pkg.manifest.contractVersion !== STARCORE_CONTRACT_VERSION
      ) {
        throw new Error("STARCORE_CONTRACT_INCOMPATIBLE");
      }

      validateServiceRequirements(pkg.manifest.services);

      const rawLifecycles = pkg.manifest.capabilities?.lifecycles;
      if (rawLifecycles !== undefined) {
        if (!Array.isArray(rawLifecycles)) throw new Error("INVALID_LIFECYCLE_DEFINITION");
        const defs = new Map<string, NormalizedLifecycleDefinition>();
        for (const rawDef of rawLifecycles) {
          const normalized = normalizeLifecycleDefinition(id, rawDef);
          if (defs.has(normalized.id)) throw new Error("DUPLICATE_LIFECYCLE_DEFINITION");
          defs.set(normalized.id, Object.freeze(normalized));
        }
        this.lifecycleDefinitions.set(id, defs);
      }

      if (pkg.manifest.storage !== undefined) {
        if (!Array.isArray(pkg.manifest.storage)) throw new Error("INVALID_STORAGE_DECLARATION");
        const seenDirs = new Set<string>();
        const validOps = new Set<StorageOperation>(["list", "read", "write", "delete"]);
        const normalizedDecls: StoragePermissionDeclaration[] = [];
        for (const decl of pkg.manifest.storage) {
          if (
            !decl ||
            typeof decl !== "object" ||
            !Array.isArray(decl.operations) ||
            decl.operations.length === 0
          ) {
            throw new Error("INVALID_STORAGE_DECLARATION");
          }
          let dirName: string;
          try {
            dirName = validateStorageEntryName(decl.directory);
          } catch {
            throw new Error("INVALID_STORAGE_DECLARATION");
          }
          if (seenDirs.has(dirName)) throw new Error("DUPLICATE_STORAGE_DECLARATION");
          seenDirs.add(dirName);
          const seenOps = new Set<StorageOperation>();
          for (const op of decl.operations) {
            if (!validOps.has(op) || seenOps.has(op)) {
              throw new Error("INVALID_STORAGE_DECLARATION");
            }
            seenOps.add(op);
          }
          normalizedDecls.push({
            directory: dirName,
            operations: [...seenOps],
            ...(typeof decl.description === "string" && decl.description.trim()
              ? { description: decl.description.trim().slice(0, 200) }
              : {}),
          });
        }
        this.storageDeclarations.set(id, normalizedDecls);
      }

      for (const binding of pkg.bindings?.skills ?? []) {
        if (!binding || binding.owner !== id) throw new Error("INVALID_SKILL_BINDING");
        this.registerSkillBinding(binding);
      }
      for (const binding of pkg.bindings?.prompts ?? []) {
        if (!binding || binding.owner !== id) throw new Error("INVALID_PROMPT_BINDING");
        this.registerPromptBinding(binding);
      }

      const declaredTools = pkg.manifest.capabilities?.tools ?? [];
      const bindingByName = new Map<string, ToolCapabilityBinding>();
      for (const toolBinding of pkg.bindings?.tools ?? []) {
        if (
          !toolBinding ||
          typeof toolBinding.name !== "string" ||
          !TOOL_NAME_PATTERN.test(toolBinding.name)
        ) {
          throw new Error("INVALID_TOOL_BINDING");
        }
        if (bindingByName.has(toolBinding.name)) {
          throw new Error("DUPLICATE_TOOL_BINDING");
        }
        bindingByName.set(toolBinding.name, toolBinding);
      }

      const starcoreTools: RegisteredTool[] = [];
      for (const decl of declaredTools) {
        if (!decl || typeof decl.name !== "string" || !TOOL_NAME_PATTERN.test(decl.name)) {
          throw new Error("INVALID_TOOL_DECLARATION");
        }
        if (
          decl.channels !== undefined &&
          (!Array.isArray(decl.channels) ||
            decl.channels.length === 0 ||
            decl.channels.some(ch => ch !== "web" && ch !== "qq" && ch !== "lifecycle"))
        ) {
          throw new Error("INVALID_TOOL_DECLARATION");
        }
        const localId = decl.id ?? decl.name;
        if (!TOOL_NAME_PATTERN.test(localId)) {
          throw new Error("INVALID_TOOL_DECLARATION");
        }
        const capabilityId = `tool:${id}:${localId}`;
        if (this.toolsByCapabilityId.has(capabilityId)) {
          throw new Error("DUPLICATE_CAPABILITY_ID");
        }
        if (this.toolsByName.has(decl.name)) {
          throw new Error("DUPLICATE_TOOL");
        }
        const bound = bindingByName.get(decl.name);
        const declPolicy = decl.approvalPolicy;
        const bindPolicy = bound?.approvalPolicy;
        const declPolicyKnown =
          declPolicy === undefined || declPolicy === "required" || declPolicy === "automatic";
        const bindPolicyKnown =
          bindPolicy === undefined || bindPolicy === "required" || bindPolicy === "automatic";
        const effectiveBindPolicy: ToolApprovalPolicy =
          bindPolicy === "automatic" ? "automatic" : "required";
        let policyError: "INVALID_APPROVAL_POLICY" | "APPROVAL_POLICY_FORBIDDEN" | undefined;
        if (!declPolicyKnown || !bindPolicyKnown) {
          policyError = "INVALID_APPROVAL_POLICY";
        } else if (declPolicy !== undefined && effectiveBindPolicy !== declPolicy) {
          policyError = "INVALID_APPROVAL_POLICY";
        } else if (
          (effectiveBindPolicy === "automatic" || declPolicy === "automatic") &&
          !this.isBundled(id)
        ) {
          policyError = "APPROVAL_POLICY_FORBIDDEN";
        }

        const baseTrusted = Boolean(
          bound &&
            typeof bound.validate === "function" &&
            typeof bound.prepare === "function" &&
            typeof bound.execute === "function" &&
            (bound.id === undefined || bound.id === localId || bound.id === capabilityId),
        );
        const trusted = baseTrusted && !policyError;
        const approvalPolicy: ToolApprovalPolicy =
          trusted && effectiveBindPolicy === "automatic" ? "automatic" : "required";
        const reg: RegisteredTool = {
          capabilityId,
          starcoreId: id,
          declaration: decl,
          ...(trusted && bound ? { binding: bound } : {}),
          approvalPolicy,
          ...(policyError ? { policyError } : {}),
          trusted,
        };
        this.toolsByName.set(decl.name, reg);
        this.toolsByCapabilityId.set(capabilityId, reg);
        starcoreTools.push(reg);
      }
      for (const boundName of bindingByName.keys()) {
        if (!declaredTools.some(d => d.name === boundName)) {
          throw new Error("UNDECLARED_TOOL_BINDING");
        }
      }
      this.toolsByStarcore.set(id, starcoreTools);
    }
  }

  private registerSkillBinding(binding: SkillBinding): void {
    if (
      !binding ||
      this.skillBindings.has(binding.id) ||
      typeof binding.load !== "function" ||
      typeof binding.id !== "string" ||
      typeof binding.owner !== "string" ||
      !binding.id.startsWith(`${binding.owner}:`) ||
      !SHA256_HEX_PATTERN.test(binding.contentHash) ||
      !SHA256_HEX_PATTERN.test(binding.contractHash)
    ) {
      throw new Error("INVALID_SKILL_BINDING");
    }
    this.skillBindings.set(binding.id, Object.freeze({ ...binding }));
  }

  private registerPromptBinding(binding: PromptBinding): void {
    if (
      !binding ||
      this.promptBindings.has(binding.id) ||
      typeof binding.load !== "function" ||
      typeof binding.id !== "string" ||
      typeof binding.owner !== "string" ||
      !binding.id.startsWith(`${binding.owner}:`) ||
      !SHA256_HEX_PATTERN.test(binding.contentHash) ||
      !SHA256_HEX_PATTERN.test(binding.contractHash)
    ) {
      throw new Error("INVALID_PROMPT_BINDING");
    }
    this.promptBindings.set(binding.id, Object.freeze({ ...binding }));
  }

  private validateId(id: string): void {
    if (!STARCORE_ID_PATTERN.test(id)) {
      throw new ExtensionError("INVALID_EXTENSION_ID", 400);
    }
  }

  private isBuiltin(manifest: StarcoreManifest): boolean {
    return manifest.builtin === true || manifest.id === WEB_STARCORE_ID;
  }

  private isBundled(id: string): boolean {
    return this.bundledIds.has(id);
  }

  private isPendingMigration(manifest: StarcoreManifest): boolean {
    return manifest.migration?.status === "pending_migration";
  }

  private compatibleFlow(
    pkg: StarcoreDefinition,
    previous: unknown,
    fingerprint: string,
  ): boolean {
    if (previous === undefined || previous === fingerprint) return true;
    if (pkg.manifest.id !== "qq-bot" || previous !== KNOWN_C1_QQ_FINGERPRINT) return false;
    return (
      fingerprint ===
      validateStarcoreFlow(
        pkg.manifest,
        qqInputDeclaration(pkg.manifest.version),
        (pkg.manifest.capabilities?.tools ?? []).map(t => t.name),
      ).fingerprint
    );
  }

  // ===================== Core Service Setters =====================

  get storageDataRoot(): string {
    return this.root;
  }

  setChannelChat(
    handler: (
      message: ChannelMessage,
      signal: AbortSignal,
      deliver?: ChannelDeliver,
    ) => Promise<ChannelResponse>,
  ): void {
    this.channelChat = handler;
  }

  setChannelContextObservation(
    handler: (message: ChannelMessage, signal: AbortSignal) => Promise<void>,
  ): void {
    this.channelContextObservation = handler;
  }

  setChannelContextScope(
    handler: (
      starcoreId: string,
      channelId: string,
      instanceId: string | undefined,
      request: ContextScopeRequest,
      signal?: AbortSignal,
    ) => Promise<ContextScopeHandle>,
  ): void {
    this.channelContextScope = handler;
  }

  setChannelObserver(
    handler: (observation: ChannelObservation, signal: AbortSignal) => void,
  ): void {
    this.channelObserver = handler;
  }

  setLifecycleHost(
    binder: (
      starcoreId: string,
      instanceFingerprint: string,
      getSignal: () => AbortSignal | undefined,
    ) => LifecycleHost,
  ): void {
    this.lifecycleHostBinder = binder;
  }

  setLifecycleStateListener(
    listener: (
      starcoreId: string,
      event: "connected" | "disconnected" | "disabled" | "uninstalled" | "reconfigured",
    ) => void,
  ): void {
    this.lifecycleStateListener = listener;
  }

  setStorageHost(
    binder: (
      starcoreId: string,
      getSignal: () => AbortSignal | undefined,
    ) => StarcoreStorageHost,
  ): void {
    this.storageHostBinder = binder;
  }

  setDirectoryPortrait(handler: NonNullable<ExtensionManager["directoryPortrait"]>): void {
    this.directoryPortrait = handler;
  }

  setPrivateStorageCleanup(handler: (starcoreId: string) => Promise<void>): void {
    this.deletePrivateStorage = handler;
  }

  setDirectoryUpgrade(handler: NonNullable<ExtensionManager["directoryUpgrade"]>): void {
    this.directoryUpgrade = handler;
  }

  hasPrivateStorage(starcoreId: string): boolean {
    return this.packages.get(starcoreId)?.manifest.privateStorage === true;
  }

  directoryDescriptor(providerId: string, accountId?: string) {
    const pkg = [...this.packages.values()].find(candidate => candidate.manifest.directory?.providerId === providerId);
    if (!pkg?.manifest.directory) return;
    const declaration = pkg.manifest.directory;
    const runtime = this.runtimes.get(pkg.manifest.id);
    const active = runtime && this.isRuntimeLoaded(runtime) && !runtime.controller.signal.aborted &&
      runtime.configByKey[declaration.accountField] === accountId && accountId &&
      (!pkg.manifest.capabilities?.channel || this.channelAvailable(pkg.manifest.id));
    return { id: pkg.manifest.id, name: pkg.manifest.name, declaration, cache: pkg.bindings?.directoryCache, runtime: active ? runtime : undefined };
  }

  async invokeDirectory<T>(providerId: string, accountId: string, invoke: (provider: DirectoryProvider) => T | Promise<T>): Promise<T> {
    const runtime = this.directoryDescriptor(providerId, accountId)?.runtime;
    if (!runtime?.instance?.directory) throw new ExtensionError("EXTENSION_NOT_CONNECTED", 409);
    const signal = runtime.controller.signal;
    signal.throwIfAborted();
    await this.upgradeDirectory(runtime, providerId, accountId);
    signal.throwIfAborted();
    const result = await invoke(runtime.instance.directory);
    signal.throwIfAborted();
    return result;
  }

  private async resolveDirectoryIdentity(starcoreId: string, generationId: string, identity: DirectoryIdentity,
    signal: AbortSignal, image?: { body: Uint8Array; id: string }): Promise<string | undefined> {
    const declaration = this.packages.get(starcoreId)?.manifest.directory;
    const runtime = this.runtimes.get(starcoreId);
    if (!declaration?.avatar || !runtime || runtime.generationId !== generationId ||
        !this.isRuntimeLoaded(runtime) || signal.aborted) return;
    const accountId = runtime.configByKey[declaration.accountField];
    if (!accountId || (identity.spaceType && !declaration.spaceTypes?.includes(identity.spaceType))) return;
    return await this.directoryPortrait?.(declaration.providerId, accountId, identity, signal, image);
  }

  private async upgradeDirectory(runtime: RuntimeGeneration, providerId: string, accountId: string): Promise<void> {
    const provider = runtime.instance?.directory;
    if (!provider?.importLegacy || !this.directoryUpgrade) return;
    const signal = runtime.controller.signal;
    const operation = runtime.directoryUpgrade ??= this.directoryUpgrade(providerId, accountId, provider, signal)
      .catch(error => { runtime.directoryUpgrade = undefined; throw error; });
    await operation;
  }

  setSandboxExposureProvider(
    provider: () => { agentExposureEnabled: boolean; available: boolean; reason: string },
  ): void {
    this.sandboxExposureProvider = provider;
  }

  setSandboxStatusProvider(provider: () => SandboxServiceStatusProjection): void {
    this.sandboxStatusProvider = provider;
  }

  setSandboxServiceBackend(backend: SandboxServiceBackend | undefined): void {
    this.sandboxBackend = backend;
  }

  // ===================== Filesystem & Deterministic V1 -> V2 State Migration =====================

  private directory(parent: string, name: string, create: boolean): string | undefined {
    const path = join(parent, name);
    try {
      if (create) fs.mkdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const stat = fs.lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("INVALID_DIRECTORY");
      const actual = fs.realpathSync(path);
      const rel = relative(fs.realpathSync(parent), actual);
      if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
        isAbsolute(rel)
      ) {
        throw new Error("INVALID_DIRECTORY");
      }
      return actual;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !create) return undefined;
      throw error;
    }
  }

  private safeFile(path: string): void {
    try {
      if (fs.lstatSync(path).isSymbolicLink()) throw new Error("INVALID_FILE");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private writeAtomic(directory: string, name: string, contents: string): void {
    const path = join(directory, name);
    this.safeFile(path);
    const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(fd, contents, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this.safeFile(path);
      fs.renameSync(temporary, path);
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      try {
        fs.unlinkSync(temporary);
      } catch {}
    }
  }

  private serializeEnv(values: Record<string, string>): string {
    return Object.entries(values)
      .map(([key, value]) => {
        if (!/^[A-Z0-9_]+$/.test(key) || /[\r\n\0]/.test(value)) {
          throw new ExtensionError("INVALID_FIELD", 400);
        }
        return `${key}=${JSON.stringify(value)}`;
      })
      .join("\n")
      .concat(Object.keys(values).length ? "\n" : "");
  }

  private readInstalled(): Record<string, PersistedStarcoreRecord> {
    const applyBuiltinDefaults = (
      state: Record<string, PersistedStarcoreRecord>,
    ): Record<string, PersistedStarcoreRecord> => {
      for (const pkg of this.packages.values()) {
        if (this.isBuiltin(pkg.manifest)) {
          state[pkg.manifest.id] = {
            ...state[pkg.manifest.id],
            installed: true,
            enabled: state[pkg.manifest.id]?.enabled ?? true,
          };
        }
      }
      return state;
    };

    const dataDir = this.directory(this.root, "data", false);
    if (!dataDir) {
      return applyBuiltinDefaults(Object.create(null) as Record<string, PersistedStarcoreRecord>);
    }
    const path = join(dataDir, "extensions.json");
    try {
      this.safeFile(path);
      const rawContent = fs.readFileSync(path, "utf8");
      const parsed: unknown = JSON.parse(rawContent);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("INVALID_STATE_ROOT");
      }
      const record = parsed as Record<string, unknown>;
      let sourceEntries: Record<string, unknown>;
      let fromV1 = false;

      if ("schemaVersion" in record) {
        if (
          record.schemaVersion !== STARCORE_STATE_SCHEMA_VERSION ||
          !record.starcores ||
          typeof record.starcores !== "object" ||
          Array.isArray(record.starcores)
        ) {
          throw new Error("UNSUPPORTED_SCHEMA_VERSION");
        }
        sourceEntries = record.starcores as Record<string, unknown>;
      } else {
        fromV1 = true;
        sourceEntries = record;
      }

      const result: Record<string, PersistedStarcoreRecord> = Object.create(
        null,
      ) as Record<string, PersistedStarcoreRecord>;
      for (const [id, rawEntry] of Object.entries(sourceEntries)) {
        this.validateId(id);
        if (
          !rawEntry ||
          typeof rawEntry !== "object" ||
          Array.isArray(rawEntry) ||
          typeof (rawEntry as { enabled?: unknown }).enabled !== "boolean"
        ) {
          throw new Error("INVALID_STARCORE_RECORD");
        }
        const value = rawEntry as PersistedStarcoreRecord;
        if (value.installed !== undefined && typeof value.installed !== "boolean") {
          throw new Error("INVALID_INSTALLED_FLAG");
        }
        for (const mapKey of ["tools", "skills", "prompts"] as const) {
          const capMap = value[mapKey];
          if (
            capMap !== undefined &&
            (!capMap ||
              typeof capMap !== "object" ||
              Array.isArray(capMap) ||
              Object.values(capMap).some(flag => typeof flag !== "boolean"))
          ) {
            throw new Error(`INVALID_${mapKey.toUpperCase()}_MAP`);
          }
        }
        result[id] = {
          ...value,
          ...(value.tools ? { tools: { ...value.tools } } : {}),
          ...(value.skills ? { skills: { ...value.skills } } : {}),
          ...(value.prompts ? { prompts: { ...value.prompts } } : {}),
        };
      }

      let migratedLegacyTool = false;
      for (const reg of this.toolsByName.values()) {
        const legacyId = reg.declaration.legacyExtensionId;
        if (!legacyId || legacyId === reg.starcoreId || !result[legacyId]) continue;
        const owner = result[reg.starcoreId] ?? { enabled: false, installed: false };
        const tools = { ...owner.tools };
        if (tools[reg.declaration.name] === undefined) {
          tools[reg.declaration.name] = result[legacyId]!.enabled;
        }
        result[reg.starcoreId] = { ...owner, tools };
        delete result[legacyId];
        migratedLegacyTool = true;
      }

      if (fromV1 || migratedLegacyTool) {
        if (fromV1) {
          const backupPath = join(dataDir, "extensions.v1.backup.json");
          if (!fs.existsSync(backupPath)) {
            this.writeAtomic(dataDir, "extensions.v1.backup.json", rawContent);
          }
        }
        this.writeStatePayload(dataDir, result);
      }

      return applyBuiltinDefaults(result);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return applyBuiltinDefaults(
          Object.create(null) as Record<string, PersistedStarcoreRecord>,
        );
      }
      throw new ExtensionError("STATE_UNAVAILABLE", 500);
    }
  }

  private writeStatePayload(
    dataDir: string,
    starcores: Record<string, PersistedStarcoreRecord>,
  ): void {
    const payload: PersistedStarcoreStateFile = {
      schemaVersion: STARCORE_STATE_SCHEMA_VERSION,
      starcores,
    };
    this.writeAtomic(dataDir, "extensions.json", `${JSON.stringify(payload, null, 2)}\n`);
  }

  private writeInstalled(state: Record<string, PersistedStarcoreRecord>): void {
    try {
      this.writeStatePayload(this.directory(this.root, "data", true)!, state);
    } catch {
      throw new ExtensionError("SAVE_FAILED", 500);
    }
  }

  private getPackage(id: string): StarcoreDefinition {
    this.validateId(id);
    const pkg = this.packages.get(id);
    if (!pkg) throw new ExtensionError("EXTENSION_NOT_FOUND", 404);
    return pkg;
  }

  private values(id: string): Record<string, string> {
    const env = createEnvLoader(this.root).loadExtensionEnv(id);
    return env.configured ? env.values : {};
  }

  private exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ===================== Signal Latching & Capability Leases =====================

  private registerDependentSignal(
    controllers: readonly AbortController[],
    composite: AbortSignal,
  ): AbortSignal {
    const ref = new WeakRef(composite);
    for (const ctrl of controllers) {
      this.retainedSignals.set(ctrl, ctrl.signal);
      let set = this.dependentSignals.get(ctrl);
      if (!set) {
        set = new Set();
        this.dependentSignals.set(ctrl, set);
      } else if (set.size >= 32) {
        for (const existing of set) {
          if (!existing.deref()) set.delete(existing);
        }
      }
      set.add(ref);
    }
    return composite;
  }

  private abortControllerAndLatch(ctrl: AbortController | undefined): void {
    if (!ctrl) return;
    ctrl.abort();
    const deps = this.dependentSignals.get(ctrl);
    if (deps) {
      for (const ref of deps) {
        const sig = ref.deref();
        if (sig) void sig.aborted;
      }
      deps.clear();
      this.dependentSignals.delete(ctrl);
    }
    this.retainedSignals.delete(ctrl);
  }

  private ensureLease(runtime: RuntimeGeneration, capabilityId: string): AbortSignal {
    let controller = runtime.leases.get(capabilityId);
    if (!controller || controller.signal.aborted) {
      if (controller) this.abortControllerAndLatch(controller);
      controller = new AbortController();
      this.retainedSignals.set(controller, controller.signal);
      runtime.leases.set(capabilityId, controller);
    }
    return this.registerDependentSignal(
      [runtime.controller, controller],
      AbortSignal.any([runtime.controller.signal, controller.signal]),
    );
  }

  private revokeLease(runtime: RuntimeGeneration | undefined, capabilityId: string): void {
    if (!runtime) return;
    const existing = runtime.leases.get(capabilityId);
    if (existing) {
      this.abortControllerAndLatch(existing);
      runtime.leases.delete(capabilityId);
    }
    const tool = this.toolsByCapabilityId.get(capabilityId);
    const shorthand = tool ? `tool:${tool.declaration.name}` : undefined;
    for (const pkg of this.packages.values()) {
      const ownerRt = this.runtimes.get(pkg.manifest.id);
      if (!ownerRt) continue;
      for (const rawSkill of pkg.manifest.capabilities?.skills ?? []) {
        if (
          Array.isArray(rawSkill?.requiredCapabilities) &&
          rawSkill.requiredCapabilities.some(
            dep => dep === capabilityId || (shorthand !== undefined && dep === shorthand),
          )
        ) {
          const depCapId = `skill:${rawSkill.id}`;
          const depCtrl = ownerRt.leases.get(depCapId);
          if (depCtrl) {
            this.abortControllerAndLatch(depCtrl);
            ownerRt.leases.delete(depCapId);
          }
        }
      }
    }
  }

  private revokeAllRuntimeLeases(runtime: RuntimeGeneration): void {
    for (const ctrl of runtime.leases.values()) {
      this.abortControllerAndLatch(ctrl);
    }
    runtime.leases.clear();
  }

  private isRuntimeLoaded(runtime: RuntimeGeneration | undefined): runtime is RuntimeGeneration {
    return Boolean(
      !this.closed &&
        runtime &&
        runtime.active &&
        !runtime.controller.signal.aborted &&
        (runtime.state === "running" || runtime.state === "degraded"),
    );
  }

  private ensureBuiltinStaticRuntime(pkg: StarcoreDefinition): RuntimeGeneration {
    const existing = this.runtimes.get(pkg.manifest.id);
    if (existing && existing.active && !existing.controller.signal.aborted) {
      return existing;
    }
    const generationId = randomUUID();
    const instanceFingerprint = computeStarcoreInstanceFingerprint(pkg.manifest.id, {});
    const controller = new AbortController();
    const runtime: RuntimeGeneration = {
      generationId,
      instanceFingerprint,
      controller,
      pendingWork: new Set(),
      leases: new Map(),
      capabilityOverrides: new Map(),
      configByKey: Object.freeze({}),
      services: undefined as unknown as StarcoreAuthorizedServices,
      state: "running",
      active: true,
    };
    runtime.services = createStarcoreServiceBroker(
      {
        starcoreId: pkg.manifest.id,
        generationId,
        instanceFingerprint,
        declarations: pkg.manifest.services ?? [],
        isGenerationActive: () =>
          !this.closed && this.runtimes.get(pkg.manifest.id) === runtime && runtime.active,
        getSignal: () =>
          !this.closed && this.runtimes.get(pkg.manifest.id) === runtime
            ? runtime.controller.signal
            : undefined,
      },
      this.brokerProviders(),
    );
    this.runtimes.set(pkg.manifest.id, runtime);
    return runtime;
  }

  private activeRuntimeFor(
    pkg: StarcoreDefinition,
    installed: boolean,
    enabled: boolean,
  ): RuntimeGeneration | undefined {
    const rt = this.runtimes.get(pkg.manifest.id);
    if (rt) return rt;
    if (
      !this.closed &&
      installed &&
      enabled &&
      !this.isPendingMigration(pkg.manifest) &&
      this.isBuiltin(pkg.manifest) &&
      !pkg.bindings?.createInstance
    ) {
      return this.ensureBuiltinStaticRuntime(pkg);
    }
    return undefined;
  }

  // ===================== Capability State Helpers =====================

  private isToolEnabled(
    reg: RegisteredTool,
    entry: PersistedStarcoreRecord | undefined,
  ): boolean {
    const explicit = entry?.tools?.[reg.declaration.name];
    if (explicit !== undefined) return explicit;
    return Boolean(reg.declaration.defaultEnabled);
  }

  private isSkillEnabled(
    decl: SkillDeclaration,
    entry: PersistedStarcoreRecord | undefined,
  ): boolean {
    const explicit = entry?.skills?.[decl.id];
    if (explicit !== undefined) return explicit;
    return decl.defaultEnabled;
  }

  private isPromptEnabled(
    decl: PromptDeclaration,
    entry: PersistedStarcoreRecord | undefined,
  ): boolean {
    const explicit = entry?.prompts?.[decl.id];
    if (explicit !== undefined) return explicit;
    return decl.defaultEnabled;
  }

  private channelCapabilityId(manifest: StarcoreManifest): string | undefined {
    const chan = manifest.capabilities?.channel;
    if (!chan) return undefined;
    return chan.id ?? `channel:${manifest.id}:${chan.channelId}`;
  }

  private evaluateBaseCapabilityAvailability(options: {
    pkg: StarcoreDefinition;
    installed: boolean;
    enabled: boolean;
    runtime: RuntimeGeneration | undefined;
    capabilityId: string;
    trusted: boolean;
    capabilityEnabled: boolean;
  }): { available: boolean; unavailableReason?: string } {
    const { pkg, installed, enabled, runtime, capabilityId, trusted, capabilityEnabled } = options;
    if (this.isPendingMigration(pkg.manifest)) {
      return { available: false, unavailableReason: "pending_migration" };
    }
    if (!installed) {
      return { available: false, unavailableReason: "uninstalled" };
    }
    if (!trusted) {
      return { available: false, unavailableReason: "untrusted" };
    }
    if (!enabled) {
      return { available: false, unavailableReason: "extension_disabled" };
    }
    if (!capabilityEnabled) {
      return { available: false, unavailableReason: "disabled" };
    }
    if (this.closed || !runtime || !runtime.active || runtime.controller.signal.aborted) {
      return { available: false, unavailableReason: "starcore_stopped" };
    }
    if (runtime.state === "error") {
      return { available: false, unavailableReason: "starcore_error" };
    }
    if (runtime.state === "starting") {
      return { available: false, unavailableReason: "starcore_stopped" };
    }
    const override = runtime.capabilityOverrides.get(capabilityId);
    if (override && !override.available) {
      return {
        available: false,
        unavailableReason: override.reason ?? "dependency_unavailable",
      };
    }
    return { available: true };
  }

  private evaluateChannelView(
    pkg: StarcoreDefinition,
    installed: boolean,
    enabled: boolean,
    runtime: RuntimeGeneration | undefined,
  ): ChannelCapabilityView | undefined {
    const decl = pkg.manifest.capabilities?.channel;
    if (!decl) return undefined;
    const id = this.channelCapabilityId(pkg.manifest)!;
    const trusted =
      this.isBuiltin(pkg.manifest) || typeof pkg.bindings?.createInstance === "function";

    if (this.isPendingMigration(pkg.manifest)) {
      return {
        id,
        channelId: decl.channelId,
        name: decl.name,
        description: decl.description,
        trusted,
        enabled: false,
        available: false,
        state: "disabled",
        unavailableReason: "pending_migration",
      };
    }

    const base = this.evaluateBaseCapabilityAvailability({
      pkg,
      installed,
      enabled,
      runtime,
      capabilityId: id,
      trusted,
      capabilityEnabled: enabled,
    });

    let channelState: ChannelConnectionState = "disabled";
    if (installed && enabled) {
      const override = runtime?.capabilityOverrides.get(id);
      if (override?.channelState) {
        channelState = override.channelState;
      } else if (runtime?.state === "error") {
        channelState = "error";
      } else if (runtime?.state === "starting") {
        channelState = "connecting";
      } else if (base.available) {
        channelState = "connected";
      } else {
        channelState = "disconnected";
      }
    }

    return {
      id,
      channelId: decl.channelId,
      name: decl.name,
      description: decl.description,
      trusted,
      enabled: installed && enabled,
      available: base.available,
      state: channelState,
      ...(base.unavailableReason ? { unavailableReason: base.unavailableReason } : {}),
    };
  }

  private resolveNonSkillCapabilityAvailable(
    reqCap: string,
    stateMap: Record<string, PersistedStarcoreRecord>,
  ): boolean {
    if (reqCap.startsWith("tool:")) {
      const rest = reqCap.slice(5);
      const reg = rest.includes(":")
        ? this.toolsByCapabilityId.get(reqCap)
        : this.toolsByName.get(rest);
      if (!reg) return false;
      const pkg = this.packages.get(reg.starcoreId);
      if (!pkg) return false;
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const rt = this.activeRuntimeFor(pkg, installed, enabled);
      return this.evaluateBaseCapabilityAvailability({
        pkg,
        installed,
        enabled,
        runtime: rt,
        capabilityId: reg.capabilityId,
        trusted: reg.trusted,
        capabilityEnabled: this.isToolEnabled(reg, entry),
      }).available;
    }
    if (reqCap.startsWith("channel:")) {
      for (const pkg of this.packages.values()) {
        const chanId = this.channelCapabilityId(pkg.manifest);
        if (chanId === reqCap || `channel:${pkg.manifest.id}` === reqCap) {
          const entry = stateMap[pkg.manifest.id];
          const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
          const enabled = installed && Boolean(entry?.enabled);
          const rt = this.activeRuntimeFor(pkg, installed, enabled);
          return Boolean(this.evaluateChannelView(pkg, installed, enabled, rt)?.available);
        }
      }
      return false;
    }
    if (reqCap.startsWith("prompt:")) {
      const promptId = reqCap.slice(7);
      const ownerId = promptId.split(":")[0] ?? "";
      const pkg = this.packages.get(ownerId);
      if (!pkg) return false;
      const entry = stateMap[ownerId];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const rt = this.activeRuntimeFor(pkg, installed, enabled);
      const prompts = this.inspectRawPrompts(pkg, entry, installed, enabled, rt);
      return Boolean(prompts.entries.find(p => p.declaration.id === promptId)?.available);
    }
    return false;
  }

  private inspectRawSkills(
    pkg: StarcoreDefinition,
    entry: PersistedStarcoreRecord | undefined,
    installed: boolean,
    enabled: boolean,
    runtime: RuntimeGeneration | undefined,
    isDependencyAvailable?: (reqCap: string) => boolean,
  ): { entries: SkillSnapshot[]; views: SkillCapabilityView[]; warnings: string[] } {
    const rawList = pkg.manifest.capabilities?.skills ?? [];
    if (!rawList.length) return { entries: [], views: [], warnings: [] };
    const seen = new Set<string>();
    for (const raw of rawList) {
      if (!validSkill(pkg.manifest.id, raw) || seen.has(raw.id)) {
        if (runtime) {
          for (const [key, ctrl] of [...runtime.leases.entries()]) {
            if (key.startsWith("skill:")) {
              this.abortControllerAndLatch(ctrl);
              runtime.leases.delete(key);
            }
          }
        }
        return {
          entries: [],
          views: [],
          warnings: [`${pkg.manifest.id}:SKILL_CONTRACT_INVALID`],
        };
      }
      seen.add(raw.id);
    }

    const entries: SkillSnapshot[] = [];
    const views: SkillCapabilityView[] = [];

    for (const raw of rawList) {
      const declaration = structuredClone(raw);
      const capId = `skill:${declaration.id}`;
      const binding = this.skillBindings.get(declaration.id);
      const incompatible = Boolean(
        binding &&
          (binding.owner !== pkg.manifest.id ||
            binding.contentHash !== declaration.contentHash ||
            binding.contractHash !== skillContractHash(declaration)),
      );
      if (incompatible && runtime) {
        const ctrl = runtime.leases.get(capId);
        if (ctrl) {
          this.abortControllerAndLatch(ctrl);
          runtime.leases.delete(capId);
        }
      }
      const trusted = Boolean(binding && !incompatible);
      const skillEnabled = this.isSkillEnabled(declaration, entry);

      let available = false;
      let unavailableReason: string | undefined;
      if (incompatible) {
        unavailableReason = "incompatible";
      } else {
        const base = this.evaluateBaseCapabilityAvailability({
          pkg,
          installed,
          enabled,
          runtime,
          capabilityId: capId,
          trusted,
          capabilityEnabled: skillEnabled,
        });
        available = base.available;
        unavailableReason = base.unavailableReason;
        if (available && declaration.requiredCapabilities.length > 0) {
          const depsOk = isDependencyAvailable
            ? declaration.requiredCapabilities.every(dep => isDependencyAvailable(dep))
            : false;
          if (!depsOk) {
            available = false;
            unavailableReason = "dependency_unavailable";
          }
        }
        if (available && declaration.requiredAnyCapabilities?.length) {
          const anyDepOk = isDependencyAvailable
            ? declaration.requiredAnyCapabilities.some(dep => isDependencyAvailable(dep))
            : false;
          if (!anyDepOk) {
            available = false;
            unavailableReason = "dependency_unavailable";
          }
        }
      }

      const signal =
        available && runtime ? this.ensureLease(runtime, capId) : AbortSignal.abort();
      const status: SkillSnapshot["status"] = incompatible
        ? "incompatible"
        : !trusted
          ? "untrusted"
          : available
            ? "available"
            : !skillEnabled
              ? "disabled"
              : "unavailable";

      const isAvailable = (): boolean => {
        if (this.closed || !available || signal.aborted) return false;
        const latestState = this.readInstalled();
        const latestEntry = latestState[pkg.manifest.id];
        const latestInstalled =
          this.isBuiltin(pkg.manifest) || isInstalledRecord(latestEntry);
        const latestEnabled = latestInstalled && Boolean(latestEntry?.enabled);
        const currentRt = this.activeRuntimeFor(pkg, latestInstalled, latestEnabled);
        if (!currentRt || currentRt !== runtime || !this.isRuntimeLoaded(currentRt)) {
          return false;
        }
        const latestList = pkg.manifest.capabilities?.skills ?? [];
        const latest = latestList.find(item => item?.id === declaration.id);
        if (
          !latest ||
          latestList.filter(item => item?.id === declaration.id).length !== 1 ||
          !validSkill(pkg.manifest.id, latest) ||
          skillContractHash(latest) !== binding?.contractHash
        ) {
          return false;
        }
        if (
          !latestInstalled ||
          !latestEnabled ||
          !this.isSkillEnabled(latest, latestEntry)
        ) {
          return false;
        }
        if (latest.requiredCapabilities.length > 0) {
          const check =
            isDependencyAvailable ??
            ((dep: string) => this.resolveNonSkillCapabilityAvailable(dep, latestState));
          if (!latest.requiredCapabilities.every(dep => check(dep))) return false;
        }
        if (latest.requiredAnyCapabilities?.length) {
          const check =
            isDependencyAvailable ??
            ((dep: string) => this.resolveNonSkillCapabilityAvailable(dep, latestState));
          if (!latest.requiredAnyCapabilities.some(dep => check(dep))) return false;
        }
        return true;
      };

      entries.push({
        declaration,
        enabled: skillEnabled,
        available,
        status,
        signal,
        isAvailable,
        ...(available && binding ? { load: binding.load } : {}),
      });

      views.push({
        id: declaration.id,
        owner: declaration.owner,
        name: declaration.name,
        description: declaration.description,
        version: declaration.version,
        channels: [...declaration.channels],
        keywords: [...declaration.keywords],
        defaultEnabled: declaration.defaultEnabled,
        requiredCapabilities: [...declaration.requiredCapabilities],
        ...(declaration.requiredAnyCapabilities?.length
          ? { requiredAnyCapabilities: [...declaration.requiredAnyCapabilities] }
          : {}),
        trusted,
        enabled: skillEnabled,
        available,
        status,
        ...(unavailableReason ? { unavailableReason } : {}),
      });
    }

    return { entries, views, warnings: [] };
  }

  private inspectRawPrompts(
    pkg: StarcoreDefinition,
    entry: PersistedStarcoreRecord | undefined,
    installed: boolean,
    enabled: boolean,
    runtime: RuntimeGeneration | undefined,
  ): { entries: PromptSnapshot[]; views: PromptCapabilityView[]; warnings: string[] } {
    const rawList = pkg.manifest.capabilities?.prompts ?? [];
    if (!rawList.length) return { entries: [], views: [], warnings: [] };
    const seen = new Set<string>();
    for (const raw of rawList) {
      if (!isValidPromptDeclaration(pkg.manifest.id, raw) || seen.has(raw.id)) {
        if (runtime) {
          for (const [key, ctrl] of [...runtime.leases.entries()]) {
            if (key.startsWith("prompt:")) {
              this.abortControllerAndLatch(ctrl);
              runtime.leases.delete(key);
            }
          }
        }
        return {
          entries: [],
          views: [],
          warnings: [`${pkg.manifest.id}:PROMPT_CONTRACT_INVALID`],
        };
      }
      seen.add(raw.id);
    }

    const entries: PromptSnapshot[] = [];
    const views: PromptCapabilityView[] = [];

    for (const raw of rawList) {
      const declaration: PromptDeclaration = {
        ...raw,
        scopes: [...raw.scopes],
      };
      const capId = `prompt:${declaration.id}`;
      const binding = this.promptBindings.get(declaration.id);
      const incompatible = Boolean(
        binding &&
          (binding.owner !== pkg.manifest.id ||
            binding.contentHash !== declaration.contentHash ||
            binding.contractHash !== promptContractHash(declaration)),
      );
      if (incompatible && runtime) {
        const ctrl = runtime.leases.get(capId);
        if (ctrl) {
          this.abortControllerAndLatch(ctrl);
          runtime.leases.delete(capId);
        }
      }
      const trusted = Boolean(binding && !incompatible);
      const promptEnabled = this.isPromptEnabled(declaration, entry);

      let available = false;
      let unavailableReason: string | undefined;
      if (incompatible) {
        unavailableReason = "incompatible";
      } else {
        const base = this.evaluateBaseCapabilityAvailability({
          pkg,
          installed,
          enabled,
          runtime,
          capabilityId: capId,
          trusted,
          capabilityEnabled: promptEnabled,
        });
        available = base.available;
        unavailableReason = base.unavailableReason;
      }

      const signal =
        available && runtime ? this.ensureLease(runtime, capId) : AbortSignal.abort();

      const isAvailable = (): boolean => {
        if (this.closed || !available || signal.aborted) return false;
        const latestState = this.readInstalled();
        const latestEntry = latestState[pkg.manifest.id];
        const latestInstalled =
          this.isBuiltin(pkg.manifest) || isInstalledRecord(latestEntry);
        const latestEnabled = latestInstalled && Boolean(latestEntry?.enabled);
        const currentRt = this.activeRuntimeFor(pkg, latestInstalled, latestEnabled);
        if (!currentRt || currentRt !== runtime || !this.isRuntimeLoaded(currentRt)) {
          return false;
        }
        const latestList = pkg.manifest.capabilities?.prompts ?? [];
        const latest = latestList.find(item => item?.id === declaration.id);
        if (
          !latest ||
          latestList.filter(item => item?.id === declaration.id).length !== 1 ||
          !isValidPromptDeclaration(pkg.manifest.id, latest) ||
          promptContractHash(latest) !== binding?.contractHash
        ) {
          return false;
        }
        return (
          latestInstalled &&
          latestEnabled &&
          this.isPromptEnabled(latest, latestEntry)
        );
      };

      entries.push({
        declaration,
        enabled: promptEnabled,
        available,
        trusted,
        ...(incompatible ? { status: "incompatible" as const } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        ...(available && binding ? { load: binding.load } : {}),
        signal,
        isAvailable,
      });

      views.push({
        id: declaration.id,
        owner: declaration.owner,
        name: declaration.name,
        description: declaration.description,
        version: declaration.version,
        scopes: [...declaration.scopes],
        order: declaration.order ?? 100,
        maxBytes: declaration.maxBytes ?? MAX_SINGLE_PROMPT_BYTES,
        defaultEnabled: declaration.defaultEnabled,
        trusted,
        enabled: promptEnabled,
        available,
        ...(incompatible ? { status: "incompatible" as const } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
      });
    }

    return { entries, views, warnings: [] };
  }

  // ===================== Public Views & Unified Capability Catalog =====================

  private declaredCapabilityKinds(manifest: StarcoreManifest): CapabilityKind[] {
    const kinds: CapabilityKind[] = [];
    if (manifest.capabilities?.channel) kinds.push("channel");
    if ((manifest.capabilities?.tools ?? []).length > 0) kinds.push("tool");
    if ((manifest.capabilities?.skills ?? []).length > 0) kinds.push("skill");
    if ((manifest.capabilities?.prompts ?? []).length > 0) kinds.push("prompt");
    if ((manifest.capabilities?.lifecycles ?? []).length > 0) kinds.push("lifecycle");
    return kinds;
  }

  private resolveManagementPages(pkg: StarcoreDefinition): ManagementPage[] {
    if (pkg.manifest.managementPages) {
      return [...pkg.manifest.managementPages];
    }
    const pages: ManagementPage[] = [
      {
        pageId: "config",
        title: "运行与配置",
        description: "管理此星核的运行状态、配置参数与安装生命周期。",
        pageKind: "config",
      },
    ];
    if (pkg.manifest.context || pkg.manifest.capabilities?.channel) {
      pages.push({
        pageId: "context",
        title: "上下文管理",
        description: "管理此星核的上下文容量策略与作用域。",
        pageKind: "context-scopes",
      });
    }
    if ((pkg.manifest.capabilities?.tools ?? []).length > 0) {
      pages.push({
        pageId: "tools",
        title: "Tool",
        description: "独立启停此星核提供的 Tool 能力并查看参数 Schema。",
        pageKind: "tools",
      });
    }
    if ((pkg.manifest.capabilities?.skills ?? []).length > 0) {
      pages.push({
        pageId: "skills",
        title: "Skill",
        description: "独立启停此星核声明的可信任务知识与操作指南。",
        pageKind: "skills",
      });
    }
    if ((pkg.manifest.capabilities?.prompts ?? []).length > 0) {
      pages.push({
        pageId: "prompts",
        title: "Prompt",
        description: "独立启停此星核提供的补充行为指导。",
        pageKind: "prompts",
      });
    }
    return pages;
  }

  list(): StarcoreView[] {
    const stateMap = this.readInstalled();
    const isDepAvailable = (reqCap: string) =>
      this.resolveNonSkillCapabilityAvailable(reqCap, stateMap);

    return [...this.packages.values()].map(pkg => {
      const { manifest } = pkg;
      const builtin = this.isBuiltin(manifest);
      const entry = stateMap[manifest.id];
      const installed = builtin || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const envValues = installed ? this.values(manifest.id) : {};
      const secrets = manifest.fields
        .filter(field => field.sensitive)
        .map(field => envValues[field.env])
        .filter((v): v is string => Boolean(v));
      const configured = manifest.fields.every(
        field => !field.required || Boolean(envValues[field.env]),
      );

      const fields = manifest.fields.map(field => ({
        key: field.key,
        label: field.label,
        sensitive: field.sensitive,
        required: field.required,
        configured: Boolean(envValues[field.env]),
        ...(!field.sensitive
          ? {
              value: secrets.some(secret => envValues[field.env]?.includes(secret))
                ? ""
                : (envValues[field.env] ?? ""),
            }
          : {}),
      }));

      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      let state: StarcoreRuntimeState;
      let error: string | undefined;

      if (this.isPendingMigration(manifest)) {
        state = "pending_migration";
        error = manifest.migration?.reason;
      } else if (runtime && runtime.state === "error") {
        state = "error";
        error = runtime.error;
      } else if (!installed || !enabled) {
        state = "stopped";
      } else if (runtime) {
        state = runtime.state;
        error = runtime.error;
      } else {
        state = "stopped";
      }

      const loaded =
        installed &&
        enabled &&
        !this.isPendingMigration(manifest) &&
        this.isRuntimeLoaded(runtime);

      const channelView = this.evaluateChannelView(pkg, installed, enabled, runtime);

      const registeredTools = this.toolsByStarcore.get(manifest.id) ?? [];
      const toolViews: ToolCapabilityView[] = registeredTools.map(reg => {
        const toolEnabled = Boolean(installed && this.isToolEnabled(reg, entry));
        const avail = this.evaluateBaseCapabilityAvailability({
          pkg,
          installed,
          enabled,
          runtime,
          capabilityId: reg.capabilityId,
          trusted: reg.trusted,
          capabilityEnabled: toolEnabled,
        });
        return {
          id: reg.capabilityId,
          name: reg.declaration.name,
          title: reg.declaration.title ?? reg.declaration.name,
          description: reg.declaration.description,
          version: reg.declaration.version ?? manifest.version,
          approvalPolicy: reg.approvalPolicy,
          parameters: structuredClone(reg.declaration.parameters),
          trusted: reg.trusted,
          enabled: toolEnabled,
          available: avail.available,
          ...(avail.unavailableReason ? { unavailableReason: avail.unavailableReason } : {}),
        };
      });

      const skillsInspected = this.inspectRawSkills(
        pkg,
        entry,
        installed,
        enabled,
        runtime,
        isDepAvailable,
      );
      const promptsInspected = this.inspectRawPrompts(
        pkg,
        entry,
        installed,
        enabled,
        runtime,
      );

      const lifecycleDefs = this.lifecycleDefinitions.get(manifest.id) ?? new Map();
      const lifecycleViews: LifecycleCapabilityView[] = [...lifecycleDefs.values()].map(def => {
        const capId = `lifecycle:${def.qualifiedId}`;
        const avail = this.evaluateBaseCapabilityAvailability({
          pkg,
          installed,
          enabled,
          runtime,
          capabilityId: capId,
          trusted: true,
          capabilityEnabled: enabled,
        });
        return {
          id: def.id,
          qualifiedId: def.qualifiedId,
          name: def.name,
          description: def.description,
          trusted: true,
          available: avail.available,
          ...(avail.unavailableReason ? { unavailableReason: avail.unavailableReason } : {}),
        };
      });

      const contractVersion = manifest.contractVersion ?? STARCORE_CONTRACT_VERSION;
      const capabilities: CapabilityDescriptor[] = [];

      if (channelView) {
        capabilities.push({
          id: channelView.id,
          starcoreId: manifest.id,
          providerId: manifest.id,
          kind: "channel",
          name: channelView.name,
          description: channelView.description,
          version: manifest.version,
          contractVersion,
          trusted: channelView.trusted,
          enabled: channelView.enabled,
          available: channelView.available,
          ...(channelView.unavailableReason
            ? { unavailableReason: channelView.unavailableReason }
            : {}),
          channels: [channelView.channelId],
          scopes: [channelView.channelId],
        });
      }

      for (const tool of toolViews) {
        const reg = this.toolsByCapabilityId.get(tool.id);
        const toolChannels = reg?.declaration.channels
          ? [...reg.declaration.channels]
          : ["web", "qq", "lifecycle"];
        const toolScopes = [...new Set(toolChannels.map(ch => (ch === "qq" ? "channel" : ch)))];
        capabilities.push({
          id: tool.id,
          starcoreId: manifest.id,
          providerId: manifest.id,
          kind: "tool",
          name: tool.name,
          toolName: tool.name,
          approvalPolicy: tool.approvalPolicy,
          description: tool.description,
          version: tool.version,
          contractVersion,
          trusted: tool.trusted,
          enabled: tool.enabled,
          available: tool.available,
          ...(tool.unavailableReason ? { unavailableReason: tool.unavailableReason } : {}),
          channels: toolChannels,
          scopes: toolScopes,
        });
      }

      for (const skill of skillsInspected.views) {
        if (skill.status === "incompatible") continue;
        capabilities.push({
          id: `skill:${skill.id}`,
          starcoreId: manifest.id,
          providerId: manifest.id,
          kind: "skill",
          name: skill.name,
          description: skill.description,
          version: skill.version,
          contractVersion,
          trusted: skill.trusted,
          enabled: skill.enabled,
          available: skill.available,
          ...(skill.unavailableReason ? { unavailableReason: skill.unavailableReason } : {}),
          channels: [...skill.channels],
          scopes: [...skill.channels],
        });
      }

      for (const prompt of promptsInspected.views) {
        if (prompt.status === "incompatible") continue;
        capabilities.push({
          id: `prompt:${prompt.id}`,
          starcoreId: manifest.id,
          providerId: manifest.id,
          kind: "prompt",
          name: prompt.name,
          description: prompt.description,
          version: prompt.version,
          contractVersion,
          trusted: prompt.trusted,
          enabled: prompt.enabled,
          available: prompt.available,
          ...(prompt.unavailableReason ? { unavailableReason: prompt.unavailableReason } : {}),
          channels: [...prompt.scopes],
          scopes: [...prompt.scopes],
        });
      }

      for (const lf of lifecycleViews) {
        capabilities.push({
          id: `lifecycle:${lf.qualifiedId}`,
          starcoreId: manifest.id,
          providerId: manifest.id,
          kind: "lifecycle",
          name: lf.name,
          description: lf.description,
          version: manifest.version,
          contractVersion,
          trusted: lf.trusted,
          enabled,
          available: lf.available,
          ...(lf.unavailableReason ? { unavailableReason: lf.unavailableReason } : {}),
          channels: ["lifecycle"],
          scopes: ["lifecycle"],
        });
      }

      return {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        contractVersion,
        description: manifest.description,
        bundled: this.isBundled(manifest.id),
        builtin,
        installed,
        enabled,
        loaded,
        configured,
        state,
        ...(runtime ? { generationId: runtime.generationId } : {}),
        ...(error ? { error } : {}),
        ...(manifest.migration ? { migration: structuredClone(manifest.migration) } : {}),
        capabilityKinds: this.declaredCapabilityKinds(manifest),
        capabilities,
        ...(channelView ? { channel: channelView } : {}),
        fields,
        managementPages: this.resolveManagementPages(pkg),
        tools: toolViews,
        skills: skillsInspected.views,
        prompts: promptsInspected.views,
        lifecycles: lifecycleViews,
        skillWarnings: skillsInspected.warnings,
        promptWarnings: promptsInspected.warnings,
        storageDeclared:
          (manifest.storage?.length ?? 0) > 0 ||
          (manifest.services ?? []).some(s => s.service === "storage"),
      };
    });
  }

  capabilityCatalog(): CapabilityCatalog {
    const views = this.list();
    return {
      providers: views.map(view => ({
        id: view.id,
        name: view.name,
        version: view.version,
        contractVersion: view.contractVersion,
        bundled: view.bundled,
        builtin: view.builtin,
        installed: view.installed,
        enabled: view.enabled,
        loaded: view.loaded,
        state: view.state,
        capabilityKinds: [...view.capabilityKinds],
      })),
      capabilities: views.flatMap(view =>
        view.capabilities.map(cap => {
          const publicCopy: CapabilityDescriptor = {
            id: cap.id,
            starcoreId: cap.starcoreId,
            providerId: cap.providerId,
            kind: cap.kind,
            name: cap.name,
            ...(cap.toolName ? { toolName: cap.toolName } : {}),
            ...(cap.approvalPolicy ? { approvalPolicy: cap.approvalPolicy } : {}),
            description: cap.description,
            version: cap.version,
            contractVersion: cap.contractVersion,
            trusted: cap.trusted,
            enabled: cap.enabled,
            available: cap.available,
            ...(cap.unavailableReason ? { unavailableReason: cap.unavailableReason } : {}),
            channels: [...cap.channels],
            scopes: [...cap.scopes],
          };
          return publicCopy;
        }),
      ),
    };
  }

  requestCapabilities(policy: CapabilityRequestPolicy): CapabilityRequestSnapshot {
    const channelMatches = (descriptor: CapabilityDescriptor): boolean => {
      if (descriptor.kind === "prompt") {
        return descriptor.scopes.some(
          s =>
            s === "all" ||
            s === policy.channel ||
            (policy.source?.channelId &&
              (s === policy.source.channelId || s === `channel:${policy.source.channelId}`)) ||
            (policy.channel !== "web" && policy.channel !== "lifecycle" && s === "channel"),
        );
      }
      return (
        descriptor.channels.includes(policy.channel) ||
        (policy.channel === "qq" && descriptor.channels.includes("qq-bot")) ||
        (policy.channel === "web" && descriptor.channels.includes("web-chat"))
      );
    };

    const allowedByPolicy = (descriptor: CapabilityDescriptor): boolean => {
      if (!channelMatches(descriptor)) return false;
      if (descriptor.kind === "tool") {
        return policy.allowTool
          ? policy.allowTool(descriptor.toolName ?? descriptor.name, descriptor)
          : true;
      }
      if (descriptor.kind === "skill") {
        return policy.allowSkill
          ? policy.allowSkill(descriptor.id.slice(6), descriptor)
          : true;
      }
      if (descriptor.kind === "prompt") {
        return policy.allowPrompt
          ? policy.allowPrompt(descriptor.id.slice(7), descriptor)
          : true;
      }
      return false;
    };

    const stateMap = this.readInstalled();
    const initialCatalog = this.capabilityCatalog();
    const candidateVisible = initialCatalog.capabilities.filter(
      item => item.available && allowedByPolicy(item),
    );

    const provisionalIds = new Set<string>();
    const provisionalShorthands = new Map<string, string>();
    for (const item of candidateVisible) {
      if (item.kind !== "skill") {
        provisionalIds.add(item.id);
        if (item.kind === "tool" && item.toolName) {
          provisionalShorthands.set(`tool:${item.toolName}`, item.id);
        }
      }
    }

    const resolveSkillDependenciesForPolicy = (
      skillCapId: string,
    ): { all: readonly string[]; any: readonly string[] } => {
      const skillId = skillCapId.startsWith("skill:") ? skillCapId.slice(6) : skillCapId;
      const ownerId = skillId.split(":")[0] ?? "";
      const pkg = this.packages.get(ownerId);
      const decl = pkg?.manifest.capabilities?.skills?.find(s => s.id === skillId);
      return {
        all: decl?.requiredCapabilities ?? [],
        any: decl?.requiredAnyCapabilities ?? [],
      };
    };

    const isRequiredDepSatisfied = (
      reqCap: string,
      checkAuthorized: (canonicalOrShort: string) => boolean,
    ): boolean => {
      if (reqCap.startsWith("channel:")) {
        return this.resolveNonSkillCapabilityAvailable(reqCap, stateMap);
      }
      return checkAuthorized(reqCap);
    };

    const areSkillDepsSatisfiedForPolicy = (
      skillCapId: string,
      checkAuthorized: (canonicalOrShort: string) => boolean,
    ): boolean => {
      const reqs = resolveSkillDependenciesForPolicy(skillCapId);
      if (!reqs.all.every(reqCap => isRequiredDepSatisfied(reqCap, checkAuthorized))) {
        return false;
      }
      if (
        reqs.any.length > 0 &&
        !reqs.any.some(reqCap => isRequiredDepSatisfied(reqCap, checkAuthorized))
      ) {
        return false;
      }
      return true;
    };

    const visible = candidateVisible.filter(item => {
      if (item.kind !== "skill") return true;
      return areSkillDepsSatisfiedForPolicy(
        item.id,
        id => provisionalIds.has(id) || provisionalShorthands.has(id),
      );
    });

    const grantLeases = new Map<string, AbortSignal>();
    const shorthandToCanonical = new Map<string, string>();
    for (const item of visible) {
      const pkg = this.packages.get(item.starcoreId);
      if (!pkg) continue;
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      if (!runtime) continue;
      grantLeases.set(item.id, this.ensureLease(runtime, item.id));
      if (item.kind === "tool" && item.toolName) {
        shorthandToCanonical.set(`tool:${item.toolName}`, item.id);
      }
    }

    const isEligible = (rawCapabilityId: string): boolean => {
      const canonicalId = grantLeases.has(rawCapabilityId)
        ? rawCapabilityId
        : shorthandToCanonical.get(rawCapabilityId);
      if (!canonicalId) return false;
      const lease = grantLeases.get(canonicalId);
      if (!lease || lease.aborted) return false;
      const current = this.capabilityCatalog().capabilities.find(c => c.id === canonicalId);
      if (!current || !current.available || !allowedByPolicy(current)) return false;
      if (current.kind === "skill") {
        if (
          !areSkillDepsSatisfiedForPolicy(
            canonicalId,
            depId => depId !== canonicalId && isEligible(depId),
          )
        ) {
          return false;
        }
      }
      return true;
    };

    return Object.freeze({
      visible,
      isEligible,
    });
  }

  skillSnapshot(
    channel?: string,
    isCapabilityAuthorized?: (capabilityId: string) => boolean,
  ): SkillSnapshot[] {
    const stateMap = this.readInstalled();
    const checkDep =
      isCapabilityAuthorized ??
      ((reqCap: string) => this.resolveNonSkillCapabilityAvailable(reqCap, stateMap));

    return [...this.packages.values()].flatMap(pkg => {
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      const entries = this.inspectRawSkills(
        pkg,
        entry,
        installed,
        enabled,
        runtime,
        checkDep,
      ).entries;
      return channel ? entries.filter(s => s.declaration.channels.includes(channel)) : entries;
    });
  }

  skillWarnings(): string[] {
    const stateMap = this.readInstalled();
    return [...this.packages.values()].flatMap(pkg => {
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      return this.inspectRawSkills(pkg, entry, installed, enabled, runtime).warnings;
    });
  }

  promptSnapshot(scope?: string, channelId?: string): PromptSnapshot[] {
    const stateMap = this.readInstalled();
    return [...this.packages.values()].flatMap(pkg => {
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      const entries = this.inspectRawPrompts(pkg, entry, installed, enabled, runtime).entries;
      return scope
        ? entries.filter(p => promptMatchesScope(p.declaration, scope, channelId))
        : entries;
    });
  }

  promptWarnings(): string[] {
    const stateMap = this.readInstalled();
    return [...this.packages.values()].flatMap(pkg => {
      const entry = stateMap[pkg.manifest.id];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const runtime = this.activeRuntimeFor(pkg, installed, enabled);
      return this.inspectRawPrompts(pkg, entry, installed, enabled, runtime).warnings;
    });
  }

  async composePrompts(options: {
    scope: string;
    channelId?: string;
    budgetBytes?: number;
    signal?: AbortSignal;
    isEligible?: (capabilityId: string) => boolean;
  }): Promise<PromptCompositionResult> {
    return composeAuthorizedPrompts({
      snapshots: this.promptSnapshot(options.scope, options.channelId),
      scope: options.scope,
      channelId: options.channelId,
      budgetBytes: options.budgetBytes,
      signal: options.signal,
      isEligible: options.isEligible,
    });
  }

  flowCatalog() {
    const stateMap = this.readInstalled();
    const registry = new StarcoreFlowRegistry();
    return [...this.packages.values()]
      .filter(pkg => Boolean(pkg.flow))
      .map(pkg => {
        const entry = stateMap[pkg.manifest.id];
        const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
        const enabled = installed && Boolean(entry?.enabled);
        const running = this.activeRuntimeFor(pkg, installed, enabled);
        const runtimeState = this.isPendingMigration(pkg.manifest)
          ? ("pending_migration" as const)
          : (running?.state ?? ("stopped" as const));

        if (this.isPendingMigration(pkg.manifest)) {
          return {
            owner: pkg.manifest.id,
            name: pkg.manifest.name,
            status: "pending_migration" as const,
            runtime: runtimeState,
            executable: false,
            requestChain: false,
            warnings: [] as string[],
            interfaces: resolveStarcoreInterfaces(pkg.flow!),
            contract: structuredClone(pkg.flow!),
          };
        }

        try {
          const toolNames = (pkg.manifest.capabilities?.tools ?? []).map(t => t.name);
          const checked = validateStarcoreFlow(pkg.manifest, pkg.flow!, toolNames);
          const compatible = this.compatibleFlow(pkg, entry?.flowFingerprint, checked.fingerprint);
          const status = !installed
            ? ("uninstalled" as const)
            : !enabled
              ? ("disabled" as const)
              : !compatible
                ? ("incompatible" as const)
                : ("enabled" as const);
          if (status === "enabled") {
            registry.register(pkg.manifest, pkg.flow!, toolNames);
          }
          const isLoaded = this.isRuntimeLoaded(running);
          const channelReady =
            !pkg.manifest.capabilities?.channel || this.channelAvailable(pkg.manifest.id);
          const executable =
            status === "enabled" &&
            isLoaded &&
            channelReady &&
            pkg.flow!.nodes.some(node => node.executable);
          const flowSwitch =
            pkg.manifest.id === "qq-bot" ? process.env.STARDUST_QQ_INPUT_FLOW === "1" : undefined;
          const requestChain = Boolean(
            pkg.manifest.id === "qq-bot" && flowSwitch && executable,
          );
          return {
            owner: pkg.manifest.id,
            name: pkg.manifest.name,
            status,
            runtime: runtimeState,
            executable,
            requestChain,
            flowSwitch,
            warnings: checked.warnings,
            interfaces: resolveStarcoreInterfaces(pkg.flow!),
            contract:
              status === "enabled" ? registry.get(pkg.manifest.id)! : structuredClone(pkg.flow!),
          };
        } catch {
          return {
            owner: pkg.manifest.id,
            name: pkg.manifest.name,
            status: "incompatible" as const,
            runtime: runtimeState,
            executable: false,
            requestChain: false,
            warnings: ["FLOW_CONTRACT_INVALID"],
            interfaces: [],
            contract: null,
          };
        }
      });
  }

  // ===================== Channel, Context, Storage & Lifecycle Queries =====================

  channelEnabled(id: string): boolean {
    const pkg = this.getPackage(id);
    if (!pkg.manifest.capabilities?.channel || this.isPendingMigration(pkg.manifest)) {
      return false;
    }
    const entry = this.readInstalled()[id];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    return installed && Boolean(entry?.enabled);
  }

  channelAvailable(id: string): boolean {
    const pkg = this.packages.get(id);
    if (!pkg || !pkg.manifest.capabilities?.channel) return false;
    const entry = this.readInstalled()[id];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const rt = this.activeRuntimeFor(pkg, installed, enabled);
    return Boolean(this.evaluateChannelView(pkg, installed, enabled, rt)?.available);
  }

  channelSignal(id: string): AbortSignal | undefined {
    const pkg = this.packages.get(id);
    if (!pkg || !pkg.manifest.capabilities?.channel) return undefined;
    const capId = this.channelCapabilityId(pkg.manifest)!;
    const entry = this.readInstalled()[id];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const rt = this.activeRuntimeFor(pkg, installed, enabled);
    const view = this.evaluateChannelView(pkg, installed, enabled, rt);
    if (!view?.available || !rt) return undefined;
    return this.ensureLease(rt, capId);
  }

  channelContextContracts() {
    const stateMap = this.readInstalled();
    return [...this.packages.values()]
      .filter(({ manifest }) => Boolean(manifest.capabilities?.channel || manifest.context))
      .map(({ manifest }) => {
        const entry = stateMap[manifest.id];
        const ctx = manifest.context;
        const channelId =
          ctx?.channelId ??
          manifest.capabilities?.channel?.channelId ??
          manifest.id;
        return {
          starcoreId: manifest.id,
          channelId,
          name: ctx?.displayName ?? manifest.name,
          scopeStrategy: ctx?.scopeStrategy ?? ("channel" as const),
          ...(typeof ctx?.shortTermCapacity === "number"
            ? { shortTermCapacity: ctx.shortTermCapacity }
            : {}),
          ...(ctx?.synthesisTrigger ? { synthesisTrigger: ctx.synthesisTrigger } : {}),
          ...(typeof ctx?.synthesisTriggerRatio === "number"
            ? { synthesisTriggerRatio: ctx.synthesisTriggerRatio }
            : {}),
          ...(typeof ctx?.longTermCapacity === "number"
            ? { longTermCapacity: ctx.longTermCapacity }
            : {}),
          installed: Boolean(this.isBuiltin(manifest) || isInstalledRecord(entry)),
        };
      });
  }

  isStarcoreStorageActive(starcoreId: string): boolean {
    if (this.closed) return false;
    const pkg = this.packages.get(starcoreId);
    if (!pkg || this.isPendingMigration(pkg.manifest)) return false;
    const state = this.readInstalled();
    const entry = state[starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    if (!installed || !entry?.enabled) return false;
    const runtime = this.activeRuntimeFor(pkg, installed, true);
    if (!runtime || runtime.controller.signal.aborted || runtime.state === "error") return false;
    return true;
  }

  starcoreStorageDescriptors(): StarcoreDescriptor[] {
    const state = this.readInstalled();
    return [...this.packages.values()].map(({ manifest }) => {
      const entry = state[manifest.id];
      const installed = this.isBuiltin(manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      return {
        id: manifest.id,
        name: manifest.name,
        installed,
        enabled,
        builtin: this.isBuiltin(manifest),
        declaredStorage: structuredClone(this.storageDeclarations.get(manifest.id) ?? []),
      };
    });
  }

  starcoreLifecycleState(starcoreId: string): {
    exists: boolean;
    name: string;
    installed: boolean;
    enabled: boolean;
    connected: boolean;
    pendingMigration: boolean;
    instanceFingerprint: string | null;
    definitions: ReadonlyMap<string, NormalizedLifecycleDefinition>;
    secrets: string[];
  } {
    const pkg = this.packages.get(starcoreId);
    if (!pkg) {
      return {
        exists: false,
        name: starcoreId,
        installed: false,
        enabled: false,
        connected: false,
        pendingMigration: false,
        instanceFingerprint: null,
        definitions: new Map(),
        secrets: [],
      };
    }
    const state = this.readInstalled();
    const entry = state[starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const runtime = this.activeRuntimeFor(pkg, installed, enabled);
    const pendingMigration = this.isPendingMigration(pkg.manifest);
    const channelOk = !pkg.manifest.capabilities?.channel || this.channelAvailable(starcoreId);
    const connected =
      !pendingMigration &&
      enabled &&
      this.isRuntimeLoaded(runtime) &&
      channelOk;

    let envValues: Record<string, string> = {};
    if (installed) {
      try {
        envValues = this.values(starcoreId);
      } catch {}
    }
    const nonSensitive = Object.fromEntries(
      pkg.manifest.fields
        .filter(f => !f.sensitive)
        .map(f => [f.key, envValues[f.env] ?? ""]),
    );
    const secrets = pkg.manifest.fields
      .filter(f => f.sensitive)
      .map(f => envValues[f.env])
      .filter((v): v is string => Boolean(v));
    const instanceFingerprint =
      runtime?.instanceFingerprint ??
      (installed ? computeStarcoreInstanceFingerprint(starcoreId, nonSensitive) : null);

    return {
      exists: true,
      name: pkg.manifest.name,
      installed,
      enabled,
      connected,
      pendingMigration,
      instanceFingerprint,
      definitions: this.lifecycleDefinitions.get(starcoreId) ?? new Map(),
      secrets,
    };
  }

  // ===================== Tool Discovery, Preparation & Execution =====================

  availableTools(options?: {
    isEligible?: (capabilityId: string) => boolean;
  }): {
    id: string;
    starcoreId: string;
    name: string;
    approvalPolicy: ToolApprovalPolicy;
    description: string;
    parameters: Record<string, unknown>;
  }[] {
    if (this.closed) return [];
    const stateMap = this.readInstalled();
    const out: {
      id: string;
      starcoreId: string;
      name: string;
      approvalPolicy: ToolApprovalPolicy;
      description: string;
      parameters: Record<string, unknown>;
    }[] = [];

    for (const reg of this.toolsByName.values()) {
      const pkg = this.packages.get(reg.starcoreId)!;
      const entry = stateMap[reg.starcoreId];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const rt = this.activeRuntimeFor(pkg, installed, enabled);
      const avail = this.evaluateBaseCapabilityAvailability({
        pkg,
        installed,
        enabled,
        runtime: rt,
        capabilityId: reg.capabilityId,
        trusted: reg.trusted,
        capabilityEnabled: this.isToolEnabled(reg, entry),
      });
      if (!avail.available) continue;
      if (options?.isEligible && !options.isEligible(reg.capabilityId)) continue;
      out.push({
        id: reg.capabilityId,
        starcoreId: reg.starcoreId,
        name: reg.declaration.name,
        approvalPolicy: reg.approvalPolicy,
        description: reg.declaration.description,
        parameters: structuredClone(reg.declaration.parameters),
      });
    }
    return out;
  }

  toolInvocationHints(
    source: AgentSource,
    isEligible?: (capabilityId: string) => boolean,
    targetRef?: string,
  ): string[] {
    if (this.closed) return [];
    const stateMap = this.readInstalled();
    const hints: string[] = [];
    for (const reg of this.toolsByName.values()) {
      if (!reg.trusted || !reg.binding?.buildInvocationHint) continue;
      if (isEligible && !isEligible(reg.capabilityId)) continue;
      const pkg = this.packages.get(reg.starcoreId)!;
      const entry = stateMap[reg.starcoreId];
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
      const enabled = installed && Boolean(entry?.enabled);
      const rt = this.activeRuntimeFor(pkg, installed, enabled);
      const avail = this.evaluateBaseCapabilityAvailability({
        pkg,
        installed,
        enabled,
        runtime: rt,
        capabilityId: reg.capabilityId,
        trusted: reg.trusted,
        capabilityEnabled: this.isToolEnabled(reg, entry),
      });
      if (!avail.available || !rt) continue;
      const hint = reg.binding.buildInvocationHint(
        Object.freeze({
          starcoreId: reg.starcoreId,
          capabilityId: reg.capabilityId,
          toolName: reg.declaration.name,
          generationId: rt.generationId,
          source: Object.freeze({ ...source }),
          ...(targetRef !== undefined ? { targetRef } : {}),
        }),
      );
      if (typeof hint === "string" && hint.trim()) {
        hints.push(hint.trim());
      }
    }
    return hints;
  }

  toolProviderId(name: string): string | undefined {
    return this.toolsByName.get(name)?.starcoreId;
  }

  toolCapabilityId(name: string): string | undefined {
    return this.toolsByName.get(name)?.capabilityId;
  }

  toolSignal(name: string): AbortSignal | undefined {
    if (this.closed) return undefined;
    const reg = this.toolsByName.get(name);
    if (!reg) return undefined;
    const pkg = this.packages.get(reg.starcoreId)!;
    const entry = this.readInstalled()[reg.starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const rt = this.activeRuntimeFor(pkg, installed, enabled);
    const avail = this.evaluateBaseCapabilityAvailability({
      pkg,
      installed,
      enabled,
      runtime: rt,
      capabilityId: reg.capabilityId,
      trusted: reg.trusted,
      capabilityEnabled: this.isToolEnabled(reg, entry),
    });
    if (!avail.available || !rt) return undefined;
    return this.ensureLease(rt, reg.capabilityId);
  }

  toolApprovalPolicy(name: string): ToolApprovalPolicy {
    const reg = this.toolsByName.get(name);
    if (!reg || !reg.trusted || reg.policyError) return "required";
    return reg.approvalPolicy;
  }

  private buildToolInvocationContext(
    reg: RegisteredTool,
    runtime: RuntimeGeneration,
    signal: AbortSignal,
    meta?: ToolExecutionMetadata,
  ): ToolInvocationContext {
    const pkg = this.packages.get(reg.starcoreId)!;
    const lease = this.ensureLease(runtime, reg.capabilityId);
    const combinedSignal = AbortSignal.any([signal, lease]);
    const resolvedAgentId = meta?.agentId ?? "stardust-main";
    const resolvedRequestId = meta?.requestId ?? randomUUID();
    const source = meta?.source
      ? Object.freeze({ ...meta.source })
      : defaultSourceFor(reg.starcoreId);
    const checkCap =
      meta?.isCapabilityAuthorized ??
      ((capId: string) =>
        !combinedSignal.aborted &&
        (capId === reg.capabilityId ||
          capId === `tool:${reg.declaration.name}` ||
          this.resolveNonSkillCapabilityAvailable(capId, this.readInstalled())));

    const caller = Object.freeze({
      agentId: resolvedAgentId,
      starcoreId: reg.starcoreId,
      capabilityId: reg.capabilityId,
      generationId: runtime.generationId,
      source,
      requestId: resolvedRequestId,
      isCapabilityAuthorized: (capabilityId = reg.capabilityId) => checkCap(capabilityId),
    });

    const services = createStarcoreServiceBroker(
      {
        starcoreId: reg.starcoreId,
        generationId: runtime.generationId,
        instanceFingerprint: runtime.instanceFingerprint,
        declarations: pkg.manifest.services ?? [],
        caller,
        isGenerationActive: () =>
          !this.closed &&
          this.runtimes.get(reg.starcoreId) === runtime &&
          this.isRuntimeLoaded(runtime),
        getSignal: () =>
          !this.closed && this.runtimes.get(reg.starcoreId) === runtime
            ? runtime.controller.signal
            : undefined,
      },
      this.brokerProviders(),
      combinedSignal,
    );

    return Object.freeze({
      agentId: resolvedAgentId,
      starcoreId: reg.starcoreId,
      capabilityId: reg.capabilityId,
      toolName: reg.declaration.name,
      generationId: runtime.generationId,
      instanceFingerprint: runtime.instanceFingerprint,
      source,
      requestId: resolvedRequestId,
      ...(meta?.runId ? { runId: meta.runId } : {}),
      ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}),
      ...(meta?.deadlineMs !== undefined ? { deadlineMs: meta.deadlineMs } : {}),
      signal: combinedSignal,
      services,
      isCapabilityAuthorized: (capabilityId = reg.capabilityId) => checkCap(capabilityId),
      ...(meta?.reportStage ? { reportStage: meta.reportStage } : {}),
    });
  }

  prepareTool(
    name: string,
    input: unknown,
    meta?: ToolExecutionMetadata,
    allowInput?: (name: string, input: Readonly<ToolInput>) => boolean,
  ):
    | { input: ToolInput; approval: ToolApproval }
    | { input: ToolInput; automatic: ToolAutomaticSummary }
    | { error: string } {
    const reg = this.toolsByName.get(name);
    if (!reg) return { error: "TOOL_DISABLED" };
    if (reg.policyError) return { error: reg.policyError };
    if (!reg.trusted || !reg.binding) return { error: "TOOL_DISABLED" };
    const pkg = this.packages.get(reg.starcoreId)!;
    const entry = this.readInstalled()[reg.starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const rt = this.activeRuntimeFor(pkg, installed, enabled);
    const avail = this.evaluateBaseCapabilityAvailability({
      pkg,
      installed,
      enabled,
      runtime: rt,
      capabilityId: reg.capabilityId,
      trusted: reg.trusted,
      capabilityEnabled: this.isToolEnabled(reg, entry),
    });
    if (!avail.available || !rt) {
      return {
        error:
          avail.unavailableReason === "channel_disconnected"
            ? "CHANNEL_UNAVAILABLE"
            : "TOOL_DISABLED",
      };
    }
    const valid = reg.binding.validate(input);
    if (!valid) return { error: "INVALID_ARGUMENTS" };
    if (allowInput && !allowInput(name, valid)) {
      return { error: "TOOL_UNAVAILABLE" };
    }
    if (reg.approvalPolicy === "automatic") {
      if (!this.isBundled(reg.starcoreId) || meta?.allowAutomatic === false) {
        return { error: "APPROVAL_POLICY_FORBIDDEN" };
      }
    }
    const ctx = this.buildToolInvocationContext(reg, rt, new AbortController().signal, meta);
    const prepared = reg.binding.prepare(valid, ctx);
    if ("error" in prepared) return prepared;
    if ("automatic" in prepared) {
      if (
        reg.approvalPolicy !== "automatic" ||
        !this.isBundled(reg.starcoreId) ||
        meta?.allowAutomatic === false ||
        !prepared.automatic ||
        typeof prepared.automatic.operation !== "string" ||
        !prepared.automatic.operation.trim()
      ) {
        return { error: "INVALID_APPROVAL_POLICY" };
      }
      return {
        input: structuredClone(valid),
        automatic: structuredClone(prepared.automatic),
      };
    }
    if ("approval" in prepared && prepared.approval) {
      return { input: structuredClone(valid), approval: structuredClone(prepared.approval) };
    }
    return { error: "INVALID_APPROVAL_POLICY" };
  }

  async executeTool(
    name: string,
    input: Readonly<ToolInput>,
    signal: AbortSignal,
    meta?: ToolExecutionMetadata,
  ): Promise<ToolResult> {
    const reg = this.toolsByName.get(name);
    if (!reg) {
      return { status: "unavailable", code: "TOOL_DISABLED" };
    }
    if (reg.policyError) {
      return { status: "unavailable", code: reg.policyError };
    }
    if (!reg.trusted || !reg.binding) {
      return { status: "unavailable", code: "TOOL_DISABLED" };
    }
    const lease = this.toolSignal(name);
    if (!lease || lease.aborted) {
      const pkg = this.packages.get(reg.starcoreId);
      const entry = this.readInstalled()[reg.starcoreId];
      const installed = Boolean(pkg && (this.isBuiltin(pkg.manifest) || isInstalledRecord(entry)));
      const enabled = installed && Boolean(entry?.enabled);
      const toolEnabled = installed && this.isToolEnabled(reg, entry);
      const chanUnavailable = Boolean(
        pkg?.manifest.capabilities?.channel &&
          installed &&
          enabled &&
          toolEnabled &&
          !this.channelAvailable(reg.starcoreId),
      );
      return {
        status: "unavailable",
        code: chanUnavailable ? "CHANNEL_UNAVAILABLE" : "TOOL_DISABLED",
      };
    }
    if (meta?.isCapabilityAuthorized && !meta.isCapabilityAuthorized(reg.capabilityId)) {
      return { status: "unavailable", code: "TOOL_DISABLED" };
    }
    const rt = this.runtimes.get(reg.starcoreId);
    if (!rt || !this.isRuntimeLoaded(rt)) {
      return { status: "unavailable", code: "TOOL_DISABLED" };
    }
    const validated = reg.binding.validate(input);
    if (!validated) return { status: "unavailable", code: "INVALID_ARGUMENTS" };

    const ctx = this.buildToolInvocationContext(reg, rt, signal, meta);
    const pending = reg.binding.execute(structuredClone(validated), ctx);
    rt.pendingWork.add(pending);
    try {
      return await pending;
    } finally {
      rt.pendingWork.delete(pending);
    }
  }

  inspectLifecycleTool(
    starcoreId: string,
    toolName: string,
  ): {
    definition?: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
    available: boolean;
    reason?: string;
  } {
    const reg = this.toolsByName.get(toolName);
    if (!reg || !reg.trusted || !reg.binding) {
      return { available: false, reason: "TOOL_NOT_INSTALLED" };
    }
    if (reg.starcoreId !== starcoreId && !reg.declaration.allowCrossStarcoreLifecycle) {
      return { available: false, reason: "STARCORE_TOOL_FORBIDDEN" };
    }
    const pkg = this.packages.get(reg.starcoreId)!;
    const state = this.readInstalled();
    const entry = state[reg.starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    if (!installed) return { available: false, reason: "TOOL_UNINSTALLED" };
    const enabled = Boolean(entry?.enabled);
    if (!enabled || !this.isToolEnabled(reg, entry)) {
      return { available: false, reason: "TOOL_DISABLED" };
    }
    const runtime = this.activeRuntimeFor(pkg, installed, enabled);
    const avail = this.evaluateBaseCapabilityAvailability({
      pkg,
      installed,
      enabled,
      runtime,
      capabilityId: reg.capabilityId,
      trusted: reg.trusted,
      capabilityEnabled: true,
    });
    if (!avail.available || !runtime) {
      return { available: false, reason: "TOOL_DISCONNECTED" };
    }
    const definition = {
      name: reg.declaration.name,
      description: reg.declaration.description,
      parameters: structuredClone(reg.declaration.parameters),
    };
    if (typeof reg.binding.prepareLifecycle !== "function") {
      return { definition, available: false, reason: "APPROVAL_REQUIRED_UNSUPPORTED" };
    }
    return { definition, available: true };
  }

  async executeLifecycleTool(
    starcoreId: string,
    toolName: string,
    input: Readonly<ToolInput>,
    signal: AbortSignal,
    onBeforeSideEffect?: () => void,
  ): Promise<ToolResult> {
    const check = this.inspectLifecycleTool(starcoreId, toolName);
    if (!check.available || !check.definition) {
      return { status: "unavailable", code: check.reason ?? "TOOL_UNAVAILABLE" };
    }
    const reg = this.toolsByName.get(toolName)!;
    const lease = this.toolSignal(toolName);
    if (!lease || lease.aborted) return { status: "unavailable", code: "TOOL_DISABLED" };
    const rt = this.runtimes.get(reg.starcoreId);
    if (!rt || !reg.binding?.prepareLifecycle) {
      return { status: "unavailable", code: "TOOL_DISCONNECTED" };
    }
    const validated = reg.binding.validate(input);
    if (!validated) return { status: "unavailable", code: "INVALID_ARGUMENTS" };
    const ctx = this.buildToolInvocationContext(reg, rt, signal, {
      agentId: "stardust-lifecycle",
      source: {
        starcoreId,
        channelId: "lifecycle",
        conversationId: `lifecycle:${starcoreId}`,
      },
    });
    const prepared = reg.binding.prepareLifecycle(validated, ctx);
    if ("error" in prepared) return { status: "unavailable", code: prepared.error };
    if (prepared.externalSideEffect) onBeforeSideEffect?.();
    const pending = reg.binding.execute(structuredClone(validated), ctx);
    rt.pendingWork.add(pending);
    try {
      return await pending;
    } finally {
      rt.pendingWork.delete(pending);
    }
  }

  async deliverLifecycleResult(
    starcoreId: string,
    expectedFingerprint: string,
    result: LifecycleExecutionResult,
    signal: AbortSignal,
  ): Promise<"acknowledged" | "no_handler" | "unavailable" | { failed: string }> {
    const pkg = this.packages.get(starcoreId);
    if (this.closed || !pkg || this.isPendingMigration(pkg.manifest)) return "unavailable";
    const entry = this.readInstalled()[starcoreId];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    const enabled = installed && Boolean(entry?.enabled);
    const runtime = this.activeRuntimeFor(pkg, installed, enabled);
    if (
      !enabled ||
      !this.isRuntimeLoaded(runtime) ||
      runtime.instanceFingerprint !== expectedFingerprint ||
      (pkg.manifest.capabilities?.channel && !this.channelAvailable(starcoreId))
    ) {
      return "unavailable";
    }
    const onResult = pkg.bindings?.lifecycle?.onResult;
    if (typeof onResult !== "function") {
      return "no_handler";
    }
    const combined = AbortSignal.any([runtime.controller.signal, signal]);
    const services = createStarcoreServiceBroker(
      {
        starcoreId,
        generationId: runtime.generationId,
        instanceFingerprint: runtime.instanceFingerprint,
        declarations: pkg.manifest.services ?? [],
        isGenerationActive: () =>
          !this.closed &&
          this.runtimes.get(starcoreId) === runtime &&
          this.isRuntimeLoaded(runtime),
        getSignal: () =>
          !this.closed && this.runtimes.get(starcoreId) === runtime
            ? runtime.controller.signal
            : undefined,
      },
      this.brokerProviders(),
      combined,
    );
    const secrets = this.starcoreLifecycleState(starcoreId).secrets;
    const pending = Promise.resolve().then(() =>
      onResult(structuredClone(result), {
        starcoreId,
        generationId: runtime.generationId,
        instanceFingerprint: runtime.instanceFingerprint,
        signal: combined,
        services,
      }),
    );
    runtime.pendingWork.add(pending);
    try {
      await pending;
      return "acknowledged";
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "RESULT_HANDLER_FAILED";
      return { failed: scrubSecrets(rawMessage.slice(0, 500), secrets) };
    } finally {
      runtime.pendingWork.delete(pending);
    }
  }

  // ===================== Scoped Management Actions =====================

  invokeManagementAction(id: string, action: string, input?: unknown): unknown {
    const pkg = this.getPackage(id);
    if (this.isPendingMigration(pkg.manifest)) {
      throw new ExtensionError(
        "STARCORE_PENDING_MIGRATION",
        409,
        pkg.manifest.migration?.reason ?? "此星核当前处于待迁移状态。",
      );
    }
    const entry = this.readInstalled()[id];
    const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
    if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
    const handler = pkg.bindings?.managementActions?.[action];
    if (!handler) {
      throw new ExtensionError("CAPABILITY_UNAVAILABLE", 404);
    }
    const enabled = Boolean(entry?.enabled);
    const runtime = this.activeRuntimeFor(pkg, installed, enabled);
    if (!runtime || !this.isRuntimeLoaded(runtime)) {
      if (!handler.mutating) {
        return action === "capability-targets" ? [] : undefined;
      }
      throw new ExtensionError("EXTENSION_NOT_CONNECTED", 409);
    }
    if (handler.mutating && pkg.manifest.capabilities?.channel && !this.channelAvailable(id)) {
      throw new ExtensionError("EXTENSION_NOT_CONNECTED", 409);
    }
    const outcome = handler.invoke(
      input,
      Object.freeze({
        starcoreId: id,
        generationId: runtime.generationId,
        instanceFingerprint: runtime.instanceFingerprint,
        signal: runtime.controller.signal,
      }),
    );
    if (outcome instanceof Promise) {
      runtime.pendingWork.add(outcome);
      return outcome.finally(() => {
        runtime.pendingWork.delete(outcome);
      });
    }
    return outcome;
  }

  capabilityTargets(id: string): unknown[] {
    return (this.invokeManagementAction(id, "capability-targets") as unknown[]) ?? [];
  }

  runCapabilityTest(id: string, input: unknown): Promise<unknown> {
    return this.invokeManagementAction(id, "capability-test", input) as Promise<unknown>;
  }

  // ===================== Starcore Lifecycle Operations =====================

  private operation<T>(id: string, label: string, fn: () => T | Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      try {
        const result = await fn();
        this.logs.write("INFO", "extensions", `星核${label}成功。`, { code: id });
        return result;
      } catch (error) {
        this.logs.write("WARN", "extensions", `星核${label}未完成。`, {
          code: error instanceof ExtensionError ? error.code : "OPERATION_FAILED",
        });
        throw error;
      }
    });
  }

  install(id: string): Promise<void> {
    return this.operation(id, "安装", () => {
      const pkg = this.getPackage(id);
      const state = this.readInstalled();
      let flowFingerprint = state[id]?.flowFingerprint;
      if (pkg.flow && flowFingerprint === undefined) {
        try {
          flowFingerprint = validateStarcoreFlow(
            pkg.manifest,
            pkg.flow,
            (pkg.manifest.capabilities?.tools ?? []).map(t => t.name),
          ).fingerprint;
        } catch {}
      }
      if (!isInstalledRecord(state[id])) {
        state[id] = {
          ...state[id],
          installed: true,
          enabled: false,
          ...(flowFingerprint ? { flowFingerprint } : {}),
        };
      }
      this.writeInstalled(state);
    });
  }

  saveConfig(id: string, input: unknown): Promise<void> {
    return this.operation(id, "配置保存", async () => {
      const pkg = this.getPackage(id);
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ExtensionError("INVALID_INPUT", 400);
      }
      const allowed = new Map(pkg.manifest.fields.map(field => [field.key, field]));
      const payload = input as Record<string, unknown>;
      for (const key of Object.keys(payload)) {
        if (!allowed.has(key)) throw new ExtensionError("INVALID_FIELD", 400);
      }

      const current = this.values(id);
      const previousNonSensitive = Object.fromEntries(
        pkg.manifest.fields.filter(f => !f.sensitive).map(f => [f.key, current[f.env] ?? ""]),
      );
      const previousFingerprint = computeStarcoreInstanceFingerprint(id, previousNonSensitive);

      for (const [key, value] of Object.entries(payload)) {
        const field = allowed.get(key)!;
        if (value === null) {
          delete current[field.env];
        } else if (typeof value === "string") {
          const trimmed = value.trim();
          if (trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
            throw new ExtensionError("INVALID_FIELD", 400);
          }
          if (!trimmed) {
            if (!field.sensitive) delete current[field.env];
          } else {
            current[field.env] = trimmed;
          }
        } else if (value !== undefined) {
          throw new ExtensionError("INVALID_FIELD", 400);
        }
      }

      try {
        const envRoot = this.directory(this.root, "env", true)!;
        const dir = this.directory(envRoot, id, true)!;
        this.writeAtomic(dir, ".env", this.serializeEnv(current));
      } catch (error) {
        if (error instanceof ExtensionError) throw error;
        throw new ExtensionError("SAVE_FAILED", 500);
      }

      const nextNonSensitive = Object.fromEntries(
        pkg.manifest.fields.filter(f => !f.sensitive).map(f => [f.key, current[f.env] ?? ""]),
      );
      const nextFingerprint = computeStarcoreInstanceFingerprint(id, nextNonSensitive);
      if (previousFingerprint !== nextFingerprint) {
        this.lifecycleStateListener?.(id, "reconfigured");
      }

      if (state[id]?.enabled && !this.isPendingMigration(pkg.manifest)) {
        await this.stop(id);
        if (pkg.manifest.fields.every(field => !field.required || Boolean(current[field.env]))) {
          await this.launch(pkg);
        } else {
          state[id] = { ...state[id]!, installed: true, enabled: false };
          this.writeInstalled(state);
          this.lifecycleStateListener?.(id, "disabled");
        }
      }
    });
  }

  setCapabilityEnabled(
    id: string,
    kind: "tool" | "skill" | "prompt",
    key: string,
    enabled: boolean,
  ): Promise<void> {
    if (kind === "tool") return this.setToolEnabled(id, key, enabled);
    if (kind === "skill") return this.setSkillEnabled(id, key, enabled);
    return this.setPromptEnabled(id, key, enabled);
  }

  setToolEnabled(id: string, name: string, enabled: boolean): Promise<void> {
    return this.operation(id, "Tool 设置", () => {
      const pkg = this.getPackage(id);
      if (typeof name !== "string" || typeof enabled !== "boolean") {
        throw new ExtensionError("INVALID_INPUT", 400);
      }
      const list = this.toolsByStarcore.get(id) ?? [];
      const target = list.find(
        reg =>
          reg.declaration.name === name ||
          reg.capabilityId === name ||
          (reg.declaration.id ?? reg.declaration.name) === name,
      );
      if (!target) throw new ExtensionError("TOOL_NOT_FOUND", 404);
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
      if (!enabled) {
        this.revokeLease(this.runtimes.get(id), target.capabilityId);
      }
      const prev = state[id] ?? { installed: true, enabled: this.isBuiltin(pkg.manifest) };
      state[id] = {
        ...prev,
        tools: { ...prev.tools, [target.declaration.name]: enabled },
      };
      this.writeInstalled(state);
      if (!enabled) {
        for (const candidatePkg of this.packages.values()) {
          const candidateRt = this.runtimes.get(candidatePkg.manifest.id);
          if (!candidateRt) continue;
          for (const skillDecl of candidatePkg.manifest.capabilities?.skills ?? []) {
            const allOk = skillDecl.requiredCapabilities.every(dep =>
              this.resolveNonSkillCapabilityAvailable(dep, state),
            );
            const anyOk =
              !skillDecl.requiredAnyCapabilities?.length ||
              skillDecl.requiredAnyCapabilities.some(dep =>
                this.resolveNonSkillCapabilityAvailable(dep, state),
              );
            if (!allOk || !anyOk) {
              this.revokeLease(candidateRt, `skill:${skillDecl.id}`);
            }
          }
        }
      }
    });
  }

  setSkillEnabled(id: string, skillId: string, enabled: boolean): Promise<void> {
    return this.operation(id, "Skill 设置", () => {
      const pkg = this.getPackage(id);
      if (typeof skillId !== "string" || typeof enabled !== "boolean") {
        throw new ExtensionError("INVALID_INPUT", 400);
      }
      const normalizedId = skillId.startsWith("skill:") ? skillId.slice(6) : skillId;
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
      const rawSkills = pkg.manifest.capabilities?.skills ?? [];
      if (
        !rawSkills.some(s => validSkill(id, s) && s.id === normalizedId) ||
        this.skillWarnings().some(w => w.startsWith(`${id}:`))
      ) {
        throw new ExtensionError("SKILL_NOT_FOUND", 404);
      }
      if (!enabled) {
        this.revokeLease(this.runtimes.get(id), `skill:${normalizedId}`);
      }
      const prev = state[id] ?? { installed: true, enabled: this.isBuiltin(pkg.manifest) };
      state[id] = {
        ...prev,
        skills: { ...prev.skills, [normalizedId]: enabled },
      };
      this.writeInstalled(state);
    });
  }

  setPromptEnabled(id: string, promptId: string, enabled: boolean): Promise<void> {
    return this.operation(id, "Prompt 设置", () => {
      const pkg = this.getPackage(id);
      if (typeof promptId !== "string" || typeof enabled !== "boolean") {
        throw new ExtensionError("INVALID_INPUT", 400);
      }
      const normalizedId = promptId.startsWith("prompt:") ? promptId.slice(7) : promptId;
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
      const rawPrompts = pkg.manifest.capabilities?.prompts ?? [];
      if (
        !rawPrompts.some(p => isValidPromptDeclaration(id, p) && p.id === normalizedId) ||
        this.promptWarnings().some(w => w.startsWith(`${id}:`))
      ) {
        throw new ExtensionError("PROMPT_NOT_FOUND", 404);
      }
      if (!enabled) {
        this.revokeLease(this.runtimes.get(id), `prompt:${normalizedId}`);
      }
      const prev = state[id] ?? { installed: true, enabled: this.isBuiltin(pkg.manifest) };
      state[id] = {
        ...prev,
        prompts: { ...prev.prompts, [normalizedId]: enabled },
      };
      this.writeInstalled(state);
    });
  }

  enable(id: string): Promise<void> {
    return this.operation(id, "启用", async () => {
      const pkg = this.getPackage(id);
      if (this.isPendingMigration(pkg.manifest)) {
        throw new ExtensionError(
          "STARCORE_PENDING_MIGRATION",
          409,
          pkg.manifest.migration?.reason ?? "此星核处于待迁移状态，禁止启动运行实例。",
        );
      }
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);

      const values = this.values(id);
      if (pkg.manifest.fields.some(field => field.required && !values[field.env])) {
        throw new ExtensionError("NOT_CONFIGURED", 400);
      }

      let flowFingerprint = state[id]?.flowFingerprint;
      if (pkg.flow) {
        let checked: { fingerprint: string };
        try {
          checked = validateStarcoreFlow(
            pkg.manifest,
            pkg.flow,
            (pkg.manifest.capabilities?.tools ?? []).map(t => t.name),
          );
        } catch {
          throw new ExtensionError("FLOW_CONTRACT_INVALID", 409);
        }
        if (!this.compatibleFlow(pkg, flowFingerprint, checked.fingerprint)) {
          throw new ExtensionError("FLOW_CONTRACT_INCOMPATIBLE", 409);
        }
        flowFingerprint = checked.fingerprint;
      }

      state[id] = {
        ...state[id],
        installed: true,
        enabled: true,
        ...(flowFingerprint ? { flowFingerprint } : {}),
      };
      this.writeInstalled(state);
      await this.stop(id);
      await this.launch(pkg);
    });
  }

  disable(id: string): Promise<void> {
    return this.operation(id, "停用", async () => {
      const pkg = this.getPackage(id);
      const state = this.readInstalled();
      const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(state[id]);
      if (!installed) throw new ExtensionError("NOT_INSTALLED", 404);
      state[id] = { ...state[id], installed: true, enabled: false };
      this.writeInstalled(state);
      await this.stop(id);
      this.lifecycleStateListener?.(id, "disabled");
    });
  }

  uninstall(id: string, deleteConfig: boolean, deletePrivateData = false): Promise<void> {
    return this.operation(id, "卸载", async () => {
      const pkg = this.getPackage(id);
      if (this.isBuiltin(pkg.manifest)) {
        throw new ExtensionError("BUILTIN_UNINSTALL_FORBIDDEN", 403);
      }
      const state = this.readInstalled();
      if (!isInstalledRecord(state[id])) {
        throw new ExtensionError("NOT_INSTALLED", 404);
      }
      if (deletePrivateData) {
        await this.stop(id);
        if (!this.deletePrivateStorage) throw new ExtensionError("STORAGE_SERVICE_UNAVAILABLE", 503);
        await this.deletePrivateStorage(id);
      }
      if (deleteConfig) {
        try {
          const envRoot = this.directory(this.root, "env", false);
          const dir = envRoot && this.directory(envRoot, id, false);
          if (dir) {
            const path = join(dir, ".env");
            this.safeFile(path);
            try {
              fs.unlinkSync(path);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            try {
              fs.rmdirSync(dir);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
            }
          }
        } catch {
          throw new ExtensionError("DELETE_CONFIG_FAILED", 500);
        }
      }
      if (deleteConfig) delete state[id];
      else state[id] = { ...state[id]!, installed: false, enabled: false };
      this.writeInstalled(state);
      await this.stop(id);
      this.runtimes.delete(id);
      this.lifecycleStateListener?.(id, "uninstalled");
    });
  }

  restore(): Promise<void> {
    return this.exclusive(async () => {
      const state = this.readInstalled();
      let changed = false;
      for (const pkg of this.packages.values()) {
        const id = pkg.manifest.id;
        const entry = state[id];
        const installed = this.isBuiltin(pkg.manifest) || isInstalledRecord(entry);
        if (!installed || !entry?.enabled || this.runtimes.get(id)?.active) continue;
        if (this.isPendingMigration(pkg.manifest)) {
          this.logs.write(
            "WARN",
            "extensions",
            pkg.manifest.migration?.reason ?? "星核处于待迁移状态，未启动运行实例。",
            { code: id },
          );
          continue;
        }
        if (pkg.flow) {
          try {
            const fingerprint = validateStarcoreFlow(
              pkg.manifest,
              pkg.flow,
              (pkg.manifest.capabilities?.tools ?? []).map(t => t.name),
            ).fingerprint;
            if (!this.compatibleFlow(pkg, entry.flowFingerprint, fingerprint)) {
              throw new Error("FLOW_CONTRACT_INCOMPATIBLE");
            }
            if (entry.flowFingerprint !== fingerprint) {
              entry.flowFingerprint = fingerprint;
              changed = true;
            }
          } catch {
            const errRuntime = this.createErrorRuntime(pkg, "星核流程契约不兼容，未启动。");
            this.runtimes.set(id, errRuntime);
            continue;
          }
        }
        await this.launch(pkg);
      }
      if (changed) this.writeInstalled(state);
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.runtimes.keys()].map(id => this.stop(id)));
    this.runtimes.clear();
  }

  // ===================== Runtime Generation Launch & Broker Providers =====================

  private createErrorRuntime(pkg: StarcoreDefinition, errorMessage: string): RuntimeGeneration {
    const controller = new AbortController();
    controller.abort();
    const generationId = randomUUID();
    const instanceFingerprint = computeStarcoreInstanceFingerprint(pkg.manifest.id, {});
    const runtime: RuntimeGeneration = {
      generationId,
      instanceFingerprint,
      controller,
      pendingWork: new Set(),
      leases: new Map(),
      capabilityOverrides: new Map(),
      configByKey: Object.freeze({}),
      services: undefined as unknown as StarcoreAuthorizedServices,
      state: "error",
      error: errorMessage,
      active: false,
    };
    runtime.services = createStarcoreServiceBroker(
      {
        starcoreId: pkg.manifest.id,
        generationId,
        instanceFingerprint,
        declarations: pkg.manifest.services ?? [],
        isGenerationActive: () => false,
        getSignal: () => undefined,
      },
      this.brokerProviders(),
    );
    return runtime;
  }

  private brokerProviders() {
    return {
      createStorageFacet: (
        starcoreId: string,
        getSignal: () => AbortSignal | undefined,
      ) => this.storageHostBinder?.(starcoreId, getSignal),
      createLifecycleFacet: (
        starcoreId: string,
        instanceFingerprint: string,
        getSignal: () => AbortSignal | undefined,
      ) => this.lifecycleHostBinder?.(starcoreId, instanceFingerprint, getSignal),
      channelBackend: {
        directoryIdentity: async (starcoreId: string, generationId: string, identity: DirectoryIdentity, signal: AbortSignal) =>
          this.resolveDirectoryIdentity(starcoreId, generationId, identity, signal),
        publishDirectoryPortrait: async (starcoreId: string, generationId: string, identity: DirectoryIdentity,
          body: Uint8Array, observedIdentityId: string, signal: AbortSignal) =>
          !!await this.resolveDirectoryIdentity(starcoreId, generationId, identity, signal, { body, id: observedIdentityId }),
        dispatchInbound: async (
          starcoreId: string,
          generationId: string,
          message: ChannelMessage,
          signal: AbortSignal,
          deliver?: ChannelDeliver,
        ): Promise<ChannelResponse> => {
          const pkg = this.packages.get(starcoreId);
          const runtime = this.runtimes.get(starcoreId);
          if (
            this.closed ||
            !pkg ||
            !runtime ||
            runtime.generationId !== generationId ||
            !runtime.active ||
            runtime.controller.signal.aborted ||
            signal.aborted
          ) {
            throw new Error("STOPPED");
          }
          const expectedChannelId =
            pkg.manifest.capabilities?.channel?.channelId ?? starcoreId;
          if (message.channelId !== expectedChannelId && message.channelId !== starcoreId) {
            throw new Error("STOPPED");
          }
          runtime.error = undefined;
          const cancellation = AbortSignal.any([runtime.controller.signal, signal]);
          const enriched: ChannelMessage = {
            ...message,
            channelId: expectedChannelId,
            identityAccountId:
              starcoreId === "qq-bot"
                ? runtime.configByKey.appId
                : (runtime.configByKey.accountId || runtime.configByKey.appId || message.identityAccountId),
          };
          const work = (async () => {
            try {
              return this.channelChat
                ? await this.channelChat(enriched, cancellation, deliver)
                : await this.model.chat(enriched.content, cancellation, {
                    eventId: enriched.eventId,
                  });
            } catch (error) {
              if (
                runtime.controller.signal.aborted ||
                signal.aborted ||
                (error instanceof ModelError && error.code === "REQUEST_CANCELLED")
              ) {
                throw new Error("REQUEST_CANCELLED");
              }
              if (!runtime.controller.signal.aborted && !signal.aborted) {
                const categories: Record<string, string> = {
                  NOT_CONFIGURED: "模型未配置。",
                  AUTH_FAILED: "模型认证失败。",
                  UPSTREAM_UNAUTHORIZED: "模型认证失败。",
                  MODEL_NOT_FOUND: "模型不存在。",
                  RATE_LIMITED: "模型请求受到限流。",
                  UPSTREAM_RATE_LIMITED: "模型请求受到限流。",
                  TIMEOUT: "模型请求超时。",
                };
                runtime.error =
                  error instanceof ModelError
                    ? (categories[error.code] ?? "模型请求失败，请检查模型服务状态。")
                    : "模型请求失败，请检查模型服务状态。";
              }
              throw new Error("MODEL_FAILED");
            }
          })();
          return await work;
        },
        observeParticipant: (
          starcoreId: string,
          generationId: string,
          observation: ChannelObservation,
          signal: AbortSignal,
        ) => {
          try {
            const runtime = this.runtimes.get(starcoreId);
            if (
              this.closed ||
              !runtime ||
              runtime.generationId !== generationId ||
              !this.isRuntimeLoaded(runtime) ||
              signal.aborted ||
              !this.channelObserver
            ) {
              return;
            }
            const lease = this.channelSignal(starcoreId);
            if (lease && !lease.aborted) {
              this.channelObserver(
                observation,
                AbortSignal.any([runtime.controller.signal, signal, lease]),
              );
            }
          } catch {
            this.logs.write("WARN", "people", "人物观察未完成。", {
              code: "OBSERVATION_FAILED",
            });
          }
        },
        observeMessage: async (
          starcoreId: string,
          generationId: string,
          message: ChannelMessage,
          signal: AbortSignal,
        ) => {
          const pkg = this.packages.get(starcoreId);
          const runtime = this.runtimes.get(starcoreId);
          if (
            this.closed ||
            !pkg ||
            !runtime ||
            runtime.generationId !== generationId ||
            !runtime.active ||
            runtime.controller.signal.aborted ||
            signal.aborted
          ) {
            throw new Error("STOPPED");
          }
          if (!this.channelContextObservation) return;
          const expectedChannelId =
            pkg.manifest.capabilities?.channel?.channelId ?? starcoreId;
          if (message.channelId !== expectedChannelId && message.channelId !== starcoreId) {
            throw new Error("STOPPED");
          }
          await this.channelContextObservation(
            {
              ...message,
              channelId: expectedChannelId,
              identityAccountId:
                starcoreId === "qq-bot"
                  ? runtime.configByKey.appId
                  : (runtime.configByKey.accountId || runtime.configByKey.appId || message.identityAccountId),
            },
            AbortSignal.any([runtime.controller.signal, signal]),
          );
        },
        hasPassiveObservation: () => Boolean(this.channelContextObservation),
        ensureContextScope: async (
          starcoreId: string,
          generationId: string,
          request: ContextScopeRequest,
          signal: AbortSignal,
        ): Promise<ContextScopeHandle> => {
          const pkg = this.packages.get(starcoreId);
          const runtime = this.runtimes.get(starcoreId);
          if (
            this.closed ||
            !pkg ||
            !runtime ||
            runtime.generationId !== generationId ||
            !runtime.active ||
            runtime.controller.signal.aborted ||
            signal.aborted
          ) {
            throw new Error("STOPPED");
          }
          if (!this.channelContextScope) {
            throw new ExtensionError("CHANNEL_SERVICE_UNAVAILABLE", 503);
          }
          const channelId =
            pkg.manifest.context?.channelId ??
            pkg.manifest.capabilities?.channel?.channelId ??
            starcoreId;
          const trustedInstanceId =
            starcoreId === "qq-bot"
              ? runtime.configByKey.appId
              : (runtime.configByKey.accountId || runtime.configByKey.appId || undefined);
          return this.channelContextScope(
            starcoreId,
            channelId,
            trustedInstanceId,
            request,
            AbortSignal.any([runtime.controller.signal, signal]),
          );
        },
        runInputFlow: async (
          starcoreId: string,
          generationId: string,
          request: QQInputRequest,
        ): Promise<"allow" | "skip"> => {
          const pkg = this.packages.get(starcoreId);
          const runtime = this.runtimes.get(starcoreId);
          const state = this.readInstalled()[starcoreId];
          if (
            this.closed ||
            !pkg ||
            !runtime ||
            runtime.generationId !== generationId ||
            !this.isRuntimeLoaded(runtime) ||
            !isInstalledRecord(state) ||
            !state?.enabled ||
            !pkg.flow ||
            (pkg.manifest.capabilities?.channel && !this.channelAvailable(starcoreId))
          ) {
            throw new Error("QQ_FLOW_UNAVAILABLE");
          }
          const declaration = structuredClone(pkg.flow);
          const checked = validateStarcoreFlow(
            pkg.manifest,
            declaration,
            (pkg.manifest.capabilities?.tools ?? []).map(t => t.name),
          );
          if (state.flowFingerprint !== checked.fingerprint) {
            throw new Error("QQ_FLOW_INCOMPATIBLE");
          }
          const group =
            declaration.groups.find(g => g.id === `${starcoreId}:input`) ??
            declaration.groups[0];
          if (!group) throw new Error("QQ_FLOW_INVALID");
          return runQQInputFlow(group.flow, request, runtime.controller.signal);
        },
      },
      getSandboxExposure: () =>
        this.sandboxExposureProvider?.() ?? {
          agentExposureEnabled: false,
          available: false,
          reason: "SANDBOX_AGENT_EXPOSURE_DISABLED",
        },
      ...(this.sandboxStatusProvider ? { getSandboxStatus: this.sandboxStatusProvider } : {}),
      ...(this.sandboxBackend ? { sandboxBackend: this.sandboxBackend } : {}),
    };
  }

  private async launch(pkg: StarcoreDefinition): Promise<void> {
    const id = pkg.manifest.id;
    this.logs.write("INFO", "extensions", "星核启动中。", { code: id });
    let envValues: Record<string, string>;
    try {
      envValues = this.values(id);
    } catch {
      this.logs.write("ERROR", "extensions", "星核配置读取失败。", { code: id });
      this.runtimes.set(id, this.createErrorRuntime(pkg, "无法读取星核配置。"));
      return;
    }

    if (pkg.manifest.fields.some(field => field.required && !envValues[field.env])) {
      this.logs.write("WARN", "extensions", "星核配置不完整，未启动。", { code: id });
      this.runtimes.set(id, this.createErrorRuntime(pkg, "星核配置不完整。"));
      return;
    }

    const configByKey = Object.freeze(
      Object.fromEntries(pkg.manifest.fields.map(field => [field.key, envValues[field.env] ?? ""])),
    );
    const nonSensitive = Object.fromEntries(
      pkg.manifest.fields
        .filter(field => !field.sensitive)
        .map(field => [field.key, envValues[field.env] ?? ""]),
    );
    const secrets = pkg.manifest.fields
      .filter(field => field.sensitive)
      .map(field => configByKey[field.key] ?? "")
      .filter(Boolean);

    const generationId = randomUUID();
    const instanceFingerprint = computeStarcoreInstanceFingerprint(id, nonSensitive);
    const controller = new AbortController();

    const runtime: RuntimeGeneration = {
      generationId,
      instanceFingerprint,
      controller,
      pendingWork: new Set(),
      leases: new Map(),
      capabilityOverrides: new Map(),
      configByKey,
      services: undefined as unknown as StarcoreAuthorizedServices,
      state: pkg.bindings?.createInstance ? "starting" : "running",
      active: true,
    };

    runtime.services = createStarcoreServiceBroker(
      {
        starcoreId: id,
        generationId,
        instanceFingerprint,
        declarations: pkg.manifest.services ?? [],
        isGenerationActive: () =>
          !this.closed &&
          this.runtimes.get(id) === runtime &&
          runtime.active &&
          !runtime.controller.signal.aborted,
        getSignal: () =>
          !this.closed && this.runtimes.get(id) === runtime && !runtime.controller.signal.aborted
            ? runtime.controller.signal
            : undefined,
      },
      this.brokerProviders(),
    );

    this.runtimes.set(id, runtime);

    if (!pkg.bindings?.createInstance) {
      this.lifecycleStateListener?.(id, "connected");
      return;
    }

    const rawContext: StarcoreRuntimeContext = {
      starcoreId: id,
      generationId,
      instanceFingerprint,
      config: configByKey,
      signal: controller.signal,
      services: runtime.services,
      setRuntimeState: (nextState, errorMsg) => {
        if (this.runtimes.get(id) !== runtime || !runtime.active || controller.signal.aborted) {
          return;
        }
        const wasReady =
          (runtime.state === "running" || runtime.state === "degraded") &&
          (!pkg.manifest.capabilities?.channel || this.channelAvailable(id));
        const wasLoaded = runtime.state === "running" || runtime.state === "degraded";
        runtime.state = nextState;
        if (errorMsg) {
          runtime.error =
            scrubSecrets(errorMsg, secrets) ||
            "星核运行异常，请检查配置、依赖或网络连接。";
        }
        const nowLoaded = nextState === "running" || nextState === "degraded";
        if (wasLoaded && !nowLoaded) {
          this.revokeAllRuntimeLeases(runtime);
        }
        const nowReady =
          nowLoaded && (!pkg.manifest.capabilities?.channel || this.channelAvailable(id));
        if (!wasReady && nowReady) {
          this.lifecycleStateListener?.(id, "connected");
        } else if (wasReady && !nowReady) {
          this.lifecycleStateListener?.(id, "disconnected");
        }
      },
      setCapabilityAvailability: (rawCapId, override) => {
        if (this.runtimes.get(id) !== runtime || !runtime.active || controller.signal.aborted) {
          return;
        }
        const wasReady =
          (runtime.state === "running" || runtime.state === "degraded") &&
          (!pkg.manifest.capabilities?.channel || this.channelAvailable(id));

        const resolvedId =
          rawCapId === "channel"
            ? (this.channelCapabilityId(pkg.manifest) ?? rawCapId)
            : rawCapId.startsWith("tool:") && rawCapId.split(":").length === 2
              ? `tool:${id}:${rawCapId.slice(5)}`
              : rawCapId;

        if (override === null) {
          runtime.capabilityOverrides.delete(resolvedId);
        } else {
          runtime.capabilityOverrides.set(resolvedId, {
            ...override,
            ...(override.reason ? { reason: scrubSecrets(override.reason, secrets) } : {}),
          });
          if (!override.available) {
            this.revokeLease(runtime, resolvedId);
          }
        }

        const nowReady =
          (runtime.state === "running" || runtime.state === "degraded") &&
          (!pkg.manifest.capabilities?.channel || this.channelAvailable(id));
        if (!wasReady && nowReady) {
          this.lifecycleStateListener?.(id, "connected");
        } else if (wasReady && !nowReady) {
          this.lifecycleStateListener?.(id, "disconnected");
        }
      },
      reportOperationalError: code => {
        if (this.runtimes.get(id) === runtime && runtime.active && !controller.signal.aborted) {
          runtime.error =
            code === "MODEL_FAILED"
              ? (runtime.error ?? "模型请求失败，请检查模型配置和服务状态。")
              : "渠道发送失败，请检查平台权限和连接状态。";
        }
      },
      log: (level, message, details) => {
        if (this.runtimes.get(id) === runtime && runtime.active && !controller.signal.aborted) {
          this.logs.write(level, id, message, details, secrets);
        }
      },
    };
    const context: StarcoreRuntimeContext = Object.freeze(rawContext);

    try {
      const instance = pkg.bindings.createInstance(context);
      runtime.instance = instance;
      const directory = pkg.manifest.directory;
      const account = directory && runtime.configByKey[directory.accountField];
      if (directory && account) {
        void this.upgradeDirectory(runtime, directory.providerId, account).catch(() => {
          if (!runtime.controller.signal.aborted) this.logs.write("WARN", "people", "平台资料缓存导入未完成，可在刷新时重试。", { code: "DIRECTORY_UPGRADE_PENDING" });
        });
      }
      const startPromise = Promise.resolve()
        .then(() => instance.start())
        .then(() => {
          if (
            this.runtimes.get(id) === runtime &&
            runtime.active &&
            !controller.signal.aborted &&
            runtime.state === "starting"
          ) {
            runtime.state = "running";
            if (!pkg.manifest.capabilities?.channel || this.channelAvailable(id)) {
              this.lifecycleStateListener?.(id, "connected");
            }
          }
        })
        .catch(() => {
          if (
            this.runtimes.get(id) === runtime &&
            runtime.active &&
            !controller.signal.aborted
          ) {
            this.logs.write("ERROR", "extensions", "星核启动异常。", { code: id });
            this.revokeAllRuntimeLeases(runtime);
            runtime.state = "error";
            runtime.error = "星核启动失败，请检查配置。";
            this.lifecycleStateListener?.(id, "disconnected");
          }
        });

      await Promise.race([
        startPromise,
        new Promise<void>(resolve => queueMicrotask(resolve)),
      ]);
    } catch {
      this.logs.write("ERROR", "extensions", "星核启动异常。", { code: id });
      this.abortControllerAndLatch(controller);
      this.revokeAllRuntimeLeases(runtime);
      runtime.active = false;
      runtime.instance = undefined;
      runtime.state = "error";
      runtime.error = "星核启动失败，请检查配置。";
    }
  }

  private async stop(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    runtime.active = false;
    this.runtimes.delete(id);
    this.revokeAllRuntimeLeases(runtime);
    this.abortControllerAndLatch(runtime.controller);
    const instance = runtime.instance;
    runtime.instance = undefined;
    let pending: void | Promise<void> = undefined;
    try {
      pending = instance?.stop();
    } catch {}
    await Promise.allSettled([
      ...runtime.pendingWork,
      ...(pending ? [Promise.resolve(pending)] : []),
    ]);
  }
}
