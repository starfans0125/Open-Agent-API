import { replayQueueFixture } from '../test/replay-queue-fixture.js';

const samples = [];
for (let i = 0; i < 3; i++) samples.push(await replayQueueFixture());
console.log(JSON.stringify({ samples }));
