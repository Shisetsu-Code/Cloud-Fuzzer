import {OAuthProvider, insufficientScope} from '@cloudflare/workers-oauth-provider';
import {handleConsent} from './oauth-consent.js';
import {handleMcp} from './mcp.js';
import legacy from './index.js';

const ORIGIN='https://cloud-fuzzer.braian-n-l.workers.dev';
const requiredScopes=['mcp:read','mcp:write'];

export default new OAuthProvider({
  apiRoute:'/mcp',
  apiHandler:{async fetch(request,env,ctx) {
    if (!requiredScopes.every(scope=>ctx.auth.scope.includes(scope))) return insufficientScope(ctx.auth,requiredScopes);
    return handleMcp(request,env);
  }},
  defaultHandler:{fetch(request,env) {
    if (new URL(request.url).pathname==='/authorize') return handleConsent(request,env);
    return legacy.fetch(request,env);
  }},
  authorizeEndpoint:'/authorize',
  tokenEndpoint:'/oauth/token',
  clientRegistrationEndpoint:'/oauth/register',
  clientRegistrationTTL:30*24*60*60,
  accessTokenTTL:3600,
  refreshTokenTTL:30*24*60*60,
  scopesSupported:[...requiredScopes,'offline_access'],
  requiredScopes,
  resourceMetadata:{resource:ORIGIN+'/mcp',authorization_servers:[ORIGIN]},
  clientIdMetadataDocumentEnabled:true
});
