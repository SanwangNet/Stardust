type Settings = { modelId: string; prompt: string; threshold: number; maxLevel: number };
type Partition = { id: string; title: string; channelId: string; conversationType:string|null; count: number; buffered: number; status: string };
type Block = { id: string; conversationId: string; level: number; content: string; firstAt: string; lastAt: string; modelId: string; active: number; valid: boolean;
  replacement?: {id:string; status:string} };
type Job = { id: string; conversationId: string; level: number; refs: string[]; status: string; attempts: number; error: string | null; inputBytes: number | null; outputBytes: number | null; resolution:string|null; parentId:string|null };
type RecordView = { id: string; sequence: number; starcoreId: string; role: string; status: string; createdAt: string; content: string; sender: string | null; personId: string | null; spaceId: string | null; conversationType: string | null };
type Grant = { id:string; sourceId:string; targetId:string; createdAt:string; revokedAt:string|null };
type Selected = {id:string;channelId:string;conversationId:string};
type Run = {id:string; conversationId:string; channelId:string; at:string; dispatches:number; inputBytes:number; error?:string;
  short:Selected[]; long:(Selected & {level:number})[]; grantIds:string[]; excludedByPermission:{short:number;long:number}; triggerOccurrences:number };
type Channel = {channelId:string;count:number;capacity:number;excess:number;queued:number;compressing:number;buffered:number;blocked:number;reason:string|null};
type Overview = { settings: Settings; configured: boolean; channels: Channel[]; partitions: Partition[]; blocks: Block[]; jobs: Job[]; records: RecordView[];
  topLevel:{level:number;count:number;bytes:number;overThresholdPartitions:number}; grants:Grant[]; runs:Run[] };
type Source = Partial<Block> & { id: string; kind: "block" | "record" | "missing"; sequence?: number; role?: string; status?: string; sender?: string; createdAt?: string };
const labels: Record<string,string> = { active:"活跃", backlog:"积压", pending:"排队", processing:"压缩中", done:"已压缩", omitted:"已省略", failed:"失败" };
const reasons: Record<string,string> = { MODEL_NOT_CONFIGURED:"未配置压缩模型",PROVIDER_UNAVAILABLE:"Provider 不可用",
  BLOCKED:"有阻塞任务",COMPRESSING:"压缩中",QUEUED:"排队或等待重试",BACKLOG:"等待调度",split:"已拆分",replanned:"来源失效，已重新规划",blocked:"超限阻塞",permanent:"停止自动重试" };
const channelName = (id: string) => ({web:"Web","qq-bot":"QQ"})[id] ?? id;
const time = (value: string | undefined) => value ? new Date(value).toLocaleString() : "—";

async function request<T>(path: string, method = "GET", value?: unknown): Promise<T> {
  const response = await fetch(path, { method, cache:"no-store", ...(value === undefined ? {} : {
    headers:{"Content-Type":"application/json"}, body:JSON.stringify(value),
  }) });
  const result = await response.json() as T & {error?:string};
  if (!response.ok) throw new Error(result.error ?? "REQUEST_FAILED");
  return result;
}

