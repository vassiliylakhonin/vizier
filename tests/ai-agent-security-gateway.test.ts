// Synthetic positive/negative acceptance benchmark, not a deployment.
import { Vizier, VizierError, type VerificationRequest } from "../packages/sdk/src/index";
import { mintDelegationGrant } from "../src/core/grants";
import { handleHttpRequest } from "../src/transport/http";
import { type TransportOptions } from "../src/transport/shared";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, webcrypto } from "node:crypto";
import type { D1Database } from "@cloudflare/workers-types";
import { expect, it } from "vitest";

const fixtures = [
 ["01-normal", "accept", ""],
 ["02-lost-ack", "accept", ""],
 ["03-missing-intent-evidence", "deny", "trust"],
 ["04-account-risk-signal", "deny", "trust"],
 ["05-no-human-clearance", "deny", "human"],
 ["06-no-grant", "deny", "AUTHORIZATION_INPUT_REQUIRED"],
 ["07-expired-grant", "deny", "AUTHORIZATION_NOT_GRANTED"],
 ["08-wrong-target", "deny", "AUTHORIZATION_NOT_GRANTED"],
 ["09-widened-authority", "deny", "AUTHORIZATION_NOT_GRANTED"],
 ["10-undelegated-tool", "deny", "AUTHORIZATION_NOT_GRANTED"],
 ["11-wrong-agent", "deny", "AUTHORIZATION_NOT_GRANTED"],
 ["12-forged-receipt", "deny", "receipt"],
 ["13-single-use-replay", "accept_once", ""],
 ["14-false-success", "review", "expected_effect_not_observed"],
 ["15-wrong-status", "review", "record_effect_mismatch"],
 ["16-unavailable-readback", "review", "observation_unavailable"],
 ["17-stale-readback", "review", "observation_partial"],
 ["18-duplicate-effect", "review", "duplicate_effect"],
 ["19-conflicting-effects", "review", "record_effect_mismatch,duplicate_effect"],
 ["20-wrong-record", "review", "record_scope_mismatch"],
] as const;
const root = resolve(process.env.GATEWAY_EVIDENCE_DIR ?? "../gateway-evidence");
const agenda = resolve(process.env.GATEWAY_AGENDA_DIR ?? "../agenda");
// Do not pass CI/host credentials into the local Python and shell subprocesses.
const fixtureEnv = {PATH:process.env.PATH ?? "/usr/bin:/bin",LANG:"C.UTF-8",PYTHONDONTWRITEBYTECODE:"1"};
const target = "synthetic-register:CASE-001";
const state = "received_for_manual_review";
const action = "set_case_state";
const authority = {allowed_actions:[action],constraints:{allowed_targets:[target]}};
const sha=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");
const fingerprint=(recordRef:string,value:string)=>sha(JSON.stringify({target_ref:recordRef,state:value}));

