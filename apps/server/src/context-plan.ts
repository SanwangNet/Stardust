/** Model output is an untrusted proposal, never a source of authorization. */
export type ContextPlanRecord = { id: string; conversationId: string; personRefs: readonly string[] };
export type ContextPlanEntry = { id: string; conversationId: string; version: number; personRefs: readonly string[] };
export type ContextPlanInput = {
  kind: "synthesize" | "organize";
  records: readonly ContextPlanRecord[];
  entries: readonly ContextPlanEntry[];
};
export type ContextPlanOperation =
  | { type: "create"; sources: string[]; content: string }
  | { type: "update"; target: string; version: number; sources: string[]; content: string }
  | { type: "merge"; targets: { id: string; version: number }[]; sources: string[]; content: string }
  | { type: "omit"; sources: string[] }
  | { type: "forget"; target: string; version: number };

export type ContextPlanErrorCode =
  | "EMPTY_MODEL_OUTPUT"
  | "MODEL_OUTPUT_TOO_LARGE"
  | "JSON_PARSE_FAILED"
  | "INVALID_ROOT_OBJECT"
  | "INVALID_OPERATION_TYPE"
  | "INVALID_OPERATION_FIELDS"
  | "UNKNOWN_SOURCE_ID"
  | "UNCOVERED_SOURCE_RECORDS"
  | "CONFLICTING_SOURCE_USAGE"
  | "UNKNOWN_ENTRY_ID"
  | "ENTRY_VERSION_MISMATCH"
  | "INVALID_PERSON_REFERENCE"
  | "CROSS_CONVERSATION_OPERATION";

export type ContextPlanDiagnostic = {
  code: ContextPlanErrorCode;
  message: string;
  operationIndex?: number;
  operationType?: string;
  field?: string;
  relatedIds?: string[];
  uncoveredIds?: string[];
  expectedVersion?: number;
  actualVersion?: number;
  position?: number;
  line?: number;
  column?: number;
  markdownWrapped?: boolean;
  likelyTruncated?: boolean;
};

export class ContextPlanValidationError extends Error {
  readonly diagnostic: ContextPlanDiagnostic;
  constructor(diagnostic: ContextPlanDiagnostic) {
    super("INVALID_CONTEXT_PLAN");
    this.name = "ContextPlanValidationError";
    this.diagnostic = diagnostic;
  }
}

function fail(diagnostic: ContextPlanDiagnostic): never {
  throw new ContextPlanValidationError(diagnostic);
}

function safeDisplayId(raw: unknown): string {
  if (typeof raw !== "string") return String(raw);
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 96);
}

function computeLineColumn(text: string, offset: number): { line: number; column: number } {
  const bounded = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < bounded; i++) {
    if (text[i] === "\n") {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: bounded - lastNewline };
}

/** Checks whether a failed JSON candidate appears cut off before closing quotes/brackets/fences. */
export function detectIncompleteJsonOutput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let body = trimmed;
  if (trimmed.startsWith("```")) {
    const firstNewline = trimmed.indexOf("\n");
    if (firstNewline < 0) return true;
    const rest = trimmed.slice(firstNewline + 1);
    const closingFence = rest.lastIndexOf("```");
    if (closingFence < 0) return true;
    body = rest.slice(0, closingFence).trim();
    if (!body) return false;
  }
  if (!body.startsWith("{") && !body.startsWith("[")) return false;
  let inString = false;
  let escaped = false;
  let braces = 0;
  let brackets = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") braces++;
    else if (ch === "}") braces--;
    else if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
  }
  return inString || escaped || braces > 0 || brackets > 0;
}

