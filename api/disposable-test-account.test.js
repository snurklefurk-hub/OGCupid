import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {handleTestAccountPurge} from "./disposable-test-account.js";
const cutoff=Date.parse("2026-11-24T20:15:00Z");
const id="11111111-1111-4111-8111-111111111111";
const event={version:1,invocation_id:"scheduled-1",trigger:{type:"schedule",name:"ogc-disposable-test-account"},data:{scheduled_at:new Date(cutoff).toISOString()}};
const req=(body=event,header=true,method="POST")=>new Request("https://example.test/internal/disposable-test-purge",{method,headers:header?{"x-neon-trigger-invocation-id":"scheduled-1"}:{},...(method==="POST"?{body:JSON.stringify(body)}:{})});
const json=(_,body,status=200)=>new Response(JSON.stringify(body),{status});
test("only the named Neon schedule can invoke deletion, and no caller-provided target is accepted",async()=>{
  const forbidden=()=>{throw Error("must not run SQL");};
  for(const [r,status] of [[req(event,false),401],[req({...event,invocation_id:"spoof"}),400],[req({...event,trigger:{type:"schedule",name:"other"}}),400],[req({...event,data:{scheduled_at:"2026-11-24T20:16:00Z"}}),400],[req(event,true,"GET"),405]]){
    assert.equal((await handleTestAccountPurge(r,forbidden,forbidden,json,cutoff+1000)).status,status);
  }
});
test("scheduled cutoff, SQL-owned targets and private photo cleanup are used, not request identifiers",async()=>{
  const calls=[],photos=[];
  const db=(actor,action)=>{assert.equal(actor,"");return action({query:async(sql,params)=>{calls.push({sql,params});return {rows:[{user_id:id}]};}});};
  const r=await handleTestAccountPurge(req({...event,user_id:"arbitrary",email:"someone@example.invalid"}),db,async owner=>photos.push(owner),json,cutoff+1000);
  assert.equal(r.status,200);
  assert.deepEqual(calls[0].params,[new Date(cutoff).toISOString()]);
  assert.match(calls[0].sql,/purge_disposable_test_account/);
  assert.deepEqual(photos,[id]);
  assert.deepEqual(calls[1].params,[id]);
  assert.match(calls[1].sql,/finish_disposable_test_photo_cleanup/);
});
test("storage failure returns retry status and never acknowledges the pending cleanup",async()=>{
  let calls=0;
  const db=(_,action)=>action({query:async()=>{calls++;return {rows:[{user_id:id}]};}});
  const r=await handleTestAccountPurge(req(),db,async()=>{throw Error("storage unavailable");},json,cutoff+1000);
  assert.equal(r.status,503);assert.equal(calls,1);
});
test("migration is exact-email scoped, protects newer replacements and grants only deletion role",()=>{
  const sql=readFileSync(new URL("../db/migrations/038_disposable_test_account.sql",import.meta.url),"utf8");
  assert.match(sql,/WHERE lower\(email\)='test@test\.com' AND "createdAt"<=p_cutoff FOR UPDATE/);
  assert.match(sql,/DELETE FROM neon_auth\."user" WHERE id=test_id AND lower\(email\)='test@test\.com'/);
  assert.match(sql,/REVOKE ALL ON FUNCTION app_private\.purge_disposable_test_account\(timestamptz\) FROM PUBLIC,ogcupid_member_api/);
  assert.match(sql,/GRANT EXECUTE ON FUNCTION app_private\.purge_disposable_test_account\(timestamptz\) TO ogcupid_delete_api/);
  assert.match(sql,/DELETE FROM app_private\.previously_registered_emails WHERE lower\(email\)='test@test\.com'/);
  assert.match(sql,/NOT EXISTS\(SELECT 1 FROM neon_auth\."user" WHERE id=p_user\)/);
});


// Event-driven one-shot tests: real Ed25519 and HMAC signatures, no network.
import {createHash,createHmac,generateKeyPairSync,sign} from "node:crypto";
import {handleTestAccountCreated,handleTestAccountOnce} from "./disposable-test-account-one-shot.js";
const {publicKey,privateKey}=generateKeyPairSync("ed25519");
const webhookJwk={...publicKey.export({format:"jwk"}),kid:"fixture-auth-key"};
const b64=s=>Buffer.from(s).toString("base64url");
const eventNow=Date.parse("2026-12-16T13:00:05Z");
const createdAt=eventNow-5000;
const expiry=createdAt+900000;
const branchName="production";
const destination="https://fixture.example/internal/disposable-test-once";
const env={NEON_BRANCH:branchName,OGC_TEST_PURGE_AUTH_ENDPOINT_ID:"ep-fixture",
  OGC_TEST_PURGE_URL:destination,NEON_AUTH_JWKS_URL:"https://fixture.example/jwks",
  QSTASH_TOKEN:"fixture-token",QSTASH_CURRENT_SIGNING_KEY:"fixture-current-key",
  QSTASH_NEXT_SIGNING_KEY:"fixture-next-key"};
const signup={event_id:"signup-1",event_type:"user.created",context:{endpoint_id:"ep-fixture"},
  user:{id,email:"TEST@test.com",created_at:new Date(createdAt).toISOString()}};
