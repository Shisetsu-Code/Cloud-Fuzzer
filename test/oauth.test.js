import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';

// Substitute only the platform class; all OAuth protocol and crypto code is real.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return {url:'data:text/javascript,export class WorkerEntrypoint {}',shortCircuit:true};
    return next(specifier, context);
  }
});
globalThis.Cloudflare={compatibilityFlags:{global_fetch_strictly_public:true}};
const {default: worker} = await import('../src/entry.js');
const BASE = 'https://cloud-fuzzer.braian-n-l.workers.dev';
const RESOURCE = BASE + '/mcp';
const CALLBACK = 'https://chatgpt.com/connector/oauth/test-callback';
const SCOPES = 'mcp:read mcp:write offline_access';

function fixture() {
  const records = new Map();
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(new URL('../migrations/0001_init.sql',import.meta.url),'utf8'));
  const DB = {prepare(sql) {
    const stmt = sqlite.prepare(sql);
    const bound = args => ({first:async()=>stmt.get(...args)??null,all:async()=>({results:stmt.all(...args)})});
    return {...bound([]),bind:(...args)=>bound(args)};
  }};
  const OAUTH_KV = {
    async get(key, options) {
      const row = records.get(key);
      if (!row || row.expires < Date.now()) return null;
      return (options === 'json' || options?.type === 'json') ? JSON.parse(row.value) : row.value;
    },
    async put(key, value, options={}) {
      records.set(key,{value,metadata:options.metadata,expires:options.expiration?options.expiration*1000:options.expirationTtl?Date.now()+options.expirationTtl*1000:Infinity});
    },
    async delete(key) { records.delete(key); },
    async list({prefix='',limit=1000}={}) {
      return {keys:[...records].filter(([name,row])=>name.startsWith(prefix)&&row.expires>Date.now()).slice(0,limit).map(([name,row])=>({name,metadata:row.metadata})),list_complete:true,cursor:''};
    }
  };
  const env = {DB,OAUTH_KV,MCP_TOKEN:'test-mcp-owner-key',INGEST_TOKEN:'test-ingest',REVIEW_TOKEN:'test-review',IMAGES:{}};
  async function call(path, options={}) {
    const pending=[];
    const response = await worker.fetch(new Request(BASE+path,options),env,{waitUntil(p){pending.push(p);},passThroughOnException(){}});
    await Promise.all(pending);
    return response;
  }
  async function register(name='ChatGPT', redirect=CALLBACK) {
    const r=await call('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:name,redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
    assert.equal(r.status,201,await r.clone().text());
    return r.json();
  }
  async function consent(client,scope=SCOPES,extra={}) {
    const verifier='a'.repeat(64);
    const challenge=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))).toString('base64url');
    const query=new URLSearchParams({response_type:'code',client_id:client.client_id,redirect_uri:CALLBACK,scope,resource:RESOURCE,code_challenge:challenge,code_challenge_method:'S256',state:'test-state',...extra});
    const r=await call('/authorize?'+query);
    const html=await r.text();
    return {r,html,handle:html.match(/name="handle" value="([^"]+)"/)?.[1],cookie:r.headers.getSetCookie().map(v=>v.split(';')[0]).join('; '),verifier,client};
  }
  async function approve(flow, overrides={}) {
    return call('/authorize',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Origin:BASE,Cookie:flow.cookie},body:new URLSearchParams({handle:flow.handle,decision:'approve',key:env.MCP_TOKEN,...overrides})});
  }
  async function exchange(flow, code, overrides={}) {
    return call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:flow.client.client_id,redirect_uri:CALLBACK,resource:RESOURCE,code_verifier:flow.verifier,code,...overrides})});
  }
  async function grant(scope=SCOPES) {
    const flow=await consent(await register(),scope);
    assert.equal(flow.r.status,200,flow.html);
    const approved=await approve(flow);
    assert.equal(approved.status,302,await approved.clone().text());
    const target=new URL(approved.headers.get('Location'));
    assert.equal(target.origin,'https://chatgpt.com');
    assert.equal(target.searchParams.get('state'),'test-state');
    const code=target.searchParams.get('code');
    const r=await exchange(flow,code);
    assert.equal(r.status,200,await r.clone().text());
    return {flow,code,tokens:await r.json()};
  }
  async function rpc(token,method='tools/list',params={}) {
    return call('/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  }
  return {env,records,call,register,consent,approve,exchange,grant,rpc,close:()=>sqlite.close()};
}

test('OAuth discovery and unauthenticated challenge lead clients to the canonical resource',async t=>{
  const f=fixture();t.after(f.close);
  const denied=await f.call('/mcp',{method:'POST',body:'{}'});
  assert.equal(denied.status,401);
  assert.match(denied.headers.get('WWW-Authenticate'),/resource_metadata=/);
  const metadata=await (await f.call('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource,RESOURCE);
  assert.deepEqual(metadata.authorization_servers,[BASE]);
  const server=await (await f.call('/.well-known/oauth-authorization-server')).json();
  assert.equal(server.authorization_endpoint,BASE+'/authorize');
  assert.equal(server.token_endpoint,BASE+'/oauth/token');
  assert.equal(server.registration_endpoint,BASE+'/oauth/register');
});

test('owner consent grants all five MCP tools and refresh without granting REST access',async t=>{
  const f=fixture();t.after(f.close);
  const {tokens,flow}=await f.grant();
  const tools=await (await f.rpc(tokens.access_token)).json();
  assert.deepEqual(tools.result.tools.map(x=>x.name).sort(),['get_capture','next_capture','queue_stats','release_capture','save_classification']);
  const stats=await (await f.rpc(tokens.access_token,'tools/call',{name:'queue_stats',arguments:{}})).json();
  assert.equal(JSON.parse(stats.result.content[0].text).total,0);
  for (const path of ['/v1/stats','/v1/captures']) {
    assert.equal((await f.call(path,{headers:{Authorization:'Bearer '+tokens.access_token}})).status,401);
  }
  const refreshed=await f.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:flow.client.client_id,resource:RESOURCE})});
  assert.equal(refreshed.status,200,await refreshed.clone().text());
  const updated=await refreshed.json();
  assert.equal((await f.rpc(updated.access_token)).status,200);
});

