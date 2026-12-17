// getWorkoutLeaderboard scrapes the results list on a workout's own page. These
// tests use a small fake of that markup (rank rows of two <li> cells, Men then
// Women, with bare placeholder cells) - not BTWB's real page, which was checked
// by hand against a live session.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { freshClient, installFakeBtwb, reply, useFakeEnv } from "./support/fake-btwb.js";

useFakeEnv();

const cell = ({ id, place, title, gym = "Test Gym", date = "2026-12-16", name = "Some Body" }) =>
  `<li id="workout_session_${id}" class="workout_session clearfix pull-left">` +
  `<div class="place">${place}</div><a href="/members/1"><img /></a>` +
  `<div class="feed_item_info"><div class="user"><span class="user_name"><a href="/members/1">${name}</a></span>` +
  `<a class="label label-feed" href="/gyms/9-x">${gym}</a></div>` +
  `<div class="item_title"><a data-tip-uri="/tooltip" href="/workout_sessions/${id}">${title}</a></div>` +
  `<div class="time" title="${date}">December 16, 2026</div></div></li>`;
const empty = (place) => `<li class="pull-left clearfix"><div class="place">${place}</div></li>`;
const row = (a, b) => `<ul class="leaderboard clearfix ">${a}${b}</ul>`;

const page1 = [
  '<meta name="csrf-token" content="csrf1">',
  "<strong>41 Results</strong>",
  row(
    cell({ id: 11, place: "1st", title: "5 mins 17 secs | (1 min 27 secs), (1 min 21 secs), (1 min 17 secs), and (1 min 12 secs) | Rx&#39;d" }),
    cell({ id: 12, place: "1st", title: "5 mins 24 secs | Rx&#39;d", name: "Other Person" })
  ),
  row(cell({ id: 13, place: "2nd", title: "7 mins | Rx&#39;d" }), empty("2nd")),
  '<a class="load-more-results" href="/workouts/5?p=prescribed&amp;page=2&amp;r=best">more</a>',
].join("\n");

const page2 = ['<meta name="csrf-token" content="csrf1">', "<strong>41 Results</strong>", row(empty("3rd"), cell({ id: 14, place: "3rd", title: "Completed | Rx&#39;d" }))].join("\n");

describe("getWorkoutLeaderboard", () => {
  it("splits men and women by cell position and parses scores", async () => {
    const { calls } = installFakeBtwb((req) => {
      if (req.pathname === "/workouts/5") return reply(page1);
    });
    const { getWorkoutLeaderboard } = await freshClient();
    const lb = await getWorkoutLeaderboard({ workoutId: 5 });
    assert.equal(lb.totalEntries, 41);
    assert.deepEqual(lb.returned, { men: 2, women: 1 });
    assert.equal(lb.men[0].totalSeconds, 317);
    assert.deepEqual(lb.men[0].roundSeconds, [87, 81, 77, 72]);
    assert.equal(lb.men[1].totalSeconds, 420);
    assert.equal(lb.men[1].roundSeconds, null);
    assert.equal(lb.women[0].totalSeconds, 324);
    assert.equal(lb.women[0].rxd, true);
    assert.equal(lb.men[0].gym, "Test Gym");
    assert.equal(lb.men[0].sessionId, 11);
    // pages = 1 by default: one fetch of the workout page, no write
    const gets = calls.filter((c) => c.pathname === "/workouts/5");
    assert.equal(gets.length, 1);
    assert.equal(calls.filter((c) => c.method !== "GET" && c.pathname !== "/session").length, 0);
  });

  it("leaves names out unless asked", async () => {
    installFakeBtwb((req) => (req.pathname === "/workouts/5" ? reply(page1) : undefined));
    const { getWorkoutLeaderboard } = await freshClient();
    const plain = await getWorkoutLeaderboard({ workoutId: 5 });
    assert.equal("name" in plain.men[0], false);
    const named = await getWorkoutLeaderboard({ workoutId: 5, includeNames: true });
    assert.equal(named.women[0].name, "Other Person");
  });

  it("sends Rx and age filters and reads further pages", async () => {
    const urls = [];
    installFakeBtwb((req, state) => {
      if (req.pathname !== "/workouts/5") return undefined;
      return reply(page1);
    });
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/workouts/5")) urls.push(new URL(url).searchParams);
      const u = new URL(url);
      if (u.pathname === "/workouts/5" && u.searchParams.get("page") === "2") return reply(page2);
      return orig(url, init);
    };
    const { getWorkoutLeaderboard } = await freshClient();
    const lb = await getWorkoutLeaderboard({ workoutId: 5, minAge: 45, maxAge: 49, pages: 3 });
    assert.equal(urls[0].get("p"), "prescribed");
    assert.equal(urls[0].get("sa"), "45");
    assert.equal(urls[0].get("ea"), "49");
    assert.equal(urls[1].get("page"), "2");
    assert.equal(urls.length, 2); // page 2 has no "load more" link, so it stops
    assert.equal(lb.women.at(-1).score, "Completed");
    assert.equal(lb.women.at(-1).totalSeconds, null);
  });

  it("rejects bad input before any request", async () => {
    const { calls } = installFakeBtwb();
    const { getWorkoutLeaderboard } = await freshClient();
    await assert.rejects(getWorkoutLeaderboard({}), /workoutId/);
    await assert.rejects(getWorkoutLeaderboard({ workoutId: 5, minAge: 50, maxAge: 45 }), /minAge/);
    await assert.rejects(getWorkoutLeaderboard({ workoutId: 5, performed: "scaled" }), /performed/);
    await assert.rejects(getWorkoutLeaderboard({ workoutId: 5, pages: 0 }), /pages/);
    await assert.rejects(getWorkoutLeaderboard({ workoutId: 5, sinceDate: "12/16/2026" }), /sinceDate/);
    assert.equal(calls.length, 0);
  });
});
