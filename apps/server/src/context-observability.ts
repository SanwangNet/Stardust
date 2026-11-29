import { randomUUID } from "node:crypto";
import type { ContextBlock, ContextLifecycle } from "./context-lifecycle.js";
import { ModelError } from "./model.js";

export type ContextSelection = {
  short: {id:string;channelId:string;conversationId:string}[];
  long: {id:string;channelId:string;conversationId:string;level:number}[];
  grantIds:string[];
  excludedByPermission: {short:number;long:number};
  triggerOccurrences:number;
};
export type ContextModelObserver = (bytes:number, error?:string, runId?:string) => void;

export class ContextCapacityError extends Error {
  constructor(readonly bytes:number, readonly selection?:ContextSelection) { super("CONTEXT_TOO_LARGE"); }
}

export function contextSelection(
  lifecycle:ContextLifecycle, targetId:string, short:ContextSelection["short"], blocks:ContextBlock[],
):ContextSelection {
  const sources=lifecycle.authorizedSources(targetId);
  const byId=new Map(sources.map(source=>[source.id,source]));
  const used=new Set([...short,...blocks].map(item=>item.conversationId));
  return {
    short,
    long:blocks.map(({id,conversationId,level,channelId})=>({id,conversationId,level,channelId:channelId ?? byId.get(conversationId)!.channelId})),
    grantIds:sources.flatMap(source=>source.grant && used.has(source.id) ? [source.grant.id] : []),
    excludedByPermission:lifecycle.excludedCounts([...byId.keys()]),
    triggerOccurrences:1,
  };
}

/** Recent, volatile diagnostics retain references and size estimates only. */
export class ContextDiagnostics {
  private readonly runs = new Map<string, ContextSelection & {
    id:string; conversationId:string; channelId:string; at:string; dispatches:number; inputBytes:number; error?:string;
  }>();

  observe(lifecycle:ContextLifecycle, conversationId:string, channelId:string, selection:ContextSelection):ContextModelObserver {
    const fallbackId=randomUUID();
    return (bytes,error,runId) => {
      const id=runId ?? fallbackId;
      if (!error) {
        try { lifecycle.assertGrants(conversationId,selection.grantIds); }
        catch {
          this.save(id,conversationId,channelId,selection,bytes,"CONTEXT_GRANT_REVOKED");
          throw new ModelError("CONTEXT_GRANT_REVOKED",403);
        }
      }
      this.save(id,conversationId,channelId,selection,bytes,error);
    };
  }
  private save(id:string,conversationId:string,channelId:string,selection:ContextSelection,inputBytes:number,error?:string):void {
    const previous=this.runs.get(id);
    this.runs.delete(id);
    this.runs.set(id,{...selection,id,conversationId,channelId,at:new Date().toISOString(),dispatches:(previous?.dispatches ?? 0)+(error?0:1),inputBytes,error});
    if (this.runs.size>100) this.runs.delete(this.runs.keys().next().value!);
  }
  list() { return [...this.runs.values()].reverse(); }
}
