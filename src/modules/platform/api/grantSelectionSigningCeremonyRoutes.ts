/**
 * #5001 slice 3 (hrn:node:hadronmemory.com:specs:cor:acl:140:07, :09, :04) — the server-hosted grant SELECTION signing ceremony:
 * one page, one passkey touch, every grant the signer may issue.
 *
 * Mounted only when `signingSurfacePolicy().signing` is on, with the one-grant ceremony's switch: while off every path here is an
 * ordinary 404. The logic is `lib/signing/grantSelectionCeremony.ts`.
 *
 *   GET  /grant-selection-signing/:id                  the static shell: the same bytes for every id
 *   GET  /grant-selection-signing/ceremony.js          its script (same-origin; it builds the page from text nodes only)
 *   POST /grant-selection-signing/:id/proof/challenge  opens a GRANT_SELECTION_SIGN_PROOF ceremony for this browser (same answer for every id)
 *   POST /grant-selection-signing/:id/proof            a passkey assertion; shows ONLY the grants the prover may issue
 *   POST /grant-selection-signing/:id/challenge        {grantIds}: reads back the one ceremony bound to exactly that offered set
 *   POST /grant-selection-signing/:id/complete         {grantIds, assertion}; ONE transaction; one outcome per offered grant
 *   POST /grant-selection-signing/:id/decline          {ceremonyId, grantIds}: turns the WHOLE selection down
 *
 * The browser is the HttpOnly cookie `hadron_grant_selection_signing`, scoped to this path, so neither the node ceremony nor the
 * one-grant ceremony ever sees it. Origin allowlist, rate limits and the one uniform 403 are node signing's.
 */
import { createHash, randomBytes } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../../../shared/integrations/db/client.js';
import { passkeyRpId, signingCeremonyOrigins } from '../../auth/lib/signing/config.js';
import { GRANT_SELECTION_SIGNING_CEREMONY_PATH } from '../../auth/lib/signing/ceremonyUrl.js';
import { signingSurfacePolicy } from '../../auth/lib/signing/surface.js';
import { GrantSigningRefusal } from '../lib/signing/grantRequests.js';
import { ceremonyShell } from '../../auth/api/ceremonyShell.js';
import { GRANT_SIGN_TTL_SECONDS } from '../lib/signing/grantCeremony.js';
import {
  completeGrantSelectionSigning, currentGrantSelectionSigningChallenge, declineGrantSelectionSigning,
  openGrantSelectionProofCeremony, proveForGrantSelectionSigning,
} from '../lib/signing/grantSelectionCeremony.js';
import { SIGNING_CEREMONY_PER_REQUEST_LIMIT, SIGNING_CEREMONY_RATE_LIMIT_PER_MINUTE } from '../../auth/api/signingCeremonyRoutes.js';

const PATH = GRANT_SELECTION_SIGNING_CEREMONY_PATH;
const COOKIE = 'hadron_grant_selection_signing';

const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const refuse = (res: Response) => res.status(403).type('application/json').set('Cache-Control', 'no-store').send('{"error":"forbidden"}');
const json = (res: Response, status: number, body: unknown) => res.status(status).type('application/json').set('Cache-Control', 'no-store').send(JSON.stringify(body));

const requestIdOf = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);
const ceremonyIdOf = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(v) ? v : null);
const b64 = (v: unknown, max = 4096): Buffer | null => {
  if (typeof v !== 'string' || v.length === 0 || v.length > max || !/^[A-Za-z0-9_-]+$/.test(v)) return null;
  return Buffer.from(v, 'base64url');
};

function cookieValue(req: Request): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=') || null;
  }
  return null;
}

function originAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  return typeof origin === 'string' && signingCeremonyOrigins().includes(origin);
}

const PAGE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** The static shell. No request, grant or person appears in it: it is byte-identical for every id. */
const SHELL = ceremonyShell({
  title: 'Review and sign grants', wide: true, scriptSrc: `${PATH}/ceremony.js`,
  extraCss: 'blockquote{white-space:pre-wrap;overflow-wrap:anywhere;background:rgba(127,127,127,.12);padding:.75rem;border-radius:.4rem;margin:0 0 1rem}dt{font-weight:600}dd{margin:0 0 .5rem;overflow-wrap:anywhere}.bar{position:sticky;bottom:0;background:Canvas;color:CanvasText;border-top:1px solid rgba(127,127,127,.4);margin-top:1rem;padding:.75rem 0 calc(.75rem + env(safe-area-inset-bottom))}.bar p{margin:0 0 .5rem}',
  body: `<h1 id="title" tabindex="-1">Review and sign grants</h1>
<noscript><p>This page needs JavaScript to ask for your passkey. Turn it on and reload.</p></noscript>
<div id="start"><p>To see the grants you have been asked to sign, confirm it is you with your passkey. Nothing is shown until you do.</p><button id="go" type="button">Use passkey</button></div>
<div id="view" hidden></div><p id="msg" role="status" aria-live="polite"></p>`,
});

