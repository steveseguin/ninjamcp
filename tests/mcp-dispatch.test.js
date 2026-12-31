'use strict';

const assert = require('node:assert/strict');
const { VdoMcpServer } = require('../scripts/vdo-mcp-server');
const { createFakeSDKFactory } = require('../scripts/lib/fake-network-sdk');

async function run() {
  const sent = [];
  const server = new VdoMcpServer({
    sdkFactory: createFakeSDKFactory(),
    send: (message) => sent.push(message),
    onExit: async () => {}
  });

  await server.dispatchMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' }
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 1);
  assert.ok(sent[0].result);

  sent.length = 0;
  await server.dispatchMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  });
  assert.equal(sent.length, 1);
  assert.ok(Array.isArray(sent[0].result.tools));
  assert.equal(sent[0].result._meta.tool_profile, 'full');
  assert.ok(sent[0].result.tools.some((tool) => tool.name === 'vdo_capabilities'));

  sent.length = 0;
  await server.dispatchMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'vdo_connect',
      arguments: {
        room: 'batch_room',
        stream_id: 'agent_a'
      }
    }
  });
  assert.equal(sent.length, 1);
  const connectResult = sent[0].result.structuredContent;
  assert.equal(connectResult.ok, true);
  const sessionId = connectResult.session_id;
  assert.ok(sessionId);

  sent.length = 0;
  await server.dispatchMessage([
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'vdo_status',
        arguments: { session_id: sessionId }
      }
    },
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'vdo_send',
        arguments: { session_id: sessionId, data: { hello: 'world' }, extra: true }
      }
    }
  ]);

  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, 4);
  assert.equal(sent[0].result.structuredContent.ok, true);
  assert.equal(sent[1].id, 5);
  assert.equal(sent[1].result.isError, true);
  assert.equal(sent[1].result.structuredContent.error.type, 'validation_error');

  sent.length = 0;
  await server.dispatchMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'this/does-not-exist',
    params: {}
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].error.code, -32601);

  await server.shutdownAll();

  const restrictedSent = [];
  const restrictedServer = new VdoMcpServer({
    sdkFactory: createFakeSDKFactory(),
    toolProfile: 'core',
    send: (message) => restrictedSent.push(message),
    onExit: async () => {}
  });

  await restrictedServer.dispatchMessage({
    jsonrpc: '2.0',
    id: 101,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' }
  });
  assert.equal(restrictedSent.length, 1);
  restrictedSent.length = 0;

  await restrictedServer.dispatchMessage({
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/list',
    params: {}
  });
  assert.equal(restrictedSent.length, 1);
  const restrictedTools = restrictedSent[0].result.tools.map((tool) => tool.name);
  assert.ok(restrictedTools.includes('vdo_connect'));
  assert.ok(restrictedTools.includes('vdo_capabilities'));
  assert.ok(restrictedTools.includes('vdo_send'));
  assert.equal(restrictedTools.includes('vdo_file_send'), false);
  assert.equal(restrictedTools.includes('vdo_state_get'), false);
  assert.equal(restrictedSent[0].result._meta.tool_profile, 'core');
  restrictedSent.length = 0;

  await restrictedServer.dispatchMessage({
    jsonrpc: '2.0',
    id: 103,
    method: 'tools/call',
    params: {
      name: 'vdo_file_transfers',
      arguments: {}
    }
  });
  assert.equal(restrictedSent.length, 1);
  assert.equal(restrictedSent[0].result.isError, true);
  assert.equal(restrictedSent[0].result.structuredContent.error.type, 'validation_error');
  assert.match(restrictedSent[0].result.structuredContent.error.message, /disabled by tool profile 'core'/);

  // Non-object falsy arguments (false, 0, "") must be rejected rather than coerced to {}.
  for (const [idx, badArgs] of [false, 0, '', []].entries()) {
    restrictedSent.length = 0;
    await restrictedServer.dispatchMessage({
      jsonrpc: '2.0',
      id: 200 + idx,
      method: 'tools/call',
      params: {
        name: 'vdo_list_sessions',
        arguments: badArgs
      }
    });
    assert.equal(restrictedSent.length, 1);
    assert.equal(restrictedSent[0].result.isError, true);
    assert.equal(restrictedSent[0].result.structuredContent.error.type, 'validation_error');
  }

  // Failed session.start() must not leave a leaked session in server.sessions, and must invoke stop().
  {
    const { BridgeSession } = require('../scripts/lib/bridge-session');
    const origStart = BridgeSession.prototype.start;
    const origStop = BridgeSession.prototype.stop;
    let stopCalls = 0;
    BridgeSession.prototype.start = async function startFail() {
      throw new Error('simulated start failure');
    };
    BridgeSession.prototype.stop = async function stopTrack() {
      stopCalls += 1;
      return origStop.call(this);
    };
    try {
      restrictedSent.length = 0;
      await restrictedServer.dispatchMessage({
        jsonrpc: '2.0',
        id: 210,
        method: 'tools/call',
        params: {
          name: 'vdo_connect',
          arguments: { room: 'start_fail_room', stream_id: 'fail_peer' }
        }
      });
      assert.equal(restrictedSent[0].result.isError, true);
      assert.equal(restrictedServer.sessions.size, 0, 'failed vdo_connect must not leak session');
      assert.equal(stopCalls, 1, 'failed vdo_connect must call session.stop()');
    } finally {
      BridgeSession.prototype.start = origStart;
      BridgeSession.prototype.stop = origStop;
    }
  }

  // toolDisconnect must evict session even if session.stop() throws.
  {
    restrictedServer.sessions.set('broken_sess', {
      async stop() {
        throw new Error('simulated stop failure');
      }
    });
    restrictedSent.length = 0;
    await restrictedServer.dispatchMessage({
      jsonrpc: '2.0',
      id: 211,
      method: 'tools/call',
      params: {
        name: 'vdo_disconnect',
        arguments: { session_id: 'broken_sess' }
      }
    });
    assert.equal(restrictedSent[0].result.isError, true);
    assert.equal(restrictedServer.sessions.has('broken_sess'), false, 'failed vdo_disconnect must still evict session');
  }

  await restrictedServer.shutdownAll();
  console.log('mcp-dispatch.test.js passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
