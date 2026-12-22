import { describe, expect, it, vi } from "vitest";
import { handleHttpRequest } from "../src/transport/http";
import { logServiceAccess } from "../src/transport/access-telemetry";
import { firstMcpCheck, grantReadiness } from "../src/transport/onboarding";
import * as verification from "../src/transport/verification";

const key = "private-enforcement-key";
const known = "vizier_verify_action";
const fixture = () => {
  const args = grantReadiness({}).example_arguments;
  return { ...args, agent: {id:"private-agent",owner:"private-owner"}, principal:{id:"private-owner"},
    action:{...args.action,target:"private-target.invalid"},
    context:{...args.context,request_id:"private-context"} };
};
function req(name: string, args: unknown, headers: Record<string,string>={}, stateless=false, notification=false) {
  const sample = firstMcpCheck(stateless);
  return new Request("https://vizier.example/mcp?private-query", {method:"POST",
    headers:{...sample.headers,"User-Agent":"private-user-agent","CF-Connecting-IP":"192.0.2.20",...headers,
      ...(stateless?{"Mcp-Name":name}:{})},
    body:JSON.stringify({ ...sample.body, ...(notification?{id:undefined}:{id:"private-rpc-id"}),
      params:{...sample.body.params,name,arguments:args} })});
}
function rows(calls: unknown[][]): Record<string,unknown>[] {
  return calls.flatMap(([entry])=>typeof entry==="string"?[JSON.parse(entry)]:[])
    .filter(x=>x.event==="agenda_service_access");
}
describe("content-free MCP commercial outcomes",()=>{
  it.each([false,true])("distinguishes HTTP 200 invalid tool and completed domain decisions (stateless=%s)",async(stateless)=>{
    const spy=vi.spyOn(console,"log").mockImplementation(()=>{});
    try {
      const bad=await handleHttpRequest(req(known,{private:"private-argument"},{},stateless),{apiKey:key});
      expect(bad.status).toBe(200);
      expect(await bad.json()).toMatchObject({error:{code:-32602}});
      expect(rows(spy.mock.calls)).toHaveLength(1);
      expect(rows(spy.mock.calls)[0]).toMatchObject({outcome:"protocol_error",rpc_outcome:"jsonrpc_error",
        tool_result:"rejected",domain_decision:null,authentication_status:"evaluation",usage_class:"external_attempt",payment_status:"not_verified"});
      spy.mockClear();
      const evaluation=await handleHttpRequest(req(known,fixture(),{},stateless),{apiKey:key});
      expect(evaluation.status).toBe(200);
      const value=await evaluation.json() as {result:{structuredContent:{decision:string}}};
      expect(["BLOCK","REVIEW"]).toContain(value.result.structuredContent.decision);
      expect(rows(spy.mock.calls)).toHaveLength(1);
      expect(rows(spy.mock.calls)[0]).toMatchObject({outcome:"success",rpc_outcome:"jsonrpc_result",
        tool_result:"completed_decision",domain_decision:value.result.structuredContent.decision,
        authentication_status:"evaluation",usage_class:"external_evaluation_candidate",payment_status:"not_verified"});
      spy.mockClear();
      const allowed=await handleHttpRequest(req(known,fixture(),{Authorization:"Bearer "+key},stateless),{apiKey:key});
      expect(allowed.status).toBe(200);
      const granted=await allowed.json() as {result:{structuredContent:{decision:string}}};
      expect(granted.result.structuredContent.decision).toBe("ALLOW");
      const events=rows(spy.mock.calls);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({rpc_outcome:"jsonrpc_result",tool_result:"completed_decision",domain_decision:"ALLOW",
        authentication_status:"authenticated",usage_class:"external_authenticated_candidate",payment_status:"not_verified"});
      expect(JSON.stringify(events)).not.toMatch(/private-|192\.0\.2\.20|vrf_/);
    } finally {spy.mockRestore();}
  });
  it.each([
    [{},grantReadiness({}).example_arguments,"documented_example"],
    [{"X-Client-Id":"agenda-owner-test"},fixture(),"owner_synthetic"],
    [{"User-Agent":"AgenstryBot"},fixture(),"service_probe"],
    [{"User-Agent":"ProofBench"},fixture(),"benchmark_probe"],
  ] as const)("separates declared probes and the exact public example from external candidates",async(headers,args,usage)=>{
    const spy=vi.spyOn(console,"log").mockImplementation(()=>{});
    try {
      const response=await handleHttpRequest(req(known,args,headers),{apiKey:key});
      expect(response.status).toBe(200);
      expect(rows(spy.mock.calls)).toHaveLength(1);
      expect(rows(spy.mock.calls)[0]).toMatchObject({usage_class:usage,tool_result:"completed_decision",payment_status:"not_verified"});
    }finally{spy.mockRestore();}
  });
  it("separates unknown tool, wrong credential, no-reply and retries with no leaked identifiers",async()=>{
    const spy=vi.spyOn(console,"log").mockImplementation(()=>{});
    try{
      const unknown=await handleHttpRequest(req("private-unknown-tool",fixture()),{apiKey:key});
      expect(unknown.status).toBe(200);
      expect(rows(spy.mock.calls)[0]).toMatchObject({mcp_tool:"unknown",tool_result:"rejected",rpc_outcome:"jsonrpc_error",domain_decision:null});
      spy.mockClear();
      const denied=await handleHttpRequest(req(known,fixture(),{Authorization:"Bearer private-bad"}),{apiKey:key});
      expect(denied.status).toBe(401);
      expect(rows(spy.mock.calls)[0]).toMatchObject({authentication_status:"denied",tool_result:"rejected",domain_decision:null,payment_status:"not_verified"});
      spy.mockClear();
      const notice=await handleHttpRequest(req(known,fixture(),{},false,true),{apiKey:key});
      expect(notice.status).toBe(202);
      expect(rows(spy.mock.calls)[0]).toMatchObject({rpc_outcome:"no_reply",tool_result:"not_executed",domain_decision:null,authentication_status:"not_assessed"});
      spy.mockClear();
      for(let i=0;i<2;i++) await handleHttpRequest(req(known,fixture()),{apiKey:key});
      const events=rows(spy.mock.calls);
      expect(events).toHaveLength(2);
      expect(events[0]?.event_id).not.toBe(events[1]?.event_id);
      expect(JSON.stringify(events)).not.toMatch(/private-|192\.0\.2\.20|vrf_/);
    }finally{spy.mockRestore();}
  });
  it("keeps the original HTTP runtime failure and records the parsed tool attempt once",async()=>{
    const spy=vi.spyOn(console,"log").mockImplementation(()=>{});
    const failure=vi.spyOn(verification,"verifyTransportAction").mockRejectedValueOnce(new Error("private-error"));
    try{
      const response=await handleHttpRequest(req(known,fixture()),{apiKey:key});
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({error:{code:"INTERNAL_ERROR"}});
      expect(rows(spy.mock.calls)).toHaveLength(1);
      expect(rows(spy.mock.calls)[0]).toMatchObject({operation:"tools/call",tool_result:"runtime_error",
        domain_decision:null,authentication_status:"evaluation",payment_status:"not_verified"});
      expect(JSON.stringify(rows(spy.mock.calls))).not.toContain("private-");
    }finally{failure.mockRestore();spy.mockRestore();}
  });
  it("never counts an error-shaped result or repeated observation as a completed decision",()=>{
    const spy=vi.spyOn(console,"log").mockImplementation(()=>{});
    try{
      const response=new Response(null,{status:200});
      const request=req(known,fixture());
      const evidence={mcpCall:{rpcOutcome:"jsonrpc_result",resultError:true,decision:"ALLOW",authStatus:"authenticated"}} as const;
      logServiceAccess(request,"tools/call",response,evidence);
      logServiceAccess(request,"tools/call",response,evidence);
      const events=rows(spy.mock.calls);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({tool_result:"tool_error",domain_decision:null,payment_status:"not_verified"});
    }finally{spy.mockRestore();}
  });
});
