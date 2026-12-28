import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, chown, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { archiveLimit, atomicJson, atomicText, capture, digest, digestPattern, idPattern, managerVersion, missing, openFile, packageName, readJson, releases, shaPattern, syncDirectory, version } from './files.mjs';
import { runningEndpoints } from './running-port.mjs';

export const SANDBOX_MANAGEMENT_PROTOCOL=1;
export const MAX_SANDBOX_ERROR_DETAIL_CHARS=240;

function unwrapContainerBuildWrapper(rawLine){
  let line=rawLine.trim();
  // Strip `error running container: [from /usr/bin/crun] creating container for [/bin/sh -c ...]: <actual cause>`
  // Greedy `\[.*\]` handles nested `[ -e ... ]` tests inside Containerfile RUN scripts!
  line=line.replace(/^error running container:\s*(?:from\s+\S+\s+)?creating container for\s+\[.*\]\s*:\s*/i,'');
  if(/^Error:\s*building at STEP\s+"/i.test(line)){
    const knownTailMatch=/\s*":\s*((?:while running runtime|error running container|creating container|pasta failed|netavark|slirp4netns|setup network|exec:\s*"|open\s+\/|stat\s+|lstat\s+|fstat\s+|evaluating symlinks|copying\s+|configuring\s+|mounting\s+|unmounting\s+|chown\s+|chmod\s+|exit status\s+\d+|oci runtime|subprocess exited)[\s\S]*)$/i.exec(line);
    if(knownTailMatch){
      line=knownTailMatch[1].trim();
    }else{
      const prefixMatch=/^Error:\s*building at STEP\s+"/i.exec(line);
      const minIdx=prefixMatch?prefixMatch[0].length:24;
      const lastDelim=line.lastIndexOf('": ');
      if(lastDelim>=minIdx){
        line=line.slice(lastDelim+3).trim();
      }
    }
    line=line.replace(/^error running container:\s*(?:from\s+\S+\s+)?creating container for\s+\[.*\]\s*:\s*/i,'');
  }
  return line.replace(/\s+/g,' ').trim();
}

