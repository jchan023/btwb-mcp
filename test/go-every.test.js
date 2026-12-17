// Offline test for the newer /log/... logger, against a trimmed copy of the
// markup BTWB serves: controls joined by form="...", other forms interleaved.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { freshClient, installFakeBtwb, reply, useFakeEnv, writes } from "./support/fake-btwb.js";

useFakeEnv();

const F = 'form="new_workout_session_form"';
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${value}" ${F}>`;
const round = hidden("definition[execution][inputs][][time][value]", "");
const page = `<meta name="csrf-token" content="csrf1">
${hidden("definition[execution][type]", "goEvery")}
${hidden("definition[contents][][movementName]", "Wall Ball")}
<form action="/log/workout_sessions/movements/mov_1/edit" method="post"><input name="movement[type]" value="x"></form>
<input data-action="a:change->b#c" name="ui_only" value="1">
${round}${round}
<input type="radio" name="definition[execution][scoring]" value="notscored" ${F}>
<input type="hidden" name="definition[execution][result][totalTime][value]" value="" ${F}>
<template>${round}</template>
<form id="new_workout_session_form" action="/log/workout_sessions/workouts/create" method="post">
  <input type="hidden" name="authenticity_token" value="tok">
  <input type="radio" name="workout_session[performed]" value="prescribed" checked="checked">
  <input type="radio" name="workout_session[performed]" value="modified">
  <textarea name="workout_session[notes_plain_text]"></textarea>
  <input type="file" name="workout_session[photo]">
  <input disabled="disabled" name="definition[extras][weightVest][value]">
  <select name="workout_session[privacy]"><option value="everyone">All</option><option selected="selected" value="onlyme">Me</option></select>
</form>`;

describe("logGoEveryWorkout", () => {
  const fake = () =>
    installFakeBtwb((req) => (req.pathname.startsWith("/log/") && req.method === "GET" ? reply(page) : undefined));
  const args = { workoutId: 1, workoutSlug: "w", performedDate: "2026-12-16", trackEventId: 77 };

  it("submits the served form with the round times filled in", async () => {
    const { calls } = fake();
    const client = await freshClient();

    const result = await client.logGoEveryWorkout({ ...args, roundTimesSeconds: [115, 112], rxd: false, notes: "n" });

    const [post] = writes(calls);
    assert.equal(post.pathname, "/log/workout_sessions/workouts/create");
    assert.deepEqual([...new URLSearchParams(post.body)], [
      ["definition[execution][type]", "goEvery"],
      ["definition[contents][][movementName]", "Wall Ball"],
      ["definition[execution][inputs][][time][value]", "115"],
      ["definition[execution][inputs][][time][value]", "112"],
      ["definition[execution][result][totalTime][value]", "227"],
      ["authenticity_token", "tok"],
      ["workout_session[notes_plain_text]", "n"],
      ["workout_session[privacy]", "onlyme"],
      ["definition[execution][scoring]", "totalTime"],
      ["workout_session[performed]", "modified"],
      ["workout_session[track_event_ids][]", "77"],
    ]);
    assert.equal(result.totalSeconds, 227);
  });

  it("posts nothing when the round count is wrong", async () => {
    const { calls } = fake();
    const client = await freshClient();

    await assert.rejects(client.logGoEveryWorkout({ ...args, roundTimesSeconds: [115] }), /exactly 2/);
    assert.equal(writes(calls).length, 0);
  });
});
