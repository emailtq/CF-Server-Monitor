import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, until } from './terminal-harness.js';

const wire = 'cf.terminal.v1';
const packet = (method, fields = {}) => JSON.stringify({jsonrpc:'2.0', method:`cf.terminal.${method}`, params:{version:1, ...fields}});
const frames = peer => peer.messages.filter(value => typeof value === 'string').map(JSON.parse);
async function receive(peer, method, version = wire) {
  const find = () => frames(peer).find(frame => version === wire ? frame.method === `cf.terminal.${method}` : frame.type === method);
  await until(find);
  const frame = find();
  if (version !== wire) return frame;
  assert.equal(frame.jsonrpc, '2.0');
  assert.deepEqual(Object.keys(frame).sort(), ['jsonrpc','method','params']);
  assert.equal(frame.params.version, 1);
  const {version:_, ...fields} = frame.params;
  return fields;
}
const hello = disable => packet('hello', {protocol:1, platform:'linux', capabilities:['terminal.pty.v1', ...(disable ? ['terminal.disable.v1'] : [])]});
const admin = (token) => ({Cookie:`cfsm_auth=${encodeURIComponent(token)}`, Origin:'https://example.com'});
const closePair = p => until(() => p.browser.ws.readyState !== 1 && p.agent.ws.readyState !== 1);
async function nativeControl(h, disable = false, headers = {}) {
  const peer = await h.socket('/api/agent/terminal/control', {Authorization:h.agentHeaders().Authorization, 'X-CFSM-Terminal-Protocol':wire, ...headers});
  assert.equal(peer.response.status, 101, 'standard token alone authenticates its registered node on the private endpoint');
  peer.ws.send(hello(disable));
  const bound = await receive(peer, 'bound');
  assert.equal(bound.serverId, 'node-a');
  return {peer, bound};
}
async function reserve(h, control, {browserWire = wire, agentWire = wire} = {}) {
  const response = await h.action('terminal_open', {serverId:'node-a', clientRequestId:crypto.randomUUID(), cols:80, rows:24,
    ...(browserWire === wire ? {terminalWire:wire} : {})});
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.terminalWire, browserWire === wire ? wire : undefined);
  assert.equal(JSON.stringify(session).includes('ticket'), false);
  const method = agentWire === wire ? 'cf.terminal.open' : 'open';
  const find = () => frames(control).find(f => (f.method || f.type) === method && (f.params || f).sessionId === session.sessionId);
  await until(find);
  const open = find().params || find();
  const path = `/api/agent/terminal/session/${session.sessionId}`;
  const headers = {...h.agentHeaders(), 'X-CFSM-Terminal-Ticket':open.ticket};
  return {session, path, headers, open};
}
async function attach(h, p) {
  p.browser = await h.socket(p.session.browserPath, admin(h.token));
  p.agent = await h.socket(p.path, p.headers);
  assert.equal(p.browser.response.status, 101);
  assert.equal(p.agent.response.status, 101);
  return p;
}

test('native private WS binds only its node; Cookie, owner, source, ticket and mixed peers are independent', async () => {
  const h = await harness();
  try {
    const auth = {Authorization:h.agentHeaders().Authorization, 'X-CFSM-Terminal-Protocol':wire};
    assert.equal((await h.socket('/api/agent/terminal/control', {...auth, 'X-CFSM-Server-Id':'node-b'})).response.status, 401);
    assert.equal((await h.socket('/api/agent/terminal/control', {Authorization:auth.Authorization})).response.status, 401);
    assert.equal((await h.action('terminal_open', {serverId:'node-a'}, {headers:{Cookie:'', ...auth}})).status, 401);
    assert.equal((await h.action('terminal_open', {serverId:'node-a'}, {headers:{Origin:'https://preview.example.com'}})).status, 403);
    const {peer:control} = await nativeControl(h);
    const p = await reserve(h, control);
    assert.equal((await h.socket(p.session.browserPath, admin(h.otherToken))).response.status, 403);
    assert.equal((await h.socket(p.session.browserPath, {...admin(h.token), Origin:'https://preview.example.com'})).response.status, 403);
    assert.equal((await h.socket(p.session.browserPath, auth)).response.status, 403);
    const mismatched = await h.socket(p.path, {...p.headers, ...h.agentHeaders('node-b')});
    assert.notEqual(mismatched.response.status, 101);
    assert.equal((await h.socket(p.path, {...p.headers, 'X-CFSM-Terminal-Ticket':'0'.repeat(64)})).response.status, 403);
    h.nodes['node-b'] = await (await h.action('terminal_prepare_install',{serverId:'node-b',terminal:true,acceptRisk:true})).json();
    assert.notEqual((await h.socket(p.path,{...h.agentHeaders('node-b'),'X-CFSM-Terminal-Ticket':p.open.ticket})).response.status,101);
    p.agent = await h.socket(p.path, p.headers);
    assert.equal(p.agent.response.status, 101);
    assert.notEqual((await h.socket(p.path, p.headers)).response.status, 101);
    p.agent.ws.send(packet('ping'));
    await receive(p.agent, 'pong');
    assert.equal(frames(p.agent).some(f => f.method === 'cf.terminal.start'), false);
    p.browser = await h.socket(p.session.browserPath, admin(h.token));
    assert.deepEqual(await receive(p.agent, 'start'), {cols:80, rows:24});
    p.agent.ws.send(packet('ready'));
    await receive(p.browser, 'ready');
    assert.deepEqual(frames(p.browser).map(f => f.method), ['cf.terminal.ready']);
    p.browser.ws.send(packet('resize', {cols:91,rows:27}));
    assert.deepEqual(await receive(p.agent, 'resize'), {cols:91,rows:27});
    p.agent.ws.send(new Uint8Array([1,2,3]));
    await until(() => p.browser.messages.some(data => data instanceof ArrayBuffer));
    p.browser.ws.send(packet('credit', {bytes:3}));
    assert.deepEqual(await receive(p.agent, 'credit'), {bytes:3});
    p.agent.ws.send(packet('exit', {code:0}));
    assert.deepEqual(await receive(p.browser, 'exit'), {code:0});
    await closePair(p);

    const oldBrowser = await attach(h, await reserve(h, control, {browserWire:'legacy'}));
    await receive(oldBrowser.browser, 'start', 'legacy');
    await receive(oldBrowser.agent, 'start');
    oldBrowser.agent.ws.send(packet('ready'));
    await receive(oldBrowser.browser, 'ready', 'legacy');
    oldBrowser.browser.ws.close();
    await closePair(oldBrowser);

    const oldControl = await h.control();
    const oldAgent = await attach(h, await reserve(h, oldControl, {agentWire:'legacy'}));
    await receive(oldAgent.agent, 'start', 'legacy');
    oldAgent.agent.ws.send('{"type":"ready"}');
    await receive(oldAgent.browser, 'ready');
    oldAgent.browser.ws.send(packet('resize', {cols:89,rows:26}));
    assert.equal((await receive(oldAgent.agent, 'resize', 'legacy')).cols, 89);
    oldAgent.agent.ws.close();
    await closePair(oldAgent);
  } finally { await h.dispose(); }
});

