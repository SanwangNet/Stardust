import { randomUUID } from "node:crypto";
import type { ContextLibraryAccess, AuthorizedLibraryEntry } from "./context-library-access.js";
import type { LibrarySelection } from "./context-library-assembler.js";

export function librarySelection(
  _access: ContextLibraryAccess,
  _targetId: string,
  short: LibrarySelection["short"],
  entries: AuthorizedLibraryEntry[],
): LibrarySelection {
  return {
    short,
    long: entries.map(({ id, conversationId, channelId }) => ({ id, conversationId, channelId })),
    triggerOccurrences: 1,
  };
}

/** Retains bounded operational metadata, never message content or raw platform keys. */
export class LibraryDiagnostics {
  private readonly runs = new Map<
    string,
    LibrarySelection & {
      id: string;
      conversationId: string;
      channelId: string;
      at: string;
      dispatches: number;
      inputBytes: number;
      budgetBytes?: number;
      error?: string;
    }
  >();

  observe(_access: ContextLibraryAccess, conversationId: string, channelId: string, selection: LibrarySelection, budgetBytes?: number) {
    const fallback = randomUUID();
    return (bytes: number, error?: string, runId?: string) => {
      const id = runId ?? fallback;
      this.save(id, conversationId, channelId, selection, bytes, budgetBytes, error);
    };
  }

  private save(
    id: string,
    conversationId: string,
    channelId: string,
    selection: LibrarySelection,
    inputBytes: number,
    budgetBytes?: number,
    error?: string,
  ): void {
    const prior = this.runs.get(id);
    this.runs.delete(id);
    this.runs.set(id, {
      ...selection,
      id,
      conversationId,
      channelId,
      at: new Date().toISOString(),
      dispatches: (prior?.dispatches ?? 0) + (error ? 0 : 1),
      inputBytes,
      ...(budgetBytes !== undefined ? { budgetBytes } : {}),
      error,
    });
    if (this.runs.size > 100) this.runs.delete(this.runs.keys().next().value!);
  }

  list() {
    return [...this.runs.values()].reverse();
  }
}
