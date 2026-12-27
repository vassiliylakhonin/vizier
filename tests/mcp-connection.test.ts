import { describe, expect, it, vi } from "vitest";
import { handleHttpRequest } from "../src/transport/http";

const VERSION = "2025-11-25";
const STATELESS = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/protocolVersion": STATELESS,
  "io.modelcontextprotocol/clientCapabilities": {},
};

function post(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, notification = false) {
  return new Request("https://vizier.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", ...(!notification ? { id: 1 } : {}), method, params }),
  });
}

describe("MCP connection recovery", () => {
  it.each([
    ['unsupported_version','tools/list',{_meta:{...meta,'io.modelcontextprotocol/protocolVersion':'private-client-revision'}},
      {'MCP-Protocol-Version':'private-client-revision','Mcp-Method':'tools/list'},'_meta'],
    ['profile_method_mismatch','server/discover',{},{},'server/discover'],
    ['invalid_request','notifications/initialized',{},
      {'MCP-Protocol-Version':VERSION},'JSON-RPC'],
  ] as const)('gives a targeted correction for %s while keeping the refusal',async(reason,method,params,headers,term)=>{
    const request=post(method,params,{...headers});
    const rejected=await handleHttpRequest(reason==='invalid_request'
      ? new Request(request,{body:JSON.stringify({jsonrpc:'1.0',id:1,method,params})}) : request);
    const body=await rejected.json() as {error:{data:{connection_hint:ReturnType<typeof import('../src/transport/mcp-profiles').connectionHint> & {correction:string}}}};
    const hint=body.error.data.connection_hint;
    expect(hint.reason).toBe(reason);
    expect(hint.correction).toContain(term);
    expect(hint.automatic_retry).toBe(false);
    const sequence=hint.recovery_requests.find(r=>r.profile===hint.recommended_profile)!;
    for(const step of [sequence,...sequence.follow_up_requests]) {
      expect(['initialize','server/discover','notifications/initialized','tools/list']).toContain(step.body.method);
      const recovered=await handleHttpRequest(new Request('https://vizier.example/mcp',{
        method:'POST',headers:step.headers,body:JSON.stringify(step.body)}));
      expect([200,202]).toContain(recovered.status);
    }
  });
  it("publishes executable profile-specific connections before a failed request", async () => {
    for (const path of ["/mcp", "/.well-known/mcp-probing.json"]) {
      const document = await handleHttpRequest(new Request(`https://vizier.example${path}`));
      expect(document.status).toBe(200);
      const body = await document.json() as { connection_guide: ReturnType<typeof import("../src/transport/mcp-profiles").connectionGuide> };
      const guide = body.connection_guide;
      expect(guide).toMatchObject({ recommended_profile: "session", recommended_protocol_version: VERSION, automatic_retry: false });
      expect(guide).not.toHaveProperty("reason");
      expect(guide.recovery_requests).toHaveLength(2);
      for (const sequence of guide.recovery_requests) {
        expect(sequence.body.method).toBe(sequence.profile === "session" ? "initialize" : "server/discover");
        expect(JSON.stringify(sequence)).not.toContain("tools/call");
        for (const step of [sequence, ...sequence.follow_up_requests]) {
          const response = await handleHttpRequest(new Request(`https://vizier.example${step.endpoint}`, {
            method: step.method, headers: step.headers, body: JSON.stringify(step.body),
          }));
          expect(response.status).toBe(step.body.method === "notifications/initialized" ? 202 : 200);
          if (step.body.method === "tools/list") {
            expect(await response.json()).toMatchObject({ result: { tools: [{ name: "vizier_verify_action" }] } });
          }
        }
      }
    }
  });

  it("serves the stateless profile to a caller mirroring any accepted revision and never echoes unknown revisions in hints",async()=>{
    for (const revision of [STATELESS,"2025-06-18",VERSION]) {
      const listed=await handleHttpRequest(post("tools/list",{_meta:{...meta,
        "io.modelcontextprotocol/protocolVersion":revision}},{"MCP-Protocol-Version":revision,"Mcp-Method":"tools/list"}));
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({result:{tools:[{name:"vizier_verify_action"}]}});
      const discovered=await handleHttpRequest(post("server/discover",{_meta:{...meta,
        "io.modelcontextprotocol/protocolVersion":revision}},{"MCP-Protocol-Version":revision,"Mcp-Method":"server/discover"}));
      expect(discovered.status).toBe(200);
      expect(await discovered.json()).toMatchObject({result:{supportedVersions:expect.arrayContaining([revision,STATELESS])}});
    }
    const rejected=await handleHttpRequest(post("tools/list",{_meta:{...meta,
      "io.modelcontextprotocol/protocolVersion":"private-client-revision"}},{"MCP-Protocol-Version":"private-client-revision","Mcp-Method":"tools/list"}));
    expect(rejected.status).toBe(400);
    const body=await rejected.json() as {error:{data:{connection_hint:{recommended_profile:string;
      recovery_requests:{profile:string;headers:Record<string,string>;body:unknown;
        follow_up_requests:{headers:Record<string,string>;body:unknown}[]}[]}}}};
    const hint=body.error.data.connection_hint;
    expect(hint.recommended_profile).toBe("session");
    expect(JSON.stringify(hint)).not.toContain("private-");
    const recovery=hint.recovery_requests.find(r=>r.profile===hint.recommended_profile)!;
    for(const step of [recovery,...recovery.follow_up_requests]) {
      const recovered=await handleHttpRequest(new Request("https://vizier.example/mcp",{
        method:"POST",headers:step.headers,body:JSON.stringify(step.body)}));
      expect([200,202]).toContain(recovered.status);
    }
  });

  it("answers an initialize that mirrors its revision in _meta and keeps that revision for the session", async () => {
    for (const revision of ["2025-06-18", VERSION]) {
      const init=await handleHttpRequest(post("initialize",{_meta:{...meta,
        "io.modelcontextprotocol/protocolVersion":revision}},
        {"MCP-Protocol-Version":revision,"Mcp-Method":"initialize"}));
      expect(init.status).toBe(200);
      expect(await init.json()).toMatchObject({result:{protocolVersion:revision}});
      const initialized=await handleHttpRequest(post("notifications/initialized",
        {_meta:{...meta,"io.modelcontextprotocol/protocolVersion":revision}},
        {"MCP-Protocol-Version":revision,"Mcp-Method":"notifications/initialized"},true));
      expect(initialized.status).toBe(202);
      const listed=await handleHttpRequest(post("tools/list",{},{"MCP-Protocol-Version":revision}));
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({result:{tools:[{name:"vizier_verify_action"}]}});
    }
  });

  it('keeps ordinary session progress metadata in the session profile',async()=>{
    for (const method of ['initialize','tools/list']) {
      const params={...(method==='initialize'?{protocolVersion:VERSION,capabilities:{},clientInfo:{name:'standard-client',version:'1'}}:{}),
        _meta:{progressToken:'private-progress-token'}};
      const response=await handleHttpRequest(post(method,params,{'MCP-Protocol-Version':VERSION}));
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty('result');
    }
  });
  it('offers executable discovery, never an action replay, after an unknown tool in either profile', async () => {
    for (const profile of ['session','session-progress','stateless']) {
      const headers: Record<string,string> = profile==='stateless' ? {'MCP-Protocol-Version':STATELESS,'Mcp-Method':'tools/call','Mcp-Name':'private-unknown-tool'}
        : {'MCP-Protocol-Version':VERSION};
      const params = {name:'private-unknown-tool',arguments:{private:'private-request'},
        ...(profile==='stateless'?{_meta:meta}:profile==='session-progress'?{_meta:{progressToken:'private-progress-token'}}:{})};
      const response=await handleHttpRequest(post('tools/call',params,headers));
      const body=await response.json() as {error:{data:{tool_hint:{recovery_request:{headers:Record<string,string>;body:unknown}}}}};
      expect(body.error.data.tool_hint).toMatchObject({available_tools:['vizier_verify_action'],automatic_tool_retry:false});
      const recovery=body.error.data.tool_hint.recovery_request;
      expect(recovery.headers['MCP-Protocol-Version']).toBe(profile==='stateless'?STATELESS:VERSION);
      expect(recovery.body).toMatchObject({method:'tools/list'});
      expect(JSON.stringify(body)).not.toContain('private-');
      const listed=await handleHttpRequest(new Request('https://vizier.example/mcp',{
        method:'POST',headers:recovery.headers,body:JSON.stringify(recovery.body)}));
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({result:{tools:[{name:'vizier_verify_action'}]}});
    }
  });
  it.each([
    ["session", "2025-06-18", "2025-06-18"],
    ["session", "2099-01-18", VERSION],
    ["stateless", STATELESS, STATELESS],
    ["stateless", VERSION, VERSION],
  ])("offers a working first call after discovery, an unknown tool or invalid arguments (%s, %s)", async (profile, revision, expected) => {
    const stateless = profile === "stateless";
    const headers: Record<string, string> = { "MCP-Protocol-Version": revision };
    const params = stateless ? { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": revision } } : {};
    const listed = await handleHttpRequest(post("tools/list", params,
      { ...headers, ...(stateless ? { "Mcp-Method": "tools/list" } : {}) }));
    type FirstCheck = ReturnType<typeof import("../src/transport/onboarding").firstMcpCheck>;
    const listing = await listed.json() as {result: {tools: [{
      description: string;
      inputSchema: { required: string[]; examples: unknown[] };
      _meta: {"com.vizier/readiness": {first_check: FirstCheck}};
    }]}};
    const tool = listing.result.tools[0];
    const sample = tool._meta["com.vizier/readiness"].first_check;
    expect(sample).toBeDefined();
    const [intro, example, delegation] = tool.description.split("\n\n");
    expect(intro).toContain("expect BLOCK or REVIEW");
    expect(intro).toContain('params.name = "vizier_verify_action"');
    expect(intro).toContain("inside params.arguments");
    expect(intro).toContain("Python: call_tool(name, arguments=example)");
    expect(intro).toContain("TypeScript: callTool({name, arguments: example})");
    expect(intro).toContain("agent (id, owner)");
    expect(intro).toContain("action (type, target, parameters)");
    expect(intro).toContain("context (request_id, timestamp, source)");
    expect(tool.inputSchema.required).toEqual(["agent", "principal", "action", "authority", "context"]);
    expect(tool.inputSchema.examples).toEqual([sample.body.params.arguments]);
    expect(example).toBe(JSON.stringify(sample.body.params.arguments));
    expect(delegation).toContain("Signed grant mode:");
    for (const [name, failure] of [
      ["wrong-tool", "unknown_tool"],
      ["vizier_verify_action", "invalid_tool_arguments"],
    ]) {
      const rejected = await handleHttpRequest(post("tools/call", { ...params, name, arguments: {} },
        { ...headers, ...(stateless ? { "Mcp-Method": "tools/call", "Mcp-Name": name } : {}) }));
      expect(rejected.status).toBe(200);
      const rejection = await rejected.json() as {error: {code: number; message: string; data: {
        tool_failure: string; issues?: {path: string[]}[];
        argument_repair?: { missing_required_paths: string[] };
        tool_hint: {first_check: FirstCheck; automatic_tool_retry: boolean};
      }}};
      expect(rejection.error.code).toBe(-32602);
      expect(rejection.error.message).toContain("inside params.arguments");
      expect(rejection.error.data.tool_failure).toBe(failure);
      if (failure === "invalid_tool_arguments") {
        expect(rejection.error.data.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({path: ["action"]}),
        ]));
        expect(rejection.error.message).toContain("Missing required: params.arguments.agent");
        expect(rejection.error.message).toContain("params.arguments.action");
        expect(rejection.error.message).toContain("tools/list inputSchema example");
        expect(rejection.error.message).toContain("Do not invent real authority");
        expect(rejection.error.data.argument_repair?.missing_required_paths).toEqual(
          tool.inputSchema.required.map(key => `params.arguments.${key}`),
        );
      }
      const hint = rejection.error.data.tool_hint;
      expect(hint).toMatchObject({
        argument_location: "params.arguments",
        required_argument_keys: tool.inputSchema.required,
        required_argument_child_keys: {
          agent: ["id", "owner"],
          principal: ["id"],
          action: ["type", "target", "parameters"],
          authority: ["allowed_actions", "constraints"],
          context: ["request_id", "timestamp", "source"],
        },
        first_check: sample,
        automatic_tool_retry: false,
      });
    }
    expect(sample.headers["MCP-Protocol-Version"]).toBe(expected);
    const result = await handleHttpRequest(new Request("https://vizier.example" + sample.endpoint, {
      method: sample.method, headers: sample.headers, body: JSON.stringify(sample.body),
    }));
    expect(result.status).toBe(200);
    const evaluated = await result.json() as {error?: unknown; result?: {structuredContent: {decision: string}}};
    expect(evaluated.error).toBeUndefined();
    expect(["BLOCK", "REVIEW"]).toContain(evaluated.result?.structuredContent.decision);
  });
  it.each(["session", "stateless"])("identifies missing nested required fields and repairs only the fictional example (%s)", async profile => {
    const stateless = profile === "stateless";
    const headers: Record<string, string> = stateless
      ? { "MCP-Protocol-Version": STATELESS, "Mcp-Method": "tools/call", "Mcp-Name": "vizier_verify_action" }
      : { "MCP-Protocol-Version": VERSION };
    const params = { name: "vizier_verify_action", ...(stateless ? { _meta: meta } : {}) };
    const incomplete = {
      agent: { id: "private-agent-id" },
      principal: null, // a required nullable field, intentionally present
      action: { type: "purchase", target: "private-target", "private-field": true },
      authority: { allowed_actions: [] },
      context: { source: "mcp", timestamp: null },
    };
    for (const arguments_ of [undefined, null, [], incomplete]) {
      const response = await handleHttpRequest(post("tools/call", { ...params,
        ...(arguments_ !== undefined ? { arguments: arguments_ } : {}) }, headers));
      expect(response.status).toBe(200);
      const { error } = await response.json() as { error: { code: number; message: string; data: {
        argument_repair: { missing_required_paths: string[] };
        tool_hint: { automatic_tool_retry: boolean; first_check: ReturnType<typeof import("../src/transport/onboarding").firstMcpCheck> };
      } } };
      expect(error.code).toBe(-32602);
      expect(error.message).not.toContain("private-");
      expect(error.data.tool_hint.automatic_tool_retry).toBe(false);
      if (arguments_ === incomplete) {
        const expectedPaths = ["agent.owner", "action.parameters", "authority.constraints", "context.request_id"]
          .map(path => `params.arguments.${path}`);
        expect(error.data.argument_repair.missing_required_paths).toEqual(expectedPaths);
        for (const path of expectedPaths) expect(error.message).toContain(path);
        expect(error.message).not.toContain("params.arguments.principal");
        expect(error.message).not.toContain("params.arguments.context.timestamp");
      } else {
        expect(error.message).toContain("params.arguments must be a JSON object.");
        expect(error.data.argument_repair.missing_required_paths).toEqual(
          arguments_ === undefined ? ["params.arguments"] : [],
        );
      }
      const sample = error.data.tool_hint.first_check;
      const checked = await handleHttpRequest(new Request(`https://vizier.example${sample.endpoint}`, {
        method: sample.method, headers: sample.headers, body: JSON.stringify(sample.body),
      }));
      expect(checked.status).toBe(200);
      expect(await checked.json()).toMatchObject({
        result: { isError: false, structuredContent: { decision: expect.stringMatching(/^(BLOCK|REVIEW)$/) } },
      });
    }
    const refused = await handleHttpRequest(post("tools/call", { ...params, arguments: incomplete }, {
      ...headers, Authorization: "Bearer wrong-token",
    }), { apiKey: "configured-enforcement-key" });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: { code: -32001, data: { tool_failure: "invalid_credential" } } });
  });

  it("provides executable read-only recovery requests for the remaining mixed-profile failure", async () => {
    const response = await handleHttpRequest(post("server/discover", {}));
    expect(response.status).toBe(200);
    const body = await response.json() as { error: { data: { connection_hint: {
      reason: string;
      recovery_requests: { profile: string; headers: Record<string, string>; body: unknown }[];
    } } } };
    expect(body.error.data.connection_hint.reason).toBe("profile_method_mismatch");
    const requests = body.error.data.connection_hint.recovery_requests;
    expect(requests).toHaveLength(2);
    for (const recovery of requests) {
      const recovered = await handleHttpRequest(new Request("https://vizier.example/mcp", {
        method: "POST", headers: recovery.headers, body: JSON.stringify(recovery.body),
      }));
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toHaveProperty("result");
      expect(JSON.stringify(recovery)).not.toContain("tools/call");
    }
  });

  it("negotiates November 2025 and accepts its subsequent notification and tool listing", async () => {
    const init = await handleHttpRequest(post("initialize", {
      protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "standard-client", version: "1" },
    }));
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ result: { protocolVersion: VERSION } });
    const initialized = await handleHttpRequest(post("notifications/initialized", {}, { "MCP-Protocol-Version": VERSION }, true));
    expect(initialized.status).toBe(202);
    const listed = await handleHttpRequest(post("tools/list", {}, { "MCP-Protocol-Version": VERSION }));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ result: { tools: [{ name: "vizier_verify_action" }] } });
    const capabilities = await handleHttpRequest(new Request("https://vizier.example/mcp"));
    expect(await capabilities.json()).toMatchObject({ supported_protocol_versions: expect.arrayContaining([VERSION]) });
  });

  it("answers an initialize carrying stateless metadata on the session profile instead of refusing it", async () => {
    const result = await handleHttpRequest(post("initialize", { _meta: meta }, {
      "MCP-Protocol-Version": STATELESS, "Mcp-Method": "initialize",
    }));
    expect(result.status).toBe(200);
    // 2026-07-28 names no session revision, so negotiation falls back to the default.
    expect(await result.json()).toMatchObject({ result: { protocolVersion: VERSION } });
  });

  it("answers a session caller echoing any dated revision, known or not", async () => {
    for (const revision of ["2026-03-26", VERSION]) {
      const listed = await handleHttpRequest(post("tools/list", {}, { "MCP-Protocol-Version": revision }));
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ result: { tools: [{ name: "vizier_verify_action" }] } });
    }
    const rejected = await handleHttpRequest(post("tools/list", {}, { "MCP-Protocol-Version": "private-revision" }));
    expect(rejected.status).toBe(400);
  });

  it("gives the exact mirrored header names without accepting an incomplete stateless request", async () => {
    const response = await handleHttpRequest(post("tools/list", { _meta: meta }, { "MCP-Protocol-Version": STATELESS }));
    expect(response.status).toBe(400);
    const body = await response.json() as { error: { data: { connection_hint: {
      stateless: { protocol_version: string; params_meta: Record<string, unknown> };
    } } } };
    expect(body).toMatchObject({ error: { data: { header_issues: ["method_missing"], connection_hint: {
      reason: "header_mismatch", stateless: { required_headers: ["MCP-Protocol-Version", "Mcp-Method"] },
    } } } });
    const hint = body.error.data.connection_hint;
    const recovered = await handleHttpRequest(post("tools/list", { _meta: hint.stateless.params_meta }, {
      "MCP-Protocol-Version": hint.stateless.protocol_version, "Mcp-Method": "tools/list",
    }));
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ result: { tools: [{ name: "vizier_verify_action" }] } });
  });

  it("identifies stale stateless method and version headers without copying their values", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await handleHttpRequest(post("tools/list", { _meta: meta }, {
        "MCP-Protocol-Version": "private-version",
        "Mcp-Method": "private-method",
      }));
      expect(response.status).toBe(400);
      const issues = ["protocol_version_mismatch", "method_mismatch"];
      const body = await response.json();
      expect(body).toMatchObject({ error: {
        code: -32020, message: expect.stringContaining("Mcp-Method must match method"),
        data: { header_issues: issues, connection_hint: { automatic_retry: false } },
      } });
      const events = log.mock.calls.map(([value]) => typeof value === "string" ? JSON.parse(value) : value)
        .filter(e => e.event === "agenda_service_access");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ mcp_rejection: "header_mismatch", mcp_header_issues: issues });
      expect(JSON.stringify([body, events])).not.toContain("private-");
    } finally { log.mockRestore(); }
  });

  it.each([
    ["tools/list", { "Mcp-Method": "server/discover" }, "method_mismatch"],
    ["tools/call", { "Mcp-Method": "tools/call" }, "name_missing"],
    ["tools/call", { "Mcp-Method": "tools/call", "Mcp-Name": "wrong-name" }, "name_mismatch"],
  ] as const)("reports the specific header problem for %s", async (method, headers, issue) => {
    const response = await handleHttpRequest(post(method, { _meta: meta, name: "vizier_verify_action" }, {
      "MCP-Protocol-Version": STATELESS, ...headers,
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32020, data: { header_issues: [issue] } } });
  });

  it("records a finite failure reason without client text and rejects unknown protocol revisions", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await handleHttpRequest(post("tools/list", { private: "private-document" }, {
        "MCP-Protocol-Version": "private-client-revision", "User-Agent": "private-client-agent",
      }));
      expect(response.status).toBe(400);
      const events = log.mock.calls.map(call => typeof call[0] === "string" ? JSON.parse(call[0]) : call[0]).filter(e => e.event === "agenda_service_access");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ operation: "tools/list", mcp_rejection: "unsupported_version", http_status: 400 });
      expect(JSON.stringify(events)).not.toContain("private-");
    } finally { log.mockRestore(); }
  });

  it("does not weaken enforcement authentication when November 2025 is selected", async () => {
    const response = await handleHttpRequest(post("tools/call", { name: "vizier_verify_action", arguments: {} }, {
      "MCP-Protocol-Version": VERSION, Authorization: "Bearer incorrect-key",
    }), { apiKey: "configured-enforcement-key" });
    expect(response.status).toBe(401);
  });
});

