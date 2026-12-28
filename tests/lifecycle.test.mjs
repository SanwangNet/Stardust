import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canRollback, exchangeManager, lifecycle, localRelease, parseSystemdProperties, prepareManager, retainedVersions, validateRequest } from '../scripts/lifecycle/manage.mjs';
import { digest, managerVersion, releases, version } from '../scripts/lifecycle/files.mjs';
import { createManagement } from '../apps/server/dist/management.js';
import { createStardustServer } from '../apps/server/dist/app.js';

const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', a='a'.repeat(40), b='b'.repeat(40), c='c'.repeat(40);
const release=(sha,sequence,dataFormat=1)=>({format:1,sha,sequence,version:'0.1.0',dataFormat,platform:'linux-x64',node:24,manager:1});
const archiveHelper=fileURLToPath(new URL('../scripts/lifecycle/archive.py',import.meta.url));
const python=process.env.STARDUST_TEST_PYTHON ?? (process.platform==='linux'?'/usr/bin/python3':null);
const previousRelease='0945dae02b06a7d1caaec287f9b144b5c27fbce4';
const managerNames=['manage.mjs','files.mjs','running-port.mjs','archive.py'];

test('manager metadata is backward-compatible and validates bundled and minimum versions together',()=>{
  assert.deepEqual(version(release(a,1)),release(a,1));
  const meta={...release(b,2),managerVersion,minManagerVersion:1};
  assert.deepEqual(version(meta),meta);
  for(const fields of [{minManagerVersion:undefined},{managerVersion:null},{minManagerVersion:0},{minManagerVersion:managerVersion+1}]){
    assert.throws(()=>version({...meta,...fields}),/INVALID_RELEASE/);
  }
});
test('systemd properties retain equals signs in environment values',()=>{
  assert.deepEqual(parseSystemdProperties('User=stardust\r\nEnvironment=STARDUST_STORAGE_ROOT=/opt/stardust/shared OTHER=a=b\r\nEnvironmentFiles=\r\n'),{
    User:'stardust',Environment:'STARDUST_STORAGE_ROOT=/opt/stardust/shared OTHER=a=b',EnvironmentFiles:''
  });
});
async function temp(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'stardust-lifecycle-')));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  return root;
}

test('atomic JSON preserves explicit modes under umask 0077, including replacements', {skip:process.platform!=='linux'}, async t=>{
  const root=await temp(t), moduleUrl=new URL('../scripts/lifecycle/files.mjs',import.meta.url).href;
  await chmod(root,0o750);
  const script=`import {atomicJson} from ${JSON.stringify(moduleUrl)};
    process.umask(0o077);
    const gid=process.getuid()===0?process.getgid():undefined;
    await atomicJson(process.argv[1],{format:1,revision:1},0o640,gid);
    await atomicJson(process.argv[1],{format:1,revision:2},0o640,gid);
    await atomicJson(process.argv[2],{private:true},0o600);`;
  const status=join(root,'status.json'), config=join(root,'config.json');
  execFileSync(process.execPath,['--input-type=module','-e',script,status,config]);
  assert.equal((await stat(status)).mode&0o777,0o640);
  assert.equal((await stat(config)).mode&0o777,0o600);
  assert.equal(JSON.parse(await readFile(status,'utf8')).revision,2);
  if(process.getuid()===0){
    const bytes=execFileSync(process.execPath,['-e','process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"))',status],{uid:65534,gid:process.getgid()});
    assert.equal(JSON.parse(bytes.toString()).revision,2);
  }
});

test('management accepts only fixed operations with typed immutable identifiers',()=>{
  assert.deepEqual(validateRequest({id,operation:'rollback',target:a}),{id,operation:'rollback',target:a});
  for(const value of [
    {id,operation:'update',target:'https://example.com/anything'},
    {id,operation:'backup',path:'/opt/stardust/shared'},
    {id,operation:'delete',backup:'../shared'},
    {id,operation:'shell'}, {id:[id],operation:'check'}, {id,operation:'update',target:[a]},
  ])assert.throws(()=>validateRequest(value),/INVALID_REQUEST/);
  assert.equal(canRollback(null,release(a,1)),false);
  assert.equal(canRollback(release(a,1,2),release(b,2)),false);
  assert.equal(canRollback(release(a,1),release(b,2)),true);
  assert.deepEqual(retainedVersions([release(a,1),release(b,2),release(c,3)],a,2).map(v=>v.sha),[b]);
});

