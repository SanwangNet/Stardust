import type { MemoryRetrievalSummary } from "./memory-retrieval.js";

export type ContextSelection = {
  short: { id: string; channelId: string; conversationId: string }[];
  long: { id: string; channelId: string; conversationId: string }[];
  triggerOccurrences: number;
  memory?: MemoryRetrievalSummary;
};
export type ContextModelObserver = (bytes: number, error?: string, runId?: string) => void;

export const DEFAULT_ASSEMBLY_BUDGET_BYTES = 48_000;

export function formatContextBudgetExceededMessage(bytes: number, budgetBytes: number): string {
  return `当前全局上下文输入大小（${bytes.toLocaleString()} B）超出主 Agent 组装安全预算（${budgetBytes.toLocaleString()} B）。系统未静默截断任何渠道或删除长期经历；请调整上下文域容量或提高主 Agent 组装安全预算。`;
}

export class ContextCapacityError extends Error {
  readonly userMessage: string;
  constructor(
    readonly bytes: number,
    readonly selection?: ContextSelection,
    readonly budgetBytes = DEFAULT_ASSEMBLY_BUDGET_BYTES,
  ) {
    super("CONTEXT_TOO_LARGE");
    this.userMessage = formatContextBudgetExceededMessage(bytes, budgetBytes);
  }
}
