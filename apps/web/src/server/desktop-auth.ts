import {createHash,createHmac,randomBytes,timingSafeEqual} from "node:crypto";
import { DESKTOP_WORKSPACE_SCOPE, type DesktopScope } from "./desktop-access";
import {ApiError} from "./security";

/**
 * A signed authorization code binds the approved scope, PKCE and the loopback redirect.
 * The nonce is consumed atomically in the existing Session table.
 */
export const DESKTOP_CODE_TTL_MS=2*60*1000;
const B64_256=/^[A-Za-z0-9_-]{43}$/;
const VERIFIER=/^[A-Za-z0-9_-]{43,128}$/;

function secret():string {
  const value=process.env.RATE_LIMIT_SECRET;
  if(!value || value.length<32)throw new ApiError(503,"SERVICE_NOT_CONFIGURED");
  return value;
}
function hmac(payload:string):Buffer {
  return createHmac("sha256",secret()).update("stepmark-desktop-pkce-v1:").update(payload).digest();
}
export function desktopCodeHash(nonce:string, scope: DesktopScope = "read-only"):string {
  // A code nonce is visible inside the signed code. Never store a plain
  // SHA-256 of a nonce-derived string as a Session.tokenHash: that would let
  // the nonce itself impersonate a browser cookie and bypass PKCE.
  const domain = scope === "read-only" ? "desktop-code-session-v1:" : "desktop-code-workspace-v1:";
  return createHmac("sha256",secret()).update(domain).update(nonce).digest("hex");
}
export function validateLoopbackRedirect(raw:string):string {
  if(raw.length>120)throw new ApiError(400,"INVALID_DESKTOP_REDIRECT");
  let url:URL;
  try{url=new URL(raw);}catch{throw new ApiError(400,"INVALID_DESKTOP_REDIRECT");}
  const port=Number(url.port);
  if(url.protocol!=="http:" || url.hostname!=="127.0.0.1" ||
     !Number.isInteger(port) || port<1024 || port>65535 ||
     url.pathname!=="/callback" || url.search || url.hash ||
     url.username || url.password || url.href!==raw) {
    throw new ApiError(400,"INVALID_DESKTOP_REDIRECT");
  }
  return raw;
}
export function parseDesktopAuthorization(query:URLSearchParams) {
  const challenge=query.get("code_challenge")??"";
  const state=query.get("state")??"";
  const requestedScope = query.get("scope");
  const redirectUri=validateLoopbackRedirect(query.get("redirect_uri")??"");
  if(!B64_256.test(challenge) || !B64_256.test(state) ||
     query.getAll("code_challenge").length!==1 ||
     query.getAll("state").length!==1 ||
     query.getAll("redirect_uri").length!==1 || query.getAll("scope").length > 1 ||
     (requestedScope !== null && requestedScope !== DESKTOP_WORKSPACE_SCOPE)) {
    throw new ApiError(400,"INVALID_DESKTOP_AUTHORIZATION");
  }
  const scope: DesktopScope = requestedScope === DESKTOP_WORKSPACE_SCOPE ? requestedScope : "read-only";
  return {challenge,state,redirectUri,scope};
}
export function newDesktopCode(
  challenge:string,redirectUri:string,now=Date.now(),scope: DesktopScope = "read-only"
) {
  const nonce=randomBytes(32).toString("base64url");
  const payload=Buffer.from(JSON.stringify({
    ...(scope === "read-only" ? { v:1 } : { v:2, s:scope }),
    n:nonce,c:challenge,r:redirectUri,e:now+DESKTOP_CODE_TTL_MS
  })).toString("base64url");
  return {nonce,code:payload+"."+hmac(payload).toString("base64url")};
}
export function verifyDesktopGrant(code:string,verifier:string,redirectUri:string,now=Date.now()) {
  if(!VERIFIER.test(verifier) || code.length>2048)throw new ApiError(400,"INVALID_DESKTOP_CODE");
  const parts=code.split(".");
  if(parts.length!==2 || !parts[0] || !B64_256.test(parts[1]??""))
    throw new ApiError(400,"INVALID_DESKTOP_CODE");
  const expected=hmac(parts[0]);
  const signature=Buffer.from(parts[1]??"","base64url");
  if(signature.length!==expected.length || !timingSafeEqual(signature,expected))
    throw new ApiError(400,"INVALID_DESKTOP_CODE");
  let payload:unknown;
  try{payload=JSON.parse(Buffer.from(parts[0],"base64url").toString("utf8"));}
  catch{throw new ApiError(400,"INVALID_DESKTOP_CODE");}
  if(!payload || typeof payload!=="object")throw new ApiError(400,"INVALID_DESKTOP_CODE");
  const p=payload as Record<string,unknown>;
  const challenge=createHash("sha256").update(verifier).digest("base64url");
  const scope: DesktopScope | null = p.v === 1 && p.s === undefined ? "read-only"
    : p.v === 2 && p.s === DESKTOP_WORKSPACE_SCOPE ? DESKTOP_WORKSPACE_SCOPE : null;
  if(!scope || typeof p.n!=="string" || !B64_256.test(p.n) ||
     p.c!==challenge || p.r!==validateLoopbackRedirect(redirectUri) ||
     typeof p.e!=="number" || !Number.isSafeInteger(p.e) ||
     p.e<=now || p.e>now+DESKTOP_CODE_TTL_MS) {
    throw new ApiError(400,"INVALID_DESKTOP_CODE");
  }
  return { nonce: p.n, scope };
}

export function verifyDesktopCode(code:string,verifier:string,redirectUri:string,now=Date.now()):string {
  return verifyDesktopGrant(code, verifier, redirectUri, now).nonce;
}
