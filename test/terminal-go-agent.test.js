import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import https from 'node:https';
import WebSocket, { WebSocketServer } from 'ws';
import { harness, until } from './terminal-harness.js';

const go = resolve(process.env.CFSM_MONITOR_GO || '.planning/2026-11-05-agent-terminal-proposal/tools/go/bin/go.exe');
const agent = resolve(process.env.CFSM_MONITOR_AGENT_ROOT || '../cfsm-agent');
function run(cmd, args, env = {}) {
  const child = spawn(cmd, args, {cwd:agent, windowsHide:true, env:{...process.env, ...env}});
  let text = '';
  child.stdout.on('data', data => text += data); child.stderr.on('data', data => text += data);
  const done = new Promise((resolve,reject) => {child.on('error',reject);child.on('exit',code=>resolve({code, get text(){return text;}}));});
  return {child, done};
}
const controls = p => p.messages.filter(data=>typeof data==='string').map(JSON.parse);
const packet = (method, fields = {}) => JSON.stringify({jsonrpc:'2.0',method:`cf.terminal.${method}`,params:{version:1,...fields}});

test('actual Go private terminal codec/manager → TLS → Worker/Broker → browser; fixture factories clean before disable ACK', {timeout:120000}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'cfsm-terminal-native-'));
  const binary = join(dir, process.platform==='win32'?'terminal.test.exe':'terminal.test');
  let h, relay, child;
  const sockets = [], trace = [], handshakes = [];
  try {
    const build = await run(go,['test','-c','-o',binary,'./internal/cfprobe']).done;
    assert.equal(build.code,0,build.text);
    const ca = await run(binary,['-test.run=^TestMonitorWorkerTLSMaterial$'],{CFSM_MONITOR_TLS_DIR:dir}).done;
    assert.equal(ca.code,0,ca.text);
    h = await harness();
    const wss = new WebSocketServer({noServer:true});
    relay = https.createServer({cert:await readFile(join(dir,'root.pem')),key:await readFile(join(dir,'key.pem'))});
    relay.on('upgrade',(req,socket,head)=>{
      const headers = {'MF-Original-URL':`https://example.com${req.url}`};
      for (const name of ['authorization','x-cfsm-terminal-protocol','x-cfsm-server-id','x-cfsm-terminal-ticket']) if (req.headers[name]) headers[name]=req.headers[name];
      handshakes.push({path:req.url,wire:req.headers['x-cfsm-terminal-protocol'],node:req.headers['x-cfsm-server-id'],hasTicket:!!req.headers['x-cfsm-terminal-ticket']});
      h.mf.ready.then(origin=>{
        const endpoint=new URL(req.url,origin); endpoint.protocol='ws:';
        const upstream=new WebSocket(endpoint,{headers}); sockets.push(upstream);
        upstream.on('error',()=>socket.destroy());
        upstream.on('unexpected-response',(_r,r)=>{r.resume();socket.end(`HTTP/1.1 ${r.statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);});
        upstream.on('open',()=>wss.handleUpgrade(req,socket,head,client=>{
          sockets.push(client);
          const forward = (from,to,direction) => from.on('message',(data,binary)=>{
            if (!binary) {const f=JSON.parse(data);trace.push({direction,method:f.method});}
            if (to.readyState===1) to.send(data,{binary});
          });
          forward(client,upstream,'Go→Broker');forward(upstream,client,'Broker→Go');
          client.on('close',()=>upstream.close()); upstream.on('close',()=>client.close());
          client.on('error',()=>upstream.terminate());
        }));
      }).catch(()=>socket.destroy());
    });
    await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
    child=run(binary,['-test.run=^TestTerminalNativeWorkerEntry$','-test.v'],{
      GODEBUG:'x509usefallbackroots=1', CFSM_TERMINAL_TEST_DIR:dir,
      CFSM_TERMINAL_TEST_TOKEN:h.nodes['node-a'].token, CFSM_TERMINAL_TEST_ORIGIN:`https://127.0.0.1:${relay.address().port}`
    });
    await until(async()=> (await (await h.action('terminal_status',{serverId:'node-a'})).json()).supported);
    assert.equal(handshakes[0].node,undefined);
    assert.equal(handshakes[0].wire,'cf.terminal.v1');
    for (let i=0;i<2;i++) {
      const response=await h.action('terminal_open',{serverId:'node-a',clientRequestId:crypto.randomUUID(),cols:80,rows:24,terminalWire:'cf.terminal.v1'});
      assert.equal(response.status,200);
      const session=await response.json();
      const browser=await h.socket(session.browserPath,{Cookie:`cfsm_auth=${encodeURIComponent(h.token)}`,Origin:'https://example.com'});
      await until(()=>controls(browser).some(f=>f.method==='cf.terminal.ready'));
      browser.ws.send(packet('resize',{cols:90+i,rows:26}));
      browser.ws.send(Buffer.from('OWNED LOCAL ECHO FIXTURE '+i));
      await until(()=>browser.messages.some(data=>data instanceof ArrayBuffer));
      const echo=browser.messages.filter(data=>data instanceof ArrayBuffer);
      assert.equal(Buffer.concat(echo.map(data=>Buffer.from(data))).toString(),'OWNED LOCAL ECHO FIXTURE '+i);
      browser.ws.send(packet('credit',{bytes:echo.reduce((sum,data)=>sum+data.byteLength,0)}));
      if (i===0) {
        browser.ws.close();
        await until(async()=> (await (await h.action('terminal_status',{serverId:'node-a'})).json()).activeCount===0);
        await h.fetch('/test/rebuild');
      }
    }
    const revoked=await (await h.action('terminal_revoke_node',{serverId:'node-a'})).json();
    assert.equal(revoked.localConfirmed,true);
    assert.equal(revoked.serverRevoked,true);
    await writeFile(join(dir,'stop'),'Worker accepted exact disabled');
    const result=await child.done;
    assert.equal(result.code,0,result.text);
    console.log(result.text);
    assert.ok(trace.some(f=>f.direction==='Go→Broker' && f.method==='cf.terminal.disabled'));
    assert.ok(handshakes.slice(1).every(h=>h.node==='node-a' && h.hasTicket));
    assert.ok(!handshakes.some(h=>h.path==='/api/agent/ws' || h.path==='/update'));
    console.log(JSON.stringify({actualGoTLSBroker:true,realLinuxPTY:false,handshakes,trace}));
  } finally {
    if (child?.child.exitCode===null) {child.child.kill();await child.done;}
    for(const socket of sockets) socket.terminate();
    if(relay){relay.closeAllConnections();await new Promise(resolve=>relay.close(resolve));}
    await h?.dispose();
    assert.ok(resolve(dir).startsWith(resolve(tmpdir())+'\\') || resolve(dir).startsWith(resolve(tmpdir())+'/'));
    await rm(dir,{recursive:true,force:true});
  }
});