const TOO_MANY_SHELL = ceremonyShell({ title: 'Too many requests', body: '<p>Too many requests. Wait a minute, then reload this page.</p>' });

/**
 * The page's script. Every element is built with createElement and textContent, never HTML: the requester's reason and every
 * name are shown as text, so nothing in them can run. It never composes a link.
 */
const SCRIPT = `(()=>{
const b2u=(b)=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const u2b=(s)=>{s=s.replace(/-/g,'+').replace(/_/g,'/');const p=atob(s+'==='.slice((s.length+3)%4));return Uint8Array.from(p,(c)=>c.charCodeAt(0)).buffer;};
const id=location.pathname.split('/').filter(Boolean).pop();
const $=(i)=>document.getElementById(i);const msg=$('msg');const view=$('view');const start=$('start');const go=$('go');
const say=(t)=>{msg.textContent=t;};
const post=(p,b)=>fetch('${PATH}/'+encodeURIComponent(id)+'/'+p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
const assertion=(cred,ceremonyId,grantIds)=>{const r=cred.response;return{ceremonyId,grantIds,credentialId:b2u(cred.rawId),authenticatorData:b2u(r.authenticatorData),clientDataJson:b2u(r.clientDataJSON),signature:b2u(r.signature)};};
const focusTitle=()=>{$('title').focus();};
function setTitle(t){$('title').textContent=t;document.title=t;}
const home=msg.parentNode;
const stamp=(d)=>d.toLocaleString(undefined,{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
function finish(title,text,lines){home.appendChild(msg);view.replaceChildren();start.hidden=true;view.hidden=false;view.appendChild(el('p',text));if(lines){const ul=el('ul');for(const l of lines)ul.appendChild(el('li',l));view.appendChild(ul);}setTitle(title);say('');focusTitle();}
function ended(state){const w={COMPLETED:'These grants were already signed.',DECLINED:'This request was declined.',EXPIRED:'This request has expired.',STALE:'The grants changed or ended after this was requested, so this request can no longer be signed.',WITHDRAWN:'The person who asked withdrew this request.'};
 finish('This request has ended',(w[state]||'This request has ended.')+' Ask for a new signature request to sign again.');}
function row(dl,k,v){dl.appendChild(el('dt',k));dl.appendChild(el('dd',v));}
const OUT={ACTIVATED:'signed and now active',STALE:'not signed: it changed or ended after this was requested',EXPIRED:'not signed: it has expired',SIGNER_NOT_ELIGIBLE:'not signed: you can no longer issue it',SECRET_AUTO_DELETE_NEEDS_LIMIT:'not signed: a secret grant that deletes its secret needs a limit',SECRET_PROTECTED_TWO_PERSON_REQUIRED:'not signed: a protected secret needs a different person to hold it'};
function render(out){
 view.replaceChildren();start.hidden=true;view.hidden=false;setTitle('Review and sign grants');
 const v=out.view;
 const n=v.items.filter((i)=>i.status==='OFFERED').length;
 view.appendChild(el('p','App: '+v.app.urn));
 view.appendChild(el('p','Signature requested by '+v.requester.name+(v.requester.via?' via '+v.requester.via:'')+'. Expires '+stamp(new Date(v.requestExpiresAt))+'.'));
 const label={};
 v.items.forEach((it,k)=>{
  const sec=el('section');sec.appendChild(el('h2','Grant '+(k+1)+' of '+v.items.length));
  const note=it.status==='OFFERED'?null:it.status==='ENDED'?'This grant can no longer be signed ('+(it.endedState||'ended')+').':'This grant is not shown and will not be signed: you cannot read everything it refers to, or its text cannot be written from its values.';
  sec.appendChild(el('p',it.status==='OFFERED'?it.summary:(note)));
  const dl=el('dl');
  row(dl,'Held by',(it.holder.name||'(unnamed)')+' ('+it.holder.kind+')');
  row(dl,'Starts',it.startsAt?stamp(new Date(it.startsAt)):'When signed');
  row(dl,'Ends',it.expiresAt?stamp(new Date(it.expiresAt)):'No end date');
  row(dl,'Uses',it.maxUses===null?'No limit':String(it.maxUses));
  sec.appendChild(dl);
  sec.appendChild(el('p','The requester\\'s reason, in their own words (Hadron did not write or check it):'));
  sec.appendChild(el('blockquote',it.requesterReason));
  sec.appendChild(el('p',it.reasonAuthor.agent?'Written by the author of the agent '+(it.reasonAuthor.agent.name||'(deleted)')+', which asked for this grant when it was installed in this App.':it.reasonAuthor.run?'Written by an automated run of this App, which asked for this grant.':'Written by '+(it.reasonAuthor.name||'a deleted user')+(it.reasonAuthor.via?' via '+it.reasonAuthor.via:'')+', who asked for this grant.'));
  view.appendChild(sec);label[it.grantId]='Grant '+(k+1);
 });
 view.appendChild(el('p','One passkey touch signs the '+n+' grant'+(n===1?'':'s')+' marked signable above. Each becomes active on its own, and you become its issuer.'));
 const actions=el('div');const bar=el('div',undefined,'bar');const stat=el('div');
 if(!out.canSign){actions.appendChild(el('p','You cannot sign any of these grants.'));view.appendChild(actions);focusTitle();say('');return;}
 const sign=el('button','Sign '+n+' with passkey');sign.type='button';
 const dec=el('button','Decline all');dec.type='button';
 let busy=false;const lock=(b)=>{busy=b;sign.disabled=b;dec.disabled=b;};
 const answer=(j)=>{
  if(j.error==='SIGNING_REQUEST_ENDED'){ended(j.state);return true;}
  if(j.error==='SIGNER_NOT_ELIGIBLE'){finish('Not signed','You can no longer issue these grants, so nothing was recorded.');return true;}
  if(j.error==='SECRET_AUTO_DELETE_NEEDS_LIMIT'){finish('Not signed','A secret grant that deletes its secret needs a limit, so nothing was recorded.');return true;}
  if(j.error==='PASSKEY_COOLING_OFF'){finish('Not signed yet','This passkey was added recently and is still in its waiting period. Nothing was recorded. Sign again once the waiting period ends.');return true;}
  return false;};
 sign.addEventListener('click',async()=>{
  if(busy)return;lock(true);say('Waiting for your passkey…');let sent=false;
  try{
   const c=await post('challenge',{grantIds:out.offered});if(!c.ok)throw new Error('refused');const o=await c.json();
   const cred=await navigator.credentials.get({publicKey:{challenge:u2b(o.challenge),rpId:o.rpId,userVerification:'required',timeout:120000,allowCredentials:o.allowCredentials.map((x)=>({type:'public-key',id:u2b(x)}))}});
   sent=true;
   const r=await post('complete',assertion(cred,o.ceremonyId,out.offered));
   if(r.status>=500)throw new Error('uncertain');
   const j=await r.json().catch(()=>null);if(j===null)throw new Error('uncertain');
   if(r.ok){const lines=j.outcomes.map((x)=>(label[x.grantId]||'A grant')+': '+(OUT[x.outcome]||x.outcome));finish('Done','Your passkey touch was recorded. Result for each grant:',lines);return;}
   if(answer(j))return;
   if(j.error==='SIGNATURE_NOT_VERIFIED'){say('That did not verify. Nothing was recorded. You can try again.');lock(false);sign.focus();return;}
   say('That did not work and nothing was recorded. Reload this page and start again.');lock(false);sign.focus();
  }catch(e){
   if(sent){say('We could not confirm whether your signature was recorded. Reload this page and check before trying again.');const re=el('button','Reload this page');re.type='button';re.addEventListener('click',()=>location.reload());stat.appendChild(re);re.focus();}
   else{say('That did not work and nothing was recorded. You can try again.');lock(false);sign.focus();}
  }
 });
 dec.addEventListener('click',()=>{
  if(busy)return;
  actions.replaceChildren(el('p','Decline this whole request? It will be ended and can no longer be signed. No grant becomes active.'));
  const yes=el('button','Yes, decline');yes.type='button';const no=el('button','Cancel');no.type='button';
  no.addEventListener('click',()=>render(out));
  yes.addEventListener('click',async()=>{yes.disabled=true;no.disabled=true;say('');
   try{const r=await post('decline',{grantIds:out.offered,ceremonyId:(await (await post('challenge',{grantIds:out.offered})).json()).ceremonyId});if(r.status>=500)throw new Error('uncertain');
    const j=await r.json().catch(()=>null);if(j===null)throw new Error('uncertain');
    if(r.ok){finish('Declined','You declined this request. You can close this page.');return;}
    if(answer(j))return;
    say('That did not work and nothing was changed. Reload this page and start again.');yes.disabled=false;no.disabled=false;yes.focus();
   }catch(e){say('We could not confirm whether the request was declined. Reload this page and check.');const re=el('button','Reload this page');re.type='button';re.addEventListener('click',()=>location.reload());stat.appendChild(re);re.focus();}});
  actions.appendChild(yes);actions.appendChild(no);no.focus();
 });
 actions.appendChild(sign);actions.appendChild(dec);
 bar.appendChild(stat);stat.appendChild(msg);bar.appendChild(actions);view.appendChild(bar);
 focusTitle();say('');
}
go.addEventListener('click',async()=>{
 go.disabled=true;say('');
 if(!(navigator.credentials&&navigator.credentials.get&&window.PublicKeyCredential)){say('This browser cannot use a passkey here. Open this page in a current browser that supports passkeys.');go.disabled=false;return;}
 try{
  const o=await post('proof/challenge');if(!o.ok)throw new Error('refused');const opt=await o.json();
  const cred=await navigator.credentials.get({publicKey:{challenge:u2b(opt.challenge),rpId:opt.rpId,userVerification:'required',timeout:120000}});
  const r=await post('proof',assertion(cred,opt.ceremonyId));
  if(!r.ok)throw new Error('refused');
  const out=await r.json();
  if(out.outcome==='ended')ended(out.state);else render(out);
 }catch(e){say('That did not work. You may not be able to sign these grants, or the request may no longer be available. Try again.');go.disabled=false;go.focus();}
});
})();`;