test('release checks use published assets and keep tokens off redirected downloads',async()=>{
  const manifest={...release(a,2),archive:'stardust-linux-x64.tar.gz',size:4,sha256:b.padEnd(64,'b'),message:'published'};
  const assets=[{name:manifest.archive,state:'uploaded',id:2,size:4},{name:'stardust-release.json',state:'uploaded',id:3}];
  const record={draft:false,prerelease:false,published_at:'2026-01-01',assets,tag_name:'main-2-'+a};
  let download=false;
  const remote=releases('private-test-token',async(url,options)=>{
    const href=String(url);
    if(href.includes('release-assets.githubusercontent.com')){
      assert.equal(options.headers,undefined);
      download=true;return Response.json(manifest);
    }
    assert.equal(options.headers.Authorization,'Bearer private-test-token');
    if(href.endsWith('per_page=30'))return Response.json([{...record,draft:true,tag_name:'main-3-'+b},record,{...record,assets:[],tag_name:'main-4-'+c}]);
    assert.ok(href.endsWith('/assets/3'));
    return new Response('',{status:302,headers:{Location:'https://release-assets.githubusercontent.com/asset'}});
  });
  assert.equal((await remote.latest()).sha,a);
  assert.equal(download,true);
});

test('release requests retry temporary network failures but not HTTP errors',async()=>{
  const reset=()=>new TypeError('fetch failed',{cause:Object.assign(new Error('reset'),{code:'ECONNRESET'})});
  let calls=0;
  const recovered=releases(null,async()=>{if(++calls<3)throw reset();return Response.json([]);});
  await assert.rejects(recovered.latest(),/NO_PUBLISHED_RELEASE/);
  assert.equal(calls,3);
  calls=0;
  await assert.rejects(releases(null,async()=>{calls++;throw reset();}).latest(),/NETWORK_RESET/);
  assert.equal(calls,3);
  calls=0;
  await assert.rejects(releases(null,async()=>{calls++;return new Response('',{status:403});}).latest(),/GITHUB_HTTP_403/);
  assert.equal(calls,1);
  await assert.rejects(releases(null,async()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('TLS'),{code:'CERT_HAS_EXPIRED'})});}).latest(),/NETWORK_REQUEST_FAILED/);
});

test('download retries a broken response body and removes partial data',async t=>{
  const root=await temp(t),target=join(root,'package');
  const {createHash}=await import('node:crypto');
  let calls=0;
  const remote=releases(null,async()=>{
    calls++;
    if(calls===1)return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('partial'));controller.error(Object.assign(new Error('reset'),{code:'ECONNRESET'}));}}));
    return new Response('fixture');
  });
  await remote.download({assetId:1,size:7,sha256:createHash('sha256').update('fixture').digest('hex')},target);
  assert.equal(calls,2);
  assert.equal(await readFile(target,'utf8'),'fixture');
  assert.deepEqual(await import('node:fs/promises').then(fs=>fs.readdir(root)),['package']);
});