function paragraph(text: string, className?: string) {
  const node = document.createElement("p");
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function card(title: string, ...children: HTMLElement[]) {
  const node = document.createElement("article");
  node.className = "global-context-card";
  const heading = document.createElement("h3");
  heading.textContent = title;
  node.append(heading,...children);
  return node;
}

function sourcesFor(id: string): HTMLDetailsElement {
  const detail = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "追溯来源";
  detail.append(summary);
  detail.addEventListener("toggle",function load() {
    if (!detail.open) return;
    detail.removeEventListener("toggle",load);
    void request<{sources:Source[]}>(`/api/v1/context/jobs/${id}/sources`).then(data=>{
      for (const source of data.sources) {
        if (source.kind==="block") {
          detail.append(card(`L${source.level} · ${time(source.firstAt)} – ${time(source.lastAt)}`,paragraph(source.content ?? "","global-context-text"),sourcesFor(source.id)));
        } else if (source.kind==="record") {
          detail.append(paragraph(`消息 ${source.sequence} · ${time(source.createdAt)} · ${source.sender ?? source.role} · ${source.status} · ${source.id}`));
        } else detail.append(paragraph(`来源已不可用 · ${source.id}`));
      }
    }).catch(()=>detail.append(paragraph("无法读取来源。")));
  });
  return detail;
}

export function initializeGlobalContextUI(): void {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const scope = element<HTMLSelectElement>("global-scope");
  const feedback = element("global-feedback");
  const model = element<HTMLInputElement>("context-model");
  const prompt = element<HTMLTextAreaElement>("context-prompt");
  const threshold = element<HTMLInputElement>("context-threshold");
  const level = element<HTMLInputElement>("context-level");
  const form = element<HTMLFormElement>("context-settings");
  const grantForm = element<HTMLFormElement>("context-grant-form");
  const grantSource = element<HTMLSelectElement>("context-grant-source");
  const grantTarget = element<HTMLSelectElement>("context-grant-target");
  const root = element("global-content");
  let loading = false, dirty = false;

  async function refresh() {
    if (loading) return;
    loading = true;
    const selected = scope.value;
    const query = selected ? `?conversation=${encodeURIComponent(selected)}` : "";
    try {
      const data = await request<Overview>(`/api/v1/context${query}`);
      if (scope.value!==selected) return;
      const names = new Map(data.partitions.map(partition=>{
        const kind=partition.conversationType==="group"?"群聊":partition.conversationType==="private"?"私聊":partition.title;
        return [partition.id,`${channelName(partition.channelId)} · ${kind} · ${partition.id.slice(0,12)}`];
      }));
      scope.replaceChildren(new Option("全部渠道",""),...data.partitions.map(partition=>new Option(names.get(partition.id),partition.id)));
      scope.value = selected;
      element("global-overview").textContent = data.configured ? `压缩模型 ${data.settings.modelId}` : "压缩模型未配置或不可用。活跃记录将保留，达到容量后显示积压。";
      if (!dirty) {
        model.value=data.settings.modelId; prompt.value=data.settings.prompt;
        threshold.value=String(data.settings.threshold); level.value=String(data.settings.maxLevel);
      }
      element("global-channels").replaceChildren(...data.channels.map(channel=>
        paragraph(`${channelName(channel.channelId)} · 渠道容量 ${channel.capacity} · 活跃短期 ${channel.count} · 超量 ${channel.excess} · 排队 ${channel.queued} · 压缩中 ${channel.compressing} · 缓冲 ${channel.buffered} · 阻塞记录 ${channel.blocked}${channel.reason ? ` · ${reasons[channel.reason] ?? channel.reason}` : ""}`)));
      const partitions = data.partitions.filter(partition=>!selected || partition.id===selected);
      const records = element("global-records");
      records.replaceChildren(...partitions.map(partition=>paragraph(
        `${names.get(partition.id)} · ${partition.count} 条 · ${labels[partition.status] ?? partition.status} · 缓冲 ${partition.buffered} 条`, "model-note")));
      for (const record of data.records) records.append(card(`消息 ${record.sequence} · ${record.sender ?? record.role}`,
        paragraph(`${record.starcoreId} · ${record.conversationType ?? ""} · ${record.role} · ${record.status} · ${time(record.createdAt)}`,"model-note"),
        paragraph(record.content,"global-context-text"),paragraph(`原始记录 ${record.id}${record.personId ? ` · 人物 ${record.personId}` : ""}${record.spaceId ? ` · 空间 ${record.spaceId}` : ""}`,"model-note")));
      const entries = element("global-entries");
      entries.replaceChildren(...data.blocks.map(block=>card(`L${block.level} · ${names.get(block.conversationId) ?? block.conversationId}`,
        paragraph(`${time(block.firstAt)} – ${time(block.lastAt)} · ${!block.valid ? "来源失效" : block.active ? "活跃" : block.replacement?.status==="omitted" ? "递归压缩时已省略" : "已被更高层替代"} · ${block.modelId}`,"model-note"),
        paragraph(block.content,"global-context-text"),sourcesFor(block.id))));
      if (!data.blocks.length) entries.append(paragraph("暂无压缩块。"));
      entries.prepend(paragraph(`最高层 L${data.topLevel.level} 及以上 · 活跃 ${data.topLevel.count} 块 · 正文 ${data.topLevel.bytes} 字节 · 达合并阈值的会话 ${data.topLevel.overThresholdPartitions} 个`,"model-note"));
      const jobs = element("global-jobs");
      jobs.replaceChildren(...data.jobs.map(job=>{
        const row = card(`L${job.level} → L${job.level+1} · ${job.resolution ? reasons[job.resolution] : labels[job.status] ?? job.status}`,
          paragraph(`${names.get(job.conversationId) ?? job.conversationId} · ${job.refs.length} 条源记录 · 尝试 ${job.attempts} 次 · 正文 ${job.inputBytes ?? "—"} → ${job.outputBytes ?? "—"} 字节`),
          sourcesFor(job.id));
        if (job.error) row.append(paragraph(job.error,"model-note"));
        if (job.parentId) row.append(paragraph(`上游批次 ${job.parentId}`,"model-note"));
        if (job.status==="failed" && job.resolution!=="split" && job.resolution!=="replanned") {
          const button = document.createElement("button");
          button.type="button"; button.textContent="重试"; button.className="setup-secondary";
          button.addEventListener("click",()=>{ button.disabled=true; void request(`/api/v1/context/jobs/${job.id}/retry`,"POST")
            .then(refresh).catch(()=>{ feedback.textContent="任务重试失败。"; button.disabled=false; }); });
          row.append(button);
        }
        return row;
      }));
      if (!data.jobs.length) jobs.append(paragraph("暂无压缩任务。"));
      for (const select of [grantSource,grantTarget]) {
        if (document.activeElement===select) continue;
        const value=select.value;
        select.replaceChildren(new Option("请选择会话",""),...data.partitions.map(partition=>new Option(names.get(partition.id),partition.id)));
        select.value=names.has(value)?value:"";
      }
      element("context-grants").replaceChildren(...data.grants.map(grant=>{
        const row=card(`${names.get(grant.sourceId) ?? grant.sourceId} → ${names.get(grant.targetId) ?? grant.targetId}`,
          paragraph(`授权于 ${time(grant.createdAt)}${grant.revokedAt ? ` · 撤销于 ${time(grant.revokedAt)}` : ""}`,"model-note"));
        if (!grant.revokedAt) {
          const revoke=document.createElement("button");
          revoke.className="setup-secondary";revoke.textContent="撤销";
          revoke.addEventListener("click",()=>{revoke.disabled=true;void request(`/api/v1/context/grants/${grant.id}`,"DELETE").then(refresh)
            .catch(()=>{feedback.textContent="撤销授权失败。";revoke.disabled=false;});});
          row.append(revoke);
        }
        return row;
      }));
      element("context-runs").replaceChildren(...data.runs.map(run=>{
        const channels=[...new Set([channelName(run.channelId),...[...run.short,...run.long].map(item=>channelName(item.channelId))])];
        const layers=[...new Set(run.long.map(item=>item.level))].sort((a,b)=>a-b).map(level=>`L${level} × ${run.long.filter(item=>item.level===level).length}`);
        const refs=document.createElement("details"),summary=document.createElement("summary");
        summary.textContent="记录、压缩块和授权 ID";
        refs.append(summary,...run.short.map(item=>paragraph(`${channelName(item.channelId)} · 消息 ${item.id}`)),
          ...run.long.map(item=>paragraph(`${channelName(item.channelId)} · L${item.level} · ${item.id}`)),...run.grantIds.map(id=>paragraph(`授权 ${id}`)));
        return card(`${time(run.at)} · ${names.get(run.conversationId) ?? run.conversationId}`,
          paragraph(`Run ${run.id} · 模型发送 ${run.dispatches} 次 · 输入估算 ${run.inputBytes} 字节`),
          paragraph(`来源 ${channels.join("、") || "仅当前触发"} · 短期 ${run.short.length} · 长期 ${layers.join("、") || "0"} · 权限排除短期 ${run.excludedByPermission.short}、长期 ${run.excludedByPermission.long} · 触发事件 ${run.triggerOccurrences} 次${run.error ? ` · ${run.error}` : ""}`),refs);
      }));
    } catch {
      feedback.textContent = "无法读取上下文。";
    } finally {
      loading=false;
      if (scope.value!==selected) void refresh();
    }
  }

  form.addEventListener("input",()=>{dirty=true;});
  grantForm.addEventListener("submit",event=>{
    event.preventDefault();
    void request("/api/v1/context/grants","POST",{sourceId:grantSource.value,targetId:grantTarget.value})
      .then(()=>{feedback.textContent="已授权目标会话读取。";return refresh();})
      .catch(()=>{feedback.textContent="授权失败，请选择不同渠道的会话并检查现有授权。";});
  });
  form.addEventListener("submit",event=>{
    event.preventDefault();
    void request("/api/v1/context/settings","PUT",{modelId:model.value,prompt:prompt.value,threshold:threshold.valueAsNumber,maxLevel:level.valueAsNumber})
      .then(()=>{dirty=false;feedback.textContent="压缩设置已保存。";return refresh();})
      .catch(()=>{feedback.textContent="无法保存压缩设置，请检查字段。";});
  });
  element("context-load-models").addEventListener("click",()=>{
    void request<{models:string[]}>("/api/v1/model/list","POST",{}).then(data=>{
      element("context-model-list").replaceChildren(...data.models.map(id=>new Option(id,id)));
      feedback.textContent=`已载入 ${data.models.length} 个模型 ID。`;
    }).catch(()=>{feedback.textContent="无法读取 Provider 的模型列表，可以直接输入模型 ID。";});
  });
  const legacy = element<HTMLDetailsElement>("context-legacy");
  legacy.addEventListener("toggle",()=>{
    if (!legacy.open) return;
    const list=element("context-legacy-entries");
    void Promise.all([
      request<{entries:{id:string;topic:string;content:string;owner:string;version:number;scope?:{visibility:string};sources:{conversationId:string;startSequence:number;endSequence:number}[]}[]}>("/api/v1/global-context?scope=all"),
      request<{jobs:{id:number;owner:string;status:string;attempts:number}[]}>("/api/v1/global-context/jobs?scope=all"),
    ]).then(([data,work])=>{
      list.replaceChildren(paragraph("旧摘要和任务仅供追溯。"));
      for (const entry of data.entries) list.append(card(entry.topic,paragraph(entry.content,"global-context-text"),
        paragraph(`${entry.id} · ${entry.owner} · 修订 ${entry.version} · ${entry.scope?.visibility ?? "—"}`,"model-note"),
        ...entry.sources.map(source=>paragraph(`${source.conversationId} · 消息 ${source.startSequence}–${source.endSequence}`))));
      for (const job of work.jobs) list.append(paragraph(`旧任务 ${job.id} · ${job.owner} · ${job.status} · 尝试 ${job.attempts} 次`));
    }).catch(()=>{list.replaceChildren(paragraph("无法读取旧摘要。"));});
  });
  element("global-refresh").addEventListener("click",()=>{void refresh();});
  scope.addEventListener("change",()=>{void refresh();});
  const onRoute = () => { if (location.hash==="#/model/context") void refresh(); };
  window.addEventListener("hashchange",onRoute);
  window.setInterval(()=>{ if (!document.hidden && !root.querySelector("details[open] :focus") && !root.querySelector("#global-entries details[open], #global-jobs details[open]")) onRoute(); },5000);
  onRoute();
}
