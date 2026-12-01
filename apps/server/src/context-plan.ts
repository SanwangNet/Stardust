/** Model output is an untrusted proposal, never a source of authorization. */
export type ContextPlanRecord = { id:string; conversationId:string; personRefs:readonly string[] };
export type ContextPlanEntry = { id:string; conversationId:string; version:number; personRefs:readonly string[] };
export type ContextPlanInput = {
  kind:"synthesize"|"organize";
  records:readonly ContextPlanRecord[];
  entries:readonly ContextPlanEntry[];
};
export type ContextPlanOperation =
  | {type:"create";sources:string[];content:string}
  | {type:"update";target:string;version:number;sources:string[];content:string}
  | {type:"merge";targets:{id:string;version:number}[];sources:string[];content:string}
  | {type:"omit";sources:string[]}
  | {type:"forget";target:string;version:number};

const invalid=():never=>{throw new Error("INVALID_CONTEXT_PLAN");};
function object(value:unknown):Record<string,unknown> {
  if (!value || typeof value!=="object" || Array.isArray(value)) return invalid();
  return value as Record<string,unknown>;
}
function fields(value:Record<string,unknown>,allowed:string[]):void {
  if (Object.keys(value).sort().join(",")!==[...allowed].sort().join(",")) invalid();
}
function id(value:unknown):string {
  if (typeof value!=="string" || !value || value.length>128 || /[\u0000-\u001f\u007f]/.test(value)) return invalid();
  return value;
}
function version(value:unknown):number {
  if (!Number.isSafeInteger(value) || (value as number)<1) return invalid();
  return value as number;
}
function ids(value:unknown):string[] {
  if (!Array.isArray(value) || value.length>200) return invalid();
  const result=value.map(id);
  if (new Set(result).size!==result.length) invalid();
  return result;
}

/** Validates the complete plan against exactly the records and entry versions sent to the model. */
export function validateContextPlan(output:unknown, input:ContextPlanInput):ContextPlanOperation[] {
  const data=object(output);fields(data,["operations"]);
  if (!Array.isArray(data.operations) || data.operations.length>200) return invalid();
  const records=new Map(input.records.map(item=>[item.id,item]));
  const entries=new Map(input.entries.map(item=>[item.id,item]));
  if (records.size!==input.records.length || entries.size!==input.entries.length) return invalid();
  const handled=new Set<string>(), omitted=new Set<string>(), retained=new Set<string>(), touched=new Set<string>();
  const result:ContextPlanOperation[]=[];

  const target=(targetId:unknown,targetVersion:unknown):ContextPlanEntry=>{
    const key=id(targetId), expected=version(targetVersion), entry=entries.get(key);
    if (!entry || entry.version!==expected || touched.has(key)) return invalid();
    touched.add(key);return entry;
  };
  const sources=(value:unknown,required:boolean,isOmit=false):ContextPlanRecord[]=>{
    const selected=ids(value);
    if (required && !selected.length) invalid();
    return selected.map(key=>{
      const row=records.get(key);
      if (!row || (isOmit ? retained.has(key) || omitted.has(key) : omitted.has(key))) return invalid();
      handled.add(key);(isOmit ? omitted : retained).add(key);return row;
    });
  };
  const content=(value:unknown,recordRows:ContextPlanRecord[],entryRows:ContextPlanEntry[]):string=>{
    if (typeof value!=="string" || !value.trim() || Buffer.byteLength(value,"utf8")>24_000) return invalid();
    const conversations=new Set([...recordRows,...entryRows].map(row=>row.conversationId));
    if (conversations.size!==1) invalid();
    const conversationId=[...conversations][0]!;
    const allowed=new Set([...input.records,...input.entries].filter(row=>row.conversationId===conversationId).flatMap(row=>[...row.personRefs]));
    const marker=/\[\[person:([^\]\[]+)\]\]/g;
    for (const match of value.matchAll(marker)) if (!allowed.has(match[1]!)) invalid();
    if (value.replace(marker,"").includes("[[person:")) invalid();
    return value.trim();
  };

  for (const item of data.operations) {
    const op=object(item);
    if (op.type==="create") {
      fields(op,["type","sources","content"]);
      if (input.kind!=="synthesize") invalid();
      const rows=sources(op.sources,true);
      result.push({type:"create",sources:rows.map(row=>row.id),content:content(op.content,rows,[])});
    } else if (op.type==="update") {
      fields(op,["type","target","version","sources","content"]);
      const entry=target(op.target,op.version), rows=sources(op.sources,input.kind==="synthesize");
      result.push({type:"update",target:entry.id,version:entry.version,sources:rows.map(row=>row.id),content:content(op.content,rows,[entry])});
    } else if (op.type==="merge") {
      fields(op,["type","targets","sources","content"]);
      if (!Array.isArray(op.targets) || op.targets.length<2 || op.targets.length>100) return invalid();
      const selected=op.targets.map(value=>{const item=object(value);fields(item,["id","version"]);return target(item.id,item.version);});
      const rows=sources(op.sources,false);
      result.push({type:"merge",targets:selected.map(item=>({id:item.id,version:item.version})),sources:rows.map(row=>row.id),content:content(op.content,rows,selected)});
    } else if (op.type==="omit") {
      fields(op,["type","sources"]);
      if (input.kind!=="synthesize") invalid();
      const rows=sources(op.sources,true,true);
      result.push({type:"omit",sources:rows.map(row=>row.id)});
    } else if (op.type==="forget") {
      fields(op,["type","target","version"]);
      if (input.kind!=="organize") invalid();
      const entry=target(op.target,op.version);
      result.push({type:"forget",target:entry.id,version:entry.version});
    } else invalid();
  }
  if (handled.size!==records.size || (input.kind==="organize" && records.size!==0)) invalid();
  return result;
}
