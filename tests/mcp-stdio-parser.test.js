'use strict';

const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { McpStdioParser, writeMcpMessage } = require('../scripts/lib/mcp-stdio-parser');

function run() {
  const parser = new McpStdioParser({ maxMessageBytes: 4096 });
  const seen = [];
  const errors = [];

  parser.on('message', (event) => {
    seen.push(event);
  });
  parser.on('error', (error) => {
    errors.push(error);
  });

  parser.push(Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mode, 'line');
  assert.equal(seen[0].message.method, 'ping');

  const framed = new PassThrough();
  const chunks = [];
  framed.on('data', (chunk) => chunks.push(chunk));
  writeMcpMessage(framed, { jsonrpc: '2.0', id: 2, method: 'initialize' }, 'framed');
  const framedBuffer = Buffer.concat(chunks);
  const splitAt = Math.floor(framedBuffer.length / 2);

  parser.push(framedBuffer.slice(0, splitAt));
  parser.push(framedBuffer.slice(splitAt));

  assert.equal(seen.length, 2);
  assert.equal(seen[1].mode, 'framed');
  assert.equal(seen[1].message.id, 2);

  parser.push(Buffer.from('not-json\n'));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'parse_error');

  const tooLargeParser = new McpStdioParser({ maxMessageBytes: 4 });
  const largeErrors = [];
  tooLargeParser.on('error', (error) => {
    largeErrors.push(error);
  });
  tooLargeParser.push(Buffer.from('{"id":1}\n'));
  assert.equal(largeErrors.length, 1);
  assert.equal(largeErrors[0].code, 'message_too_large');

  // Oversized framed body must be discarded cleanly (even when split across chunks)
  // without executing embedded JSON lines or corrupting the next valid framed message.
  for (const chunkSize of [0, 7]) {
    const framedGuard = new McpStdioParser({ maxMessageBytes: 48 });
    const guardMessages = [];
    const guardErrors = [];
    framedGuard.on('message', (event) => guardMessages.push(event.message));
    framedGuard.on('error', (error) => guardErrors.push(error.code));

    const oversizedBody = '{"jsonrpc":"2.0","id":999,"method":"ping"}\n' + 'x'.repeat(20);
    const trailingValid = '{"jsonrpc":"2.0","id":2,"method":"ping"}';
    const stream = Buffer.from(
      `Content-Length: ${Buffer.byteLength(oversizedBody)}\r\n\r\n${oversizedBody}` +
      `Content-Length: ${Buffer.byteLength(trailingValid)}\r\n\r\n${trailingValid}`
    );
    if (chunkSize === 0) {
      framedGuard.push(stream);
    } else {
      for (let i = 0; i < stream.length; i += chunkSize) {
        framedGuard.push(stream.slice(i, i + chunkSize));
      }
    }
    assert.deepEqual(guardErrors, ['message_too_large']);
    assert.deepEqual(guardMessages.map((m) => m.id), [2]);
  }

  // Unterminated oversized line must bound buffer growth and recover on the next line.
  {
    const lineGuard = new McpStdioParser({ maxMessageBytes: 48 });
    const lineMessages = [];
    const lineErrors = [];
    lineGuard.on('message', (event) => lineMessages.push(event.message));
    lineGuard.on('error', (error) => lineErrors.push(error.code));

    lineGuard.push(Buffer.from('a'.repeat(60)));
    assert.deepEqual(lineErrors, ['message_too_large']);
    assert.equal(lineGuard.buffer.length, 0);
    lineGuard.push(Buffer.from('b'.repeat(40) + '\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n'));
    assert.deepEqual(lineErrors, ['message_too_large']);
    assert.deepEqual(lineMessages.map((m) => m.id), [3]);
  }

  // Unterminated oversized framed header must not grow unboundedly.
  {
    const headerGuard = new McpStdioParser({ maxMessageBytes: 64 });
    const headerErrors = [];
    headerGuard.on('error', (error) => headerErrors.push(error.code));
    headerGuard.push(Buffer.from('Content-Length: ' + '9'.repeat(20000)));
    assert.deepEqual(headerErrors, ['invalid_header']);
    assert.equal(headerGuard.buffer.length, 0);
  }

  console.log('mcp-stdio-parser.test.js passed');
}

run();