test('Core queues fixed requests through the filesystem, rejects cross-origin writes and gates downloads',async t=>{
  const root=await temp(t);
  await mkdir(join(root,'management','inbox'),{recursive:true});
  await mkdir(join(root,'backups'));
  await writeFile(join(root,'management','status.json'),JSON.stringify({format:1,job:null,versions:[],backups:[],latest:null}),{mode:0o600});
  await writeFile(join(root,'backups',id+'.tar.gz'),'private',{mode:0o600});
  const owner=process.getuid?.() ?? 0;
  const management=createManagement(true,root,owner);
  const setup={getInitializationState:()=>({initialized:true}),getSetupConfig:()=>({web:{title:'Stardust'}})};
  const extensions={restore:async()=>{},shutdown:async()=>{},availableTools:()=>[]};
  const app=createStardustServer({management,setupService:setup,extensionManager:extensions});
  app.listen(0,'127.0.0.1');await once(app,'listening');
  t.after(()=>{app.closeAllConnections();return new Promise(resolve=>app.close(resolve));});
  const origin='http://127.0.0.1:'+app.address().port;
  const post=(body,source=origin)=>fetch(origin+'/api/v1/management/request',{method:'POST',headers:{Origin:source,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post({operation:'check',url:'https://example.com'})).status,400);
  assert.equal((await post({operation:'backup'},'http://example.com')).status,403);
  const queued=await post({operation:'backup'});
  assert.equal(queued.status,202);
  assert.deepEqual(JSON.parse(await readFile(join(root,'management','inbox','request.json'),'utf8')),{operation:'backup',id:(await queued.json()).id});
  assert.equal((await post({operation:'backup'})).status,409);
  await import('node:fs/promises').then(fs=>fs.unlink(join(root,'management','inbox','request.json')));
  const uploaded=await fetch(origin+'/api/v1/management/upload',{method:'POST',headers:{Origin:origin,'Content-Type':'application/gzip'},body:'fixture'});
  assert.equal(uploaded.status,202);
  const uploadId=(await uploaded.json()).id;
  assert.equal(await readFile(join(root,'management','inbox',uploadId+'.tar.gz'),'utf8'),'fixture');
  assert.equal(await (await fetch(origin+'/api/v1/management/backups/'+id)).text(),'private');
  await assert.rejects(createManagement(false,root,owner).download(id),/MANAGEMENT_DISABLED/);
});

test('archive helper preserves ordinary backups and rejects escaping paths and links',{skip:!python},async t=>{
  const root=await temp(t),shared=join(root,'shared'),archive=join(root,'safe.tar.gz'),output=join(root,'out');
  await mkdir(shared);await mkdir(output);await writeFile(join(shared,'.env'),'SECRET=fixture');
  await writeFile(join(root,'backup.json'),JSON.stringify({format:2,version:a,dataFormat:1,createdAt:'2026-01-01'}));
  execFileSync(python,['-I',archiveHelper,'backup',archive,shared,join(root,'backup.json')]);
  execFileSync(python,['-I',archiveHelper,'extract',archive,output,'backup']);
  assert.equal(await readFile(join(output,'shared','.env'),'utf8'),'SECRET=fixture');
  const bad=join(root,'unsafe.tar.gz');
  const create="import tarfile,sys; f=tarfile.open(sys.argv[1],'w:gz'); i=tarfile.TarInfo(sys.argv[2]); i.type=tarfile.SYMTYPE if sys.argv[3]=='link' else tarfile.REGTYPE; i.linkname='../../outside'; f.addfile(i); f.close()";
  for(const [path,mode] of [['shared/../../outside','file'],['shared/link','link'],['/shared/file','file']]){
    execFileSync(python,['-I','-c',create,bad,path,mode]);
    const result=await import('node:child_process').then(({spawnSync})=>spawnSync(python,['-I',archiveHelper,'extract',bad,output,'backup'],{encoding:'utf8'}));
    assert.equal(result.status,1);
    assert.match(result.stderr,/UNSAFE_ARCHIVE/);
  }
});

test('package extraction accepts only the four lifecycle manager files', {skip:!python}, async t=>{
  const root=await temp(t), archive=join(root,'package.tar.gz'), output=join(root,'out');await mkdir(output);
  const create="import io,sys,tarfile; f=tarfile.open(sys.argv[1],'w:gz'); n='lifecycle/'+sys.argv[2]; i=tarfile.TarInfo(n); i.size=1; f.addfile(i,io.BytesIO(b'x')); f.close()";
  execFileSync(python,['-I','-c',create,archive,'manage.mjs']);
  execFileSync(python,['-I',archiveHelper,'extract',archive,output,'package']);
  assert.equal(await readFile(join(output,'lifecycle','manage.mjs'),'utf8'),'x');
  await rm(archive);await rm(output,{recursive:true});await mkdir(output);
  execFileSync(python,['-I','-c',create,archive,'extra.mjs']);
  assert.throws(()=>execFileSync(python,['-I',archiveHelper,'extract',archive,output,'package'],{stdio:'pipe'}));
});

test('manager-only extraction validates the entire archive and writes only the whitelist and metadata', {skip:!python}, async t=>{
  const root=await temp(t),archive=join(root,'package.tar.gz'),out=join(root,'out');
  const create=`
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as archive:
    for name in ["lifecycle/manage.mjs", "lifecycle/files.mjs", "lifecycle/running-port.mjs",
                 "lifecycle/archive.py", "version.json", "package.json", "apps/server/dist/main.js",
                 "apps/web/dist/index.html", "node_modules/@iarna/toml/package.json",
                 "node_modules/@tencent-connect/qqbot-nodejs/package.json"]:
        entry = tarfile.TarInfo(name)
        entry.size = 1
        archive.addfile(entry, io.BytesIO(b"x"))
    if sys.argv[2] == "unsafe":
        entry = tarfile.TarInfo("apps/server/dist/symlink")
        entry.type = tarfile.SYMTYPE
        entry.linkname = "/etc/shadow"
        archive.addfile(entry)
`;
  await mkdir(out);
  execFileSync(python,['-I','-c',create,archive,'safe']);
  execFileSync(python,['-I',archiveHelper,'extract',archive,out,'manager']);
  assert.deepEqual((await readdir(out)).sort(),['lifecycle','package.json','version.json']);
  assert.deepEqual((await readdir(join(out,'lifecycle'))).sort(),[...managerNames].sort());
  const rejected=join(root,'rejected');
  await mkdir(rejected);
  execFileSync(python,['-I','-c',create,archive,'unsafe']);
  assert.throws(()=>execFileSync(python,['-I',archiveHelper,'extract',archive,rejected,'manager'],{stdio:'pipe'}),
    error=>/UNSAFE_ARCHIVE/.test(error.stderr.toString()));
});

test('release archive includes its matching lifecycle manager', async t=>{
  const root=await temp(t),stage=join(root,'stage'),output=join(root,'output');
  await mkdir(join(stage,'apps','server'),{recursive:true});await mkdir(join(stage,'node_modules'),{recursive:true});
  await writeFile(join(stage,'apps','server','fixture'),'fixture');await writeFile(join(stage,'node_modules','fixture'),'fixture');
  await writeFile(join(stage,'package.json'),JSON.stringify({version:'0.1.0'}));
  const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/package-release.mjs',import.meta.url)),stage,output],{env:{...process.env,GITHUB_SHA:sha,GITHUB_RUN_NUMBER:'1'}});
  const entries=execFileSync('tar',['-tzf',join(output,'stardust-linux-x64.tar.gz')],{encoding:'utf8'}).split(/\r?\n/);
  for(const name of ['manage.mjs','files.mjs','running-port.mjs','archive.py']){
    assert.ok(entries.includes('lifecycle/'+name));
    assert.deepEqual(execFileSync('tar',['-xOzf',join(output,'stardust-linux-x64.tar.gz'),'lifecycle/'+name]),await readFile(new URL('../scripts/lifecycle/'+name,import.meta.url)));
  }
  const manifest=JSON.parse(await readFile(join(output,'stardust-release.json'),'utf8'));
  assert.equal(manifest.manager,1);
  assert.equal(manifest.managerVersion,managerVersion);
  assert.equal(manifest.minManagerVersion,1);
  assert.deepEqual(version(manifest),JSON.parse(execFileSync('tar',['-xOzf',join(output,'stardust-linux-x64.tar.gz'),'version.json'],{encoding:'utf8'})));
  const installer=await readFile(join(output,'install.sh'),'utf8');
  assert.match(installer,new RegExp('STARDUST_INSTALLER_SHA='+sha));
  assert.match(installer,new RegExp('STARDUST_INSTALLER_DIGEST='+manifest.sha256));
});

test('real Linux files: local release validates installer identity, size and content before installation',{skip:process.platform==='linux'&&process.getuid()!==0},async t=>{
  const root=await temp(t),archive=join(root,'stardust-linux-x64.tar.gz');
  const {createHash}=await import('node:crypto');
  const sha256=createHash('sha256').update('fixture').digest('hex');
  const meta={...release(a,2),archive:'stardust-linux-x64.tar.gz',size:7,sha256};
  const identity={sha:a,sequence:2,sha256,size:7};
  await writeFile(archive,'fixture');await writeFile(join(root,'stardust-release.json'),JSON.stringify(meta));
  const remote=await localRelease(root,identity);
  const target=await remote.latest();await remote.download(target,join(root,'copied'));
  assert.equal(await readFile(join(root,'copied'),'utf8'),'fixture');
  await assert.rejects(localRelease(root,{...identity,sequence:3}),/INVALID_LOCAL_RELEASE/);
  await writeFile(archive,'invalid');
  await assert.rejects(remote.download(target,join(root,'bad')),/PACKAGE_CHECKSUM_MISMATCH/);
});

test('real Linux files: failed manager preparation or exchange keeps the active manager', {skip:process.platform!=='linux'||process.getuid()!==0}, async t=>{
  const root=await temp(t),source=join(root,'source'),active=join(root,'active');
  await mkdir(source);await mkdir(active);await writeFile(join(active,'marker'),'running');
  const names=['manage.mjs','files.mjs','running-port.mjs','archive.py'];
  for(const name of names)await writeFile(join(source,name),await readFile(new URL('../scripts/lifecycle/'+name,import.meta.url)));
  const assertSafeFixtures=async()=>{
    for(const name of names){
      const info=await lstat(join(source,name));
      assert.equal(info.isFile(),true,`${name}: not a regular file`);
      assert.equal(info.uid,0,`${name}: owner must be root`);
      assert.equal(info.gid,process.getgid(),`${name}: unexpected group`);
      assert.equal(info.nlink,1,`${name}: unexpected link count`);
      assert.ok(info.size>0&&info.size<=1024*1024,`${name}: invalid size ${info.size}`);
    }
  };
  await assertSafeFixtures();
  await chown(join(source,'manage.mjs'),65534,65534);
  await assert.rejects(prepareManager(source,active),/UNSAFE_FILE/);
  await chown(join(source,'manage.mjs'),0,process.getgid());
  await assertSafeFixtures();
  await writeFile(join(source,'files.mjs'),'export {');
  await assert.rejects(prepareManager(source,active),error=>{assert.match(error.stderr,/SyntaxError/);return true;});
  assert.equal(await readFile(join(active,'marker'),'utf8'),'running');
  assert.deepEqual((await readdir(root)).sort(),['active','source']);
  await writeFile(join(source,'files.mjs'),await readFile(new URL('../scripts/lifecycle/files.mjs',import.meta.url)));
  await assertSafeFixtures();
  const stage=await prepareManager(source,active);
  await assert.rejects(exchangeManager(stage,join(root,'missing')));
  assert.equal(await readFile(join(active,'marker'),'utf8'),'running');
  await exchangeManager(stage,active);
  assert.equal(await readFile(join(stage,'marker'),'utf8'),'running');
  assert.match(await readFile(join(active,'manage.mjs'),'utf8'),/prepareManager/);
});

test('real Linux files: previous published manager installs the bridge, backs up data and keeps the new manager on restore',{skip:process.platform!=='linux'||process.getuid()!==0},async t=>{
  const root=await temp(t);
  for(const path of ['releases','backups','shared','management','management/private','management/inbox'])await mkdir(join(root,path),{mode:0o700});
  const shared=join(root,'shared','.env');
  await writeFile(shared,'original');
  await mkdir(join(root,'releases',a),{mode:0o755});
  await writeFile(join(root,'releases',a,'version.json'),JSON.stringify(release(a,1)));
  const managerCode=join(root,'manager');await mkdir(managerCode);await writeFile(join(managerCode,'old-marker'),'old');
  for(const name of managerNames)await writeFile(join(managerCode,name),execFileSync('git',['show',previousRelease+':scripts/lifecycle/'+name]));
  const previous=await import(pathToFileURL(join(managerCode,'manage.mjs')).href);
  await symlink('releases/'+a,join(root,'current'));
  const operations=[],archive=(...args)=>execFileSync(python,['-I',archiveHelper,...args]);
  let active=true, newest={...release(b,2,2),managerVersion,minManagerVersion:1};
  const remote={latest:async()=>newest,download:async(target,path)=>{
    const staging=join(root,'payload-'+target.sequence);await mkdir(staging);
    for(const item of ['apps/server/dist/main.js','apps/web/dist/index.html','node_modules/@iarna/toml/package.json','node_modules/@tencent-connect/qqbot-nodejs/package.json']){
      await mkdir(join(staging,item,'..'),{recursive:true});
      await writeFile(join(staging,item),'fixture');
    }
    await mkdir(join(staging,'lifecycle'));
    for(const name of ['manage.mjs','files.mjs','running-port.mjs','archive.py'])await copyFile(new URL('../scripts/lifecycle/'+name,import.meta.url),join(staging,'lifecycle',name));
    await writeFile(join(staging,'version.json'),JSON.stringify(target));
    await writeFile(join(staging,'package.json'),JSON.stringify({version:target.version}));
    execFileSync('tar',['-czf',path,'-C',staging,'apps','node_modules','lifecycle','version.json','package.json']);
  }};
  const control=async(command)=>{
    if(command==='stop'){active=false;operations.push('stop');return {stdout:''};}
    if(command==='start'){active=true;operations.push('start');return {stdout:''};}
    return {stdout:[`WorkingDirectory=${root}/current`,`Environment=STARDUST_STORAGE_ROOT=${root}/shared`,'User=stardust','Group=stardust','KillMode=control-group','Delegate=no','ActiveState=inactive','MainPID=0'].join('\n')};
  };
  const options={root,managerCode,config:{uid:0,gid:0,enabled:true,retainVersions:3,retainAutomaticBackups:3},remote,control,
    extract:(...args)=>{if(args[0]==='backup')assert.equal(active,false);return archive(...args);},verifyHealth:async sha=>{assert.equal(await readlink(join(root,'current')),'releases/'+sha);if(sha===b)assert.equal(await readFile(join(managerCode,'old-marker'),'utf8'),'old');}};
  // The old manifest parser strips new fields before passing release metadata to the updater.
  const legacyFiles=await import(pathToFileURL(join(managerCode,'files.mjs')).href);
  const old=await previous.lifecycle({...options,remote:{...remote,latest:async()=>legacyFiles.version(newest),
    download:(_target,path)=>remote.download(newest,path)}});
  assert.equal((await old.run({id,operation:'update',target:b})).result,'success');
  assert.match(await readFile(join(managerCode,'manage.mjs'),'utf8'),/prepareManager/);
  const retained=(await readdir(root)).filter(name=>name.startsWith('.stardust-lifecycle-'));
  assert.equal(retained.length,1);
  assert.equal(await readFile(join(root,retained[0],'old-marker'),'utf8'),'old');
  assert.equal(await readFile(shared,'utf8'),'original');
  assert.deepEqual(operations,['stop','start']);
  const manager=await lifecycle(options);
  assert.equal((await manager.run({id,operation:'rollback',target:a})).reason,'INCOMPATIBLE_ROLLBACK');
  const status=JSON.parse(await readFile(join(root,'management','status.json'),'utf8'));
  assert.equal(status.backups[0].kind,'automatic');
  await writeFile(shared,'later');
  assert.equal((await manager.run({id,operation:'restore',backup:status.backups[0].id})).result,'success');
  assert.match(await readFile(join(managerCode,'manage.mjs'),'utf8'),/prepareManager/);
  assert.equal((await readdir(root)).filter(name=>name.startsWith('.stardust-lifecycle-')).length,1);
  assert.equal(await readFile(shared,'utf8'),'original');
  assert.equal(await readlink(join(root,'current')),'releases/'+a);
  const after=JSON.parse(await readFile(join(root,'management','status.json'),'utf8'));
  assert.equal(after.backups.some(x=>x.kind==='safety'),true);
});

test('real Linux files: cross-version update uses a single verified archive and the new manager under the same job', {skip:process.platform!=='linux'||process.getuid()!==0}, async t=>{
  const root=await temp(t),managerCode=join(root,'manager'),staging=join(root,'payload'),archive=join(root,'package.tar.gz');
  const statusPath=join(root,'management','status.json');
  for(const path of ['releases/'+a,'backups','shared','management/private','manager','payload/lifecycle'])await mkdir(join(root,path),{recursive:true,mode:0o700});
  await writeFile(join(root,'releases',a,'version.json'),JSON.stringify(release(a,1)));
  await symlink('releases/'+a,join(root,'current'));
  await writeFile(join(root,'shared','.env'),'preserved');
  await writeFile(join(managerCode,'previous'),'old');
  const target={...release(c,4),manager:2,managerVersion:managerVersion+2,minManagerVersion:managerVersion+2};
  for(const name of managerNames){
    const source=await readFile(new URL('../scripts/lifecycle/'+name,import.meta.url),'utf8');
    await writeFile(join(staging,'lifecycle',name),name==='files.mjs'
      ? source.replace('export const managerVersion='+managerVersion+';', 'export const managerVersion='+target.managerVersion+';') : source);
  }
  for(const item of ['apps/server/dist/main.js','apps/web/dist/index.html','node_modules/@iarna/toml/package.json','node_modules/@tencent-connect/qqbot-nodejs/package.json']){
    await mkdir(dirname(join(staging,item)),{recursive:true});
    await writeFile(join(staging,item),'fixture');
  }
  await writeFile(join(staging,'version.json'),JSON.stringify(target));
  await writeFile(join(staging,'package.json'),JSON.stringify({version:target.version}));
  const pack=async()=>{
    execFileSync('tar',['--format=ustar','-czf',archive,'-C',staging,'apps','node_modules','lifecycle','version.json','package.json']);
    return {size:(await stat(archive)).size,sha256:await digest(archive)};
  };
  const published={...target,...await pack()};
  let downloads=0, stops=0;
  const operations=[];
  const readStatus=async()=>JSON.parse(await readFile(statusPath,'utf8'));
  const options={root,managerCode,config:{uid:0,gid:0,enabled:true,retainVersions:3,retainAutomaticBackups:3},
    remote:{latest:async()=>published,download:async(_target,path)=>{downloads++;await copyFile(archive,path);}},
    control:async action=>{
      if(action==='stop'){
        stops++;
        const status=await readStatus();
        assert.equal(status.job.id,id);
        assert.equal(status.managerVersion,target.managerVersion);
        assert.equal(status.job.phase,'STOP');
        assert.match(await readFile(join(managerCode,'files.mjs'),'utf8'),new RegExp('managerVersion='+target.managerVersion+';'));
      }
      operations.push(action);
      return {stdout:[`WorkingDirectory=${root}/current`,`Environment=STARDUST_STORAGE_ROOT=${root}/shared`,'User=stardust','Group=stardust','KillMode=control-group','Delegate=no','ActiveState=inactive','MainPID=0'].join('\n')};
    },verifyHealth:async sha=>assert.equal(await readlink(join(root,'current')),'releases/'+sha)};
  const manager=await lifecycle(options);
  published.sha256='0'.repeat(64);
  assert.equal((await manager.run({id,operation:'update',target:c})).reason,'PACKAGE_CHECKSUM_MISMATCH');
  assert.equal(await readFile(join(managerCode,'previous'),'utf8'),'old');
  assert.equal(stops,0);
  const entry=join(staging,'lifecycle','manage.mjs');
  const validEntry=await readFile(entry,'utf8');
  await writeFile(entry,'export const lifecycle = async () => ({});');
  Object.assign(published,await pack());
  assert.equal((await manager.run({id,operation:'update',target:c})).reason,'MANAGER_HANDOFF_FAILED');
  assert.equal(await readFile(join(managerCode,'previous'),'utf8'),'old');
  assert.equal((await readStatus()).managerVersion,managerVersion);
  assert.equal(await readlink(join(root,'current')),'releases/'+a);
  assert.equal(stops,0);
  await writeFile(entry,validEntry);
  Object.assign(published,await pack());
  assert.equal((await manager.run({id,operation:'update',target:c})).result,'success');
  assert.equal(downloads,3);
  assert.equal(stops,1);
  assert.equal(operations.filter(action=>action==='start').length,1);
  const status=await readStatus();
  assert.equal(status.job.id,id);
  assert.equal(status.lastDeployment.targetSha,c);
  assert.equal(status.managerVersion,target.managerVersion);
  assert.equal(status.backups.length,1);
  assert.equal(await readFile(join(root,'shared','.env'),'utf8'),'preserved');
  const retained=(await readdir(root)).filter(name=>name.startsWith('.stardust-lifecycle-'));
  const previous=await Promise.all(retained.map(name=>readFile(join(root,name,'previous'),'utf8').catch(()=>null)));
  assert.ok(previous.includes('old'));
});

test('real Linux files: update and manual backup fail with ARCHIVE_LIMIT without creating unrestorable backups',{skip:process.platform!=='linux'||process.getuid()!==0},async t=>{
  const root=await temp(t);
  for(const path of ['releases','backups','shared','management','management/private','management/inbox'])await mkdir(join(root,path),{mode:0o700});
  await writeFile(join(root,'shared','.env'),'original');
  await mkdir(join(root,'releases',a),{mode:0o755});
  await writeFile(join(root,'releases',a,'version.json'),JSON.stringify(release(a,1,2)));
  await mkdir(join(root,'releases',b),{mode:0o755});
  await writeFile(join(root,'releases',b,'version.json'),JSON.stringify(release(b,2,2)));
  await symlink('releases/'+a,join(root,'current'));
  let active=true;
  const control=async(command)=>{
    if(command==='stop'){active=false;return {stdout:''};}
    if(command==='start'){active=true;return {stdout:''};}
    return {stdout:[`WorkingDirectory=${root}/current`,`Environment=STARDUST_STORAGE_ROOT=${root}/shared`,'User=stardust','Group=stardust','KillMode=control-group','Delegate=no','ActiveState=inactive','MainPID=0'].join('\n')};
  };
  const manager=await lifecycle({
    root,
    managerCode:null,
    config:{uid:0,gid:0,enabled:true,retainVersions:3,retainAutomaticBackups:3},
    remote:{latest:async()=>release(b,2,2),download:async()=>{}},
    control,
    extract:async(op)=>{
      if(op==='backup'){
        const err=new Error('Command failed');
        err.stderr='ValueError ARCHIVE_LIMIT\n';
        throw err;
      }
    },
    verifyHealth:async()=>{},
  });
  const updateJob=await manager.run({id,operation:'update',target:b});
  assert.equal(updateJob.result,'failed');
  assert.equal(updateJob.reason,'ARCHIVE_LIMIT');
  assert.equal(active,true);
  assert.equal(await readlink(join(root,'current')),'releases/'+a);
  const backupJob=await manager.run({id,operation:'backup'});
  assert.equal(backupJob.result,'failed');
  assert.equal(backupJob.reason,'ARCHIVE_LIMIT');
  assert.equal(active,true);
  const status=JSON.parse(await readFile(join(root,'management','status.json'),'utf8'));
  assert.equal(status.backups.length,0);
});