/** Mount the grant signing ceremony when the signing switch is on; the switch is read once, at mount. */
export function mountGrantSelectionSigningCeremonyRoutes(app: Express, env: NodeJS.ProcessEnv = process.env): void {
  if (!signingSurfacePolicy(env).signing) return;
  const limited = (req: Request, res: Response) => {
    if (req.method === 'GET' && req.route?.path === `${PATH}/:id`) res.status(429).set({ ...PAGE_HEADERS, 'Retry-After': '60' }).type('html').send(TOO_MANY_SHELL);
    else res.status(429).end();
  };
  const limiter = rateLimit({
    windowMs: 60_000, limit: SIGNING_CEREMONY_RATE_LIMIT_PER_MINUTE, standardHeaders: false, legacyHeaders: false, handler: limited,
  });
  const perRequest = rateLimit({
    windowMs: 15 * 60_000, limit: SIGNING_CEREMONY_PER_REQUEST_LIMIT, standardHeaders: false, legacyHeaders: false,
    keyGenerator: (req) => `grant-selection-signing:${req.ip ?? 'unknown'}:${sha256Hex(String(req.params.id))}`,
    validate: { keyGeneratorIpFallback: false },
    handler: (_req, res) => { res.status(429).end(); },
  });
  const body = express.json({ limit: '16kb' });
  const cookieOptions = (req: Request) => ({
    httpOnly: true, sameSite: 'strict' as const, path: PATH,
    secure: req.secure || req.headers.origin?.startsWith('https://') === true,
  });

  app.get(`${PATH}/ceremony.js`, limiter, (_req, res) => {
    res.set(PAGE_HEADERS).type('application/javascript').status(200).send(SCRIPT);
  });
  app.get(`${PATH}/:id`, limiter, (_req, res) => {
    res.set(PAGE_HEADERS).type('html').status(200).send(SHELL);
  });

  app.post(`${PATH}/:id/proof/challenge`, limiter, async (req: Request, res: Response) => {
    try {
      const requestId = requestIdOf(req.params.id);
      if (!originAllowed(req) || !requestId) return void refuse(res);
      const existing = cookieValue(req);
      const nonce = existing && /^[A-Za-z0-9_-]{20,64}$/.test(existing) ? existing : randomBytes(32).toString('base64url');
      const { ceremonyId, challenge } = await openGrantSelectionProofCeremony(db, { selectionId: requestId, browserNonceHash: sha256Hex(nonce) });
      res.cookie(COOKIE, nonce, { ...cookieOptions(req), maxAge: GRANT_SIGN_TTL_SECONDS * 1000 });
      json(res, 200, { ceremonyId, challenge, rpId: passkeyRpId() });
    } catch { refuse(res); }
  });

  app.post(`${PATH}/:id/proof`, limiter, perRequest, body, async (req: Request, res: Response) => {
    try {
      const parsed = parseAssertion(req);
      if (!parsed) return void refuse(res);
      const result = await proveForGrantSelectionSigning(db, { selectionId: parsed.requestId, ceremonyId: parsed.ceremonyId, browserNonceHash: parsed.browserNonceHash, credentialId: parsed.credentialId, assertion: parsed.assertion, rpId: passkeyRpId(), origins: signingCeremonyOrigins() });
      const { sessionNonce, ...out } = result.outcome === 'open' ? result : { ...result, sessionNonce: undefined };
      if (sessionNonce) res.cookie(COOKIE, sessionNonce, { ...cookieOptions(req), maxAge: GRANT_SIGN_TTL_SECONDS * 1000 });
      json(res, 200, out);
    } catch { refuse(res); }
  });

  app.post(`${PATH}/:id/challenge`, limiter, perRequest, body, async (req: Request, res: Response) => {
    try {
      const requestId = requestIdOf(req.params.id);
      const nonce = cookieValue(req);
      if (!originAllowed(req) || !requestId || !nonce) return void refuse(res);
      json(res, 200, await currentGrantSelectionSigningChallenge(db, { selectionId: requestId, grantIds: (req.body as Record<string, unknown> | undefined)?.grantIds, browserNonceHash: sha256Hex(nonce), rpId: passkeyRpId() }));
    } catch { refuse(res); }
  });

  app.post(`${PATH}/:id/complete`, limiter, perRequest, body, async (req: Request, res: Response) => {
    try {
      const parsed = parseAssertion(req);
      if (!parsed) return void refuse(res);
      const { outcomes } = await completeGrantSelectionSigning(db, { selectionId: parsed.requestId, ceremonyId: parsed.ceremonyId, grantIds: parsed.grantIds, browserNonceHash: parsed.browserNonceHash, credentialId: parsed.credentialId, assertion: parsed.assertion });
      json(res, 200, { ok: true, outcomes });
    } catch (e) { refusal(res, e); }
  });

  app.post(`${PATH}/:id/decline`, limiter, perRequest, body, async (req: Request, res: Response) => {
    try {
      const requestId = requestIdOf(req.params.id);
      const nonce = cookieValue(req);
      const ceremonyId = ceremonyIdOf((req.body as Record<string, unknown> | undefined)?.ceremonyId);
      if (!originAllowed(req) || !requestId || !nonce || !ceremonyId) return void refuse(res);
      await declineGrantSelectionSigning(db, { selectionId: requestId, ceremonyId, grantIds: (req.body as Record<string, unknown> | undefined)?.grantIds, browserNonceHash: sha256Hex(nonce) });
      json(res, 200, { ok: true });
    } catch (e) { refusal(res, e); }
  });
}

