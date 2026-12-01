import { randomUUID } from "node:crypto";
import type { ContextLibraryAccess, AuthorizedLibraryEntry } from "./context-library-access.js";
import type { LibrarySelection } from "./context-library-assembler.js";
import { ModelError } from "./model.js";

export function librarySelection(access:ContextLibraryAccess,targetId:string,short:LibrarySelection["short"],entries:AuthorizedLibraryEntry[]):LibrarySelection {
  const sources=access.authorizedSources(targetId),byId=new Map(sources.map(source=>[source.id,source]));
  const used=new Set([...short,...entries].map(item=>item.conversationId));
  return {short,long:entries.map(({id,conversationId,channelId})=>({id,conversationId,channelId})),
    grantIds:sources.flatMap(source=>source.grant && used.has(source.id) ? [source.grant.id] : []),
    excludedByPermission:access.excludedCounts([...byId.keys()]),triggerOccurrences:1};
}

/** Retains bounded operational metadata, never message content or raw platform keys. */
export class LibraryDiagnostics {
  private readonly runs=new Map<string,LibrarySelection & {id:string;conversationId:string;channelId:string;at:string;dispatches:number;inputBytes:number;error?:string}>();
  observe(access:ContextLibraryAccess,conversationId:string,channelId:string,selection:LibrarySelection) {
    const fallback=randomUUID();
    return (bytes:number,error?:string,runId?:string)=>{
      const id=runId ?? fallback;
      if(!error) try {access.assertGrants(conversationId,selection.grantIds);}
      catch {this.save(id,conversationId,channelId,selection,bytes,"CONTEXT_GRANT_REVOKED");throw new ModelError("CONTEXT_GRANT_REVOKED",403);}
      this.save(id,conversationId,channelId,selection,bytes,error);
    };
  }
  private save(id:string,conversationId:string,channelId:string,selection:LibrarySelection,inputBytes:number,error?:string):void {
    const prior=this.runs.get(id);this.runs.delete(id);
    this.runs.set(id,{...selection,id,conversationId,channelId,at:new Date().toISOString(),dispatches:(prior?.dispatches ?? 0)+(error?0:1),inputBytes,error});
    if(this.runs.size>100)this.runs.delete(this.runs.keys().next().value!);
  }
  list(){return [...this.runs.values()].reverse();}
}