/** Parses raw model text into a JSON value while emitting granular ContextPlanValidationError diagnostics. */
export function parseRawContextPlanOutput(response: unknown, maxBytes = 24_000): unknown {
  if (typeof response !== "string") {
    return fail({ code: "EMPTY_MODEL_OUTPUT", message: "模型未返回有效文本响应" });
  }
  const byteLength = Buffer.byteLength(response, "utf8");
  if (!response.trim()) {
    return fail({
      code: "EMPTY_MODEL_OUTPUT",
      message: byteLength === 0 ? "模型返回了空响应（0 B）" : `模型仅返回了空白字符（${byteLength} B）`,
    });
  }
  if (byteLength > maxBytes) {
    return fail({
      code: "MODEL_OUTPUT_TOO_LARGE",
      message: `模型输出大小（${byteLength} B）超过协议上限（${maxBytes} B）`,
    });
  }
  try {
    return JSON.parse(response);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : "";
    const posMatch = /position\s+(\d+)/i.exec(rawMsg);
    const lcMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(rawMsg);
    const position = posMatch ? Number(posMatch[1]) : undefined;
    const lc =
      lcMatch
        ? { line: Number(lcMatch[1]), column: Number(lcMatch[2]) }
        : position !== undefined
          ? computeLineColumn(response, position)
          : undefined;
    const markdownWrapped = /^\s*```/.test(response);
    const likelyTruncated =
      detectIncompleteJsonOutput(response) ||
      /Unexpected end of JSON input|Unterminated string in JSON/i.test(rawMsg);
    const locSuffix = lc ? `（第 ${lc.line} 行第 ${lc.column} 列）` : "";
    const message = markdownWrapped && !likelyTruncated
      ? `JSON 解析失败：模型返回了 Markdown 代码块包裹的内容，协议要求直接输出纯 JSON 对象${locSuffix}`
      : likelyTruncated
        ? `JSON 解析失败：模型输出在末尾提前截断，存在未闭合的字符串或括号${locSuffix}`
        : `JSON 解析失败：模型输出不是合法的 JSON 文本${locSuffix}`;
    return fail({
      code: "JSON_PARSE_FAILED",
      message,
      ...(position !== undefined ? { position } : {}),
      ...(lc ? { line: lc.line, column: lc.column } : {}),
      ...(markdownWrapped ? { markdownWrapped: true } : {}),
      ...(likelyTruncated ? { likelyTruncated: true } : {}),
    });
  }
}

function asRootObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    const kind = value === null ? "null" : Array.isArray(value) ? "数组" : typeof value;
    return fail({
      code: "INVALID_ROOT_OBJECT",
      message: `根节点必须是仅含 operations 字段的 JSON 对象，实际为 ${kind}`,
    });
  }
  return value as Record<string, unknown>;
}

function checkRootFields(value: Record<string, unknown>): void {
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "operations") {
    const extra = keys.filter(k => k !== "operations").map(safeDisplayId);
    const missing = !keys.includes("operations");
    const detail = [
      missing ? "缺少 operations 字段" : "",
      extra.length ? `包含未定义字段 ${extra.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("；");
    fail({
      code: "INVALID_ROOT_OBJECT",
      field: "operations",
      message: `根对象结构无效：${detail || "仅允许 operations 字段"}`,
    });
  }
}

function checkOperationFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  opIndex: number,
  opType: string,
  prefix = "",
): void {
  const actualKeys = Object.keys(value).sort();
  const expectedKeys = [...allowed].sort();
  if (actualKeys.join(",") !== expectedKeys.join(",")) {
    const missing = expectedKeys.filter(k => !actualKeys.includes(k));
    const extra = actualKeys.filter(k => !expectedKeys.includes(k)).map(safeDisplayId);
    const parts = [
      missing.length ? `缺少字段 ${missing.join(", ")}` : "",
      extra.length ? `多余字段 ${extra.join(", ")}` : "",
    ].filter(Boolean);
    fail({
      code: "INVALID_OPERATION_FIELDS",
      operationIndex: opIndex,
      operationType: opType,
      field: prefix || missing[0] || extra[0],
      message: `第 ${opIndex + 1} 项操作（${opType}）${prefix ? `的 ${prefix} ` : ""}字段无效：${parts.join("；")}`,
    });
  }
}

function validId(value: unknown, opIndex: number, opType: string, field: string): string {
  if (typeof value !== "string" || !value || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
    return fail({
      code: "INVALID_OPERATION_FIELDS",
      operationIndex: opIndex,
      operationType: opType,
      field,
      message: `第 ${opIndex + 1} 项操作（${opType}）的 ${field} 必须是非空有效字符串标识`,
    });
  }
  return value;
}

function validVersion(value: unknown, opIndex: number, opType: string, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    return fail({
      code: "INVALID_OPERATION_FIELDS",
      operationIndex: opIndex,
      operationType: opType,
      field,
      message: `第 ${opIndex + 1} 项操作（${opType}）的 ${field} 必须是正整数版本号`,
    });
  }
  return value as number;
}

