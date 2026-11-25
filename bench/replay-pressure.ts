import { replayMixedFixture, replayPressureFixture } from '../test/replay-pressure-fixture.js';

const mixed = process.argv.includes('--mixed');

const samples = [];
for (let trial = 0; trial < 3; trial++)
  samples.push(await (mixed ? replayMixedFixture() : replayPressureFixture()));
console.log(JSON.stringify({ mixed, samples }));
