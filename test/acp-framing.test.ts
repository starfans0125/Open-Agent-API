import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_IO_LIMITS } from '../src/engines/shared.js';
import { receiver } from './fixtures/acp-peer-streams.js';

const MAX = AGENT_IO_LIMITS.frameBytes;
const frame = (text: string) =>
  JSON.stringify({ jsonrpc: '2.0', method: 'notice', params: { text } });
const bytes = (text: string) => Buffer.from(text);

for (const size of [1, 17, 65_536])
  test(`ACP reads Unicode, blank lines, and ordered frames at ${size}-byte boundaries`, () => {
    const expected = ['ASCII', '\u6d41\ud83d\ude42', 'last'];
    const actual: unknown[] = [];
    const { stdout, peer } = receiver((method, params) => {
      assert.equal(method, 'notice');
      actual.push(params.text);
    });
    const input = bytes(
      `\ufeff${frame(expected[0]!)}\r\n \r\n${frame(expected[1]!)}\n${frame(expected[2]!)}\n`,
    );
    for (let i = 0; i < input.length; i += size) stdout.emit('data', input.subarray(i, i + size));
    assert.deepEqual(actual, expected);
    assert.equal(peer.failure, undefined);
  });

test('ACP keeps frame order across mixed small tails and independently backed large reads', () => {
  const expected = `\u6d41${'a'.repeat(65_520)}\ud83d\ude42${'b'.repeat(65_536)}`;
  const line = bytes(frame(expected));
  const seen: unknown[] = [];
  const { stdout, peer } = receiver((_method, params) => seen.push(params.text));
  stdout.emit('data', line.subarray(0, 3));
  stdout.emit('data', Buffer.from(line.subarray(3, 65_537)));
  stdout.emit('data', line.subarray(65_537, 65_538));
  stdout.emit('data', Buffer.from(line.subarray(65_538)));
  assert.deepEqual(seen, []);
  stdout.emit('data', bytes('\n' + frame('next') + '\n'));
  assert.deepEqual(seen, [expected, 'next']);
  assert.equal(peer.failure, undefined);
});

for (const split of [false, true]) {
  test(`ACP accepts exactly 8 MiB before LF (split=${split}) and continues reading`, () => {
    const seen: unknown[] = [];
    const { stdout, peer } = receiver((_method, params) => seen.push(params.text));
    const input = Buffer.alloc(MAX + 1, 32);
    bytes(frame('exact')).copy(input);
    input[MAX] = 10;
    if (split) {
      // Exercise capacity growth and a separate delimiter-only read.
      for (let i = 0; i < MAX; i += 37_321)
        stdout.emit('data', input.subarray(i, Math.min(i + 37_321, MAX)));
      assert.deepEqual(seen, []);
      stdout.emit('data', input.subarray(MAX));
    } else stdout.emit('data', input);
    stdout.emit('data', bytes(frame('next') + '\n'));
    assert.deepEqual(seen, ['exact', 'next']);
    assert.equal(peer.failure, undefined);
  });

  test(`ACP stops on the first byte over the frame limit (split=${split})`, async () => {
    const { stdout, peer } = receiver(() =>
      assert.fail('No frame may be delivered after overflow'),
    );
    if (split) {
      stdout.emit('data', Buffer.alloc(MAX, 32));
      assert.equal(peer.failure, undefined);
      stdout.emit('data', bytes(' '));
      stdout.emit('data', bytes('\n' + frame('too late') + '\n'));
    } else {
      const tail = bytes('\n' + frame('too late') + '\n');
      const input = Buffer.alloc(MAX + 1 + tail.length, 32);
      tail.copy(input, MAX + 1);
      stdout.emit('data', input);
    }
    await assert.rejects(peer.failed, { code: 'native_protocol_error', message: /8 MiB/ });
  });
}

test('ACP reports a partial frame at EOF without dispatching it', async () => {
  const { stdout, peer } = receiver(() => assert.fail('An incomplete frame must not dispatch'));
  stdout.write(bytes(frame('unfinished')));
  stdout.end();
  await assert.rejects(peer.failed, {
    code: 'native_protocol_error',
    message: /不完整的 JSON 行|incomplete JSON line/i,
  });
});

test('ACP does not dispatch trailing frames after the consumer fails in a combined read', async () => {
  const seen: unknown[] = [];
  const failure = new Error('fixture: stop after accepted frame');
  const { stdout, peer } = receiver((_method, params) => {
    seen.push(params.text);
    if (params.text === 'stop') throw failure;
  });
  stdout.emit('data', bytes(['first', 'stop', 'unreachable'].map(frame).join('\n') + '\n'));
  await assert.rejects(peer.failed, (error) => error === failure);
  assert.deepEqual(seen, ['first', 'stop']);
});
