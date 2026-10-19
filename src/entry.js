import provider from './oauth.js';
import legacy from './index.js';
import {matchesSecret} from './oauth-consent.js';

export default {
  async fetch(request,env,ctx) {
    const path=new URL(request.url).pathname;
    // Preserve Codex and uploader credentials without accepting them as OAuth tokens.
    if (path==='/mcp') {
      const auth=request.headers.get('Authorization')||'';
      if (auth.startsWith('Bearer ') && auth.length<=4103 && await matchesSecret(auth.slice(7),env.MCP_TOKEN)) return legacy.fetch(request,env);
    }
    if (path==='/health' || path.startsWith('/v1/')) return legacy.fetch(request,env);
    try {return await provider.fetch(request,env,ctx);}
    catch {return Response.json({error:'authorization temporarily unavailable'},{status:503,headers:{'Cache-Control':'no-store'}});}
  }
};
