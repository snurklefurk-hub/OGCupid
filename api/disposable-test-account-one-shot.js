
// Event-driven replacement for the old recurring schedule. All config is
// server-side. No delayed browser timer and no idle database connection.
import {createHash,createHmac,createPublicKey,timingSafeEqual,verify} from "node:crypto";

const DELAY_MS=15*60*1000;
const MAX_BODY=32000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRANCHES=new Set(["production","dev/canonical-onboarding-2026-11-13"]);
const B64=/^[A-Za-z0-9_-]+$/;
const b64=s=>Buffer.from(s).toString("base64url");
const parse64=s=>JSON.parse(Buffer.from(s,"base64url").toString("utf8"));
const same=(a,b)=>a.length===b.length&&timingSafeEqual(a,b);

function config(env){
  const branch=env.NEON_BRANCH;
  if(!BRANCHES.has(branch)||!env.OGC_TEST_PURGE_AUTH_ENDPOINT_ID||
    !env.OGC_TEST_PURGE_URL||!env.NEON_AUTH_JWKS_URL||!env.QSTASH_TOKEN||
    !env.QSTASH_CURRENT_SIGNING_KEY||!env.QSTASH_NEXT_SIGNING_KEY)
    throw Error("One-shot cleanup not configured");
  const target=new URL(env.OGC_TEST_PURGE_URL);
  const queue=new URL(env.QSTASH_URL||"https://qstash.upstash.io");
  const jwks=new URL(env.NEON_AUTH_JWKS_URL);
  if(target.protocol!=="https:"||target.username||target.password||target.search||target.hash||
     target.pathname!=="/internal/disposable-test-once"||
     queue.protocol!=="https:"||queue.username||queue.password||queue.port||
     !/^qstash(?:-[a-z0-9-]+)?\.upstash\.io$/.test(queue.hostname)||
     queue.pathname!=="/"||queue.search||queue.hash||
     jwks.protocol!=="https:"||jwks.username||jwks.password)
    throw Error("Invalid cleanup configuration");
  return {branch,endpoint:env.OGC_TEST_PURGE_AUTH_ENDPOINT_ID,target:target.href,
    queue:queue.origin,jwks:jwks.href,token:env.QSTASH_TOKEN,
    signingKeys:[env.QSTASH_CURRENT_SIGNING_KEY,env.QSTASH_NEXT_SIGNING_KEY]};
}

async function bodyText(request){
  const declared=Number(request.headers.get("content-length")||0);
  if(declared>MAX_BODY)throw Error("Oversized body");
  const reader=request.body?.getReader();
  if(!reader)throw Error("Missing body");
  const chunks=[];let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>MAX_BODY)throw Error("Oversized body");
      chunks.push(value);
    }
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}

// Neon Managed Better Auth's detached Ed25519 JWS, including the timestamp.
class RetryableAuthVerificationError extends Error {}
async function verifyAuthEvent(raw,headers,cfg,fetcher,now){
  const signature=headers.get("neon-better-auth-signature")||"";
  const kid=headers.get("neon-better-auth-signature-kid")||"";
  const stamp=headers.get("neon-better-auth-timestamp")||"";
  const [head,empty,sig,...extra]=signature.split(".");
  if(!kid||kid.length>200||! /^\d{13}$/.test(stamp)||
    Math.abs(now-Number(stamp))>300000||!head||empty!==""||!sig||
    !B64.test(head)||!B64.test(sig)||extra.length)throw Error("Invalid signature");
  const protectedHeader=parse64(head);
  if(protectedHeader.alg!=="EdDSA"||protectedHeader.kid!==kid)throw Error("Invalid key");
  let keys;
  try{
    const response=await fetcher(cfg.jwks,{redirect:"error",signal:AbortSignal.timeout(4000)});
    if(!response.ok)throw Error("JWKS unavailable");
    keys=(await response.json()).keys;
  }catch{throw new RetryableAuthVerificationError();}
  const jwk=keys?.find(k=>k.kid===kid&&k.kty==="OKP"&&k.crv==="Ed25519");
  if(!jwk||!verify(null,Buffer.from(head+"."+b64(stamp+"."+b64(raw))),
    createPublicKey({key:jwk,format:"jwk"}),Buffer.from(sig,"base64url")))throw Error("Invalid signature");
  const event=JSON.parse(raw);
  if(event.context?.endpoint_id!==cfg.endpoint||
    event.event_type!==headers.get("neon-better-auth-event-type")||
    event.event_id!==headers.get("neon-better-auth-event-id"))throw Error("Invalid event scope");
  return event;
}

