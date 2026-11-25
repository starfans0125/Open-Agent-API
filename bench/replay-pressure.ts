import { replayPressureFixture } from '../test/replay-pressure-fixture.js';

const samples = [];
for (let trial = 0; trial < 3; trial++) samples.push(await replayPressureFixture());
console.log(JSON.stringify({ samples }));