export function summarizeSandboxBuildFailure(rawLog,extraSecrets=[],maxChars=MAX_SANDBOX_ERROR_DETAIL_CHARS){
  const sanitized=sanitizeSandboxLogText(rawLog,extraSecrets);
  const lines=sanitized.split('\n').map(l=>l.trim()).filter(Boolean);
  let lastStep='';
  const genericExitWrapperRe=/^(?::?\s*)?(?:while running runtime:\s*)?(?:error running container:\s*)?(?:subprocess exited with status \d+|exit status\s+\d+)\s*$/i;
  const parentPipeEofRe=/^(?:error running container:\s*)?did not get container start message from parent:\s*EOF\s*$/i;
  const cleaned=[];
  let sawParentPipeEof=false;
  for(const raw of lines){
    if(/^@@STARDUST_(?:STAGE|ERROR):/.test(raw)||/^\[错误\s+[A-Z0-9_]+\]/.test(raw))continue;
    const stepMatch=/^(STEP\s+\d+\/\d+)\s*:/i.exec(raw);
    if(stepMatch){
      lastStep=stepMatch[1].toUpperCase();
      continue;
    }
    if(/^(?:Trying to pull|Getting image source|Copying blob|Copying config|Writing manifest|Storing signatures|-->\s*[0-9a-f]{6,}|COMMIT\s+\S+|\[Stardust Sandbox(?:\s+Runtime)?\]\s*正在)/i.test(raw))continue;
    const stripped=unwrapContainerBuildWrapper(raw);
    if(!stripped||genericExitWrapperRe.test(stripped))continue;
    if(parentPipeEofRe.test(stripped)){
      sawParentPipeEof=true;
      continue;
    }
    cleaned.push(stripped);
  }
  if(cleaned.length===0&&sawParentPipeEof){
    cleaned.push('error running container: did not get container start message from parent: EOF');
  }
  const highSignalRe=/(?:setup network:|network namespace can't be configured|pasta failed|netavark|slirp4netns|\/dev\/net\/tun|\/dev\/fuse|tun device|TUNSETIFF|Failed to open|Couldn't open|exec:\s*"|executable file not found|not found in \$PATH|command not found|(?::\s*(?:\d+:\s*)?[^:\s]+:\s*not found\b)|No such file or directory|Forbidden binary present|no space left on device|disk quota exceeded|cannot allocate memory|permission denied|operation not permitted|read-only file system|subuid|subgid|newuidmap|newgidmap|fuse-overlayfs|^E:\s|^Err:\d+\s|^dpkg:|Unable to locate package|unmet dependencies|Temporary failure|Failed to fetch|dial tcp|i\/o timeout|TLS handshake timeout|connection refused|connection reset|unauthorized|authentication required|manifest unknown|too many requests|^错误[:：]|^Error:\s(?!building at STEP\b))/i;
  const shellTraceRe=/^\++\s+\S+/;
  const specific=[];
  for(let i=0;i<cleaned.length;i++){
    const line=cleaned[i];
    if(genericExitWrapperRe.test(line))continue;
    if(highSignalRe.test(line)){
      if(i>0&&shellTraceRe.test(cleaned[i-1])&&cleaned[i-1].length<=96&&!specific.includes(cleaned[i-1])){
        specific.push(cleaned[i-1]);
      }
      specific.push(line);
      let cur=line;
      let j=i+1;
      while(j<cleaned.length&&specific.length<6&&/[,:：]$/.test(cur)&&!genericExitWrapperRe.test(cleaned[j])&&!shellTraceRe.test(cleaned[j])){
        specific.push(cleaned[j]);
        cur=cleaned[j];
        i=j;
        j++;
      }
    }
  }
  const chosen=[];
  const pool=specific.length>0?specific.slice(-4):cleaned.filter(l=>!genericExitWrapperRe.test(l)).slice(-2);
  const fallbackPool=pool.length>0?pool:cleaned.slice(-1).map(l=>l.replace(/^Error:\s*building at STEP\s+"[\s\S]*"/i,'Error: building image step'));
  for(const item of fallbackPool){
    if(!chosen.includes(item))chosen.push(item);
  }
  if(chosen.length===0)return null;
  let summary=chosen.join(' ').replace(/\s+/g,' ').trim();
  if(lastStep&&!summary.toUpperCase().includes(lastStep)){
    summary=`${lastStep}: ${summary}`;
  }
  if(summary.length>maxChars){
    summary=summary.slice(0,Math.max(16,maxChars-1)).trimEnd()+'…';
  }
  return summary||null;
}
export const MAX_SANDBOX_LOG_BYTES=64*1024;
export const FIXED_SANDBOX_RUNTIME_ROOT='/var/lib/stardust-sandbox';
export const LIFECYCLE_OPERATIONS=['check','update','backup','restore','rollback','upload','delete'];
export const SANDBOX_OPERATIONS=['sandbox-preflight','sandbox-install','sandbox-build-image','sandbox-self-check','sandbox-repair','sandbox-uninstall'];

const systemRoot='/opt/stardust', command=promisify(execFile), service='stardust.service';
const helper=fileURLToPath(new URL('./archive.py',import.meta.url));
const python=(...args)=>command('/usr/bin/python3',['-I',helper,...args],{timeout:3600000});
const systemctl=(...args)=>command('/usr/bin/systemctl',[...args,service],{timeout:90000,env:{PATH:'/usr/bin:/bin',LANG:'C'}});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const absent=error=>{if(!missing(error))throw error;return null;};

export function parseSystemdProperties(stdout){
  return Object.fromEntries(stdout.trim().split(/\r?\n/).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
}

export function validateRequest(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.id!=='string'||!idPattern.test(value.id)||typeof value.operation!=='string')throw Error('INVALID_REQUEST');
  if(SANDBOX_OPERATIONS.includes(value.operation)){
    const keys=Object.keys(value).sort().join(',');
    if(['sandbox-preflight','sandbox-build-image','sandbox-self-check','sandbox-uninstall'].includes(value.operation)){
      if(keys!=='id,operation')throw Error('INVALID_REQUEST');
      return {id:value.id,operation:value.operation};
    }
    if(value.operation==='sandbox-repair'){
      if(keys==='id,operation')return {id:value.id,operation:value.operation};
      if(keys==='id,operation,socketActivation'&&typeof value.socketActivation==='boolean')return {id:value.id,operation:value.operation,socketActivation:value.socketActivation};
      throw Error('INVALID_REQUEST');
    }
    if(value.operation==='sandbox-install'){
      if(!['existing_mount','loopback_image','system_disk'].includes(value.storageMode)||typeof value.socketActivation!=='boolean')throw Error('INVALID_REQUEST');
      if(value.storageMode==='loopback_image'){
        if(keys!=='id,loopbackSizeGb,operation,socketActivation,storageMode'||!Number.isSafeInteger(value.loopbackSizeGb)||value.loopbackSizeGb<2||value.loopbackSizeGb>512)throw Error('INVALID_REQUEST');
        return {id:value.id,operation:value.operation,storageMode:value.storageMode,loopbackSizeGb:value.loopbackSizeGb,socketActivation:value.socketActivation};
      }
      if(keys!=='id,operation,socketActivation,storageMode')throw Error('INVALID_REQUEST');
      return {id:value.id,operation:value.operation,storageMode:value.storageMode,socketActivation:value.socketActivation};
    }
    throw Error('INVALID_REQUEST');
  }
  if(!LIFECYCLE_OPERATIONS.includes(value.operation))throw Error('INVALID_REQUEST');
  const key={update:'target',rollback:'target',restore:'backup',delete:'backup'}[value.operation];
  if(Object.keys(value).sort().join(',')!==['id','operation',...(key?[key]:[])].sort().join(',') ||
    (key==='target'&&(typeof value[key]!=='string'||!shaPattern.test(value[key]))) || (key==='backup'&&(typeof value[key]!=='string'||!idPattern.test(value[key]))))throw Error('INVALID_REQUEST');
  return {id:value.id,operation:value.operation,...(key?{[key]:value[key]}:{})};
}

export function sanitizeSandboxLogText(raw,extraSecrets=[]){
  let text=String(raw??'').replace(/\r\n?/g,'\n').replace(/\x1b\[[0-9;]*[A-Za-z]/g,'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'');
  for(const secret of extraSecrets){
    if(typeof secret==='string'&&secret.trim().length>=12){
      text=text.split(secret.trim()).join('[REDACTED_SECRET]');
    }
  }
  text=text
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g,'[REDACTED_API_KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,'[REDACTED_API_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,'Bearer [REDACTED_TOKEN]')
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,'$1[REDACTED_USER]:[REDACTED_CREDENTIAL]@')
    .replace(/("(?:authToken|ipcToken|apiKey|api_key|secret|password|token|accessToken|refreshToken)"\s*:\s*)"[^"]*"/gi,'$1"[REDACTED]"')
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH)[A-Za-z0-9_]*)\s*([=:])\s*([^\s"'`]+|"[^"]*"|'[^']*')/gi,'$1$2[REDACTED]')
    .replace(/(?<!sha256:)(?<!releases\/)\b[a-fA-F0-9]{64}\b/g,'[REDACTED_IPC_TOKEN]');
  return text;
}

export function trimUtf8LogTail(text,maxBytes=MAX_SANDBOX_LOG_BYTES){
  const totalBytes=Buffer.byteLength(text,'utf8');
  if(totalBytes<=maxBytes)return {content:text,truncated:false,bytes:totalBytes};
  const header='[... 较早安装日志已按 64 KiB 安全上限裁剪 ...]\n';
  const headerBytes=Buffer.byteLength(header,'utf8');
  const budget=Math.max(256,maxBytes-headerBytes);
  const rawBuf=Buffer.from(text,'utf8');
  let sliceStart=Math.max(0,rawBuf.length-budget);
  // Advance past any UTF-8 continuation bytes (10xxxxxx)
  while(sliceStart<rawBuf.length&&(rawBuf[sliceStart]&0xc0)===0x80)sliceStart++;
  let tail=rawBuf.subarray(sliceStart).toString('utf8');
  const firstNl=tail.indexOf('\n');
  if(firstNl>=0&&firstNl<256)tail=tail.slice(firstNl+1);
  const content=header+tail;
  return {content,truncated:true,bytes:Buffer.byteLength(content,'utf8')};
}

export function canRollback(current,target){return !!current?.dataFormat&&current.dataFormat===target?.dataFormat;}
function backupMetadata(value,id){
  if(!value||![1,2].includes(value.format)||!shaPattern.test(value.version)||!Number.isFinite(Date.parse(value.createdAt)))throw Error('INVALID_BACKUP_METADATA');
  if(value.format===2&&(!Number.isSafeInteger(value.dataFormat)||value.dataFormat<1))throw Error('INVALID_BACKUP_METADATA');
  return {id,version:value.version,createdAt:new Date(value.createdAt).toISOString(),dataFormat:value.format===2?value.dataFormat:null,sequence:Number.isSafeInteger(value.sequence)&&value.sequence>0?value.sequence:null};
}
export async function directory(path,owner=0,groupWritable=false){
  const stat=await lstat(path);
  if(!stat.isDirectory()||stat.uid!==owner||((process.platform!=='win32')&&(stat.mode&(groupWritable?0o002:0o022)))||await realpath(path)!==path)throw Error('UNSAFE_DIRECTORY');
  return stat;
}
export async function verifyTrustedRootFile(path,max=2*1024*1024,owner=0){
  const file=await openFile(path,max,owner);
  try{
    const stat=await file.stat();
    if((process.platform!=='win32'&&(stat.mode&0o022)!==0)||await realpath(path)!==path)throw Error('UNSAFE_FILE');
  }finally{await file.close();}
}
export async function verifyTrustedSandboxReleaseAssets(root,activeSha,owner=0){
  if(!shaPattern.test(activeSha))throw Error('UNSAFE_SANDBOX_SCRIPT');
  try{
    const releaseRoot=join(root,'releases',activeSha);
    const dirs=[
      root,
      join(root,'releases'),
      releaseRoot,
      join(releaseRoot,'apps'),
      join(releaseRoot,'apps','server'),
      join(releaseRoot,'apps','server','dist'),
      join(releaseRoot,'apps','server','dist','sandbox'),
      join(releaseRoot,'apps','server','dist','sandbox','scripts'),
      join(releaseRoot,'apps','server','dist','sandbox','containers'),
      join(releaseRoot,'apps','server','dist','sandbox','containers','sandbox-base'),
    ];
    for(const dirPath of dirs)await directory(dirPath,owner);
    const files=[
      [join(releaseRoot,'apps','server','dist','sandbox-worker.js'),8*1024*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','scripts','install-linux-runtime.sh'),512*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','scripts','build-base-image.sh'),256*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','scripts','verify-linux-runtime.mjs'),512*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','scripts','verify-linux-worker-unit.mjs'),512*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','containers','sandbox-base','Containerfile'),256*1024],
      [join(releaseRoot,'apps','server','dist','sandbox','containers','sandbox-base','stardust-sandbox-hold'),64*1024],
    ];
    for(const [filePath,maxSize] of files)await verifyTrustedRootFile(filePath,maxSize,owner);
    return join(releaseRoot,'apps','server','dist','sandbox','scripts','install-linux-runtime.sh');
  }catch{
    throw Error('UNSAFE_SANDBOX_SCRIPT');
  }
}
export function buildSandboxCommandArgv(scriptPath,root,request){
  const base=[scriptPath];
  const rootArgs=['--stardust-root',root,'--runtime-root',FIXED_SANDBOX_RUNTIME_ROOT];
  if(request.operation==='sandbox-preflight')return [...base,'preflight',...rootArgs];
  if(request.operation==='sandbox-build-image')return [...base,'build-image',...rootArgs];
  if(request.operation==='sandbox-self-check')return [...base,'self-check',...rootArgs,'--install-report'];
  if(request.operation==='sandbox-uninstall')return [...base,'uninstall',...rootArgs];
  if(request.operation==='sandbox-repair'){
    const modeArgs=typeof request.socketActivation==='boolean'?[request.socketActivation?'--socket-activation':'--resident-worker']:[];
    return [...base,'repair',...rootArgs,'--install-packages',...modeArgs];
  }
  if(request.operation==='sandbox-install'){
    const storageArgs=['--storage-mode',request.storageMode,...(request.storageMode==='loopback_image'?['--disk-limit-gb',String(request.loopbackSizeGb)]:[])];
    const workerArg=request.socketActivation?'--socket-activation':'--resident-worker';
    return [...base,'install',...rootArgs,...storageArgs,'--install-packages','--build-base-image','--run-self-check',workerArg];
  }
  throw Error('INVALID_REQUEST');
}
async function defaultSandboxExec(argv,{onLine}){
  let bashBin='/usr/bin/bash';
  try{await lstat(bashBin);}catch{bashBin='/bin/bash';}
  return await new Promise((resolveExec,rejectExec)=>{
    const child=spawn(bashBin,argv,{
      shell:false,
      stdio:['ignore','pipe','pipe'],
      env:{
        PATH:'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        LANG:'C.UTF-8',
        LC_ALL:'C.UTF-8',
        DEBIAN_FRONTEND:'noninteractive',
      },
    });
    let killedByTimeout=false;
    const timer=setTimeout(()=>{
      killedByTimeout=true;
      child.kill('SIGTERM');
      setTimeout(()=>child.kill('SIGKILL'),5000).unref?.();
    },3600000);
    timer.unref?.();

    const makeLineReader=(stream)=>{
      let buf='';
      stream.setEncoding('utf8');
      stream.on('data',chunk=>{
        buf+=chunk;
        let nl=buf.indexOf('\n');
        while(nl!==-1){
          const line=buf.slice(0,nl).replace(/\r$/,'');
          buf=buf.slice(nl+1);
          nl=buf.indexOf('\n');
          onLine(line);
        }
      });
      stream.on('end',()=>{if(buf.length>0){onLine(buf.replace(/\r$/,''));buf='';}});
    };
    makeLineReader(child.stdout);
    makeLineReader(child.stderr);

    child.once('error',err=>{clearTimeout(timer);rejectExec(err);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(killedByTimeout){onLine('@@STARDUST_ERROR:SANDBOX_JOB_TIMEOUT@@ 沙盒部署任务执行超过 1 小时安全上限，已中止。');resolveExec({exitCode:124});return;}
      resolveExec({exitCode:code??1});
    });
  });
}

export function retainedVersions(versions,current,retain){
  return versions.filter(v=>v.sha!==current).sort((a,b)=>b.sequence-a.sequence).slice(retain-1);
}
export async function localRelease(path,identity){
  const manifest=await readJson(join(path,'stardust-release.json'),32768,0),meta=version(manifest);
  if(meta.sha!==identity.sha||meta.sequence!==identity.sequence||manifest.archive!==packageName||manifest.sha256!==identity.sha256||
    !digestPattern.test(manifest.sha256)||!Number.isSafeInteger(manifest.size)||manifest.size<1||manifest.size>archiveLimit||manifest.size!==identity.size)throw Error('INVALID_LOCAL_RELEASE');
  return {
    async latest(){return {...meta,size:manifest.size,sha256:manifest.sha256};},
    async download(target,destination){
      const file=await openFile(join(path,packageName),archiveLimit,0);
      const result=await capture(file.createReadStream(),destination,target.size);
      if(result.size!==target.size||result.sha256!==target.sha256)throw Error('PACKAGE_CHECKSUM_MISMATCH');
    },
  };
}
const managerFiles=['manage.mjs','files.mjs','running-port.mjs','archive.py'];
const acceptsRelease=target=>target.manager===1||(target.manager===2&&target.minManagerVersion>1);
const requiresNewManager=target=>(target.minManagerVersion??1)>managerVersion;
export async function prepareManager(source,code,expectedVersion){
  const parent=dirname(code);
  await directory(parent);await directory(code);await directory(source);
  const stage=await mkdtemp(join(parent,'.stardust-lifecycle-'));
  try{
    await chmod(stage,0o755);
    for(const name of managerFiles){
      const input=await openFile(join(source,name),1024*1024,0);
      try{
        const output=await open(join(stage,name),'wx',0o600);
        try{await output.writeFile(await input.readFile());await output.chmod(0o644);await output.sync();}finally{await output.close();}
      }finally{await input.close();}
    }
    for(const name of managerFiles.filter(name=>name.endsWith('.mjs')))await command(process.execPath,['--check',join(stage,name)],{timeout:30000});
    await command(process.execPath,['--input-type=module','-e',`
      import {pathToFileURL} from "node:url";
      import {join} from "node:path";
      const load = name => import(pathToFileURL(join(process.argv[1],name)).href);
      const manager = await load("manage.mjs");
      if (process.argv[2] && ((await load("files.mjs")).managerVersion !== Number(process.argv[2]) ||
          typeof manager.lifecycle !== "function")) throw Error("MANAGER_VERSION_MISMATCH");
    `,stage,...(expectedVersion===undefined?[]:[String(expectedVersion)])],{timeout:30000});
    await command('/usr/bin/python3',['-I','-c','import runpy,sys; assert callable(runpy.run_path(sys.argv[1])["exchange"])',join(stage,'archive.py')],{timeout:30000});
    await syncDirectory(stage);await syncDirectory(parent);
    return stage;
  }catch(error){await rm(stage,{recursive:true,force:true});throw error;}
}
export async function exchangeManager(stage,code){
  await command('/usr/bin/python3',['-I',helper,'exchange',code,stage,'-'],{timeout:30000});
}
export async function lifecycle({root=systemRoot,config,remote=releases(config.token),control=systemctl,extract=python,verifyHealth,managerCode=root===systemRoot?'/usr/local/lib/stardust-lifecycle':null,sandboxExec=defaultSandboxExec,owner=0}){
  const releasesDir=join(root,'releases'), backupsDir=join(root,'backups'), shared=join(root,'shared');
  const management=join(root,'management'),inbox=join(management,'inbox'),privateDir=join(management,'private');
  const statusPath=join(management,'status.json');
  const sandboxLogPath=join(management,'sandbox-job.log');
  const sandboxMetaPath=join(management,'sandbox-job.json');
  const gid=config.gid, uid=config.uid;
  const bootId=await openFile('/proc/sys/kernel/random/boot_id',128).then(async file=>{try{return (await file.readFile('utf8')).trim();}finally{await file.close();}}).catch(()=>null);
  let status={format:1,sandboxProtocol:SANDBOX_MANAGEMENT_PROTOCOL,job:null,lastDeployment:null,lastSandboxJob:null,latest:null,versions:[],backups:[]};
  const previous=await readJson(statusPath,512*1024,owner).catch(absent);
  if(previous?.format===1)status={...previous,sandboxProtocol:SANDBOX_MANAGEMENT_PROTOCOL,lastSandboxJob:previous.lastSandboxJob??null};
  let activeManagerVersion=managerVersion;
  const persist=()=>{status.sandboxProtocol=SANDBOX_MANAGEMENT_PROTOCOL;status.managerVersion=activeManagerVersion;return atomicJson(statusPath,status,0o640,gid,owner);};
  async function installed(sha){
    if(!shaPattern.test(sha))throw Error('INVALID_VERSION');
    const path=join(releasesDir,sha);
    await directory(path,owner);
    const release=version(await readJson(join(path,'version.json'),4096,owner));
    if(release.sha!==sha)throw Error('INVALID_VERSION');return release;
  }
  async function current(){
    const pointer=await readlink(join(root,'current')).catch(absent);
    if(pointer===null)return null;
    if(process.platform==='win32'){
      const clean=pointer.replace(/[\\/]+$/,'');
      const relMatch=/^releases[\\/]([a-f0-9]{40})$/.exec(clean);
      if(relMatch)return installed(relMatch[1]);
      if(clean.startsWith(releasesDir+'\\')||clean.startsWith(releasesDir+'/')){
        const tail=clean.slice(releasesDir.length+1);
        if(shaPattern.test(tail))return installed(tail);
      }
      throw Error('INVALID_CURRENT');
    }
    const match=/^releases\/([a-f0-9]{40})$/.exec(pointer);
    if(!match)throw Error('INVALID_CURRENT');
    return installed(match[1]);
  }
  async function inventory(active){
    const entries=await readdir(releasesDir);
    const versions=[];
    for(const sha of entries.filter(x=>shaPattern.test(x))){
      try{const value=await installed(sha);versions.push({...value,rollback:canRollback(active,value)&&acceptsRelease(value)&&(value.minManagerVersion??1)<=activeManagerVersion});}catch{/* Unrecognized local directories stay untouched. */}
    }
    const backups=[];
    for(const name of (await readdir(backupsDir)).filter(x=>x.endsWith('.tar.gz'))){
      const id=name.slice(0,-7);if(!idPattern.test(id))continue;
      try{
        const f=await openFile(join(backupsDir,name),archiveLimit,owner);const info=await f.stat();await f.close();
        const meta=await readJson(join(backupsDir,id+'.json'),32768,owner).catch(absent);
        let entry={id,size:info.size,kind:'legacy',createdAt:info.mtime.toISOString(),version:null,restorable:false};
        try{const valid=backupMetadata(meta,id);entry={...entry,...valid,kind:meta.format===1?'legacy':meta.kind,restorable:(versions.some(v=>v.sha===valid.version&&v.dataFormat===valid.dataFormat)||!!valid.sequence)&&digestPattern.test(meta.sha256)&&info.size===meta.size};}catch{}
        backups.push(entry);
      }catch{/* Keep unsupported files on disk. */}
    }
    status.current=active;
    status.versions=versions.sort((a,b)=>b.sequence-a.sequence);
    status.backups=backups.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    await persist();
  }
  async function stage(phase){
    const completed=Array.isArray(status.job?.completedPhases)?[...status.job.completedPhases]:[];
    if(status.job?.phase&&status.job.phase!==phase&&!completed.includes(status.job.phase)){
      completed.push(status.job.phase);
    }
    status.job={...status.job,phase,...(Array.isArray(status.job?.completedPhases)?{completedPhases:completed}:{})};
    await persist();
  }
  async function readKnownIpcSecrets(){
    const secrets=[];
    const f=await openFile('/etc/stardust-sandbox/ipc.token',4096).catch(()=>null);
    if(f){
      try{
        const v=(await f.readFile('utf8')).trim();
        if(v.length>=12)secrets.push(v);
      }catch{}finally{await f.close().catch(()=>{});}
    }
    return secrets;
  }
  async function runSandboxJob(request,active){
    if(!active)throw Error('NO_CURRENT_VERSION');
    const scriptPath=await verifyTrustedSandboxReleaseAssets(root,active.sha,owner);
    const argv=buildSandboxCommandArgv(scriptPath,root,request);
    let knownSecrets=await readKnownIpcSecrets();
    let logBuffer='';
    let logTruncated=false;
    let explicitErrorCode=null;
    let explicitErrorDetail=null;
    let flushChain=Promise.resolve();

    const flushLog=async()=>{
      const trimmed=trimUtf8LogTail(logBuffer,MAX_SANDBOX_LOG_BYTES);
      logBuffer=trimmed.content;
      logTruncated=logTruncated||trimmed.truncated;
      await atomicText(sandboxLogPath,logBuffer,0o640,gid,owner);
      await atomicJson(sandboxMetaPath,{
        format:1,
        id:request.id,
        operation:request.operation,
        logTruncated,
        logBytes:trimmed.bytes,
        updatedAt:new Date().toISOString(),
      },0o640,gid,owner);
    };
    const queueFlush=()=>{
      flushChain=flushChain.then(flushLog,flushLog);
      return flushChain;
    };

    status.job={
      ...status.job,
      targetSha:active.sha,
      phase:'PREFLIGHT',
      completedPhases:[],
      failedPhase:null,
      detail:null,
    };
    await persist();
    await queueFlush();

    let pendingLines=0;
    let stageChain=Promise.resolve();
    const onLine=(rawLine)=>{
      const stageMatch=/^@@STARDUST_STAGE:([A-Z][A-Z0-9_]{1,31})@@\s*$/.exec(rawLine.trim());
      if(stageMatch){
        const nextStage=stageMatch[1];
        stageChain=stageChain.then(async()=>{
          knownSecrets=await readKnownIpcSecrets();
          await stage(nextStage);
          await queueFlush();
        });
        return;
      }
      const errMatch=/^@@STARDUST_ERROR:([A-Z][A-Z0-9_]{1,64})@@\s*(.*)$/.exec(rawLine.trim());
      if(errMatch){
        const errCode=errMatch[1];
        const rawErrMsg=errMatch[2]??'';
        stageChain=stageChain.then(async()=>{
          explicitErrorCode=errCode;
          const cleanDetail=sanitizeSandboxLogText(rawErrMsg,knownSecrets).replace(/\s+/g,' ').trim();
          explicitErrorDetail=cleanDetail?(cleanDetail.length>MAX_SANDBOX_ERROR_DETAIL_CHARS?cleanDetail.slice(0,MAX_SANDBOX_ERROR_DETAIL_CHARS-1).trimEnd()+'…':cleanDetail):null;
          logBuffer+=`[错误 ${explicitErrorCode}] ${explicitErrorDetail||'操作未通过校验'}\n`;
          const trimmed=trimUtf8LogTail(logBuffer,MAX_SANDBOX_LOG_BYTES);
          logBuffer=trimmed.content;
          logTruncated=logTruncated||trimmed.truncated;
          await queueFlush();
        });
        return;
      }
      stageChain=stageChain.then(async()=>{
        const sanitized=sanitizeSandboxLogText(rawLine,knownSecrets);
        logBuffer+=sanitized+'\n';
        const trimmed=trimUtf8LogTail(logBuffer,MAX_SANDBOX_LOG_BYTES);
        logBuffer=trimmed.content;
        logTruncated=logTruncated||trimmed.truncated;
        if(++pendingLines>=8){
          pendingLines=0;
          await queueFlush();
        }
      });
    };

    const execRes=await sandboxExec(argv,{onLine});
    await stageChain;
    knownSecrets=await readKnownIpcSecrets();
    logBuffer=sanitizeSandboxLogText(logBuffer,knownSecrets);
    await queueFlush();

    if(execRes.exitCode!==0){
      status.job.failedPhase=status.job.phase;
      if((explicitErrorCode==='BASE_IMAGE_BUILD_FAILED'||status.job.phase==='BUILD_IMAGE')&&(!explicitErrorDetail||/^以 stardust-sandbox 构建官方基础镜像失败/.test(explicitErrorDetail))){
        explicitErrorDetail=summarizeSandboxBuildFailure(logBuffer,knownSecrets)||explicitErrorDetail;
      }
      status.job.detail=explicitErrorDetail;
      throw Error(explicitErrorCode??'SANDBOX_OPERATION_FAILED');
    }
    const doneList=Array.isArray(status.job.completedPhases)?[...status.job.completedPhases]:[];
    if(status.job.phase&&!doneList.includes(status.job.phase))doneList.push(status.job.phase);
    status.job.completedPhases=doneList;
  }
  async function stop(){
    const {stdout}=await control('show','--property=User,Group,WorkingDirectory,KillMode,Delegate,Environment,EnvironmentFiles');
    const properties=parseSystemdProperties(stdout);
    if(properties.User!=='stardust'||!['','stardust'].includes(properties.Group)||properties.WorkingDirectory!==join(root,'current')||properties.KillMode!=='control-group'||properties.Delegate!=='no'||properties.EnvironmentFiles||!properties.Environment?.split(' ').includes('STARDUST_STORAGE_ROOT='+shared))throw Error('SERVICE_CONFIGURATION_INVALID');
    // systemctl stop waits for the control group. shared is reserved for this service.
    await control('stop');
    const result=await control('show','--property=ActiveState,MainPID');
    if(!/^ActiveState=(inactive|failed)$/m.test(result.stdout)||!/^MainPID=0$/m.test(result.stdout))throw Error('SERVICE_NOT_STOPPED');
  }
  async function start(sha){
    await control('start');
    if(verifyHealth){await verifyHealth(sha);return;}
    const deadline=Date.now()+30000;
    while(Date.now()<deadline){
      try{
        const {stdout}=await control('show','--property=MainPID','--value');
        const listener=await readJson('/run/stardust-core/endpoint.json',2048,uid).catch(()=>null);
        const addresses=Object.values(networkInterfaces()).flat().map(entry=>entry.address);
        const address=listener?.address;
        let endpoints;
        if(listener && listener.pid===Number(stdout.trim()) && listener.pid>0 &&
          Number.isInteger(listener.port)&&listener.port>0&&listener.port<=65535 &&
          (['0.0.0.0','::','127.0.0.1','::1'].includes(address)||addresses.includes(address))){
          const host=address==='0.0.0.0'?'127.0.0.1':address==='::'?'[::1]':address.includes(':')?'['+address+']':address;
          endpoints=[{host,port:listener.port}];
        } else endpoints=await runningEndpoints();
        for(const {host,port} of endpoints){
          try{
            const response=await fetch(`http://${host}:${port}/api/health`,{redirect:'error',signal:AbortSignal.timeout(1500)});
            if(response.ok){const health=await response.json();if(health.service==='Stardust'&&health.status==='ok'&&health.runningSha===sha)return;}
          }catch{}
        }
      }catch{}
      await pause(750);
    }
    throw Error('HEALTH_CHECK_FAILED');
  }
  async function switchTo(sha,onSwitch=()=>{}){
    const temp=join(root,'.current-'+randomUUID());
    await symlink('releases/'+sha,temp);
    try{await rename(temp,join(root,'current'));onSwitch();await syncDirectory(root);}finally{await unlink(temp).catch(absent);}
  }
  async function saveBackup(work,active,kind){
    const id=randomUUID(),meta={format:2,kind,version:active.sha,dataFormat:active.dataFormat??1,sequence:active.sequence,createdAt:new Date().toISOString()};
    const archive=join(work,id+'.tar.gz'),metadata=join(work,id+'.json');
    await directory(shared,uid);
    await atomicJson(metadata,meta,0o600);
    await extract('backup',archive,shared,metadata);
    const f=await openFile(archive,archiveLimit,owner);
    try{meta.size=(await f.stat()).size;meta.sha256=await digest(archive);await f.chown(owner,gid);await f.chmod(0o640);await f.sync();}finally{await f.close();}
    await rename(archive,join(backupsDir,id+'.tar.gz'));
    await atomicJson(join(backupsDir,id+'.json'),meta,0o640,gid,owner);
    return id;
  }
  async function downloadRelease(work,target){
    const archive=join(work,'package.tar.gz');
    await stage('DOWNLOAD');await remote.download(target,archive);
    return archive;
  }
  async function readReleaseMetadata(out,target){
    const meta=version(await readJson(join(out,'version.json'),4096,owner));
    const pkg=await readJson(join(out,'package.json'),65536,owner);
    if(JSON.stringify(meta)!==JSON.stringify(version(target))||pkg.version!==meta.version)throw Error('INVALID_RELEASE');
    return meta;
  }
  async function prepareRelease(work,target,pinnedArchive){
    if(!acceptsRelease(target)||requiresNewManager(target))throw Error('MANAGER_UPGRADE_REQUIRED');
    const found=await installed(target.sha).catch(absent);
    if(found){
      if(JSON.stringify(version(found))!==JSON.stringify(version(target)))throw Error('VERSION_CONFLICT');
      return found;
    }
    const archive=pinnedArchive??await downloadRelease(work,target),out=join(work,'release');
    await stage('EXTRACT');await mkdir(out);
    await extract('extract',archive,out,'package');
    const meta=await readReleaseMetadata(out,target);
    for(const item of ['apps/server/dist/main.js','apps/web/dist/index.html','node_modules/@iarna/toml/package.json','node_modules/@tencent-connect/qqbot-nodejs/package.json']){
      const file=await openFile(join(out,item),32*1024**2,owner);await file.close();
    }
    await rename(out,join(releasesDir,target.sha));
    await syncDirectory(releasesDir);
    return meta;
  }
  async function deleteBackup(id){
    await unlink(join(backupsDir,id+'.tar.gz'));
    await unlink(join(backupsDir,id+'.json')).catch(absent);
  }
  async function prepareRestore(work,id){
    const meta=await readJson(join(backupsDir,id+'.json'),32768,owner),info=backupMetadata(meta,id);
    const archive=join(backupsDir,id+'.tar.gz'),f=await openFile(archive,archiveLimit,owner);
    try{if((await f.stat()).size!==meta.size||await digest(archive)!==meta.sha256)throw Error('BACKUP_CHECKSUM_MISMATCH');}finally{await f.close();}
    let target=await installed(info.version).catch(absent);
    if(!target){
      if(!info.sequence)throw Error('VERSION_NOT_AVAILABLE');
      const published=await remote.find(info.version,info.sequence);
      if(published.dataFormat!==info.dataFormat)throw Error('INCOMPATIBLE_BACKUP');
      target=await prepareRelease(work,published);
    }
    if(target.dataFormat!==info.dataFormat)throw Error('INCOMPATIBLE_BACKUP');
    if(!acceptsRelease(target)||requiresNewManager(target))throw Error('MANAGER_UPGRADE_REQUIRED');
    const out=join(work,'restore');await mkdir(out,{mode:0o700});await extract('extract',archive,out,'backup');
    async function own(path){
      const stat=await lstat(path);
      if(stat.isDirectory())for(const name of await readdir(path))await own(join(path,name));
      await chown(path,uid,gid);await chmod(path,stat.isDirectory()?0o700:0o600);
    }
    const restored=join(out,'shared');await own(restored);
    return {target,restored};
  }
  async function withStopped(operation){
    await stage('STOP');await stop();
    let changed=false;
    try{const target=await operation(()=>{changed=true;});await stage('START');await start(target.sha);return target;}
    catch(error){if(!changed)await control('start').catch(()=>{});throw error;}
  }
  async function deployRelease(work,active,target,pinnedArchive){
    target=await prepareRelease(work,target,pinnedArchive);
    if(!active){await switchTo(target.sha);await stage('START');await start(target.sha);}
    else await withStopped(async changed=>{
      await stage('BACKUP');await saveBackup(work,active,'automatic');
      await stage('SWITCH');await switchTo(target.sha,changed);return target;
    });
  }
  // Called only by the previous, still locked manager after an atomic directory exchange.
  // Keep the original validated target and download in memory, with no new inbox request.
  async function continueUpdate(request,latest,activeSha,work,archive){
    if(!['install','update'].includes(request.operation)||status.job?.id!==request.id||status.job.operation!==request.operation||
      status.job.result!=='running'||status.job.phase!=='MANAGER_CONTINUE'||status.job.targetSha!==latest.sha||
      (request.operation==='update'&&request.target!==latest.sha))throw Error('INVALID_MANAGER_HANDOFF');
    const active=await current();
    if((active?.sha??null)!==activeSha)throw Error('INVALID_MANAGER_HANDOFF');
    await deployRelease(work,active,latest,archive);
  }
  async function run(request){
    const {id,operation}=request;
    const isSandboxOp=SANDBOX_OPERATIONS.includes(operation);
    const startedAt=new Date().toISOString();
    status.job={
      id,
      operation,
      phase:isSandboxOp?'PREFLIGHT':'CHECK',
      result:'running',
      reason:null,
      targetSha:null,
      bootId,
      startedAt,
      finishedAt:null,
      ...(isSandboxOp?{completedPhases:[],failedPhase:null,detail:null}:{}),
    };
    await persist();
    let work,keepWork=false,managerStage,managerExchangeAttempted=false,managerSwitched=false,previousSha;
    try{
      const active=await current();
      previousSha=active?.sha??null;
      if(isSandboxOp){
        await runSandboxJob(request,active);
      }
      else if(operation==='check'){status.latest=await remote.latest();delete status.latest.assetId;delete status.latest.sha256;delete status.latest.size;}
      else if(operation==='delete')await deleteBackup(request.backup);
      else{
        work=await mkdtemp(join(privateDir,'job-'));
        if(operation==='upload'){
          await stage('VALIDATE');
          const file=await openFile(join(inbox,id+'.tar.gz'),archiveLimit,uid);
          const path=join(work,'upload.tar.gz');
          const checksum=await capture(file.createReadStream(),path);
          const out=join(work,'archive');await mkdir(out,{mode:0o700});await extract('extract',path,out,'backup');
          const supplied=await readJson(join(out,'backup.json'),32768,owner).catch(absent);
          const meta=supplied?{format:supplied.format,...backupMetadata(supplied,id),kind:'uploaded',...checksum}:null;
          await chown(path,owner,gid);await chmod(path,0o640);
          await rename(path,join(backupsDir,id+'.tar.gz'));
          if(meta)await atomicJson(join(backupsDir,id+'.json'),meta,0o640,gid,owner);
        } else if(operation==='install'||operation==='update'){
          const latest=await remote.latest();
          if(operation==='update'&&request.target!==latest.sha)throw Error('RELEASE_CHANGED');
          status.job.targetSha=latest.sha;
          if(active?.sha===latest.sha){
            if(operation==='install'){await stage('START');await start(active.sha);}
            status.job.result='unchanged';
          }
          else{
            if(active&&(latest.sequence<=active.sequence||latest.dataFormat<(active.dataFormat??1)))throw Error('INCOMPATIBLE_RELEASE');
            if(!acceptsRelease(latest))throw Error('MANAGER_UPGRADE_REQUIRED');
            const newer=(latest.managerVersion??1)>managerVersion;
            if(requiresNewManager(latest)&&!managerCode)throw Error('MANAGER_UPGRADE_REQUIRED');
            if(newer&&managerCode){
              const archive=await downloadRelease(work,latest);
              const file=await openFile(archive,archiveLimit,owner);
              try{
                if((await file.stat()).size!==latest.size||!digestPattern.test(latest.sha256??'')||
                  await digest(archive)!==latest.sha256)throw Error('PACKAGE_CHECKSUM_MISMATCH');
              }finally{await file.close();}
              await stage('MANAGER');
              const out=join(work,'manager');await mkdir(out,{mode:0o700});
              await extract('extract',archive,out,'manager');
              await readReleaseMetadata(out,latest);
              try{managerStage=await prepareManager(join(out,'lifecycle'),managerCode,latest.managerVersion);}
              catch(error){throw Error('MANAGER_PREPARE_FAILED',{cause:error});}
              await stage('MANAGER_SWITCH');
              managerExchangeAttempted=true;
              try{
                await exchangeManager(managerStage,managerCode);
                managerSwitched=true;
                await syncDirectory(dirname(managerCode));
              }catch(error){throw Error('MANAGER_SWITCH_FAILED',{cause:error});}
              activeManagerVersion=latest.managerVersion;
              await stage('MANAGER_CONTINUE');
              let next;
              try{
                // This private, verified copy has a fresh module identity, including files.mjs
                // and archive.py. The installed path may already be cached by this Node process.
                const {lifecycle:load}=await import(pathToFileURL(join(out,'lifecycle','manage.mjs')).href);
                next=await load({root,config,remote,control,verifyHealth,managerCode,sandboxExec,owner});
                if(typeof next.continueUpdate!=='function')throw Error('INVALID_MANAGER_HANDOFF');
              }catch(error){throw Error('MANAGER_HANDOFF_FAILED',{cause:error});}
              try{await next.continueUpdate(request,latest,active?.sha??null,work,archive);}
              finally{
                const persisted=await readJson(statusPath,512*1024,owner).catch(()=>null);
                if(persisted?.job?.id===id)status.job=persisted.job;
              }
            }else{
              await deployRelease(work,active,latest);
            }
          }
        } else if(!active)throw Error('NO_CURRENT_VERSION');
        else if(operation==='backup'){
          status.job.targetSha=active.sha;
          await withStopped(async()=>{await stage('BACKUP');await saveBackup(work,active,'manual');return active;});
        } else if(operation==='rollback'){
          const target=await installed(request.target);status.job.targetSha=target.sha;
          if(!canRollback(active,target))throw Error('INCOMPATIBLE_ROLLBACK');
          if(!acceptsRelease(target)||requiresNewManager(target))throw Error('MANAGER_UPGRADE_REQUIRED');
          if(target.sha===active.sha)status.job.result='unchanged';
          else await withStopped(async changed=>{await stage('BACKUP');await saveBackup(work,active,'automatic');await stage('SWITCH');await switchTo(target.sha,changed);return target;});
        } else if(operation==='restore'){
          await stage('VALIDATE');
          const {target,restored}=await prepareRestore(work,request.backup);status.job.targetSha=target.sha;
          await withStopped(async changed=>{
            await stage('BACKUP');await saveBackup(work,active,'safety');
            await stage('RESTORE');
            const displaced=join(work,'displaced');
            await rename(shared,displaced);
            try{await rename(restored,shared);}catch(error){
              try{await rename(displaced,shared);}catch{keepWork=true;changed();throw Error('SHARED_RESTORE_INCOMPLETE');}
              throw error;
            }
            changed();keepWork=true;
            await switchTo(target.sha);
            return target;
          });
        }
      }
      const now=await current();
      await inventory(now);
      if(['install','update','restore'].includes(operation)){
        for(const entry of retainedVersions(status.versions,now.sha,config.retainVersions))await rm(join(releasesDir,entry.sha),{recursive:true});
        const automatic=status.backups.filter(b=>b.kind==='automatic');
        for(const entry of automatic.slice(config.retainAutomaticBackups))await deleteBackup(entry.id);
        await inventory(now);
      }
      if(status.job.result==='running')status.job.result='success';
      status.job.finishedAt=new Date().toISOString();
      keepWork=false;
    }catch(error){
      if(managerSwitched){
        try{
          if(((await current())?.sha??null)===previousSha){
            await exchangeManager(managerStage,managerCode);
            activeManagerVersion=managerVersion;
            await syncDirectory(dirname(managerCode));
          }
        }
        catch(rollbackError){console.error('Manager rollback failed:',rollbackError.message);}
      }
      console.error(operation,status.job.phase,error.message,String(error.stderr??'').slice(-1000));
      status.job.result='failed';
      status.job.finishedAt=new Date().toISOString();
      if(isSandboxOp&&!status.job.failedPhase)status.job.failedPhase=status.job.phase;
      const archiveError=error.stderr?.match(/(?:^|\s)(UNSAFE_ARCHIVE|ARCHIVE_LIMIT|INVALID_BACKUP|UNSAFE_STORAGE)(?:$|\s)/m)?.[1];
      status.job.reason=archiveError??(/^[A-Z][A-Z0-9_]{1,80}$/.test(error.message)?error.message:error.code==='ENOENT'?'FILE_MISSING':'OPERATION_FAILED');
      await inventory(await current().catch(()=>null)).catch(()=>{});
    }finally{
      if(managerStage&&!managerExchangeAttempted)await rm(managerStage,{recursive:true,force:true}).catch(()=>{});
      if(work&&!keepWork)await rm(work,{recursive:true,force:true}).catch(()=>{});
      if(operation==='upload')await unlink(join(inbox,id+'.tar.gz')).catch(()=>{});
      if(['update','install','restore','rollback'].includes(operation)) status.lastDeployment=status.job;
      if(isSandboxOp) status.lastSandboxJob=status.job;
      await persist();
    }
    return status.job;
  }
  async function consume(){
    await directory(inbox,owner,true);await directory(privateDir,owner);
    const path=join(inbox,'request.json'),claimed=join(privateDir,'request-'+randomUUID());
    // Remove the trigger before inspecting its content. A malformed request is consumed once.
    try{await rename(path,claimed);}catch(error){if(missing(error))return;throw error;}
    try{
      if(!config.enabled)return;
      const request=validateRequest(await readJson(claimed,2048,uid));
      await run(request);
    }catch(error){console.error('Management request rejected:',error.message);}
    finally{
      const entry=await lstat(claimed).catch(absent);
      if(entry?.isDirectory())await rmdir(claimed).catch(error=>{if(error.code!=='ENOTEMPTY')throw error;console.error('Nonempty invalid request left in quarantine.');});
      else await unlink(claimed).catch(absent);
    }
  }
  async function interrupted(){
    if(status.job?.result!=='running')return;
    status.job={...status.job,result:'failed',reason:'INTERRUPTED',finishedAt:new Date().toISOString(),...(SANDBOX_OPERATIONS.includes(status.job.operation)?{failedPhase:status.job.phase}:{})};
    if(['update','install','restore','rollback'].includes(status.job.operation))status.lastDeployment=status.job;
    if(SANDBOX_OPERATIONS.includes(status.job.operation))status.lastSandboxJob=status.job;
    await inventory(await current().catch(()=>null));
  }
  return {run,consume,inventory,current,interrupted,continueUpdate};
}

const isManageMainModule=typeof import.meta.main==='boolean'
  ?import.meta.main
  :Boolean(process.argv[1]&&!process.execArgv.some(a=>a==='-e'||a==='--eval'||a.startsWith('--eval=')||a==='-p'||a==='--print'||a.startsWith('--print='))&&(()=>{try{return realpathSync(resolve(process.argv[1]))===realpathSync(fileURLToPath(import.meta.url));}catch{return false;}})());

if(isManageMainModule){
  if(process.platform!=='linux'||process.getuid()!==0||process.argv.length!==3)throw Error('LOCAL_ROOT_REQUIRED');
  const config=await readJson(join(systemRoot,'management','config.json'),4096,0);
  {
    delete config.token;
    const file=await openFile('/etc/stardust/github-token',512,0).catch(absent);
    if(file){try{if(((await file.stat()).mode&0o077)!==0)throw Error('UNSAFE_GITHUB_TOKEN');config.token=(await file.readFile('utf8')).trim();}finally{await file.close();}}
  }
  if(!Number.isSafeInteger(config.uid)||config.uid<1||!Number.isSafeInteger(config.gid)||config.gid<1||typeof config.enabled!=='boolean'||
    !Number.isSafeInteger(config.retainVersions)||config.retainVersions<1||config.retainVersions>50||
    !Number.isSafeInteger(config.retainAutomaticBackups)||config.retainAutomaticBackups<1||config.retainAutomaticBackups>50 ||
    (config.token!==undefined&&!/^[A-Za-z0-9_]{20,256}$/.test(config.token)))throw Error('INVALID_LOCAL_CONFIGURATION');
  for(const path of [systemRoot,join(systemRoot,'releases'),join(systemRoot,'backups'),join(systemRoot,'management'),join(systemRoot,'management','private')])await directory(path);
  const operation=process.argv[2];
  let remote;
  if(operation==='install'&&process.env.STARDUST_INSTALL_LOCAL==='1'){
    remote=await localRelease(join(systemRoot,'management','private','install-release'),{
      sha:process.env.STARDUST_INSTALL_SHA,sequence:Number(process.env.STARDUST_INSTALL_SEQUENCE),
      sha256:process.env.STARDUST_INSTALL_DIGEST,size:Number(process.env.STARDUST_INSTALL_SIZE),
    });
  }
  const manager=await lifecycle({config,...(remote?{remote}:{})});
  if(operation==='consume')await manager.consume();
  else if(operation==='interrupted')await manager.interrupted();
  else if(operation==='enable'){const local=await readJson(join(systemRoot,'management','config.json'),4096,0);await atomicJson(join(systemRoot,'management','config.json'),{...local,enabled:true},0o600);}
  else if(operation==='inventory')await manager.inventory(await manager.current());
  else if(operation==='install'){
    const result=await manager.run({id:randomUUID(),operation});
    if(result.result==='failed')process.exitCode=1;
  }else throw Error('INVALID_OPERATION');
}