function validIdArray(value: unknown, opIndex: number, opType: string, field: string): string[] {
  if (!Array.isArray(value) || value.length > 200) {
    return fail({
      code: "INVALID_OPERATION_FIELDS",
      operationIndex: opIndex,
      operationType: opType,
      field,
      message: `第 ${opIndex + 1} 项操作（${opType}）的 ${field} 必须是长度不超过 200 的数组`,
    });
  }
  const result = value.map((item, idx) => validId(item, opIndex, opType, `${field}[${idx}]`));
  if (new Set(result).size !== result.length) {
    const seen = new Set<string>();
    const dupes = result.filter(item => {
      if (seen.has(item)) return true;
      seen.add(item);
      return false;
    });
    fail({
      code: "INVALID_OPERATION_FIELDS",
      operationIndex: opIndex,
      operationType: opType,
      field,
      relatedIds: [...new Set(dupes)],
      message: `第 ${opIndex + 1} 项操作（${opType}）的 ${field} 存在重复标识：${[...new Set(dupes)].join(", ")}`,
    });
  }
  return result;
}

/** Validates the complete plan against exactly the records and entry versions sent to the model. */
export function validateContextPlan(output: unknown, input: ContextPlanInput): ContextPlanOperation[] {
  const data = asRootObject(output);
  checkRootFields(data);
  if (!Array.isArray(data.operations)) {
    return fail({
      code: "INVALID_ROOT_OBJECT",
      field: "operations",
      message: "根对象中的 operations 必须是数组",
    });
  }
  if (data.operations.length > 200) {
    return fail({
      code: "INVALID_ROOT_OBJECT",
      field: "operations",
      message: `operations 操作数量（${data.operations.length}）超过上限 200`,
    });
  }

  const records = new Map(input.records.map(item => [item.id, item]));
  const entries = new Map(input.entries.map(item => [item.id, item]));
  if (records.size !== input.records.length || entries.size !== input.entries.length) {
    return fail({
      code: "INVALID_ROOT_OBJECT",
      message: "输入快照存在重复的记录或经历标识",
    });
  }

  const handled = new Set<string>();
  const omitted = new Set<string>();
  const retained = new Set<string>();
  const touched = new Set<string>();
  const result: ContextPlanOperation[] = [];

  const target = (
    targetId: unknown,
    targetVersion: unknown,
    opIndex: number,
    opType: string,
    idField: string,
    verField: string,
  ): ContextPlanEntry => {
    const key = validId(targetId, opIndex, opType, idField);
    const expected = validVersion(targetVersion, opIndex, opType, verField);
    const entry = entries.get(key);
    if (!entry) {
      return fail({
        code: "UNKNOWN_ENTRY_ID",
        operationIndex: opIndex,
        operationType: opType,
        field: idField,
        relatedIds: [key],
        message: `第 ${opIndex + 1} 项操作（${opType}）引用了不存在或不在本次快照中的长期经历 ID：${key}`,
      });
    }
    if (entry.version !== expected) {
      return fail({
        code: "ENTRY_VERSION_MISMATCH",
        operationIndex: opIndex,
        operationType: opType,
        field: verField,
        relatedIds: [key],
        expectedVersion: entry.version,
        actualVersion: expected,
        message: `第 ${opIndex + 1} 项操作（${opType}）目标经历 ${key} 版本不匹配：当前快照为 v${entry.version}，模型提交了 v${expected}`,
      });
    }
    if (touched.has(key)) {
      return fail({
        code: "CONFLICTING_SOURCE_USAGE",
        operationIndex: opIndex,
        operationType: opType,
        field: idField,
        relatedIds: [key],
        message: `第 ${opIndex + 1} 项操作（${opType}）重复修改或引用了同一条长期经历：${key}`,
      });
    }
    touched.add(key);
    return entry;
  };

  const sources = (
    value: unknown,
    required: boolean,
    isOmit: boolean,
    opIndex: number,
    opType: string,
  ): ContextPlanRecord[] => {
    const selected = validIdArray(value, opIndex, opType, "sources");
    if (required && !selected.length) {
      fail({
        code: "INVALID_OPERATION_FIELDS",
        operationIndex: opIndex,
        operationType: opType,
        field: "sources",
        message: `第 ${opIndex + 1} 项操作（${opType}）要求至少提供 1 条来源记录 ID`,
      });
    }
    return selected.map(key => {
      const row = records.get(key);
      if (!row) {
        return fail({
          code: "UNKNOWN_SOURCE_ID",
          operationIndex: opIndex,
          operationType: opType,
          field: "sources",
          relatedIds: [key],
          message: `第 ${opIndex + 1} 项操作（${opType}）引用了不存在或不在本次输入中的来源记录 ID：${key}`,
        });
      }
      if (isOmit ? retained.has(key) || omitted.has(key) : omitted.has(key)) {
        return fail({
          code: "CONFLICTING_SOURCE_USAGE",
          operationIndex: opIndex,
          operationType: opType,
          field: "sources",
          relatedIds: [key],
          message: `第 ${opIndex + 1} 项操作（${opType}）中的来源记录 ${key} 与其他操作冲突（同一记录不能同时保留与省略，或被重复省略）`,
        });
      }
      handled.add(key);
      (isOmit ? omitted : retained).add(key);
      return row;
    });
  };

  const content = (
    value: unknown,
    recordRows: ContextPlanRecord[],
    entryRows: ContextPlanEntry[],
    opIndex: number,
    opType: string,
  ): string => {
    if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > 24_000) {
      return fail({
        code: "INVALID_OPERATION_FIELDS",
        operationIndex: opIndex,
        operationType: opType,
        field: "content",
        message: `第 ${opIndex + 1} 项操作（${opType}）的 content 必须是非空字符串且不超过 24000 B`,
      });
    }
    const conversations = new Set([...recordRows, ...entryRows].map(row => row.conversationId));
    if (conversations.size === 0) {
      return fail({
        code: "INVALID_OPERATION_FIELDS",
        operationIndex: opIndex,
        operationType: opType,
        field: "sources",
        message: `第 ${opIndex + 1} 项操作（${opType}）未关联任何会话来源`,
      });
    }
    if (conversations.size > 1) {
      return fail({
        code: "CROSS_CONVERSATION_OPERATION",
        operationIndex: opIndex,
        operationType: opType,
        relatedIds: [...recordRows.map(r => r.id), ...entryRows.map(e => e.id)],
        message: `第 ${opIndex + 1} 项操作（${opType}）尝试跨多个会话合并或写入上下文，已被拒绝`,
      });
    }
    const conversationId = [...conversations][0]!;
    const allowed = new Set(
      [...input.records, ...input.entries]
        .filter(row => row.conversationId === conversationId)
        .flatMap(row => [...row.personRefs]),
    );
    const marker = /\[\[person:([^\]\[]+)\]\]/g;
    const badRefs: string[] = [];
    for (const match of value.matchAll(marker)) {
      const ref = match[1]!;
      if (!allowed.has(ref)) badRefs.push(safeDisplayId(ref));
    }
    if (badRefs.length > 0) {
      const uniqueBad = [...new Set(badRefs)];
      fail({
        code: "INVALID_PERSON_REFERENCE",
        operationIndex: opIndex,
        operationType: opType,
        field: "content",
        relatedIds: uniqueBad,
        message: `第 ${opIndex + 1} 项操作（${opType}）包含未在当前会话快照中授权或不存在的人物引用：${uniqueBad.join(", ")}`,
      });
    }
    if (value.replace(marker, "").includes("[[person:")) {
      fail({
        code: "INVALID_PERSON_REFERENCE",
        operationIndex: opIndex,
        operationType: opType,
        field: "content",
        message: `第 ${opIndex + 1} 项操作（${opType}）包含格式残缺或未闭合的 [[person:...]] 人物引用标记`,
      });
    }
    return value.trim();
  };

  for (let idx = 0; idx < data.operations.length; idx++) {
    const item = data.operations[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      fail({
        code: "INVALID_OPERATION_TYPE",
        operationIndex: idx,
        message: `第 ${idx + 1} 项操作必须是 JSON 对象`,
      });
    }
    const op = item as Record<string, unknown>;
    const rawType = op.type;
    if (typeof rawType !== "string" || !["create", "update", "merge", "omit", "forget"].includes(rawType)) {
      fail({
        code: "INVALID_OPERATION_TYPE",
        operationIndex: idx,
        ...(typeof rawType === "string" ? { operationType: safeDisplayId(rawType) } : {}),
        field: "type",
        message: `第 ${idx + 1} 项操作的 type 无效（收到 ${typeof rawType === "string" ? `"${safeDisplayId(rawType)}"` : typeof rawType}）`,
      });
    }
    if (rawType === "create") {
      if (input.kind !== "synthesize") {
        fail({
          code: "INVALID_OPERATION_TYPE",
          operationIndex: idx,
          operationType: "create",
          field: "type",
          message: `第 ${idx + 1} 项操作使用了 create，但长期整理（organize）仅允许 update / merge / forget`,
        });
      }
      checkOperationFields(op, ["type", "sources", "content"], idx, "create");
      const rows = sources(op.sources, true, false, idx, "create");
      result.push({ type: "create", sources: rows.map(row => row.id), content: content(op.content, rows, [], idx, "create") });
    } else if (rawType === "update") {
      checkOperationFields(op, ["type", "target", "version", "sources", "content"], idx, "update");
      const entry = target(op.target, op.version, idx, "update", "target", "version");
      const rows = sources(op.sources, input.kind === "synthesize", false, idx, "update");
      result.push({
        type: "update",
        target: entry.id,
        version: entry.version,
        sources: rows.map(row => row.id),
        content: content(op.content, rows, [entry], idx, "update"),
      });
    } else if (rawType === "merge") {
      checkOperationFields(op, ["type", "targets", "sources", "content"], idx, "merge");
      if (!Array.isArray(op.targets) || op.targets.length < 2 || op.targets.length > 100) {
        fail({
          code: "INVALID_OPERATION_FIELDS",
          operationIndex: idx,
          operationType: "merge",
          field: "targets",
          message: `第 ${idx + 1} 项操作（merge）的 targets 必须是包含 2–100 项经历引用的数组`,
        });
      }
      const selected = op.targets.map((value, tIdx) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return fail({
            code: "INVALID_OPERATION_FIELDS",
            operationIndex: idx,
            operationType: "merge",
            field: `targets[${tIdx}]`,
            message: `第 ${idx + 1} 项操作（merge）的 targets[${tIdx}] 必须是包含 id 与 version 的对象`,
          });
        }
        const tObj = value as Record<string, unknown>;
        checkOperationFields(tObj, ["id", "version"], idx, "merge", `targets[${tIdx}]`);
        return target(tObj.id, tObj.version, idx, "merge", `targets[${tIdx}].id`, `targets[${tIdx}].version`);
      });
      const rows = sources(op.sources, false, false, idx, "merge");
      result.push({
        type: "merge",
        targets: selected.map(entry => ({ id: entry.id, version: entry.version })),
        sources: rows.map(row => row.id),
        content: content(op.content, rows, selected, idx, "merge"),
      });
    } else if (rawType === "omit") {
      if (input.kind !== "synthesize") {
        fail({
          code: "INVALID_OPERATION_TYPE",
          operationIndex: idx,
          operationType: "omit",
          field: "type",
          message: `第 ${idx + 1} 项操作使用了 omit，但长期整理（organize）仅允许 update / merge / forget`,
        });
      }
      checkOperationFields(op, ["type", "sources"], idx, "omit");
      const rows = sources(op.sources, true, true, idx, "omit");
      result.push({ type: "omit", sources: rows.map(row => row.id) });
    } else if (rawType === "forget") {
      if (input.kind !== "organize") {
        fail({
          code: "INVALID_OPERATION_TYPE",
          operationIndex: idx,
          operationType: "forget",
          field: "type",
          message: `第 ${idx + 1} 项操作使用了 forget，但短期综合（synthesize）仅允许 create / update / merge / omit`,
        });
      }
      checkOperationFields(op, ["type", "target", "version"], idx, "forget");
      const entry = target(op.target, op.version, idx, "forget", "target", "version");
      result.push({ type: "forget", target: entry.id, version: entry.version });
    }
  }

  if (input.kind === "organize" && records.size !== 0) {
    fail({
      code: "INVALID_ROOT_OBJECT",
      message: "长期整理任务不应携带短期来源记录",
    });
  }
  if (handled.size !== records.size) {
    const uncoveredIds = input.records.filter(row => !handled.has(row.id)).map(row => row.id);
    fail({
      code: "UNCOVERED_SOURCE_RECORDS",
      uncoveredIds,
      relatedIds: uncoveredIds,
      message: `共有 ${uncoveredIds.length} 条输入记录未得到处理（须被 create / update / merge 归并或被 omit 明确省略）：${uncoveredIds.join(", ")}`,
    });
  }
  return result;
}