function parseAssertion(req: Request) {
  const requestId = requestIdOf(req.params.id);
  const nonce = cookieValue(req);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const ceremonyId = ceremonyIdOf(b.ceremonyId);
  const credentialId = b64(b.credentialId, 512);
  const authenticatorData = b64(b.authenticatorData);
  const clientDataJson = b64(b.clientDataJson);
  const signature = b64(b.signature);
  if (!originAllowed(req) || !requestId || !nonce || !ceremonyId || !credentialId || !authenticatorData || !clientDataJson || !signature) return null;
  return { requestId, ceremonyId, grantIds: b.grantIds, browserNonceHash: sha256Hex(nonce), credentialId, assertion: { authenticatorData, clientDataJson, signature } };
}

/** The completion's own refusals are typed; a ceremony problem, and anything unexpected, is the uniform 403. */
function refusal(res: Response, e: unknown): void {
  if (e instanceof GrantSigningRefusal) {
    if (e.code === 'SIGNING_REQUEST_ENDED') return void json(res, 409, { error: 'SIGNING_REQUEST_ENDED', state: String(e.details.state ?? 'ENDED') });
    if (e.code === 'SIGNATURE_NOT_VERIFIED') return void json(res, 403, { error: 'SIGNATURE_NOT_VERIFIED' });
    if (e.code === 'SIGNER_NOT_ELIGIBLE') return void json(res, 403, { error: 'SIGNER_NOT_ELIGIBLE' });
    if (e.code === 'SECRET_AUTO_DELETE_NEEDS_LIMIT') return void json(res, 409, { error: 'SECRET_AUTO_DELETE_NEEDS_LIMIT' });
    if (e.code === 'PASSKEY_COOLING_OFF') return void json(res, 409, { error: 'PASSKEY_COOLING_OFF' });
  }
  refuse(res);
}
