import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root=await realpath(process.argv[2]);
const expected=JSON.parse(await readFile(join(root,'version.json'),'utf8'));
assert.deepEqual((await readdir(root)).sort(),['apps','lifecycle','node_modules','package.json','version.json']);
assert.deepEqual((await readdir(join(root,'lifecycle'))).sort(),['archive.py','files.mjs','manage.mjs','running-port.mjs']);
for(const required of [
  'apps/server/dist/sandbox-worker.js',
  'apps/server/dist/sandbox-preflight.js',
  'apps/web/dist/sandbox-ui.js',
  'apps/server/dist/sandbox/scripts/install-linux-runtime.sh',
  'apps/server/dist/sandbox/scripts/build-base-image.sh',
  'apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs',
  'apps/server/dist/sandbox/containers/sandbox-base/Containerfile',
  'apps/server/dist/sandbox/containers/sandbox-base/stardust-sandbox-hold',
  'apps/server/dist/sandbox/docs/sandbox-runtime-s1.md',
])await access(join(root,required));
for(const name of ['node_modules/typescript','node_modules/vite','apps/server/src','apps/web/src','.env','data','shared'])await assert.rejects(access(join(root,name)),{code:'ENOENT'});
const storage=await mkdtemp(join(tmpdir(),'stardust-release-smoke-'));
const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
const child=spawn(process.execPath,['--experimental-sqlite',join(root,'apps/server/dist/main.js')],{
  cwd:storage,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,STARDUST_HOST:'127.0.0.1',STARDUST_PORT:String(port),STARDUST_STORAGE_ROOT:storage},stdio:['ignore','pipe','pipe'],
});
let errorLog='';
child.stderr.on('data',chunk=>{errorLog=(errorLog+chunk).slice(-3000);});
child.stdout.resume();
try{
  const base=`http://127.0.0.1:${port}`;
  let health;
  for(let i=0;i<100&&child.exitCode===null;i++){
    try{health=await (await fetch(base+'/api/health',{signal:AbortSignal.timeout(700)})).json();break;}catch{await new Promise(resolve=>setTimeout(resolve,100));}
  }
  assert.equal(health?.runningSha,expected.sha,errorLog);
  assert.equal(health.status,'ok');
  assert.match(await (await fetch(base)).text(),/Stardust/);
  assert.equal((await fetch(base+'/management-ui.js')).status,200);
  assert.equal((await fetch(base+'/sandbox-ui.js')).status,200);
  const setup=await fetch(base+'/api/v1/setup/complete',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:'{}'});
  assert.equal(setup.status,200,await setup.text());
  assert.equal((await (await fetch(base+'/api/v1/setup/state')).json()).initialized,true);
  const {token}=await (await fetch(base+'/api/v1/control-session')).json();
  const sbxOverview=await fetch(base+'/api/v1/sandbox/overview',{headers:{'X-Stardust-Control-Token':token}});
  assert.equal(sbxOverview.status,200);
  assert.equal((await sbxOverview.json()).agentExposureEnabled,false);
  assert.ok((await readdir(storage)).includes('config.toml'));
  if(process.platform==='linux'&&process.getuid?.()!==0){
    const unixBase=(await access('/tmp').then(()=>'/tmp',()=>tmpdir()));
    const deploySim=await mkdtemp(join(unixBase,'sd-rel-sym-'));
    try{
      await mkdir(join(deploySim,'releases'),{recursive:true,mode:0o755});
      await symlink(root,join(deploySim,'releases',expected.sha),'dir');
      await symlink('releases/'+expected.sha,join(deploySim,'current'),'dir');
      const workerViaCurrent=join(deploySim,'current','apps','server','dist','sandbox-worker.js');
      const clientViaCurrent=join(deploySim,'current','apps','server','dist','sandbox-worker-client.js');

      const missingTok=spawnSync(process.execPath,['--experimental-sqlite',workerViaCurrent,'--token-file',join(deploySim,'missing.tok')],{encoding:'utf8',timeout:15000});
      assert.equal(missingTok.status,1,'Packaged sandbox-worker.js via current symlink must fail non-zero on missing token');

      const tokPath=join(deploySim,'ipc.token');
      await writeFile(tokPath,'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n',{mode:0o600});
      await chmod(tokPath,0o600);
      const sockDir=join(deploySim,'ipc');
      await mkdir(sockDir,{recursive:true,mode:0o750});
      const sockPath=join(sockDir,'worker.sock');
      const rtDir=join(deploySim,'rt');
      await mkdir(rtDir,{recursive:true,mode:0o700});

      const workerProc=spawn(process.execPath,[
        '--experimental-sqlite',workerViaCurrent,
        '--socket',sockPath,
        '--token-file',tokPath,
        '--runtime-root',rtDir,
        '--allowed-mount-parent',join(storage,'storage'),
        '--forbidden-core-root',storage,
      ],{stdio:['ignore','pipe','pipe']});
      try{
        for(let i=0;i<100&&workerProc.exitCode===null;i++){
          try{await access(sockPath);break;}catch{await new Promise(r=>setTimeout(r,50));}
        }
        await new Promise(r=>setTimeout(r,350));
        assert.equal(workerProc.exitCode,null,'Packaged sandbox-worker.js via current symlink must stay alive');
        const {WorkerSandboxRuntimeClient}=await import(pathToFileURL(clientViaCurrent).href);
        const wClient=new WorkerSandboxRuntimeClient({durableRuntimeRoot:storage,socketPath:sockPath,tokenFilePath:tokPath,coreSha:expected.sha});
        const wCaps=await wClient.probe({mode:'lightweight'});
        assert.equal(wCaps.workerBridge.connected,true);
        assert.equal(wCaps.workerBridge.workerSha,expected.sha);
      }finally{
        if(workerProc.exitCode===null&&workerProc.signalCode===null){workerProc.kill('SIGTERM');await once(workerProc,'exit');}
      }
    }finally{
      await rm(deploySim,{recursive:true,force:true,maxRetries:8,retryDelay:100});
    }
  }
  console.log('Standalone Stardust package started, served WebUI, and initialized isolated storage.');
}finally{
  if(child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}
  await rm(storage,{recursive:true,force:true,maxRetries:8,retryDelay:100});
}