test('consent requires the owner key, its browser cookie, same origin and bounded form',async t=>{
  const f=fixture();t.after(f.close);
  const flow=await f.consent(await f.register());
  assert.equal((await f.approve(flow,{key:'wrong'})).status,401);
  assert.equal((await f.approve({...flow,cookie:''})).status,400);
  const body=new URLSearchParams({handle:flow.handle,decision:'approve',key:f.env.MCP_TOKEN});
  assert.equal((await f.call('/authorize',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/x-www-form-urlencoded',Cookie:flow.cookie},body})).status,403);
  assert.equal((await f.call('/authorize',{method:'POST',headers:{Origin:BASE,'Content-Type':'application/x-www-form-urlencoded'},body:'x='.padEnd(17000,'x')})).status,413);
  assert.equal((await f.approve(flow)).status,302);
  assert.equal((await f.approve(flow)).status,400);
});

test('consent renders untrusted client metadata safely and supports independent tabs and denial',async t=>{
  const f=fixture();t.after(f.close);
  const client=await f.register('<img src=x onerror=alert(1)>');
  const first=await f.consent(client),second=await f.consent(client);
  assert.doesNotMatch(first.html,/<img src=x/);
  assert.match(first.html,/&lt;img/);
  assert.match(first.html,/chatgpt.com/);
  assert.match(first.r.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  assert.match(first.r.headers.get('Content-Security-Policy'),/form-action 'self' https:\/\/chatgpt\.com;/);
  assert.match(first.r.headers.get('Cache-Control'),/no-store/);
  // no-referrer makes native form POSTs send Origin: null; fetch-based tests do not.
  assert.equal(first.r.headers.get('Referrer-Policy'),'same-origin');
  assert.notEqual(first.handle,second.handle);
  const denied=await f.approve(first,{decision:'deny',key:''});
  assert.equal(new URL(denied.headers.get('Location')).searchParams.get('error'),'access_denied');
  assert.equal((await f.approve(second)).status,302);
});

test('invalid redirect, unsupported scope and failed storage never authorize',async t=>{
  const f=fixture();t.after(f.close);
  const client=await f.register();
  const bad=await f.consent(client,SCOPES,{redirect_uri:'https://evil.example/callback'});
  assert.equal(bad.r.status,400);
  assert.equal(bad.r.headers.get('Location'),null);
  const unsupported=await f.consent(client,'admin');
  assert.notEqual(unsupported.r.status,200);
  f.env.OAUTH_KV.get=async()=>{throw new Error('storage unavailable');};
  assert.equal((await f.call('/authorize?client_id='+client.client_id)).status,503);
});

test('PKCE, single use codes, token expiry, resource and required scopes are enforced',async t=>{
  const f=fixture();t.after(f.close);
  const flow=await f.consent(await f.register());
  const approved=await f.approve(flow);
  const code=new URL(approved.headers.get('Location')).searchParams.get('code');
  assert.equal((await f.exchange(flow,code,{code_verifier:'b'.repeat(64)})).status,400);
  const good=await f.grant();
  assert.equal((await f.exchange(good.flow,good.code)).status,400);
  assert.equal((await f.rpc(good.tokens.access_token)).status,401,'Replaying a code revokes its grant');
  assert.equal((await f.rpc('invalid-token')).status,401);
  const restricted=await f.grant('mcp:read');
  assert.equal((await f.rpc(restricted.tokens.access_token)).status,403);
  const wrongResource=await f.consent(await f.register(),SCOPES,{resource:'https://other.example/mcp'});
  assert.notEqual(wrongResource.r.status,200);
  const expiring=await f.grant();
  assert.equal((await f.rpc(expiring.tokens.access_token)).status,200);
  for (const [key,row] of f.records) {
    if (key.startsWith('token:')) {const data=JSON.parse(row.value);data.expiresAt=1;row.value=JSON.stringify(data);}
  }
  assert.equal((await f.rpc(expiring.tokens.access_token)).status,401);
});

test('legacy Codex bearer remains valid while ingest and review keys cannot call MCP',async t=>{
  const f=fixture();t.after(f.close);
  assert.equal((await f.rpc(f.env.MCP_TOKEN)).status,200);
  assert.equal((await f.rpc(f.env.INGEST_TOKEN)).status,401);
  assert.equal((await f.rpc(f.env.REVIEW_TOKEN)).status,401);
});
