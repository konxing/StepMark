import test from "node:test";
import assert from "node:assert/strict";
import { ballAt, count, duration, motionSamples, radius, step } from "../src/app/landing/stair-geometry";

test("the whole ball fits the landing illustration during every jump", () => {
  assert.ok(duration >= 4000 && duration <= 5000);
  const frames = motionSamples();
  assert.equal(frames[0]?.offset, 0);
  assert.equal(frames.at(-1)?.offset, 1);
  for (const [i, { centre, distance, offset }] of frames.entries()) {
    assert.ok(!i || offset > frames[i - 1]!.offset);
    assert.ok(centre.y >= radius && centre.y <= 532 - radius, `y = ${centre.y} at ${offset}`);
    assert.ok(centre.x >= radius && centre.x <= 632 - radius);
    assert.ok(distance >= 0);
  }
});

test("contacts follow the stairs, with the same resting pose on skip and finish", () => {
  const frames = motionSamples();
  const contacts = frames.filter(frame => frame.distance === 0);
  const summit = step(count - 1);
  for (let i = 0; i < count; i++) {
    const { x, y } = step(i);
    assert.deepEqual(contacts[i]?.shadow, { x, y });
    assert.equal(contacts[i]?.centre.x, x);
  }
  for (const frame of contacts.slice(count)) assert.equal(frame.centre.x, summit.x);
  assert.deepEqual(ballAt(duration), ballAt(duration + 1000));
  assert.equal(ballAt(duration).distance, 0);
});
