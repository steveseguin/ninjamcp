'use strict';

const assert = require('node:assert/strict');
const { BridgeSession } = require('../scripts/lib/bridge-session');
const { createFakeSDKFactory } = require('../scripts/lib/fake-network-sdk');
const { HttpRelayTransport } = require('../scripts/lib/http-relay-transport');
const { startRelayServer } = require('../scripts/vdo-mcp-relay');

async function waitUntil(predicate, timeoutMs, stepMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

async function run() {
  const sdkFactory = createFakeSDKFactory();
  const room = 'session_test_room';

  const sessionA = new BridgeSession({
    room,
    streamID: 'agent_a',
    reconnectDelayMs: 30,
    maxReconnectDelayMs: 60,
    heartbeatMs: 1000
  }, { sdkFactory, id: 'a' });

  const sessionB = new BridgeSession({
    room,
    streamID: 'agent_b',
    targetStreamID: 'agent_a',
    reconnectDelayMs: 30,
    maxReconnectDelayMs: 60,
    heartbeatMs: 1000
  }, { sdkFactory, id: 'b' });

  await sessionA.start();
  await sessionB.start();

  const connected = await waitUntil(
    () => sessionA.getStatus().connected && sessionB.getStatus().connected,
    500,
    20
  );
  assert.equal(connected, true, 'sessions should connect');

  const sent = sessionA.send({ hello: 'world' });
  assert.equal(sent, true, 'session A should send to connected peer');

  const receivedByB = await waitUntil(async () => {
    const events = await sessionB.pollEvents(20, 20);
    return events.some((event) => event.type === 'data_received' && event.data && event.data.hello === 'world');
  }, 600, 20);
  assert.equal(receivedByB, true, 'session B should receive payload');

  const filePayload = Buffer.from('unit-session-file-data'.repeat(1000), 'utf8');
  const fileResult = await sessionA.sendFile({
    transferId: 'unit_file_1',
    dataBuffer: filePayload,
    chunkBytes: 4096,
    ackTimeoutMs: 80,
    maxRetries: 4
  });
  assert.equal(fileResult.status, 'completed');

  const incoming = sessionB.listTransfers('incoming');
  assert.equal(incoming.incoming.length >= 1, true);
  const read = sessionB.readIncomingTransfer('unit_file_1', 'utf8');
  assert.equal(read.data_text, filePayload.toString('utf8'));

  sessionA.sdk.disconnect();

  const reconnected = await waitUntil(() => {
    const status = sessionA.getStatus();
    return status.reconnect_count >= 1 && status.connected;
  }, 1200, 30);
  assert.equal(reconnected, true, 'session A should reconnect after disconnect');

  // An unrelated viewer failure must not reset the host or another viewer.
  const hostSdk = sessionA.sdk;
  const viewerSdk = sessionB.sdk;
  hostSdk.emit('connectionFailed', { uuid: 'dead-client', type: 'publisher', streamID: 'agent_a' });
  viewerSdk.emit('connectionFailed', { uuid: 'other-peer', type: 'viewer', streamID: 'unrelated_stream' });
  viewerSdk.emit('connectionFailed', { uuid: 'own-viewer', type: 'publisher', streamID: 'agent_b' });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(sessionA.sdk, hostSdk, 'a failed client must not reconnect the whole host');
  assert.equal(sessionB.sdk, viewerSdk, 'unrelated failures must not reconnect a targeted client');

  viewerSdk.emit('connectionFailed', { uuid: 'host-peer', type: 'viewer', streamID: 'agent_a' });
  assert.equal(await waitUntil(() => sessionB.sdk !== viewerSdk && sessionB.state === 'connected', 1200, 30), true,
    'a failed target must still reconnect');
  const restored = [];
  sessionA.on('event', (event) => { if (event.type === 'data_received') restored.push(event.data); });
  assert.equal(sessionB.send({ afterReconnect: true }, 'agent_a'), true);
  assert.equal(await waitUntil(() => restored.some((data) => data.afterReconnect), 500, 20), true);

  await sessionA.stop();
  await sessionB.stop();
  assert.equal(sessionA.getStatus().state, 'stopped');
  assert.equal(sessionB.getStatus().state, 'stopped');

  // Repeated HttpRelayTransport.announce() must clear previous heartbeat timer and avoid duplicate read loops.
  {
    const token = 't'.repeat(32);
    const key = 'b'.repeat(64);
    const relay = await startRelayServer({ port: 0, token });
    const transport = new HttpRelayTransport({
      room: 'announce_guard_room',
      relayUrl: `http://127.0.0.1:${relay.port}`,
      relayToken: token,
      relayKey: key
    });
    transport.on('error', () => {});
    try {
      await transport.connect();
      await transport.announce({ streamID: 'peer_1' });
      const firstHeartbeat = transport.heartbeat;
      assert.ok(firstHeartbeat);
      await transport.announce({ streamID: 'peer_1' });
      const secondHeartbeat = transport.heartbeat;
      assert.notEqual(firstHeartbeat, secondHeartbeat);
      assert.equal(firstHeartbeat._destroyed, true, 'first heartbeat interval must be cleared on re-announce');
      assert.equal(transport.reading, true);

      // Verify relay.close() clears active long-poll waiters cleanly.
      const room = 'a'.repeat(64);
      const initRes = await fetch(`http://127.0.0.1:${relay.port}/v1/rooms/${room}/events`, {
        headers: { authorization: `Bearer ${token}` }
      });
      const { cursor } = await initRes.json();
      const pollPromise = fetch(
        `http://127.0.0.1:${relay.port}/v1/rooms/${room}/events?after=${encodeURIComponent(cursor)}&wait_ms=25000`,
        { headers: { authorization: `Bearer ${token}` } }
      ).catch(() => 'closed');
      await new Promise((resolve) => setTimeout(resolve, 30));
      transport.disconnect();
      await relay.close();
      await pollPromise;
    } finally {
      transport.disconnect();
      await relay.close().catch(() => {});
    }
  }

  console.log('unit-session.test.js passed');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