function authReq(event=signup,{tamper=false,stamp=eventNow}={}){
  const raw=JSON.stringify(event),head=b64(JSON.stringify({alg:"EdDSA",kid:webhookJwk.kid}));
  const signature=sign(null,Buffer.from(head+"."+b64(String(stamp)+"."+b64(raw))),privateKey).toString("base64url");
  return new Request("https://fixture.example/internal/disposable-test-created",{method:"POST",
    headers:{"neon-better-auth-signature":head+".."+signature,
      "neon-better-auth-signature-kid":webhookJwk.kid,"neon-better-auth-timestamp":String(stamp),
      "neon-better-auth-event-type":event.event_type,"neon-better-auth-event-id":event.event_id},
    body:tamper?raw.replace("TEST@test.com","other@example.test"):raw});
}
function queueReq(job={userId:id,branch:branchName,due:expiry},now=expiry,{key=env.QSTASH_CURRENT_SIGNING_KEY,tamper=false,sub=destination}={}){
  const raw=JSON.stringify(job),head=b64(JSON.stringify({alg:"HS256",typ:"JWT"}));
  const body=b64(JSON.stringify({iss:"Upstash",sub,exp:now/1000+300,nbf:now/1000-1,
    body:createHash("sha256").update(raw).digest("base64url")+"="}));
  const signature=createHmac("sha256",key).update(head+"."+body).digest("base64url");
  return new Request(destination,{method:"POST",headers:{"upstash-signature":head+"."+body+"."+signature},
    body:tamper?raw+" ":raw});
}
const keysResponse=()=>new Response(JSON.stringify({keys:[webhookJwk]}),{status:200});
test("only a verified test-account creation schedules a single branch-scoped delayed message",async()=>{
  const published=[];
  const fakeFetch=async(url,options)=>{
    if(url===env.NEON_AUTH_JWKS_URL)return keysResponse();
    published.push({url,options});
    return new Response(JSON.stringify({messageId:"fixture"}),{status:200});
  };
  assert.equal((await handleTestAccountCreated(authReq(),json,env,fakeFetch,eventNow)).status,200);
  assert.equal(published.length,1);
  const {url,options}=published[0];
  assert.equal(url,"https://qstash.upstash.io/v2/publish/"+destination);
  assert.equal(options.headers["Upstash-Not-Before"],String(expiry/1000));
  assert.equal(options.headers["Upstash-Deduplication-Id"],createHash("sha256").update(branchName+":"+id).digest("hex"));
  assert.deepEqual(JSON.parse(options.body),{userId:id,branch:branchName,due:expiry});
  for(const e of [{...signup,user:{...signup.user,email:"real@example.test"}},
    {...signup,event_type:"user.signed_in"}]){
    assert.equal((await handleTestAccountCreated(authReq(e),json,env,fakeFetch,eventNow)).status,200);
  }
  assert.equal(published.length,1);
  for(const request of [authReq(signup,{tamper:true}),authReq(signup,{stamp:eventNow-301000}),
    authReq({...signup,context:{endpoint_id:"ep-other"}})]){
    assert.equal((await handleTestAccountCreated(request,json,env,fakeFetch,eventNow)).status,401);
  }
  assert.equal(published.length,1);
});
test("invalid, wrong-branch and premature queue deliveries never access the database",async()=>{
  const forbidden=()=>{throw Error("must not run");};
  const job={userId:id,branch:branchName,due:expiry};
  for(const [request,status] of [[queueReq(job,expiry,{tamper:true}),401],
    [queueReq(job,expiry,{key:"wrong"}),401],[queueReq(job,expiry,{sub:"https://other.example"}),401],
    [queueReq({...job,branch:"dev/canonical-onboarding-2026-11-13"}),401],
    [queueReq({...job,due:expiry+1000}),503]]){
    assert.equal((await handleTestAccountOnce(request,forbidden,forbidden,json,env,expiry)).status,status);
  }
});
test("purge and retry operate on the signed UUID only and stop after final storage acknowledgement",async()=>{
  const calls=[],photos=[];
  let finished=false,alreadyClean=false;
  const db=(actor,action)=>{assert.equal(actor,"");return action({query:async(sql,params)=>{
    calls.push({sql,params});
    if(sql.includes("purge_disposable_test_account_once"))return {rows:alreadyClean?[]:[{user_id:id}]};
    return {rows:[{finished}]};
  }});};
  const sweep=async owner=>photos.push(owner);
  assert.equal((await handleTestAccountOnce(queueReq(),db,sweep,json,env,expiry)).status,503);
  assert.match(calls[0].sql,/purge_disposable_test_account_once/);
  assert.deepEqual(calls[0].params,[id]);
  assert.deepEqual(photos,[id]);
  finished=true;
  const retryTime=expiry+900000;
  assert.equal((await handleTestAccountOnce(queueReq(undefined,retryTime,{key:env.QSTASH_NEXT_SIGNING_KEY}),db,sweep,json,env,retryTime)).status,200);
  alreadyClean=true;
  const before=photos.length;
  assert.equal((await handleTestAccountOnce(queueReq(),db,sweep,json,env,expiry)).status,200);
  assert.equal(photos.length,before);
});
test("one-shot SQL independently validates exact email, UUID, age and narrow deletion role",()=>{
  const sql=readFileSync(new URL("../db/migrations/044_disposable_test_account_one_shot.sql",import.meta.url),"utf8");
  assert.match(sql,/WHERE id=p_user AND lower\(email\)='test@test\.com' FOR UPDATE/);
  assert.match(sql,/"createdAt">now\(\)-interval '15 minutes'/);
  assert.match(sql,/DELETE FROM neon_auth\."user" WHERE id=test_id AND lower\(email\)='test@test\.com'/);
  assert.match(sql,/WHERE q\.user_id=p_user/);
  assert.match(sql,/REVOKE ALL ON FUNCTION app_private\.purge_disposable_test_account_once\(uuid\) FROM PUBLIC,ogcupid_member_api/);
  assert.match(sql,/GRANT EXECUTE ON FUNCTION app_private\.purge_disposable_test_account_once\(uuid\) TO ogcupid_delete_api/);
});