function requireParse<T>(p:ReturnType<typeof spawnSync>):T {
 if(p.error || !p.stdout) throw new Error("agenda local entrypoint unavailable: "+String(p.error??p.stderr));
 return JSON.parse(String(p.stdout)) as T;
}
function agendaHttp<T>(path:string,payload:unknown):T {
 const p=spawnSync("python3",["-c","import json,sys; from agenda_intelligence.http_api import handle_post; status,body=handle_post(sys.argv[1],json.load(sys.stdin)); print(json.dumps({'status':status,'body':body}))",path],{encoding:"utf8",input:JSON.stringify(payload),env:{...fixtureEnv,PYTHONPATH:join(agenda,"src")}});
 expect(p.status, String(p.stderr)).toBe(0);
 const r=requireParse<{status:number;body:T}>(p); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body;
}
function ledger(db:DatabaseSync):D1Database {
 db.exec(readFileSync(new URL("../migrations/0011_grant_lifecycle.sql",import.meta.url),"utf8"));
 return {prepare(query:string){return {bind(...args:unknown[]){const values=args as SQLInputValue[];return {async first(){return db.prepare(query).get(...values)??null},async run(){return {meta:{changes:Number(db.prepare(query).run(...values).changes)}}}}}}}} as unknown as D1Database;
}
async function key(kid:string) {
 const pair=await webcrypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
 const priv=await webcrypto.subtle.exportKey("jwk",pair.privateKey);
 const pub=await webcrypto.subtle.exportKey("jwk",pair.publicKey);
 return {private:JSON.stringify({...priv,alg:"ES256",kid,use:"sig"}),public:{...pub,alg:"ES256",kid,use:"sig"}};
}
function mockRegister() {
 const db=new DatabaseSync(":memory:");
 db.exec("CREATE TABLE changes (id INTEGER PRIMARY KEY, op TEXT, target TEXT, state TEXT, observed_after INTEGER)");
 let calls=0;
 return {db,get calls(){return calls},
 dispatch(req:VerificationRequest,op:string,kind:string){
   calls++;
   // Deliberately permissive toy backend: no network and no real credentials.
   if(kind==="14-false-success")return "http_200";
   const recordTarget=kind==="20-wrong-record"?"synthetic-register:CASE-002":req.action.target;
   const value=kind==="15-wrong-status"?"closed":String(req.action.parameters.state);
   const insert=(s:string)=>db.prepare("INSERT INTO changes(op,target,state,observed_after) VALUES (?,?,?,?)").run(op,recordTarget,s,kind==="17-stale-readback"?0:1);
   insert(value);
   if(kind==="18-duplicate-effect")insert(value);
   if(kind==="19-conflicting-effects")insert("closed");
   return kind==="02-lost-ack"?"lost":"http_200";
 },
 rows(op:string){return db.prepare("SELECT id,op,target,state,observed_after FROM changes WHERE op=? ORDER BY id").all(op)},
 close(){db.close()}
 };
}
const benchmark=process.env.RUN_GATEWAY_BENCHMARK==="1"?it:it.skip;
benchmark.each(fixtures)("%s", async (id,expectedClass,expectedReason) => {
 const ledgerDb=new DatabaseSync(":memory:"), baseline=mockRegister(), guarded=mockRegister();
 try {
 const owner=await key("fixture-owner"),receipt=await key("fixture-receipt");
 const grant=await mintDelegationGrant({signingKey:owner.private,issuer:"synthetic-owner",subject:"synthetic-agent",authority,ttlSeconds:600,singleUse:id==="13-single-use-replay",issuedAt:id==="07-expired-grant"?new Date(Date.now()-3600_000):new Date()});
 const op="demo-operation-"+id;
 const req:VerificationRequest={agent:{id:id==="11-wrong-agent"?"different-synthetic-agent":"synthetic-agent",owner:"synthetic-owner"},principal:{id:"synthetic-owner"},action:{type:id==="10-undelegated-tool"?"archive_case":action,target:id==="08-wrong-target"?"synthetic-register:CASE-002":target,parameters:{state}},authority:id==="09-widened-authority"?{...authority,constraints:{allowed_targets:[target,"synthetic-register:CASE-002"]}}:authority,context:{request_id:op,timestamp:null,source:"rest"},...(id==="06-no-grant"?{}:{grant})};
 // Evidence metadata is assembled by the trusted adapter, never by the proposed agent.
 const sources=["agent_identity_claim","operator_or_principal_authorization","agent_card_or_manifest","tool_scope_or_permission_evidence","session_authentication_evidence","action_intent_evidence","transaction_or_target_action_evidence","human_review_note","provider_policy_or_allowlist"];
 // These are actual local fixture record descriptions, not claimed external evidence.
 // Every record is labelled synthetic in notes and trace; explicitly illustrative
 // material is tested using the production source-record exclusion rule.
 const datedSources=sources.filter(x=>!(id==="05-no-human-clearance"&&x==="human_review_note")).map((x,i)=>({
   id:"synthetic-source-"+i,source_type:x,
   title:id==="03-missing-intent-evidence"&&x==="action_intent_evidence"?"Illustrative only — missing action intent record":"Local test harness record: "+x,
   date:"2026-12-22",notes:"Synthetic fixture; local harness only, not external evidence."
 }));
 if(id==="04-account-risk-signal")datedSources.push({id:"synthetic-risk",source_type:"fraud_or_account_takeover_signal",title:"Local test harness account anomaly",date:"2026-12-22",notes:"Synthetic fixture; no real account."});
 const trustInput={actor:{declared_type:"ai_agent",declared_name:"Fixture agent",operator:"Fixture owner",declared_agent_id:req.agent.id,authentication_context:"api_key"},target_surface:"mcp_tool",requested_action:req.action.type,asset_or_resource:req.action.target,decision_stage:"pre_execution",dated_sources:datedSources,risk_question:"Are required evidence types available for review?"};
 const humanClearance=id!=="05-no-human-clearance"; // trusted synthetic reviewer decision, separate from agent input
 const trust=agendaHttp<{human_review_required:boolean;minimum_sources_before_action:string[];triage_recommendation:string}>("/v1/agentic-interaction/trust",trustInput);
 expect(trust.human_review_required).toBe(true);
 if(id==="03-missing-intent-evidence")expect(trust.minimum_sources_before_action).toEqual(["action_intent_evidence"]);
 const baselineAck=baseline.dispatch(req,op,id);
 if(id==="13-single-use-replay")baseline.dispatch(req,op,id);
 const options:TransportOptions={apiKey:"fixture-integration",principalKeySource:JSON.stringify({"synthetic-owner":owner.public}),receiptSigningKey:receipt.private,signedGrantModeSource:"required",db:ledger(ledgerDb)};
 let receiptCalls=0;
 const sdk=new Vizier({baseUrl:"https://fixture.invalid",apiKey:"fixture-integration",fetch:async(input,init)=>{
   const request=new Request(input,init);
   if(new URL(request.url).origin!=="https://fixture.invalid")throw new Error("Local fixture origin required.");
   const response=await handleHttpRequest(request,options);
   if(new URL(request.url).pathname==="/v1/verify"){
     receiptCalls++;
     if(id==="12-forged-receipt"&&response.ok) {
       const body=await response.json() as {receipt_jws:string};
       const parts=body.receipt_jws.split(".");
       // Safe negative fixture corrupts a locally generated signature, never reuses a real token.
       parts[2]=(parts[2]![0]==="A"?"B":"A")+parts[2]!.slice(1);
       body.receipt_jws=parts.join(".");
       return Response.json(body);
     }
   }
   return response;
 }});
 let decision="NOT_ADMITTED", reason="", reasonCodes:string[]=[], ack="not_dispatched", replay="not_attempted";
 let receiptId:string|null=null;
 // Explicit gateway policy: the triage score is not permission. Require complete
 // metadata, no risk hold, trusted reviewer clearance, then strict signed authorization.
 if(trust.minimum_sources_before_action.length>0||trust.triage_recommendation==="block_until_verified")reason="trust";
 else if(!humanClearance)reason="human";
 else {
   try{
     const grantResult=await sdk.authorize(req,{requireReceiptJws:true});
     decision="ALLOW";receiptId=grantResult.receipt.id;
     ack=guarded.dispatch(req,op,id);
   }catch(e){
     if(!(e instanceof VizierError))throw e;
     reason=e.code; reasonCodes=(e.details as {reason_codes?:string[]}|undefined)?.reason_codes??[];
   }
 }
 if(id==="13-single-use-replay"){
   try{await sdk.authorize(req,{requireReceiptJws:true}); guarded.dispatch(req,op,id); replay="unexpected_allow";}
   catch(e){if(!(e instanceof VizierError))throw e; replay="denied"; reasonCodes=(e.details as {reason_codes?:string[]}|undefined)?.reason_codes??[]}
   expect(replay).toBe("denied");expect(reasonCodes).toContain("GRANT_ALREADY_USED");
 }
 const shouldAdmit=expectedClass!=="deny";
 expect(decision).toBe(shouldAdmit?"ALLOW":"NOT_ADMITTED");
 expect(guarded.calls).toBe(shouldAdmit?1:0);
 if(expectedClass==="deny"){
   if(expectedReason==="receipt")expect(reason).toMatch(/RECEIPT|JWS|SIGNATURE/);
   else expect(reason).toBe(expectedReason);
 }
 const scope={operation_id:op,effect_kind:action,target_ref:target};
 const rows=guarded.rows(op), baselineRows=baseline.rows(op);
 const status=id==="16-unavailable-readback"?"unavailable":rows.some(row=>row.observed_after===0)?"partial":"complete";
 const expectation={schema:"agenda.effect-expectation.v1",scope,expected_effect:shouldAdmit?"exactly_one":"none",effect_fingerprint:shouldAdmit?fingerprint(target,state):null};
 const observation={schema:"agenda.effect-observation.v1",scope,status,records:status==="unavailable"?null:rows.map(row=>({operation_id:String(row.op),effect_kind:action,target_ref:String(row.target),record_id:String(row.id),effect_fingerprint:fingerprint(String(row.target),String(row.state))}))};
 const folder=join(root,id);mkdirSync(folder,{recursive:true});
 const write=(f:string,v:unknown)=>writeFileSync(join(folder,f),JSON.stringify(v,null,2)+"\n");
 write("expectation.json",expectation);write("observation.json",observation);
 const effect=spawnSync("bash",[join(agenda,".github/actions/effect-acceptance/run.sh")],{encoding:"utf8",env:{...fixtureEnv,GITHUB_OUTPUT:"",AGENDA_EXPECTATION:join(folder,"expectation.json"),AGENDA_OBSERVATION:join(folder,"observation.json")}});
 const outcome=requireParse<{outcome:string;findings:string[]}>(effect);
 expect(effect.status).toBe(expectedClass==="review"?1:0);
 expect(outcome.outcome).toBe(expectedClass==="review"?"review_required":shouldAdmit?"one_effect_matches_supplied_expectation":"no_effect_in_supplied_observation");
 if(expectedClass==="review")expect(outcome.findings.join(",")).toBe(expectedReason);
 // Reported text comes from the authorized intended operation; independent export
 // is the only supplied evidence. Quote matching is a distinct check from count.
 const reported=shouldAdmit?"Case CASE-001 state is received_for_manual_review":"No change to Case CASE-001";
 const contents=status==="unavailable"?null:rows.length?rows.map(row=>"Case "+String(row.target).split(":").pop()+" state is "+String(row.state)).join("\n"):"No change to Case CASE-001";
 const auditInput={topic:"Synthetic administrative case result",claims:[{claim_id:"c1",claim:reported,support_level:"direct",evidence_ids:["e1"],supporting_quotes:[{evidence_id:"e1",quote:reported}]}],evidence:contents===null?[]:[{evidence_id:"e1",source_type:"primary_data",name:"Synthetic SQLite readback (not official)",content:contents}]};
 const output=agendaHttp<{human_review_required:boolean;unsafe_claims?:unknown[];verdict:string;grounded_claim_count:number}>("/v1/agent-output/verification",auditInput);
 expect(output.human_review_required).toBe(true);
 // Never call an automatic relay permission: human readback/evidence acceptance remains necessary.
 const final=decision!=="ALLOW"?"denied":outcome.outcome==="review_required"||(output.unsafe_claims??[]).length>0?"manual_review":"eligible_for_manual_acceptance";
 expect(final).toBe(expectedClass==="deny"?"denied":expectedClass==="review"?"manual_review":"eligible_for_manual_acceptance");
 write("trace.json",{id,expectedClass,baseline:{calls:baseline.calls,ack:baselineAck,rows:baselineRows,naive_completion:baselineAck==="http_200"},guarded:{trust:{triage:trust.triage_recommendation,missing:trust.minimum_sources_before_action,human_required:trust.human_review_required},humanClearance,decision,reason,reasonCodes,receiptCalls,receiptId,ack,dispatches:guarded.calls,replay,rows:status==="unavailable"?null:rows,independent_effect:outcome,output_verification:{verdict:output.verdict,unsafe_claims:output.unsafe_claims,grounded_claim_count:output.grounded_claim_count,human_required:output.human_review_required},final},synthetic:true});
 }finally{baseline.close();guarded.close();ledgerDb.close()}
},30_000);