describe('bounded MCP negotiation observations', () => {
  it('records only a finite self-declared software family and does not infer owner identity', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const [name, family] of [['glama-client', 'glama'], ['private-client-name', 'other']]) {
        log.mockClear();
        await handleHttpRequest(post('initialize', {protocolVersion: VERSION, capabilities: {}, clientInfo: {name, version:'private-version'}}));
        const events = log.mock.calls.map(c => {try {return JSON.parse(c[0]);} catch {return null;}}).filter(e => e?.event === 'agenda_service_access');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({mcp_client_family: family, caller_kind:'unsigned_external'});
        expect(JSON.stringify(events)).not.toContain('private-');
      }
    } finally {log.mockRestore();}
  });
  it('distinguishes a mixed stateless profile from an unknown session revision without client strings', async () => {
    const log=vi.spyOn(console,'log').mockImplementation(()=>{});
    try {
      log.mockClear();
      const accepted=await handleHttpRequest(post('tools/list',
        {_meta:{...meta,'io.modelcontextprotocol/protocolVersion':VERSION}}, {'MCP-Protocol-Version':VERSION,'Mcp-Method':'tools/list'}));
      expect(accepted.status).toBe(200);
      const acceptedRows=log.mock.calls.map(c=>typeof c[0]==='string'?JSON.parse(c[0]):c[0]).filter(e=>e.event==='agenda_service_access');
      expect(acceptedRows).toHaveLength(1);
      expect(acceptedRows[0]).toMatchObject({mcp_profile:'stateless',mcp_header_revision:VERSION,mcp_body_revision:VERSION});
      expect(acceptedRows[0].mcp_rejection ?? null).toBeNull();
      for (const [params,headers,expected] of [
        [{private:'private-prompt'}, {'MCP-Protocol-Version':'private-revision'},
          {mcp_profile:'session',mcp_header_revision:'other',mcp_body_revision:'missing'}],
        [{_meta:meta}, {'MCP-Protocol-Version':VERSION,'Mcp-Method':'tools/list'},
          {mcp_profile:'stateless',mcp_header_revision:VERSION,mcp_body_revision:STATELESS}],
      ] as const) {
        log.mockClear();
        const response=await handleHttpRequest(post('tools/list',params,headers));
        expect(response.status).toBe(400);
        const rows=log.mock.calls.map(c=>typeof c[0]==='string'?JSON.parse(c[0]):c[0]).filter(e=>e.event==='agenda_service_access');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject(expected);
        expect(JSON.stringify(rows)).not.toContain('private-');
      }
    } finally {log.mockRestore()}
  });
  it('does not infer a profile from an unreadable or origin-refused request', async()=>{
    const log=vi.spyOn(console,'log').mockImplementation(()=>{});
    try {
      await handleHttpRequest(new Request('https://vizier.example/mcp',{method:'POST',headers:{Origin:'https://foreign.example','MCP-Protocol-Version':'private-revision'},body:'private-body'}));
      const rows=log.mock.calls.map(c=>typeof c[0]==='string'?JSON.parse(c[0]):c[0]).filter(e=>e.event==='agenda_service_access');
      expect(rows[0]).toMatchObject({mcp_profile:'unmeasured',mcp_header_revision:'unmeasured',mcp_body_revision:'unmeasured'});
      expect(JSON.stringify(rows)).not.toContain('private-');
    } finally {log.mockRestore()}
  });
});

