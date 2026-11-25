import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import test from 'node:test';
import { readRelayLines } from '../src/engines/caller-relay.js';
import { AGENT_IO_LIMITS } from '../src/engines/shared.js';

function relay(onFrame: (message: Record<string, unknown>, socket: Socket) => void) {
  const socket = new Socket();
  readRelayLines(socket, (message) => onFrame(message, socket));
  return socket;
}

test('relay preserves UTF-8 text across arbitrary byte boundaries and frame order', () => {
  const received: unknown[] = [];
  const socket = relay((message) => received.push(message.text));
  try {
    const text = '\u4e2d\ud83d\ude42';
    const source = Buffer.from(JSON.stringify({ text }) + '\r\n\n{"text":"next"}\n');
    for (let i = 0; i < source.length; i++) socket.emit('data', source.subarray(i, i + 1));
    assert.deepEqual(received, [text, 'next']);
    assert.equal(socket.destroyed, false);
  } finally {
    socket.destroy();
  }
});

for (const split of [false, true])
  test(`relay checks each frame before dispatch (split=${split})`, () => {
    const received: unknown[] = [];
    const socket = relay((message) => received.push(message.text));
    try {
      const max = AGENT_IO_LIMITS.frameBytes;
      const exact = Buffer.alloc(max + 1, 32);
      exact.write('{"text":"exact"}');
      exact[max] = 10;
      socket.emit('data', exact);
      assert.deepEqual(received, ['exact']);
      assert.equal(socket.destroyed, false);
      const tooLarge = Buffer.alloc(max + 2, 32);
      tooLarge.write('{"text":"beyond"}');
      tooLarge[max + 1] = 10;
      const next = Buffer.from('{"text":"after"}\n');
      if (split) {
        socket.emit('data', tooLarge.subarray(0, max));
        assert.equal(socket.destroyed, false);
        socket.emit('data', Buffer.concat([tooLarge.subarray(max), next]));
      } else socket.emit('data', Buffer.concat([tooLarge, next]));
      assert.equal(socket.destroyed, true);
      assert.deepEqual(received, ['exact']);
    } finally {
      socket.destroy();
    }
  });

test('relay does not dispatch another frame from the same read after its handler closes the socket', () => {
  const received: unknown[] = [];
  const socket = relay((message, connection) => {
    received.push(message.text);
    connection.destroy();
  });
  try {
    socket.emit('data', Buffer.from('{"text":"closed"}\n{"text":"after"}\n'));
    assert.deepEqual(received, ['closed']);
    assert.equal(socket.destroyed, true);
  } finally {
    socket.destroy();
  }
});

test('relay closes on invalid JSON without dispatching the following frame', () => {
  const socket = relay(() => assert.fail('An invalid frame must stop the read'));
  try {
    socket.emit('data', Buffer.from('{malformed}\n{"text":"after"}\n'));
    assert.equal(socket.destroyed, true);
  } finally {
    socket.destroy();
  }
});