test('native sessions fail closed on input before ready, wrong roles/wire and stale or exhausted credit', async () => {
  const h = await harness();
  try {
    let {peer:control, bound} = await nativeControl(h);
    for (const mode of ['early','role','wire','credit','reconnect','expired','lease']) {
      const p = await attach(h, await reserve(h, control));
      await receive(p.agent, 'start');
      if (mode === 'early') p.browser.ws.send(new Uint8Array([65]));
      else if (mode === 'role') p.browser.ws.send(packet('ready'));
      else if (mode === 'wire') p.agent.ws.send('{"type":"ping"}');
      else {
        p.agent.ws.send(packet('ready'));
        await receive(p.browser, 'ready');
        if (mode === 'credit') {
          for (let i=0; i<16; i++) p.browser.ws.send(new Uint8Array(16384));
          await until(() => p.agent.messages.filter(data => data instanceof ArrayBuffer).length === 16);
          p.browser.ws.send(new Uint8Array([1]));
        } else if (mode === 'lease') {
          await h.fetch('/test/clock?advance=45000');
          assert.equal((await h.action('terminal_renew', {serverId:'node-a', sessionId:p.session.sessionId})).status, 200);
          await h.action('logout');
          assert.equal((await h.action('terminal_renew', {serverId:'node-a', sessionId:p.session.sessionId})).status, 401);
          await h.fetch('/test/clock?advance=60001');
          await h.fetch('/test/alarm');
        } else if (mode === 'expired') {
          await h.fetch('/test/clock?advance=60001');
          control.ws.send(packet('ping'));
          await until(() => control.ws.readyState !== 1);
          ({peer:control, bound} = await nativeControl(h));
        } else {
          const {peer, bound:fresh} = await nativeControl(h);
          assert.ok(fresh.generation > bound.generation);
          await closePair(p);
          await until(() => control.ws.readyState !== 1);
          control = peer;
          bound = fresh;
          const next = await attach(h, await reserve(h, peer));
          await receive(next.agent, 'start');
          next.agent.ws.close();
          await closePair(next);
        }
      }
      await closePair(p);
      assert.notEqual((await h.socket(p.path, p.headers)).response.status, 101);
      assert.notEqual((await h.socket(p.session.browserPath, admin(h.token))).response.status, 101);
    }
  } finally { await h.dispose(); }
});

test('native disable confirms only the exact captured operation and never restores authorization', async () => {
  for (const variant of ['exact','wrong','reinstall']) {
    const h = await harness();
    try {
      const {peer:control, bound} = await nativeControl(h, true);
      const p = await attach(h, await reserve(h, control));
      const pending = h.action('terminal_revoke_node', {serverId:'node-a'});
      const disable = await receive(control, 'disable');
      assert.deepEqual(disable, {...bound,operationId:disable.operationId});
      await closePair(p);
      assert.equal((await h.socket('/api/agent/terminal/control', {...h.agentHeaders(), 'X-CFSM-Terminal-Protocol':wire})).response.status, 401);
      if (variant === 'reinstall') {
        h.nodes['node-a'] = await (await h.action('terminal_prepare_install', {serverId:'node-a',terminal:true,acceptRisk:true})).json();
        const current = await nativeControl(h, true);
        assert.ok(current.bound.credentialVersion > bound.credentialVersion);
      } else control.ws.send(packet('disabled', {...disable, ...(variant === 'wrong' ? {operationId:'wrong-operation'} : {})}));
      const result = await (await pending).json();
      assert.equal(result.localConfirmed, variant === 'exact');
      assert.equal(result.serverRevoked, variant !== 'reinstall');
      assert.notEqual((await h.socket(p.path, p.headers)).response.status, 101);
    } finally { await h.dispose(); }
  }
});
