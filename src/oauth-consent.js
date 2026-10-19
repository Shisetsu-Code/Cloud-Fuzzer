import {AuthorizationError, CimdFetchError} from '@cloudflare/workers-oauth-provider';

const MAX_FORM_BYTES = 16 * 1024;
const escape = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const securityHeaders = {
  'Cache-Control':'no-store',
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options':'DENY',
  'X-Content-Type-Options':'nosniff',
  // Preserve Origin on native same-origin form POSTs, without sending a cross-origin referrer.
  'Referrer-Policy':'same-origin'
};

export async function matchesSecret(candidate, secret) {
  if (typeof candidate !== 'string' || typeof secret !== 'string' || !candidate || !secret) return false;
  const encode = new TextEncoder();
  const hashes = await Promise.all([candidate,secret].map(value=>crypto.subtle.digest('SHA-256',encode.encode(value))));
  const a = new Uint8Array(hashes[0]), b = new Uint8Array(hashes[1]);
  let difference = 0;
  for (let i=0;i<a.length;i++) difference |= a[i]^b[i];
  return difference === 0;
}

function response(body, status=200, headers={}) {
  return new Response(body,{status,headers:{...securityHeaders,'Content-Type':'text/plain; charset=utf-8',...headers}});
}

function page(details, handle) {
  const permissions = details.scope.map(scope=>`<li>${escape(scope)}</li>`).join('');
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar Cloud-Fuzzer</title><style>body{font:17px system-ui;max-width:620px;margin:8vh auto;padding:24px;color:#172334;background:#f4f7fb}main{background:white;padding:32px;border-radius:16px}input{box-sizing:border-box;width:100%;padding:12px;margin:12px 0}button{padding:12px 18px;margin:8px 8px 0 0;cursor:pointer}small{display:block;line-height:1.5}</style>
<main><h1>Conectar Cloud-Fuzzer</h1><p><strong>${escape(details.clientName)}</strong> solicita acceso a tus capturas y clasificaciones.</p>
<p>${details.clientDomain?`Cliente publicado por <strong>${escape(details.clientDomain)}</strong>.`:'El nombre del cliente es declarado por la aplicación.'}</p>
<p>El acceso se enviará a <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback?'<p>El destino es una aplicación local. Continúa solo si acabas de iniciar esta conexión.</p>':''}
<p>Podrá leer capturas, reservarlas y guardar o liberar clasificaciones. No podrá cargar imágenes.</p><ul>${permissions}</ul>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(handle)}">
<label for="key">Tu clave MCP de Cloud-Fuzzer</label><input id="key" name="key" type="password" autocomplete="off" maxlength="4096">
<small>Se comprueba en Cloud-Fuzzer. La clave no se envía a ChatGPT ni se guarda en el navegador.</small>
<button name="decision" value="approve">Autorizar</button><button name="decision" value="deny">Rechazar</button></form></main></html>`;
}

async function readForm(request) {
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  let size=0;
  const chunks=[];
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>MAX_FORM_BYTES) {await reader.cancel();return null;}
      chunks.push(value);
    }
  } finally {reader.releaseLock();}
  const bytes=new Uint8Array(size);
  let offset=0;
  for (const chunk of chunks) {bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return new URLSearchParams(new TextDecoder().decode(bytes));
}

export async function handleConsent(request, env) {
  const oauth=env.OAUTH_PROVIDER;
  try {
    if (request.method==='GET') {
      const auth=await oauth.parseAuthRequest(request);
      if (auth.scope.some(scope=>!['mcp:read','mcp:write','offline_access'].includes(scope))) return response('Permiso no admitido',400);
      const details=await oauth.describeConsent(auth);
      const consent=await oauth.beginConsent(auth);
      for (const [name,value] of Object.entries(securityHeaders)) consent.headers.set(name,value);
      // Chromium also checks form-action on the POST's redirect to the OAuth client.
      // describeConsent only exposes a redirect URI already validated by the provider.
      const callbackOrigin=new URL(details.redirectUri).origin;
      consent.headers.set('Content-Security-Policy',securityHeaders['Content-Security-Policy'].replace("form-action 'self';",`form-action 'self' ${callbackOrigin};`));
      consent.headers.set('Content-Type','text/html; charset=utf-8');
      return new Response(page(details,consent.handle),{headers:consent.headers});
    }
    if (request.method!=='POST') return response('Método no permitido',405,{Allow:'GET, POST'});
    if (request.headers.get('Origin')!==new URL(request.url).origin) return response('Origen no permitido',403);
    if (request.headers.get('Content-Type')?.split(';')[0]!=='application/x-www-form-urlencoded') return response('Formato no permitido',415);
    if (Number(request.headers.get('Content-Length'))>MAX_FORM_BYTES) return response('Formulario demasiado grande',413);
    const form=await readForm(request);
    if (!form) return response('Formulario demasiado grande',413);
    const handle=form.get('handle');
    if (!handle) return response('Vuelve a iniciar la conexión desde ChatGPT.',400);
    if (form.get('decision')==='deny') {
      const denied=await oauth.denyConsent(request,handle);
      denied.headers.set('Location',denied.redirectTo);
      denied.headers.set('Cache-Control','no-store');
      return new Response(null,{status:302,headers:denied.headers});
    }
    if (form.get('decision')!=='approve') return response('Decisión no válida',400);
    if (!await matchesSecret(form.get('key'),env.MCP_TOKEN)) return response('Clave incorrecta. Vuelve atrás para intentarlo otra vez.',401);
    const approved=await oauth.approveConsent(request,handle);
    const allowed=new Set(['mcp:read','mcp:write','offline_access']);
    if (approved.request.scope.some(scope=>!allowed.has(scope))) return response('Permiso no admitido',400);
    const {redirectTo}=await oauth.completeAuthorization({request:approved.request,userId:'owner',metadata:{},scope:approved.request.scope,props:{userId:'owner'}});
    approved.headers.set('Location',redirectTo);
    approved.headers.set('Cache-Control','no-store');
    return new Response(null,{status:302,headers:approved.headers});
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      // Rendering locally also avoids redirecting reconstructed or untrusted input.
      return response('No se pudo autorizar esta solicitud. Inicia de nuevo la conexión desde ChatGPT.',400);
    }
    return response('Autorización temporalmente no disponible. Intenta de nuevo más tarde.',503);
  }
}