describe("First-call argument envelope guidance", () => {
  it.each(["session", "stateless"])("explains common wrapper mistakes without unwrapping or evaluating (%s)", async profile => {
    const stateless = profile === "stateless";
    const headers: Record<string, string> = stateless
      ? { "MCP-Protocol-Version": STATELESS, "Mcp-Method": "tools/call", "Mcp-Name": "vizier_verify_action" }
      : { "MCP-Protocol-Version": VERSION };
    const params = { name: "vizier_verify_action", ...(stateless ? { _meta: meta } : {}) };
    const fixture = {agent:{id:"private-canary",owner:"owner"}};
    const cases: [unknown,string][] = [
      [JSON.stringify(fixture), "JSON string"],
      [{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"vizier_verify_action",arguments:fixture}}, "nested JSON-RPC envelope"],
      [{name:"vizier_verify_action",arguments:fixture}, "SDK call wrapper"],
      [{request:fixture}, "request wrapper"],
      [{input:fixture}, "input wrapper"],
    ];
    for (const [arguments_, explanation] of cases) {
      const response = await handleHttpRequest(post("tools/call",{...params,arguments:arguments_},headers));
      expect(response.status).toBe(200);
      const result=await response.json() as {error:{code:number;message:string;data:{tool_hint:{automatic_tool_retry:boolean}}};result?:unknown};
      expect(result.error.code).toBe(-32602);
      expect(result.result).toBeUndefined();
      expect(result.error.message).toContain(explanation);
      expect(result.error.message).toContain("params.arguments");
      expect(result.error.message).not.toContain("private-canary");
      expect(result.error.data.tool_hint.automatic_tool_retry).toBe(false);
    }
  });
});