// Verify the delivery JWT with either of QStash's signing keys and bind it
// to both the exact endpoint and raw body. Never trust an unsigned UUID.
function verifyQueueDelivery(raw,signature,cfg,now){
  const [head,body,sig,...extra]=(signature||"").split(".");
  if(!head||!body||!sig||extra.length||![head,body,sig].every(x=>B64.test(x)))
    throw Error("Invalid queue signature");
  const header=parse64(head),claims=parse64(body);
  if(header.alg!=="HS256"||!cfg.signingKeys.some(key=>same(
    createHmac("sha256",key).update(head+"."+body).digest(),Buffer.from(sig,"base64url"))))
    throw Error("Invalid queue signature");
  const seconds=now/1000;
  if(claims.iss!=="Upstash"||claims.sub!==cfg.target||
    !Number.isFinite(claims.exp)||claims.exp<=seconds||
    !Number.isFinite(claims.nbf)||claims.nbf>seconds+5||
    typeof claims.body!=="string"||!same(
      createHash("sha256").update(raw).digest(),Buffer.from(claims.body,"base64url")))
    throw Error("Invalid delivery claims");
}

export async function handleTestAccountCreated(request,json,env=process.env,fetcher=fetch,now=Date.now()){
  if(request.method!=="POST")return json(request,{error:"Method not allowed"},405);
  let cfg,raw,event;
  try{cfg=config(env);}catch{return json(request,{error:"Cleanup unavailable"},503);}
  try{raw=await bodyText(request);event=await verifyAuthEvent(raw,request.headers,cfg,fetcher,now);}
  catch(error){return error instanceof RetryableAuthVerificationError
    ?json(request,{error:"Auth verification temporarily unavailable"},503)
    :json(request,{error:"Invalid Auth event"},401);}
  if(event.event_type!=="user.created"||typeof event.user?.email!=="string"||event.user.email.toLowerCase()!=="test@test.com")
    return json(request,{ok:true,ignored:true});
  const userId=event.user.id,created=Date.parse(event.user.created_at);
  if(typeof userId!=="string"||!UUID.test(userId)||!Number.isFinite(created)||created>now+5000)
    return json(request,{error:"Invalid disposable account event"},400);
  const due=created+DELAY_MS;
  try{
    // Deduplicate immediate webhook retries. The database independently makes
    // later duplicate delivery harmless. Only a test UUID/branch leaves Neon.
    const response=await fetcher(cfg.queue+"/v2/publish/"+cfg.target,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(4000),
      headers:{"Authorization":"Bearer "+cfg.token,"Content-Type":"application/json",
        "Upstash-Not-Before":String(Math.ceil(Math.max(due,now+1000)/1000)),
        "Upstash-Deduplication-Id":createHash("sha256").update(cfg.branch+":"+userId).digest("hex"),
        "Upstash-Retries":"3","Upstash-Retry-Delay":"900000","Upstash-Redact-Fields":"body"},
      body:JSON.stringify({userId,branch:cfg.branch,due})
    });
    if(!response.ok)throw Error("Queue rejected job");
    return json(request,{ok:true,scheduled:true});
  }catch{return json(request,{error:"Could not schedule cleanup"},503);}
}

export async function handleTestAccountOnce(request,withDeletionAuthority,removePhotoPrefix,json,env=process.env,now=Date.now()){
  if(request.method!=="POST")return json(request,{error:"Method not allowed"},405);
  let cfg,job,raw;
  try{cfg=config(env);}catch{return json(request,{error:"Cleanup unavailable"},503);}
  try{
    raw=await bodyText(request);
    verifyQueueDelivery(raw,request.headers.get("upstash-signature"),cfg,now);
    job=JSON.parse(raw);
    if(job.branch!==cfg.branch||typeof job.userId!=="string"||!UUID.test(job.userId)||
       !Number.isSafeInteger(job.due))throw Error("Invalid job");
  }catch{return json(request,{error:"Invalid cleanup delivery"},401);}
  if(job.due>now)return json(request,{error:"Account has not expired"},503);
  try{
    const result=await withDeletionAuthority("",client=>client.query(
      "SELECT app_private.purge_disposable_test_account_once($1::uuid) AS user_id",[job.userId]));
    if(!result.rows.length)return json(request,{ok:true,cleaned:0});
    if(result.rows.length!==1||result.rows[0].user_id!==job.userId)
      throw Error("Unexpected cleanup target");
    await removePhotoPrefix(job.userId);
    const finish=await withDeletionAuthority("",client=>client.query(
      "SELECT app_private.finish_disposable_test_photo_cleanup($1::uuid) AS finished",[job.userId]));
    // Migration 038 intentionally retains the UUID for 15 minutes to catch
    // in-flight uploads. A delayed retry sweeps that UUID only; it cannot
    // delete a replacement account. After acknowledgement no job recurs.
    if(finish.rows[0]?.finished!==true)
      return json(request,{error:"Pending final private-photo sweep"},503);
    return json(request,{ok:true,cleaned:1});
  }catch{return json(request,{error:"Test account cleanup failed"},503);}
}
