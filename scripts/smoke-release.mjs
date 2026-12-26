// @ts-check
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const rootArg=process.argv[2];
assert.ok(rootArg,'USAGE: node scripts/smoke-release.mjs UNPACKED_ROOT');
const root=await realpath(rootArg);
/** @type {{ format: number; sha: string; sequence: number; version: string }} */
const expected=JSON.parse(await readFile(join(root,'version.json'),'utf8'));
assert.deepEqual((await readdir(root)).sort(),['apps','lifecycle','node_modules','package.json','version.json']);
assert.deepEqual((await readdir(join(root,'lifecycle'))).sort(),['archive.py','files.mjs','manage.mjs','running-port.mjs']);
for(const required of [
  'apps/server/dist/verify-linux-scheduler.mjs',
  'apps/server/dist/sandbox-worker.js',
  'apps/server/dist/sandbox-preflight.js',
  'apps/web/dist/sandbox-ui.js',
  'apps/web/dist/sandbox-scheduler-ui.js',
  'apps/server/dist/sandbox/scripts/install-linux-runtime.sh',
  'apps/server/dist/sandbox/scripts/build-base-image.sh',
  'apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs',
  'apps/server/dist/sandbox/scripts/verify-linux-worker-unit.mjs',
  'apps/server/dist/sandbox/containers/sandbox-base/Containerfile',
  'apps/server/dist/sandbox/containers/sandbox-base/stardust-sandbox-hold',
  'apps/server/dist/sandbox/docs/sandbox-runtime-s1.md',
])await access(join(root,required));
for(const name of ['node_modules/typescript','node_modules/vite','apps/server/src','apps/web/src','.env','data','shared'])await assert.rejects(access(join(root,name)),{code:'ENOENT'});
const storage=await mkdtemp(join(tmpdir(),'stardust-release-smoke-'));
const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
const probeAddr=probe.address();assert.ok(probeAddr&&typeof probeAddr==='object');
const port=probeAddr.port;await new Promise(resolve=>probe.close(()=>resolve(undefined)));
const child=spawn(process.execPath,['--experimental-sqlite',join(root,'apps/server/dist/main.js')],{
  cwd:storage,env:{PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}),STARDUST_HOST:'127.0.0.1',STARDUST_PORT:String(port),STARDUST_STORAGE_ROOT:storage},stdio:['ignore','pipe','pipe'],
});
let errorLog='';
child.stderr.on('data',chunk=>{errorLog=(errorLog+chunk).slice(-3000);});
child.stdout.resume();
try{
  const base=`http://127.0.0.1:${port}`;
  /** @type {{ status?: string; runningSha?: string } | undefined} */
  let health;
  for(let i=0;i<100&&child.exitCode===null;i++){
    try{health=/** @type {{ status?: string; runningSha?: string }} */(await (await fetch(base+'/api/health',{signal:AbortSignal.timeout(700)})).json());break;}catch{await new Promise(resolve=>setTimeout(resolve,100));}
  }
  assert.equal(health?.runningSha,expected.sha,errorLog);
  assert.equal(health?.status,'ok');
  assert.match(await (await fetch(base)).text(),/Stardust/);
  assert.equal((await fetch(base+'/management-ui.js')).status,200);
  assert.equal((await fetch(base+'/sandbox-ui.js')).status,200);
  assert.equal((await fetch(base+'/sandbox-scheduler-ui.js')).status,200);
  const setup=await fetch(base+'/api/v1/setup/complete',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:'{}'});
  assert.equal(setup.status,200,await setup.text());
  const setupState=/** @type {{ initialized?: boolean }} */(await (await fetch(base+'/api/v1/setup/state')).json());
  assert.equal(setupState.initialized,true);
  const {token}=/** @type {{ token: string }} */(await (await fetch(base+'/api/v1/control-session')).json());
  const sbxOverview=await fetch(base+'/api/v1/sandbox/overview',{headers:{'X-Stardust-Control-Token':token}});
  assert.equal(sbxOverview.status,200);
  const overviewBody=/** @type {import('../apps/server/src/sandbox-api.js').SandboxOverviewResponse} */(await sbxOverview.json());
  assert.equal(overviewBody.agentExposureEnabled,false);
  const sbxScheduler=await fetch(base+'/api/v1/sandbox/scheduler',{headers:{'X-Stardust-Control-Token':token}});
  assert.equal(sbxScheduler.status,200);
  const extRes=await fetch(base+'/api/v1/extensions');
  assert.equal(extRes.status,200);
  const extBody=/** @type {{ extensions: { id: string; bundled: boolean; builtin: boolean; installed: boolean; enabled: boolean; tools?: { name: string; approvalPolicy: string }[]; skills?: { id: string; version: string }[] }[] }} */(await extRes.json());
  assert.deepEqual(extBody.extensions.map(e=>e.id),['web-chat','qq-bot','sandbox']);
  const packagedSandbox=extBody.extensions.find(e=>e.id==='sandbox');
  assert.deepEqual(packagedSandbox&&{bundled:packagedSandbox.bundled,builtin:packagedSandbox.builtin,installed:packagedSandbox.installed,enabled:packagedSandbox.enabled},{bundled:true,builtin:false,installed:false,enabled:false});
  assert.deepEqual(packagedSandbox?.tools?.map(t=>[t.name,t.approvalPolicy]),[
    ['sandbox_status','automatic'],
    ['sandbox_list','automatic'],
    ['sandbox_create','automatic'],
    ['sandbox_inspect','automatic'],
    ['sandbox_execute','automatic'],
    ['sandbox_destroy','automatic'],
  ]);
  assert.deepEqual(packagedSandbox?.skills?.map(s=>[s.id,s.version]),[['sandbox:usage','1.1.0']]);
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

      /** @type {NodeJS.ProcessEnv} */
      const workerEnv={PATH:process.env.PATH,HOME:process.env.HOME,USER:process.env.USER,LOGNAME:process.env.LOGNAME,TMPDIR:process.env.TMPDIR};
      const missingTok=spawnSync(process.execPath,['--experimental-sqlite',workerViaCurrent,'--token-file',join(deploySim,'missing.tok')],{env:workerEnv,encoding:'utf8',timeout:15000});
      assert.equal(missingTok.status,1,'Packaged sandbox-worker.js via current symlink must fail non-zero on missing token');

      const tokPath=join(deploySim,'ipc.token');
      await writeFile(tokPath,'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n',{mode:0o600});
      await chmod(tokPath,0o600);
      const sockDir=join(deploySim,'ipc');
      await mkdir(sockDir,{recursive:true,mode:0o750});
      const sockPath=join(sockDir,'worker.sock');
      const rtDir=join(deploySim,'rt');
      await mkdir(rtDir,{recursive:true,mode:0o700});

      const tcpForbidden=spawnSync(process.execPath,['--experimental-sqlite',workerViaCurrent,'--socket','127.0.0.1:2375','--token-file',tokPath,'--runtime-root',rtDir],{env:workerEnv,encoding:'utf8',timeout:15000});
      assert.equal(tcpForbidden.status,1);
      assert.match(tcpForbidden.stderr,/TCP_LISTEN_FORBIDDEN/);

      const workerProc=spawn(process.execPath,[
        '--experimental-sqlite',workerViaCurrent,
        '--socket',sockPath,
        '--token-file',tokPath,
        '--runtime-root',rtDir,
        '--allowed-mount-parent',join(storage,'storage'),
        '--forbidden-core-root',storage,
      ],{env:workerEnv,stdio:['ignore','pipe','pipe']});
      let workerOut='';
      let workerErr='';
      /** @type {() => void} */
      let notifyReady=()=>{};
      workerProc.stdout.setEncoding('utf8');
      workerProc.stderr.setEncoding('utf8');
      workerProc.stdout.on('data',c=>{workerOut+=c;notifyReady();});
      workerProc.stderr.on('data',c=>{workerErr+=c;notifyReady();});
      const workerExit=once(workerProc,'exit').finally(()=>notifyReady());
      try{
        await new Promise((resolveReady,rejectReady)=>{
          const timer=setTimeout(()=>rejectReady(new Error(`Packaged worker startup timed out: ${workerErr}`)),10000);
          notifyReady=()=>{
            if(workerOut.includes('[Stardust Sandbox Worker] 已启动')){clearTimeout(timer);resolveReady(undefined);return;}
            if(workerProc.exitCode!==null||workerProc.signalCode!==null){clearTimeout(timer);rejectReady(new Error(`Packaged worker exited prematurely (${workerProc.exitCode}): ${workerErr}`));}
          };
          notifyReady();
        });
        await access(sockPath);
        assert.equal(workerProc.exitCode,null,`Packaged sandbox-worker.js via current symlink must stay alive: ${workerErr}`);
        /** @type {typeof import('../apps/server/src/sandbox-worker-client.js')} */
        const {WorkerSandboxRuntimeClient}=await import(pathToFileURL(clientViaCurrent).href);
        const wClient=new WorkerSandboxRuntimeClient({durableRuntimeRoot:storage,socketPath:sockPath,tokenFilePath:tokPath,coreSha:expected.sha});
        const wCaps=await wClient.probe({mode:'lightweight'});
        assert.equal(wCaps.workerBridge.connected,true);
        assert.equal(wCaps.workerBridge.workerPid,workerProc.pid);
        assert.equal(wCaps.workerBridge.workerSha,expected.sha);
        const wPkgEval=wClient.evaluatePackageInstallBoundary({
          scope:'sandbox_user_package',
          manager:'pip',
          packages:['numpy==2.1.0'],
          requiresNetworkDownload:false,
        });
        assert.equal(wPkgEval.allowedInCurrentPolicy,true);
        assert.equal(Array.isArray(await wClient.list()),true);
        assert.equal(workerProc.exitCode,null,'Packaged sandbox-worker.js must remain alive after RPC roundtrips');
      }finally{
        if(workerProc.exitCode===null&&workerProc.signalCode===null){workerProc.kill('SIGTERM');await workerExit;}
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
