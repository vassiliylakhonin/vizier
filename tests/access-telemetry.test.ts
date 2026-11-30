import { describe, expect, it, vi } from 'vitest';
import { handleHttpRequest } from '../src/transport/http';

describe('content-free standalone access telemetry', () => {
  it.each(['GET', 'HEAD'])('records %s /mcp capability discovery as HTTP metadata, never an action', async (method) => {
    const log=vi.spyOn(console,'log').mockImplementation(()=>{});
    try {
      const response=await handleHttpRequest(new Request('https://vizier.example/mcp?private-query', {method}));
      expect(response.status).toBe(200);
      const events=log.mock.calls.map(c=>{try{return typeof c[0]==='string'?JSON.parse(c[0]):c[0]}catch{return null}})
        .filter(e=>e?.event==='agenda_service_access');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({operation:'metadata',transport:'http',outcome:'success',caller_kind:'unsigned_external'});
      expect(events[0]).not.toHaveProperty('mcp_profile');
      expect(JSON.stringify(events)).not.toContain('private-query');
    } finally {log.mockRestore()}
  });
  it('separates MCP discovery, tool errors and access refusals exactly once without submitted values', async () => {
    const log=vi.spyOn(console,'log').mockImplementation(()=>{});
    try {
      for (const [method, expected] of [['initialize','success'],['tools/list','success'],['tools/call','protocol_error']] as const) {
        log.mockClear();
        const response=await handleHttpRequest(new Request('https://vizier.example/mcp?private-query',{
          method:'POST', headers:{'content-type':'application/json','accept':'application/json','x-client-id':'agenda-owner-test',
            'user-agent':'private-user-agent','referer':'https://private.example/private-path'},
          body:JSON.stringify({jsonrpc:'2.0',id:'private-id',method,params:method==='tools/call'?{name:'private-tool',arguments:{secret:'private-secret'}}:{}}),
        }));
        expect(response.status).toBe(200);
        const events=log.mock.calls.map(c=>{try{return typeof c[0]==='string'?JSON.parse(c[0]):c[0]}catch{return null}})
          .filter(e=>e?.event==='agenda_service_access');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({service:'vizier',operation:method,outcome:expected,caller_kind:'owner_synthetic',access_mode:'unverified'});
        if (method === 'tools/call') expect(events[0].mcp_tool_failure).toBe('unknown_tool');
        else expect(events[0]).not.toHaveProperty('mcp_tool_failure');
        expect(events[0]).not.toHaveProperty('authorization');
        expect(JSON.stringify(events)).not.toMatch(/private-query|private-user-agent|private-path|private-id|private-tool|private-secret/);
      }
      log.mockClear();
      await handleHttpRequest(new Request('https://vizier.example/mcp', {method:'POST',headers:{Origin:'https://other.example'},body:'private-secret'}));
      const events=log.mock.calls.map(c=>{try{return JSON.parse(c[0])}catch{return null}}).filter(e=>e?.event==='agenda_service_access');
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe('access_rejected');
    } finally {log.mockRestore()}
  });
  it.each([
    [null, 'invalid_tool_arguments', 'protocol_error', 200],
    ['Bearer private-invalid-key', 'invalid_credential', 'access_rejected', 401],
  ] as const)('records the bounded tool failure %s without submitted arguments', async (authorization, failure, outcome, status) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await handleHttpRequest(new Request('https://vizier.example/mcp', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json',
          ...(authorization ? {Authorization: authorization} : {})},
        body: JSON.stringify({jsonrpc: '2.0', id: 'private-id', method: 'tools/call',
          params: {name: 'vizier_verify_action', arguments: {private: 'private-value'}}}),
      }), {apiKey: 'server-key'});
      expect(response.status).toBe(status);
      const events = log.mock.calls.flatMap(([row]) =>
        typeof row === 'string' ? [JSON.parse(row)] : [])
        .filter(row => row.event === 'agenda_service_access');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({operation: 'tools/call', outcome, mcp_tool_failure: failure});
      expect(JSON.stringify(events)).not.toContain('private-');
    } finally { log.mockRestore(); }
  });
});
