// Unofficial client for beyondthewhiteboard.com.
// There is no public BTWB API - this calls the same internal endpoints the
// BTWB web app itself uses, authenticated with a copied browser session
// cookie rather than a real API key. It can break if BTWB changes their app,
// and the cookie will need refreshing whenever the session expires.

import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

const BASE_URL = "https://beyondthewhiteboard.com";
const KEYCHAIN_SERVICE = "btwb-session-cookie";
const PASSWORD_KEYCHAIN_SERVICE = "btwb-password";
const KEYCHAIN_WRITE_TIMEOUT_MS = 10_000;

// Without this, a hung BTWB request would hang the MCP tool call (Node's fetch
// has no overall timeout). Applies to the whole exchange, body included.
const REQUEST_TIMEOUT_MS = Number(process.env.BTWB_REQUEST_TIMEOUT_MS) || 30_000;

let cachedCookie;
let keychainError;

// fetch() plus reading the body, both under REQUEST_TIMEOUT_MS. A timeout
// surfaces as a plain Error naming the path instead of a bare DOMException.
async function fetchText(url, init = {}) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return { res, body: await res.text() };
  } catch (err) {
    if (err?.name === "TimeoutError") {
      throw new Error(
        `BTWB request to ${new URL(url).pathname} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
      );
    }
    throw err;
  }
}

// Merges a response's Set-Cookie headers into a "name=value; name2=value2"
// Cookie string, replacing same-named cookies. BTWB sets more than one cookie
// at once (remember_me_token AND _btwb_session_id at sign-in, and a rotated
// _btwb_session_id on page loads), and the CSRF token on a page is tied to the
// _btwb_session_id sent with it - keeping only the first cookie makes every
// write (log/delete) fail with HTTP 422 while reads still work.
function mergeSetCookies(cookieString, headers) {
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (headers.get("set-cookie") || "").split(/,(?=\s*[^;=\s]+=)/);

  const jar = new Map();
  for (const pair of (cookieString || "").split(";")) {
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  for (const setCookie of setCookies) {
    const pair = setCookie.split(";")[0];
    const i = pair.indexOf("=");
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function readSecretFromKeychain(service) {
  try {
    // process.env.USER is not reliable here - GUI-launched processes (like
    // the Claude desktop app spawning this server) often don't have it set.
    // os.userInfo() asks the OS directly instead.
    const account = userInfo().username;
    return execFileSync(
      "security",
      ["find-generic-password", "-a", account, "-s", service, "-w"],
      { encoding: "utf8" }
    ).trim();
  } catch (err) {
    if (service === KEYCHAIN_SERVICE) {
      keychainError = err.stderr ? err.stderr.toString().trim() : err.message;
    }
    return undefined;
  }
}

function readFromKeychain() {
  return readSecretFromKeychain(KEYCHAIN_SERVICE);
}

// Saves the cookie for the next server start. Best effort: without it the cookie
// still lives in memory for this process (e.g. a Claude cloud session, which has
// no Keychain).
//
// - No -A/-T: changing an item's access settings makes macOS put up a password
//   dialog. -U alone only replaces the value, and a new item is readable by
//   `security`, which is what reads it back.
// - `security -i` takes the command on stdin, so the cookie never appears in the
//   process list.
// - The timeout keeps a Keychain dialog (e.g. a locked keychain) from hanging
//   the tool call.
function saveCookieToKeychain(cookie) {
  const quote = (value) => `"${String(value).replace(/["\\]/g, "\\$&")}"`;
  const command =
    `add-generic-password -U -a ${quote(userInfo().username)} ` +
    `-s ${quote(KEYCHAIN_SERVICE)} -w ${quote(cookie)}\n`;
  // A newline in the value would start a second command, and `security -i`
  // splits lines longer than its 4096-byte buffer.
  if (/[\r\n]/.test(cookie) || Buffer.byteLength(command) > 4000) return;
  try {
    execFileSync("security", ["-i"], {
      input: command,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: KEYCHAIN_WRITE_TIMEOUT_MS,
    });
  } catch {
    // Not saved; see above.
  }
}

// Keychain is the preferred source of truth for both the live cookie and the
// login password - it's what refreshSessionCookie() keeps current automatically
// on macOS. BTWB_PASSWORD is a fallback for a Claude cloud session (a Linux
// container with no Keychain): unlike a cookie, a password doesn't go stale,
// so holding it in an env var doesn't reintroduce the "stale copied cookie"
// problem the Keychain-only design was chosen to avoid.
function readPassword() {
  return readSecretFromKeychain(PASSWORD_KEYCHAIN_SERVICE) || process.env.BTWB_PASSWORD;
}

async function getCookie() {
  if (cachedCookie) return cachedCookie;

  const cookie = readFromKeychain();
  if (cookie) {
    cachedCookie = cookie;
    return cachedCookie;
  }

  // No stored cookie - either nothing's been saved yet, or this host has no
  // Keychain at all (readFromKeychain() fails the same way either way). If
  // login credentials are configured, get a fresh cookie automatically
  // instead of requiring a manual DevTools copy on every restart.
  if (process.env.BTWB_EMAIL && readPassword()) {
    await refreshSessionCookie();
    return cachedCookie;
  }

  throw new Error(
    `No BTWB session cookie found in Keychain (service: ${KEYCHAIN_SERVICE}). ` +
      "Either set BTWB_EMAIL plus a password (Keychain on macOS, or the BTWB_PASSWORD " +
      "env var on hosts without Keychain) so refresh_session_cookie can log in " +
      "automatically, or copy one manually from DevTools and store it - see README.md." +
      (keychainError ? ` [Keychain error: ${keychainError}]` : "")
  );
}

// Logs in with BTWB_EMAIL + a password (Keychain on macOS, or BTWB_PASSWORD
// elsewhere) and replaces the stored session cookie with a fresh one - the
// same request beyondthewhiteboard.com's own /signin form makes (GET /signin
// for a pre-login session cookie + CSRF token, then POST /session with
// credentials). Optional: only works if both credentials are configured (see
// README "Automatic cookie refresh"); without them this throws and callers
// fall back to the "copy a fresh cookie by hand" error path.
export async function refreshSessionCookie() {
  const email = process.env.BTWB_EMAIL;
  const password = readPassword();
  if (!email || !password) {
    throw new Error(
      "Can't auto-refresh the BTWB session: set BTWB_EMAIL and a password - store the " +
        `password in Keychain (service: ${PASSWORD_KEYCHAIN_SERVICE}) on macOS, or set the ` +
        "BTWB_PASSWORD env var on hosts without Keychain - see README " +
        '"Automatic cookie refresh". Otherwise copy a fresh Cookie header from your ' +
        "browser by hand instead."
    );
  }

  const { res: signinRes, body: signinHtml } = await fetchText(`${BASE_URL}/signin`);
  const signinCookie = mergeSetCookies("", signinRes.headers);
  const tokenMatch = signinHtml.match(/name="authenticity_token" value="([^"]+)"/);
  if (!tokenMatch) {
    throw new Error("Could not find a CSRF token on the BTWB sign-in page - it may have changed.");
  }

  const body = new URLSearchParams({
    authenticity_token: tokenMatch[1],
    login: email,
    password,
    remember_me: "1",
    commit: "Sign In",
  });

  const { res: loginRes } = await fetchText(`${BASE_URL}/session`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(signinCookie ? { Cookie: signinCookie } : {}),
    },
    body,
    redirect: "manual",
  });

  if (![302, 303].includes(loginRes.status)) {
    throw new Error(
      `BTWB sign-in failed: HTTP ${loginRes.status}. Check BTWB_EMAIL and the password ` +
        `(Keychain service: ${PASSWORD_KEYCHAIN_SERVICE}, or BTWB_PASSWORD) are correct - ` +
        "this also fails if BTWB ever adds a CAPTCHA/2FA step to sign-in."
    );
  }

  if (!loginRes.headers.get("set-cookie")) {
    throw new Error("BTWB sign-in succeeded but didn't return a new session cookie.");
  }
  const freshCookie = mergeSetCookies(signinCookie, loginRes.headers);

  saveCookieToKeychain(freshCookie);

  cachedCookie = freshCookie;
  return { success: true };
}

// Every logged-in page carries this; its absence is how we spot a logged-out
// page being served in place of the one we asked for.
const CSRF_META = /<meta name="csrf-token" content="([^"]+)"/;

// Single entry point for authenticated requests. It attaches the current
// cookie jar and merges any Set-Cookie back into it, so a rotated session
// cookie is never dropped - BTWB ties a page's CSRF token to the
// _btwb_session_id it was served with (see mergeSetCookies).
//
// `signedOut` inspects the body and says whether BTWB served its logged-out
// page instead of what we asked for; when it did, re-login once and retry.
// That check differs by content type, so each reader supplies its own. Writes
// don't pass one: their CSRF token was minted against the old session, so a
// blind retry would fail anyway - they surface the error instead.
async function authedFetch(url, { signedOut, ...init } = {}) {
  const send = async () => {
    const { res, body } = await fetchText(url, {
      ...init,
      headers: { ...init.headers, Cookie: await getCookie() },
    });
    cachedCookie = mergeSetCookies(cachedCookie, res.headers);
    return { res, body };
  };

  let out = await send();
  if (signedOut && signedOut(out.body)) {
    await refreshSessionCookie();
    out = await send();
  }
  return out;
}

// Authenticated write (form POST, or a bodyless DELETE) to a BTWB endpoint.
// Goes through authedFetch so a rotated session cookie is merged back in, but
// passes no `signedOut` check - the CSRF token was minted against the old
// session, so a blind retry would fail anyway and the caller surfaces the
// error instead. Redirects are not followed: Rails answers a successful write
// with a 302/303 whose Location the callers report.
function sendWrite(url, { method = "POST", csrfToken, form, headers, redirect = "manual" }) {
  return authedFetch(url, {
    method,
    headers: {
      ...headers,
      "X-CSRF-Token": csrfToken,
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    ...(form ? { body: form } : {}),
    redirect,
  });
}

// Authenticated GET of a BTWB page, returning its HTML. A logged-out page is
// HTML without the csrf-token meta tag.
async function fetchHtml(path) {
  const { res, body } = await authedFetch(`${BASE_URL}${path}`, {
    signedOut: (html) => !CSRF_META.test(html),
  });
  if (!res.ok) {
    // A 5xx page often says why (BTWB's own error page); keep a short, one-line
    // excerpt so the failure isn't just a status code.
    const detail = res.status >= 500 ? body.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    throw new Error(
      `BTWB fetch of ${path} failed: HTTP ${res.status}` + (detail ? `. ${detail}` : "")
    );
  }
  return body;
}

// Authenticated GET of a BTWB JSON endpoint. Two quirks this smooths over: a
// logged-out session answers with the sign-in page's HTML rather than JSON,
// and some endpoints answer with a 200 and an *empty body* when there's no
// data - not "{}" or "[]" - which would otherwise throw "Unexpected end of
// JSON input". Returns null for that case so callers supply their own empty
// shape.
async function fetchJson(path) {
  const { res, body } = await authedFetch(`${BASE_URL}${path}`, {
    signedOut: (text) => /^\s*</.test(text),
  });
  if (!res.ok) throw new Error(`BTWB fetch of ${path} failed: HTTP ${res.status}`);
  return body.trim() ? JSON.parse(body) : null;
}

async function getCsrfToken() {
  // fetchHtml already retries once through a fresh login if the session died.
  const match = (await fetchHtml("/whiteboard")).match(CSRF_META);
  if (!match) {
    throw new Error(
      "Could not find a CSRF token on the page even after refreshing the session - " +
        "BTWB's login page may have changed."
    );
  }
  return match[1];
}

// The signed-in member's own ID, read from the "Analyze Dashboard" link in
// BTWB's navigation menu (/analyze/members/{id}) - that link always points at
// the current user, unlike other /members/{id} links on the whiteboard, which
// can belong to gym-mates. Cached for the process's lifetime.
let cachedMemberId;

export async function getMemberId() {
  if (cachedMemberId) return cachedMemberId;

  const match = (await fetchHtml("/whiteboard")).match(/href="\/analyze\/members\/(\d+)"/);
  if (!match) {
    throw new Error(
      "Could not find your member ID on the BTWB whiteboard page even after " +
        "refreshing the session - BTWB's navigation markup may have changed."
    );
  }
  cachedMemberId = Number(match[1]);
  return cachedMemberId;
}

export async function searchMovement(term) {
  const path = `/exercises/autocomplete_name.json?posting_trait=true&term=${encodeURIComponent(term)}`;
  return (await fetchJson(path)) ?? [];
}

export async function logWorkout({
  movementId,
  movementName,
  reps,
  weight,
  weightUnit = "lbs",
  performedDate,
  notes = "",
}) {
  const csrfToken = await getCsrfToken();

  const definition = {
    type: "workoutSession",
    execution: {
      type: "weightlifting/sets",
      scoring: "totalWeight",
      result: { totalWeight: { value: weight, unit: weightUnit } },
    },
    contents: [
      {
        type: "movement",
        movementName,
        movementId,
        reps: { value: reps, unit: "reps" },
        inputs: { weight: { value: weight, unit: weightUnit } },
      },
    ],
  };

  const body = new URLSearchParams({
    authenticity_token: csrfToken,
    "workout_session[definition]": JSON.stringify(definition),
    "workout_session[prescribed]": "true",
    "workout_session[performedDate]": performedDate,
    "workout_session[notes]": notes,
    // Hard rule, not a default: every post through this server is private.
    // Do not wire a parameter that can override this - see README "Privacy".
    "workout_session[privacy]": "onlyme",
    commit: "Log Result",
  });

  const { res, body: text } = await sendWrite(`${BASE_URL}/workouts/logger`, {
    csrfToken,
    form: body,
  });

  // Rails redirects (302/303) to the new workout_session on success.
  if (![302, 303].includes(res.status)) {
    throw new Error(
      `BTWB log_workout failed: HTTP ${res.status}. ${text.slice(0, 300)}`
    );
  }

  return {
    success: true,
    privacy: "onlyme",
    redirectedTo: res.headers.get("location"),
  };
}

// Logs a multi-movement "rounds" result (e.g. a "For Time" WOD with several
// movements per round), as opposed to logWorkout's single-movement schema.
// Reverse-engineered by filling out a real BTWB "Log Result" form for a
// named/benchmark workout and extracting its actual POST payload - BTWB uses
// a totally different field name and JSON shape here ("uiobject", execution
// type "bookends") than the single-movement flow ("definition", execution
// type "weightlifting/sets"). Only the "For Time" / totalTime-scoring case
// has been tested; other scoring types (e.g. AMRAP/totalReps) may need a
// different execution.type/scoring and haven't been verified.
export async function logRoundsWorkout({
  workoutId,
  workoutSlug,
  memberId,
  sections,
  totalTimeSeconds,
  performedDate,
  rxd,
  notes = "",
  trackEventId,
}) {
  const csrfToken = await getCsrfToken();

  const uiobject = {
    type: "workoutSession",
    execution: {
      type: "bookends",
      inputs: { time: { value: totalTimeSeconds, unit: "seconds" } },
      scoring: "totalTime",
      result: { totalTime: { value: totalTimeSeconds, unit: "seconds" } },
    },
    contents: sections.map(({ rounds, movements }) => ({
      type: "section",
      rounds,
      contents: movements.map(({ movementName, movementId, measures }) => ({
        type: "movement",
        movementName,
        movementId,
        ...measures,
      })),
    })),
  };

  // The form's hidden "performedOn" field carries a human-readable date
  // alongside session_date - included for parity with what the real form
  // sends, since it's unclear whether the server actually depends on it.
  const performedOn = new Date(`${performedDate}T00:00:00`).toLocaleDateString(
    "en-US",
    { weekday: "long", month: "long", day: "numeric", year: "numeric" }
  );

  const body = new URLSearchParams({
    authenticity_token: csrfToken,
    "workout_session[uiobject]": JSON.stringify(uiobject),
    "workout_session[member_id]": String(memberId),
    "workout_session[rxd]": String(rxd),
    "workout_session[session_date]": performedDate,
    performedOn,
    "workout_session[notes_plain_text]": notes,
    // Hard rule, not a default: every post through this server is private.
    // Do not wire a parameter that can override this - see README "Privacy".
    "workout_session[privacy]": "onlyme",
  });
  if (trackEventId) {
    body.append("track_event_ids[]", String(trackEventId));
  }

  const { res, body: text } = await sendWrite(
    `${BASE_URL}/workouts/${workoutId}-${workoutSlug}/workout_sessions`,
    { csrfToken, form: body }
  );

  if (![302, 303].includes(res.status)) {
    throw new Error(
      `BTWB log_rounds_workout failed: HTTP ${res.status}. ${text.slice(0, 300)}`
    );
  }

  return {
    success: true,
    privacy: "onlyme",
    redirectedTo: res.headers.get("location"),
  };
}

// Lists the scheduled track events (class programming, personal tracks, etc.)
// on one day of the member's whiteboard calendar - the ids log_sets_workout /
// log_rounds_workout need to link a result to a track. Scraped from the
// whiteboard week view (/members/{id}/whiteboard/day?d=...), which renders the
// whole week around that date; only the requested day's box is read. For
// workout events, each event's details popup is also fetched for the
// underlying workout's id and slug. `track` optionally filters by a
// case-insensitive substring of the track name (e.g. "class").
export async function getTrackEvents({ date, track } = {}) {
  const memberId = await getMemberId();
  const html = await fetchHtml(`/members/${memberId}/whiteboard/day?d=${date}`);

  const trackNames = {};
  for (const [, key, name] of html.matchAll(
    /<li data-track-events="(track_\d+)"[^>]*>\s*<span[^>]*><\/span>\s*([^<]+?)\s*<\/li>/g
  )) {
    trackNames[key] = decodeHtmlEntities(name);
  }

  // Anchor on the day box's own link, the one wrapping <h3 class="view-day">.
  // The header's Day/Week/Month toggle also links to whiteboard/day?d=<today>,
  // so a bare indexOf matched the header whenever `date` was today, and the
  // slice up to the first box held no events (getTrackEvents returned []).
  const escapedDate = String(date).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dayStart = html.search(
    new RegExp(`whiteboard/day\\?d=${escapedDate}"\\s*>\\s*<h3 class="view-day"`)
  );
  if (dayStart < 0) {
    throw new Error(`No ${date} box found on the BTWB whiteboard calendar.`);
  }
  const nextDay = html.indexOf('class="box box-day', dayStart);
  const dayHtml = html.slice(dayStart, nextDay < 0 ? undefined : nextDay);

  // Scheduled events render as track_event items; once a result has been
  // logged against one, BTWB swaps it for a workout_session item instead.
  const events = [];
  const itemPattern =
    /<li class="\w+ (track_\d+)">\s*<div class="view-task-details (track_event|workout_session)"\s*data-task="(\w+)"\s*data-uri="\/tasks\/members\/\d+\/(?:track_events|workout_sessions)\/(\d+)">([\s\S]*?)<\/li>/g;
  for (const [, trackKey, itemType, kind, id, body] of dayHtml.matchAll(itemPattern)) {
    const trackName = trackNames[trackKey] || trackKey;
    if (track && !trackName.toLowerCase().includes(track.toLowerCase())) continue;
    const title = decodeHtmlEntities(body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
    events.push(
      itemType === "workout_session"
        ? { trackName, kind: "logged", sessionId: Number(id), title }
        : { trackEventId: Number(id), trackName, kind, title }
    );
  }

  for (const event of events.filter((e) => e.kind === "workout")) {
    const details = await fetchHtml(
      `/tasks/members/${memberId}/track_events/${event.trackEventId}`
    ).catch(() => "");
    const workout = details.match(/href="\/workouts\/(\d+)-([^"/?]+)"/);
    if (workout) {
      event.workoutId = Number(workout[1]);
      event.workoutSlug = workout[2];
    }
  }

  return { date, events };
}

// ---------------------------------------------------------------------------
// Known BTWB prescription types
// ---------------------------------------------------------------------------
// Every log_* function below checks `prescription.type` (as loaded by
// loadPrescribedWorkout, below) before posting, and only accepts the exact
// type string(s) it has actually been verified against - never a prefix or
// substring match, so an unverified sibling type fails loudly with a clear
// error instead of silently posting a structurally wrong result. (See
// get_workout_prescription, a read-only lookup for inspecting a type's real
// JSON shape before writing or extending a logger for it.)
//
// BTWB's own prescriptionType enum has 21 values, listed in the builder JS
// bundle (assets/workouts/new-new-builder-*.js) and captured in
// https://github.com/jchan023/btwb-mcp/issues/7. That bundle names them in
// camelCase/hyphenated form; the actual wire-format `prescription.type`
// string a workout's Log Result page sends back can differ (observed so far:
// a hyphen before the last segment becomes "/", and the segment after it is
// lowercased - e.g. "timedRounds-maxReps" -> "timedRounds/maxReps",
// "amreps-ascending" -> "amreps/ascending" - but this has only been confirmed
// for the handful of types actually hit live; treat it as a pattern to watch
// for, not a dependable rule for types nobody has seen on the wire yet):
//
//   JS bundle name     -> Wire prescription.type -> Handled by
//   weightliftingSets  -> weightlifting/sets     -> logSetsWorkout
//   (not in the bundle;
//    found live)       -> single/emom            -> logSetsWorkout
//   forTime             -> forTime                -> logForTimeWorkout
//   roundsForTime       -> roundsForTime          -> logForTimeWorkout
//   bookends            -> bookends (assumed)     -> logRoundsWorkout (builds
//     its own uiobject rather than reading one - see that function; only
//     the totalTime/For-Time case is exercised)
//   amrap               -> amrap                  -> logAmrapWorkout
//   timedRounds-maxReps -> timedRounds/maxReps    -> logTimedRoundsWorkout
//
//   forTime/timeCap, timeEachRound, roundsForMaxReps, gymnastics/sets and monostructural/sets were
//   added 11/2/2026 from BTWB's own logger bundle and verified with throwaway
//   entries (logForTimeWorkout, logTimeEachRoundWorkout, logEffortSetsWorkout).
//   amreps-ascending -> amreps/ascending - hit live 11/2/2026 (an
//     ascending-ladder AMRAP, e.g. a "2-4-6-8-10..." couplet, scored
//     "Rounds + Reps" on its own Log Result page) -> logAscendingAmrepsWorkout
//
//   multiple-emom -> multiple/emom (every movement in each interval, scored
//     totalRounds) - wire shape taken from the builder bundle's MultiEMOM
//     builder and logger -> createMultiEmomWorkout / logMultiEmomWorkout
//
//   alternating-emom -> alternating/emom was seen live 11/3/2026 via
//   get_workout_prescription (every/until/setsCount, scoring "completed", the
//   contents repeated per set with a pick-load weight input where loaded and a
//   pick-height input on jumps) -> logAlternatingEmomWorkout (added 11/13/2026
//   after a snatch-complex-plus-box-jump class piece; verified with a throwaway
//   entry, see the PR).
//
//   In the bundle's taxonomy, wire format unconfirmed, no logger:
//   amrapBuyIn, amrapMaxRep, amrapRepeats, amreps (plain,
//   non-ascending), deathby-reps, fgb ("Fight Gone Bad"-style), forQuality,
//   rftVaryingReps (an RFT whose rep scheme varies by round,
//   e.g. 21-15-9), roundsForMaxReps, tabata, timeEachRound, twentyOne.
//
// Scoring values (7, from the same source): completed, totalDistance,
// totalHeight, totalReps, totalRounds, totalTime, totalWeight. Only
// completed, totalRounds, totalTime, totalReps and totalWeight are exercised
// by the loggers above so far.
//
// DO NOT widen a type check to cover one of the "unconfirmed" rows above by
// guessing its wire format or JSON shape. There's no BTWB sandbox (see
// CONTRIBUTING.md) - the only safe way to add one is: hit it for real in a
// live session, call get_workout_prescription on it, build a logger from
// what that actually returns, and verify the write with a throwaway entry
// (dated 2020-01-01, then deleted) before trusting it on real data.
// ---------------------------------------------------------------------------
// BTWB's newer logger (/log/workout_sessions/...). Some workouts - seen with
// "every 3:30 x4" pieces (goEvery) - no longer serve the old Log Result page:
// it redirects here, to a plain HTML form with no `var uiobject`. So instead of
// building the payload, we submit the form as served, filling in the results.
// ---------------------------------------------------------------------------

const TAG_ATTRS = String.raw`((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>`;

function parseAttrs(source) {
  const attrs = {};
  for (const [, name, a, b, c] of source.matchAll(/([^\s=\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[name.toLowerCase()] = decodeHtmlEntities(a ?? b ?? c ?? "");
  }
  return attrs;
}

// The [name, value] pairs a browser would submit for the form with this id, in
// document order. Controls join a form by sitting inside it or by form="id";
// other forms' tags are interleaved with them on this page.
function formFields(html, formId) {
  const page = html.replace(/<(template|script)\b[\s\S]*?<\/\1>/g, "");
  const tags = new RegExp(
    `<(?:(\\/form)\\s*>|(textarea|select)\\b${TAG_ATTRS}([\\s\\S]*?)<\\/\\2>|(form|input)\\b${TAG_ATTRS})`,
    "g"
  );
  const fields = [];
  let inside;
  for (const [, close, block, blockAttrs, inner, tag, tagAttrs] of page.matchAll(tags)) {
    if (close) inside = undefined;
    if (tag === "form") inside = parseAttrs(tagAttrs).id;
    if (close || tag === "form") continue;

    const attrs = parseAttrs(block ? blockAttrs : tagAttrs);
    if (!attrs.name || "disabled" in attrs || (attrs.form || inside) !== formId) continue;

    let value = attrs.value ?? "";
    if (block === "textarea") {
      value = decodeHtmlEntities(inner);
    } else if (block === "select") {
      const options = [...inner.matchAll(new RegExp(`<option\\b${TAG_ATTRS}`, "g"))].map((m) => parseAttrs(m[1]));
      value = (options.find((o) => "selected" in o) || options[0])?.value ?? "";
    } else if (["file", "submit", "button"].includes(attrs.type)) {
      continue;
    } else if (["checkbox", "radio"].includes(attrs.type) && !("checked" in attrs)) {
      continue;
    }
    fields.push([attrs.name, value]);
  }
  return fields;
}

// Logs a goEvery ("every 3:30 x4") result through the newer logger, one time per
// round. The movements and loads are submitted as prescribed; describe any
// scaling in `notes` and pass rxd: false.
export async function logGoEveryWorkout({
  workoutId,
  workoutSlug,
  roundTimesSeconds,
  performedDate,
  rxd = true,
  notes = "",
  trackEventId,
}) {
  const html = await fetchHtml(
    `/log/workout_sessions/workouts/${workoutId}-${workoutSlug}/new?d=${performedDate}`
  );
  const csrfToken = html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
  const fields = formFields(html, "new_workout_session_form");
  const valueOf = (name) => fields.find(([n]) => n === name)?.[1];
  if (!csrfToken || !fields.length) {
    throw new Error("Could not read BTWB's new Log Result form - check workoutId/workoutSlug.");
  }
  if (valueOf("definition[execution][type]") !== "goEvery") {
    throw new Error(
      `log_go_every_workout only handles goEvery workouts; this one is "${valueOf("definition[execution][type]")}".`
    );
  }

  const TIME = "definition[execution][inputs][][time][value]";
  const rounds = fields.filter(([n]) => n === TIME).length;
  if (
    !Array.isArray(roundTimesSeconds) ||
    roundTimesSeconds.length !== rounds ||
    roundTimesSeconds.some((t) => !Number.isFinite(t) || t <= 0)
  ) {
    throw new Error(`roundTimesSeconds needs exactly ${rounds} times in seconds, one per round.`);
  }

  const total = roundTimesSeconds.reduce((sum, t) => sum + t, 0);
  const overrides = {
    "definition[execution][result][totalTime][value]": String(total),
    "workout_session[session_date]": performedDate,
    "workout_session[notes_plain_text]": notes,
    // Hard rule, as for every post through this server.
    "workout_session[privacy]": "onlyme",
  };
  const skipped = /^(definition\[execution\]\[scoring\]|workout_session\[(performed|track_event_ids\]\[))/;
  let round = 0;
  const body = new URLSearchParams();
  for (const [name, value] of fields) {
    if (skipped.test(name)) continue;
    if (name === TIME) body.append(name, String(roundTimesSeconds[round++]));
    else body.append(name, Object.hasOwn(overrides, name) ? overrides[name] : value);
  }
  body.append("definition[execution][scoring]", "totalTime");
  body.append("workout_session[performed]", rxd ? "prescribed" : "modified");
  if (!body.has("workout_session[privacy]")) body.append("workout_session[privacy]", "onlyme");
  if (trackEventId) body.append("workout_session[track_event_ids][]", String(trackEventId));

  const { res } = await sendWrite(`${BASE_URL}/log/workout_sessions/workouts/create`, {
    csrfToken,
    form: body,
  });
  const redirectedTo = res.headers.get("location") || "";
  if (![302, 303].includes(res.status) || /signin/.test(redirectedTo)) {
    throw new Error(
      `log_go_every_workout: BTWB did not accept the result (HTTP ${res.status}). ` +
        "Check the workout in BTWB before retrying, so it isn't logged twice."
    );
  }
  return { success: true, totalSeconds: total, privacy: "onlyme", redirectedTo };
}

// ---------------------------------------------------------------------------

// Loads a prescribed workout's own "Log Result" page for its CSRF token and
// prescription (the `var uiobject` BTWB's logger is seeded with) - the
// starting point for logging a result against that exact workout.
async function loadPrescribedWorkout(workoutId, workoutSlug, performedDate) {
  const html = await fetchHtml(
    `/workouts/${workoutId}-${workoutSlug}/workout_sessions/new?d=${performedDate}`
  );
  const csrfToken = html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
  const prescriptionJson = html.match(/var uiobject =\s*(\{[\s\S]*?\})\s*;/)?.[1];
  if (!csrfToken || !prescriptionJson) {
    throw new Error(
      "Could not read the workout's Log Result form (CSRF token or prescription) - " +
        "check workoutId/workoutSlug, or BTWB's logger page may have changed."
    );
  }
  return { csrfToken, workout: JSON.parse(prescriptionJson) };
}

// Posts a workout_session for a prescribed workout - the same form fields
// BTWB's "Log Result" page submits - optionally linked to a track event.
async function postPrescribedSession({
  toolName,
  workoutId,
  workoutSlug,
  csrfToken,
  uiobject,
  performedDate,
  rxd,
  notes,
  trackEventId,
}) {
  const memberId = await getMemberId();
  const performedOn = new Date(`${performedDate}T00:00:00`).toLocaleDateString(
    "en-US",
    { weekday: "long", month: "long", day: "numeric", year: "numeric" }
  );

  const body = new URLSearchParams({
    authenticity_token: csrfToken,
    "workout_session[uiobject]": JSON.stringify(uiobject),
    "workout_session[member_id]": String(memberId),
    "workout_session[rxd]": String(rxd),
    "workout_session[session_date]": performedDate,
    performedOn,
    "workout_session[notes_plain_text]": notes,
    // Hard rule, not a default: every post through this server is private.
    // Do not wire a parameter that can override this - see README "Privacy".
    "workout_session[privacy]": "onlyme",
    commit: "Log Result",
  });
  if (trackEventId) {
    body.append("track_event_ids[]", String(trackEventId));
  }

  const { res, body: text } = await sendWrite(
    `${BASE_URL}/workouts/${workoutId}-${workoutSlug}/workout_sessions`,
    { csrfToken, form: body }
  );

  if (![302, 303].includes(res.status)) {
    const errors = [...text.matchAll(/<li>([^<]+)<\/li>/g)]
      .map((m) => m[1])
      .filter((t) => /must|can't|invalid|blank/i.test(t));
    throw new Error(
      `BTWB ${toolName} failed: HTTP ${res.status}.` +
        (errors.length ? ` ${errors.join("; ")}` : ` ${text.slice(0, 300)}`)
    );
  }

  return {
    success: true,
    privacy: "onlyme",
    redirectedTo: res.headers.get("location"),
  };
}

// Logs a set-by-set lifting result (e.g. a class track's "Bench Press : 3 @
// 80%, 3 @ 80%, ... 2 @ 85%" strength piece) against a specific prescribed
// workout, optionally linked to a track event - unlike logWorkout, which
// always posts a fresh single-movement "N Rep Max" result. Each prescribed
// set keeps its movement, reps and prescribed load (e.g. 80% of 1RM) and gets
// the actual weight lifted as its input - the same shape BTWB's
// weightlifting/sets logger posts. Scoring stays "completed" as prescribed;
// only percentage/pick-load weightlifting/sets workouts have been tested.
export async function logSetsWorkout({
  workoutId,
  workoutSlug,
  sets,
  performedDate,
  rxd = true,
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (!["weightlifting/sets", "single/emom"].includes(prescription.type)) {
    throw new Error(
      `log_sets_workout only handles weightlifting/sets and single/emom workouts; this one is "${prescription.type}".` +
        (prescription.type === "alternating/emom" ? " Use log_alternating_emom_workout for this one." : "")
    );
  }
  const prescribedSets = (workout.contents || []).filter(
    (c) => c.type === "movement" || c.type === "complex"
  );
  if (prescribedSets.length !== sets.length) {
    throw new Error(
      `This workout prescribes ${prescribedSets.length} sets but ${sets.length} were given - ` +
        "pass one {weight} (and optional reps) per prescribed set, in order."
    );
  }

  const contents = prescribedSets.map((set, i) => {
    const { weight, weightUnit = "lbs", reps } = sets[i];
    const { inputs, ...rest } = set;
    return {
      ...rest,
      ...(reps != null ? { reps: { value: reps, unit: "reps" } } : {}),
      inputs: { weight: { value: weight, unit: weightUnit } },
    };
  });

  const { type, ...executionFields } = prescription;
  const scoring = prescription.scoring || "completed";
  // An EMOM scored by total weight stores the sum of weight x reps (each
  // prescribed item's own reps, 1 when unstated), as BTWB's own logger does.
  const totalWeight =
    scoring === "totalWeight"
      ? {
          result: {
            totalWeight: {
              value: contents.reduce(
                (sum, c) => sum + c.inputs.weight.value * (c.reps?.value ?? 1),
                0
              ),
              unit: sets[0].weightUnit || "lbs",
            },
          },
        }
      : {};
  const uiobject = {
    type: "workoutSession",
    execution: { type, ...executionFields, scoring, ...totalWeight },
    contents,
  };

  return postPrescribedSession({
    toolName: "log_sets_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// Logs a finished alternating EMOM ("alternating/emom": a different item each
// interval, e.g. 'Every 2 mins for 12 mins: a snatch complex, then a box jump')
// against a specific prescribed workout, optionally linked to a track event.
// Each prescribed item that asks for a pick-load takes the next entry of
// `loads`; each that asks for a pick-height takes the next entry of `heights`
// (both in prescription order), so every complex/lift and every box jump gets
// the number actually used. Scoring stays "completed" as prescribed. The wire
// shape mirrors logSetsWorkout (execution = the prescription minus its type,
// contents = the prescribed items with an `inputs` object); height inputs use
// the same {value, unit} shape as weight - verify with a throwaway entry
// before trusting it on real data (see the "DO NOT widen" note above).
export async function logAlternatingEmomWorkout({
  workoutId,
  workoutSlug,
  loads = [],
  heights = [],
  weightUnit = "lbs",
  heightUnit = "in",
  performedDate,
  rxd = true,
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (prescription.type !== "alternating/emom") {
    throw new Error(
      `log_alternating_emom_workout only handles alternating/emom workouts; this one is "${prescription.type}".` +
        (["weightlifting/sets", "single/emom"].includes(prescription.type)
          ? " Use log_sets_workout for this one."
          : "")
    );
  }
  for (const [label, values] of [["loads", loads], ["heights", heights]]) {
    if (!Array.isArray(values) || values.some((v) => !Number.isFinite(v))) {
      throw new Error(`${label} must be an array of numbers, one per prescribed item that takes a ${label === "loads" ? "load" : "height"}.`);
    }
  }

  const items = (workout.contents || []).filter(
    (c) => c.type === "movement" || c.type === "complex"
  );
  let nextLoad = 0;
  let nextHeight = 0;
  const contents = items.map((item) => {
    const { inputs, ...rest } = item;
    const needs = Array.isArray(inputs) ? inputs : [];
    if (needs.length === 0) return rest;
    if (needs.length === 1 && needs[0] === "weight") {
      if (nextLoad >= loads.length) return null;
      return { ...rest, inputs: { weight: { value: loads[nextLoad++], unit: weightUnit } } };
    }
    if (needs.length === 1 && needs[0] === "height") {
      if (nextHeight >= heights.length) return null;
      return { ...rest, inputs: { height: { value: heights[nextHeight++], unit: heightUnit } } };
    }
    throw new Error(
      `log_alternating_emom_workout only handles items that take a load or a height; this one asks for ${JSON.stringify(needs)}.`
    );
  });

  const wantLoads = items.filter((c) => (c.inputs || []).includes("weight")).length;
  const wantHeights = items.filter((c) => (c.inputs || []).includes("height")).length;
  if (contents.includes(null) || nextLoad !== loads.length || nextHeight !== heights.length) {
    throw new Error(
      `This workout needs ${wantLoads} load(s) and ${wantHeights} height(s) but got ${loads.length} and ${heights.length} - ` +
        "pass one load per prescribed complex/lift and one height per prescribed jump, in order."
    );
  }

  const { type, ...executionFields } = prescription;
  const uiobject = {
    type: "workoutSession",
    execution: { type, ...executionFields, scoring: prescription.scoring || "completed" },
    contents,
  };

  return postPrescribedSession({
    toolName: "log_alternating_emom_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// Logs a finished "For Time" result (with or without a time cap) against a
// specific prescribed workout, optionally linked to a track event - e.g. a
// class track's chipper. The workout's movements, reps, distances and loads
// come from its prescription; `loads` optionally overrides a movement's load
// by position (for a scaled result, e.g. lighter kettlebells), null keeps the
// prescribed one. Mirrors BTWB's forTime/timeCap logger for the "finished
// under the cap" case (scoring totalTime); a capped result (reps at the cap)
// isn't handled.
export async function logForTimeWorkout({
  workoutId,
  workoutSlug,
  totalTimeSeconds,
  repsCompleted,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (prescription.type === "forTime/timeCap") {
    return logTimeCapForTime({
      workoutId, workoutSlug, csrfToken, workout, totalTimeSeconds, repsCompleted,
      performedDate, rxd, loads, notes, trackEventId,
    });
  }
  if (!Number.isFinite(totalTimeSeconds)) {
    throw new Error("totalTimeSeconds is required (repsCompleted only applies to time-capped chippers).");
  }
  // Exact match, not a prefix test: BTWB's own prescriptionType taxonomy (see
  // the "Known BTWB prescription types" block below) has a "rftVaryingReps"
  // type alongside plain "forTime"/"roundsForTime" - a prefix regex would
  // silently also accept that (and anything else sharing the prefix) as if
  // it were a fixed-rep For Time, which is untested and could post a
  // structurally wrong result. Only these two exact strings have been
  // verified against a live session.
  if (!["forTime", "roundsForTime"].includes(prescription.type)) {
    throw new Error(
      `log_for_time_workout only handles For Time and Rounds For Time workouts; this one is "${prescription.type}".`
    );
  }
  const capSeconds = prescription.timeCap?.time?.value;
  if (capSeconds && totalTimeSeconds > capSeconds) {
    throw new Error(
      `${totalTimeSeconds}s is over the ${capSeconds}s time cap - capped results aren't supported.`
    );
  }

  const contents = (workout.contents || []).map((item, i) => {
    if (item.type !== "movement") return item;
    const { inputs, ...rest } = item;
    const load = loads[i];
    return {
      ...rest,
      ...(load ? { weight: { value: load.weight, unit: load.weightUnit || "lbs" } } : {}),
      ...(Array.isArray(inputs) && inputs.includes("reps") && item.reps
        ? { inputs: { reps: item.reps } }
        : {}),
    };
  });

  const time = { value: totalTimeSeconds, unit: "seconds" };
  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      ...(prescription.rounds ? { rounds: prescription.rounds } : {}),
      ...(prescription.timeCap ? { timeCap: prescription.timeCap } : {}),
      inputs: { time },
      scoring: "totalTime",
      result: { totalTime: time },
    },
    contents,
  };

  return postPrescribedSession({
    toolName: "log_for_time_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// "forTime/timeCap" (a chipper with a time cap and a total rep count, e.g. "Room
// on the Broom") has its own wire type: execution.timeCap = {time, reps}, and
// two scorings, taken from BTWB's own logger bundle. Finished under the cap:
// scoring totalTime, inputs.time, result.totalTime, contents as prescribed.
// Capped: scoring timeCapped, inputs.reps, result {totalTime: cap + totalReps -
// repsCompleted, totalReps: repsCompleted}, and each movement's inputs.reps
// holds the reps done, filled in prescription order ("" for movements never
// reached) - BTWB's ForTimeTimeCapContents.
async function logTimeCapForTime({
  workoutId, workoutSlug, csrfToken, workout, totalTimeSeconds, repsCompleted,
  performedDate, rxd, loads, notes, trackEventId,
}) {
  const { timeCap } = workout.prescription;
  const capSeconds = timeCap?.time?.value;
  const totalReps = timeCap?.reps?.value;
  if (!Number.isFinite(capSeconds) || !Number.isFinite(totalReps)) {
    throw new Error("This chipper's prescription is missing its time cap or total reps - can't score it.");
  }
  const finished = Number.isFinite(totalTimeSeconds);
  const capped = repsCompleted != null;
  if (finished === capped) {
    throw new Error(
      "Pass exactly one of totalTimeSeconds (finished under the cap) or repsCompleted (hit the cap)."
    );
  }
  const items = (workout.contents || []).map((item, i) => {
    if (item.type !== "movement") return item;
    const { inputs, ...rest } = item;
    const load = loads[i];
    return {
      ...rest,
      ...(load ? { weight: { value: load.weight, unit: load.weightUnit || "lbs" } } : {}),
    };
  });

  let execution;
  let contents = items;
  if (finished) {
    if (totalTimeSeconds > capSeconds) {
      throw new Error(`${totalTimeSeconds}s is over the ${capSeconds}s time cap - pass repsCompleted instead.`);
    }
    const time = { value: totalTimeSeconds, unit: "seconds" };
    execution = {
      type: "forTime/timeCap",
      timeCap,
      inputs: { time },
      scoring: "totalTime",
      result: { totalTime: time },
    };
  } else {
    if (!Number.isInteger(repsCompleted) || repsCompleted < 0 || repsCompleted >= totalReps) {
      throw new Error(
        `repsCompleted must be a whole number from 0 to ${totalReps - 1} (all ${totalReps} reps means you finished: pass totalTimeSeconds).`
      );
    }
    let left = repsCompleted;
    contents = items.map((item) => {
      if (item.type !== "movement") return item;
      const prescribed = item.reps?.value ?? 0;
      let done = "";
      if (left >= prescribed) {
        done = prescribed;
        left -= prescribed;
      } else if (left > 0) {
        done = left;
        left = 0;
      }
      return { ...item, inputs: { reps: { value: done, unit: "reps" } } };
    });
    execution = {
      type: "forTime/timeCap",
      timeCap,
      inputs: { reps: { value: repsCompleted, unit: "reps" } },
      scoring: "timeCapped",
      result: {
        totalTime: { value: capSeconds + totalReps - repsCompleted, unit: "seconds" },
        totalReps: { value: repsCompleted, unit: "reps" },
      },
    };
  }

  return postPrescribedSession({
    toolName: "log_for_time_workout",
    workoutId, workoutSlug, csrfToken,
    uiobject: { type: "workoutSession", execution, contents },
    performedDate, rxd, notes, trackEventId,
  });
}

// Logs a finished AMRAP result (rounds + extra reps) against a specific
// prescribed AMRAP workout, optionally linked to a track event. Movements and
// reps come from the prescription; `loads` optionally overrides a movement's
// load by position for a scaled result. Mirrors the prescription's own
// scoring (totalRounds) - only workouts whose Log page loads are supported.
export async function logAmrapWorkout({
  workoutId,
  workoutSlug,
  rounds,
  extraReps = 0,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  // Exact match, not a prefix test: BTWB's own prescriptionType taxonomy (see
  // "Known BTWB prescription types" below) has amrapBuyIn, amrapMaxRep and
  // amrapRepeats alongside plain "amrap" - a prefix regex would also accept
  // any of those (if their wire type starts with "amrap", unconfirmed) as a
  // fixed, repeating-round AMRAP, which is a different structure (e.g. an
  // upfront buy-in movement) and could silently post a wrong result instead
  // of failing loudly. Only the exact string "amrap" has been verified.
  if (prescription.type !== "amrap") {
    throw new Error(
      `log_amrap_workout only handles AMRAP workouts; this one is "${prescription.type}".` +
        (prescription.type === "amreps/ascending" ? " Use log_ascending_amreps_workout for it." : "")
    );
  }
  // BTWB records the unfinished round as per-movement "partials", filled in
  // prescription order; the score is rounds + the mean fraction of each
  // movement's prescribed reps completed (what its own logger computes).
  let repsLeft = extraReps;
  let fractionSum = 0;
  let movementCount = 0;
  const contents = (workout.contents || []).map((item, i) => {
    if (item.type !== "movement") return item;
    const load = loads[i];
    const prescribed = item.reps?.value;
    const done = prescribed ? Math.min(repsLeft, prescribed) : 0;
    repsLeft -= done;
    movementCount += 1;
    if (prescribed) fractionSum += done / prescribed;
    return {
      ...item,
      ...(load ? { weight: { value: load.weight, unit: load.weightUnit || "lbs" } } : {}),
      partials: { reps: done },
    };
  });
  if (repsLeft > 0) {
    throw new Error(`extraReps ${extraReps} is more than one full round of this workout.`);
  }
  const totalRounds = rounds + (movementCount ? fractionSum / movementCount : 0);
  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      ...(prescription.time ? { time: prescription.time } : {}),
      inputs: { rounds },
      scoring: prescription.scoring || "totalRounds",
      result: { totalRounds },
    },
    contents,
  };
  return postPrescribedSession({
    toolName: "log_amrap_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// Logs a finished "multiple movements every interval" EMOM (prescription type
// "multiple/emom", scored totalRounds) against a specific prescribed workout,
// optionally linked to a track event. `rounds` is how many intervals were
// completed (1 to ceil(until / every)); every prescribed movement is done in
// each. Mirrors the shape of BTWB's own MultiEMOM logger (new-new-builder
// bundle): execution carries every/until, `inputs.rounds` and, when scored,
// `result.totalRounds`; the contents go back as prescribed, with `loads`
// optionally overriding a movement's load by position for a scaled result.
export async function logMultiEmomWorkout({
  workoutId,
  workoutSlug,
  rounds,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  // Exact match, not a prefix test - alternating/emom and single/emom are
  // different structures with their own loggers (or none yet).
  if (prescription.type !== "multiple/emom") {
    throw new Error(
      `log_multi_emom_workout only handles multiple/emom workouts; this one is "${prescription.type}".` +
        (["weightlifting/sets", "single/emom"].includes(prescription.type)
          ? " Use log_sets_workout for it."
          : "")
    );
  }
  const everySeconds = prescription.every?.value;
  const untilSeconds = prescription.until?.value;
  if (!(everySeconds > 0) || !(untilSeconds > 0)) {
    throw new Error("This EMOM's prescription has no usable every/until times.");
  }
  const maxRounds = Math.ceil(untilSeconds / everySeconds);
  if (!isPositiveInt(rounds) || rounds > maxRounds) {
    throw new Error(
      `rounds must be a whole number from 1 to ${maxRounds} (one per interval); got ${rounds}.`
    );
  }
  const contents = (workout.contents || []).map((item, i) => {
    const load = loads[i];
    return load && item.type === "movement"
      ? { ...item, weight: { value: load.weight, unit: load.weightUnit || "lbs" } }
      : item;
  });
  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      every: prescription.every,
      until: prescription.until,
      inputs: { rounds },
      scoring: "totalRounds",
      result: { totalRounds: rounds },
    },
    contents,
  };
  return postPrescribedSession({
    toolName: "log_multi_emom_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// Logs a finished ascending-ladder AMRAP ("AMReps 2-4-6-8-10...", prescription
// type "amreps/ascending", scored totalReps / "Rounds + Reps") against a
// specific prescribed workout, optionally linked to a track event. Shape taken
// from BTWB's own logger bundle (new-new-logger, the "amreps-ascending" style),
// not guessed: `inputs.rounds` is the number of COMPLETED rounds, each movement
// carries `inputs.reps` = its reps in the unfinished round (at most
// startReps + addReps * rounds), and `result.totalReps` is the sum over
// completed rounds of (startReps + addReps * roundIndex) * movementCount, plus
// all partials. Like logAmrapWorkout, `extraReps` is filled across movements in
// prescription order. `loads` optionally overrides a movement's load by
// position for a scaled result.
export async function logAscendingAmrepsWorkout({
  workoutId,
  workoutSlug,
  rounds,
  extraReps = 0,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  if (!Number.isInteger(rounds) || rounds < 0) {
    throw new Error(`rounds must be a whole number of completed rounds, 0 or more (got ${rounds}).`);
  }
  if (!Number.isInteger(extraReps) || extraReps < 0) {
    throw new Error(`extraReps must be a whole number, 0 or more (got ${extraReps}).`);
  }
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  // Exact match, not a prefix test - same reasoning as logAmrapWorkout. The
  // plain "amreps" type and the other AMRAP variants are different structures.
  if (prescription.type !== "amreps/ascending") {
    throw new Error(
      `log_ascending_amreps_workout only handles amreps/ascending workouts; this one is "${prescription.type}".`
    );
  }
  const startReps = prescription.startReps?.value;
  const addReps = prescription.addReps?.value;
  if (!Number.isFinite(startReps) || !Number.isFinite(addReps)) {
    throw new Error("This workout's prescription is missing startReps/addReps - can't compute a score.");
  }
  const items = workout.contents || [];
  if (items.length === 0 || items.some((item) => item.type !== "movement")) {
    // BTWB's logger also handles rests and complexes here, but their partials
    // and totals haven't been verified, so fail loudly instead of guessing.
    throw new Error(
      "log_ascending_amreps_workout only handles workouts made purely of movements; " +
        "this one has other items (rest/complex)."
    );
  }

  // BTWB's own cap for any one movement's partial: the rep count of the next round.
  const maxPartial = startReps + addReps * rounds;
  let repsLeft = extraReps;
  const contents = items.map((item, i) => {
    const { inputs, ...rest } = item;
    const load = loads[i];
    const done = Math.min(repsLeft, maxPartial);
    repsLeft -= done;
    return {
      ...rest,
      ...(load ? { weight: { value: load.weight, unit: load.weightUnit || "lbs" } } : {}),
      inputs: { reps: { value: done, unit: "reps" } },
    };
  });
  if (repsLeft > 0) {
    throw new Error(
      `extraReps ${extraReps} is more than one full round across ${items.length} movements ` +
        `(the next round is ${maxPartial} reps each).`
    );
  }

  let completedReps = 0;
  for (let r = 0; r < rounds; r += 1) completedReps += (startReps + addReps * r) * items.length;
  const totalReps = completedReps + extraReps;

  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      startReps: prescription.startReps,
      addReps: prescription.addReps,
      ...(prescription.time ? { time: prescription.time } : {}),
      inputs: { rounds },
      scoring: "totalReps",
      result: { totalReps },
    },
    contents,
  };
  const result = await postPrescribedSession({
    toolName: "log_ascending_amreps_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
  return { ...result, totalReps };
}

// Logs a "timeEachRound" result (e.g. "3x RFT: Dumbbell Bench Press, Devil Press,
// Wall Walks" where each round is timed separately) against that prescribed
// workout. One time per round, in order; the total is their sum. Shape from
// BTWB's own logger bundle: execution {type, rounds, rest, inputs: [{time,
// start, stop}] (start/stop are 0 in the plain per-round timing style),
// scoring totalTime, result.totalTime}. The "running clock" timing style
// (inputs with start/stop stamps) isn't supported.
export async function logTimeEachRoundWorkout({
  workoutId,
  workoutSlug,
  roundTimesSeconds,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (prescription.type !== "timeEachRound") {
    throw new Error(
      `log_time_each_round_workout only handles timeEachRound workouts; this one is "${prescription.type}".`
    );
  }
  if (!Array.isArray(prescription.inputs) || !prescription.inputs.includes("time")) {
    throw new Error("This timeEachRound workout uses running-clock timing, which isn't supported.");
  }
  if (
    !Array.isArray(roundTimesSeconds) ||
    roundTimesSeconds.length !== prescription.rounds ||
    roundTimesSeconds.some((t) => !Number.isFinite(t) || t < 0)
  ) {
    throw new Error(
      `roundTimesSeconds needs exactly ${prescription.rounds} non-negative times in seconds, one per round.`
    );
  }
  const sec = (value) => ({ value, unit: "seconds" });
  const total = roundTimesSeconds.reduce((sum, t) => sum + t, 0);
  const contents = (workout.contents || []).map((item, i) => {
    if (item.type !== "movement") return item;
    const { inputs, ...rest } = item;
    const load = loads[i];
    return {
      ...rest,
      ...(load ? { weight: { value: load.weight, unit: load.weightUnit || "lbs" } } : {}),
    };
  });
  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      rounds: prescription.rounds,
      ...(prescription.rest ? { rest: prescription.rest } : {}),
      inputs: roundTimesSeconds.map((t) => ({ time: sec(t), start: sec(0), stop: sec(0) })),
      scoring: "totalTime",
      result: { totalTime: sec(total) },
    },
    contents,
  };
  const result = await postPrescribedSession({
    toolName: "log_time_each_round_workout",
    workoutId, workoutSlug, csrfToken, uiobject, performedDate, rxd, notes, trackEventId,
  });
  return { ...result, totalTimeSeconds: total };
}

// Logs a gymnastics/sets (e.g. "Strict Ring Dips: 10x max rep", scored
// totalReps) or monostructural/sets (e.g. "Row: 4x 1500 m, rest 2:30", scored
// totalTime or totalDistance) result against that prescribed workout. One entry
// per prescribed movement, in order, carrying whichever of reps / timeSeconds /
// distance / weight that movement's prescription asks for. The score is the sum
// BTWB's own logger computes. Shape from its bundle (execution {type, rest?,
// every?, tempo?, scoring, result}; each movement gets inputs {reps|time|...}).
export async function logEffortSetsWorkout({
  workoutId,
  workoutSlug,
  sets,
  performedDate,
  rxd = true,
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (!["gymnastics/sets", "monostructural/sets"].includes(prescription.type)) {
    throw new Error(
      `log_effort_sets_workout only handles gymnastics/sets and monostructural/sets workouts; this one is "${prescription.type}".`
    );
  }
  const items = (workout.contents || []).filter((c) => c.type === "movement");
  if ((workout.contents || []).some((c) => c.type !== "movement")) {
    throw new Error("This workout has rests or complexes between sets, which aren't supported yet.");
  }
  if (items.length !== (sets || []).length) {
    throw new Error(
      `This workout prescribes ${items.length} sets but ${(sets || []).length} were given - ` +
        "pass one entry per prescribed set, in order."
    );
  }

  const totals = { reps: 0, time: 0, distance: 0 };
  let distanceUnit;
  const contents = items.map((item, i) => {
    const { inputs: wanted, ...rest } = item;
    const given = sets[i] || {};
    const inputs = {};
    for (const key of Array.isArray(wanted) ? wanted : []) {
      if (key === "reps") {
        if (!Number.isInteger(given.reps) || given.reps < 0) throw new Error(`Set ${i + 1} needs reps (a whole number).`);
        inputs.reps = { value: given.reps, unit: "reps" };
        totals.reps += given.reps;
      } else if (key === "time") {
        if (!Number.isFinite(given.timeSeconds) || given.timeSeconds < 0) throw new Error(`Set ${i + 1} needs timeSeconds.`);
        inputs.time = { value: given.timeSeconds, unit: "seconds" };
        totals.time += given.timeSeconds;
      } else if (key === "distance") {
        if (!Number.isFinite(given.distance) || given.distance < 0) throw new Error(`Set ${i + 1} needs distance.`);
        const unit = given.distanceUnit || item.distance?.unit || "m";
        distanceUnit ??= unit;
        if (unit !== distanceUnit) throw new Error("All sets must use the same distance unit.");
        inputs.distance = { value: given.distance, unit };
        totals.distance += given.distance;
      } else if (key === "weight") {
        if (!Number.isFinite(given.weight)) throw new Error(`Set ${i + 1} needs weight.`);
        inputs.weight = { value: given.weight, unit: given.weightUnit || "lbs" };
      } else {
        throw new Error(`Set ${i + 1} asks for an input ("${key}") this tool doesn't know how to fill.`);
      }
    }
    return { ...rest, ...(Object.keys(inputs).length ? { inputs } : {}) };
  });

  const { type, ...executionFields } = prescription;
  let scoring = prescription.scoring || "completed";
  if (scoring === "notscored") scoring = "completed";
  let result = {};
  if (scoring === "totalReps") result = { result: { totalReps: totals.reps } };
  else if (scoring === "totalTime") result = { result: { totalTime: { value: totals.time, unit: "seconds" } } };
  else if (scoring === "totalDistance") {
    result = { result: { totalDistance: { value: totals.distance, unit: distanceUnit || "m" } } };
  } else if (scoring !== "completed") {
    throw new Error(`Scoring "${scoring}" isn't supported by log_effort_sets_workout.`);
  }
  const posted = await postPrescribedSession({
    toolName: "log_effort_sets_workout",
    workoutId, workoutSlug, csrfToken,
    uiobject: { type: "workoutSession", execution: { type, ...executionFields, scoring, ...result }, contents },
    performedDate, rxd, notes, trackEventId,
  });
  return { ...posted, scoring, totals };
}

// Logs a "roundsForMaxReps" result (e.g. "5 RF-ME: Front Squats and Strict
// Pull-ups" - every round, do the fixed work and then as many reps as possible
// of the max-rep movement) against that prescribed workout. `roundScores` has
// one entry per round: a number when the workout has exactly one max-rep
// movement, otherwise an array with one number per max-rep movement, in
// prescription order. `loads[i]` fills a pick-load movement's single weight
// (BTWB asks for one per movement, not per round) or overrides a fixed load.
// Shape from BTWB's own logger bundle: execution {type, rounds, scoring
// totalReps, result {totalReps, scores: [round totals]}}, and every max-rep
// movement carries `scores`: its reps in each round.
export async function logRoundsMaxRepsWorkout({
  workoutId,
  workoutSlug,
  roundScores,
  performedDate,
  rxd = true,
  loads = [],
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (prescription.type !== "roundsForMaxReps") {
    throw new Error(
      `log_rounds_max_reps_workout only handles roundsForMaxReps workouts; this one is "${prescription.type}".`
    );
  }
  const items = workout.contents || [];
  if (items.some((item) => item.type !== "movement")) {
    throw new Error("This workout has rests or complexes between movements, which aren't supported yet.");
  }
  const isMax = (item) => item.reps?.unit === "maxreps";
  const maxIdx = items.flatMap((item, i) => (isMax(item) ? [i] : []));
  if (maxIdx.length === 0) {
    throw new Error("This roundsForMaxReps workout has no max-rep movement to score.");
  }
  if (!Array.isArray(roundScores) || roundScores.length !== prescription.rounds) {
    throw new Error(`roundScores needs exactly ${prescription.rounds} entries, one per round.`);
  }
  const perRound = roundScores.map((entry, r) => {
    const row = Array.isArray(entry) ? entry : [entry];
    if (row.length !== maxIdx.length || row.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new Error(
        `Round ${r + 1} needs ${maxIdx.length} whole-number score(s), one per max-rep movement ` +
          `(${maxIdx.map((i) => items[i].movementName).join(", ")}).`
      );
    }
    return row;
  });

  const contents = items.map((item, i) => {
    const { inputs: wanted, ...rest } = item;
    const load = loads[i];
    const out = { ...rest };
    if (Array.isArray(wanted) && wanted.includes("weight")) {
      if (!load || !Number.isFinite(load.weight)) {
        throw new Error(`${item.movementName} (item ${i + 1}) is pick-load: pass loads[${i}] = {weight}.`);
      }
      out.inputs = { weight: { value: load.weight, unit: load.weightUnit || "lbs" } };
    } else if (load) {
      out.weight = { value: load.weight, unit: load.weightUnit || "lbs" };
    }
    if (isMax(item)) out.scores = perRound.map((row) => row[maxIdx.indexOf(i)]);
    return out;
  });

  const scores = perRound.map((row) => row.reduce((sum, n) => sum + n, 0));
  const totalReps = scores.reduce((sum, n) => sum + n, 0);
  const result = await postPrescribedSession({
    toolName: "log_rounds_max_reps_workout",
    workoutId, workoutSlug, csrfToken,
    uiobject: {
      type: "workoutSession",
      execution: {
        type: prescription.type,
        rounds: prescription.rounds,
        scoring: "totalReps",
        result: { totalReps, scores },
      },
      contents,
    },
    performedDate, rxd, notes, trackEventId,
  });
  return { ...result, totalReps, roundTotals: scores };
}

// Reads a prescribed workout's own "Log Result" page and returns its raw
// prescription JSON (the `var uiobject` BTWB's logger is seeded with) without
// posting anything - a read-only way to see the exact shape BTWB uses for a
// workout type before writing (or extending) a logger for it. This is how
// every log_* function above was reverse-engineered in the first place; this
// tool just exposes that same lookup directly instead of leaving it as a
// private helper. Surfaced so a new workout type can be inspected before a
// logger is written for it (an ascending-ladder AMRAP, "amreps/ascending", was
// handled this way and now has log_ascending_amreps_workout). Call this first
// on a type with no logger yet, then open an issue/PR with what it returns.
export async function getWorkoutPrescription({ workoutId, workoutSlug, performedDate }) {
  const { workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  return {
    prescriptionType: workout.prescription?.type,
    scoring: workout.prescription?.scoring,
    prescription: workout.prescription,
    contents: workout.contents,
  };
}

// Logs a timed-rounds, max-reps result (e.g. "5 x 1 min RemReps: 10 Burpees and
// max Echo Bike Calories") against a specific prescribed workout. BTWB scores it
// as totalReps: the one max-rep movement (the bike calories) carries a `scores`
// array with one number per round, and the fixed-rep movements are left as
// prescribed. Same shape BTWB's own timedRounds/maxReps logger posts. Only
// single-section workouts with one max-rep movement are supported.
export async function logTimedRoundsWorkout({
  workoutId,
  workoutSlug,
  roundScores,
  performedDate,
  rxd = true,
  notes = "",
  trackEventId,
}) {
  const { csrfToken, workout } = await loadPrescribedWorkout(workoutId, workoutSlug, performedDate);
  const prescription = workout.prescription || {};
  if (prescription.type !== "timedRounds/maxReps") {
    throw new Error(
      `log_timed_rounds_workout only handles timedRounds/maxReps workouts; this one is "${prescription.type}".`
    );
  }
  const sections = workout.contents || [];
  if (sections.length !== 1 || sections[0].type !== "section") {
    throw new Error("log_timed_rounds_workout only supports workouts with a single section of rounds.");
  }
  const [section] = sections;
  const isMaxReps = (item) => item.type === "movement" && item.reps?.unit === "maxreps";
  if ((section.contents || []).filter(isMaxReps).length !== 1) {
    throw new Error("log_timed_rounds_workout needs exactly one max-rep movement per round.");
  }
  if (!Array.isArray(roundScores) || roundScores.length !== section.rounds) {
    throw new Error(`roundScores needs one score per round (${section.rounds}); got ${roundScores?.length ?? 0}.`);
  }
  if (!roundScores.every((score) => Number.isFinite(score) && score >= 0)) {
    throw new Error("Every round score must be a number of 0 or more.");
  }

  const uiobject = {
    type: "workoutSession",
    execution: {
      type: prescription.type,
      scoring: "totalReps",
      result: { totalReps: roundScores.reduce((sum, score) => sum + score, 0) },
    },
    contents: [
      {
        ...section,
        contents: section.contents.map((item) => (isMaxReps(item) ? { ...item, scores: roundScores } : item)),
      },
    ],
  };
  return postPrescribedSession({
    toolName: "log_timed_rounds_workout",
    workoutId,
    workoutSlug,
    csrfToken,
    uiobject,
    performedDate,
    rxd,
    notes,
    trackEventId,
  });
}

// Logs a body-weight entry to BTWB's Weigh-Ins tracker (/members/{id}/weigh_ins),
// the same POST its "New Weigh In" form makes - a separate feature from the
// "Weigh In" movement, which would go through logWorkout instead. Unlike the
// workout logger, this form has NO per-entry privacy field: visibility follows
// the member's BTWB account settings, same as a weigh-in entered by hand.
// The form is loaded first (rather than the whiteboard) because it carries both
// the CSRF token and the member's stored height, which the real form re-submits
// with every weigh-in - sending it back unchanged keeps BTWB's BMI/body-fat math
// from being fed a missing height.
export async function logWeighIn({
  weight,
  weighedInDate,
  hour = 7,
  minute = 0,
  percentBodyFat,
  notes = "",
}) {
  const memberId = await getMemberId();
  const html = await fetchHtml(`/members/${memberId}/weigh_ins/new`);
  const tokenMatch = html.match(CSRF_META);
  if (!tokenMatch) {
    throw new Error(
      "Could not find a CSRF token on the BTWB New Weigh In page even after " +
        "refreshing the session - the page may have changed."
    );
  }
  const csrfToken = tokenMatch[1];
  const heightMatch = html.match(/value="([\d.]+)"[^>]*name="weigh_in\[height\]"/);
  // In Imperial mode BTWB rebuilds height from these two separate selects
  // (feet/inches, outside the weigh_in[...] namespace) and ignores
  // weigh_in[height] - without them every weigh-in fails validation with
  // "Height must be greater than 0" (the form just re-renders with HTTP 200).
  const selectedOption = (name) =>
    html
      .match(new RegExp(`<select name="${name}"[\\s\\S]*?</select>`))?.[0]
      .match(/<option selected="selected" value="(\d+)"/)?.[1];
  const feet = selectedOption("feet");
  const inches = selectedOption("inches");
  const metricMatch = html.match(/<option selected="selected" value="(true|false)">(?:Imperial|Metric)/);

  const [year, month, day] = weighedInDate.split("-").map(Number);
  // The form only offers :00/:15/:30/:45 - snap to the nearest option below.
  const snappedMinute = Math.floor(minute / 15) * 15;

  const body = new URLSearchParams({
    authenticity_token: csrfToken,
    "weigh_in[member_id]": String(memberId),
    "weigh_in[weighed_in_at(1i)]": String(year),
    "weigh_in[weighed_in_at(2i)]": String(month),
    "weigh_in[weighed_in_at(3i)]": String(day),
    "weigh_in[weighed_in_at(4i)]": String(hour).padStart(2, "0"),
    "weigh_in[weighed_in_at(5i)]": String(snappedMinute).padStart(2, "0"),
    "weigh_in[metric]": metricMatch ? metricMatch[1] : "false",
    "weigh_in[weight]": String(weight),
    "weigh_in[notes]": notes,
    commit: "Create Weigh In",
  });
  if (heightMatch) body.set("weigh_in[height]", heightMatch[1]);
  if (feet) body.set("feet", feet);
  if (inches) body.set("inches", inches);
  if (percentBodyFat != null) {
    body.set("weigh_in[percent_body_fat]", String(percentBodyFat));
  }

  const { res, body: text } = await sendWrite(`${BASE_URL}/weigh_ins`, {
    csrfToken,
    form: body,
  });

  // Rails redirects (302/303) on success; a 200 means the form re-rendered
  // with validation errors.
  if (![302, 303].includes(res.status)) {
    throw new Error(`BTWB log_weigh_in failed: HTTP ${res.status}. ${text.slice(0, 300)}`);
  }

  return { success: true, redirectedTo: res.headers.get("location") };
}

// Reads the member's Weigh-Ins tracker (/members/{id}/weigh_ins). There's no
// JSON endpoint, so this scrapes the page's entry list (id, weight, BTWB's own
// change-vs-previous, and the weighed-in timestamp). Newest first. `days`
// filters to entries within that many days of now.
export async function getWeighIns({ days } = {}) {
  const memberId = await getMemberId();
  const html = await fetchHtml(`/members/${memberId}/weigh_ins`);

  const cutoff = days != null ? Date.now() - days * 86400000 : null;
  const entries = [];
  const itemPattern = /<li id="weigh_in_(\d+)" class="weigh-in">([\s\S]*?)<\/li>/g;
  for (const [, id, item] of html.matchAll(itemPattern)) {
    const weight = item.match(/href="\/weigh_ins\/\d+">([\d.]+)\s*(lbs|kg)</);
    const change = item.match(/weigh-ins__value--change">\s*\(([-+]?[\d.]+)/);
    const at = item.match(/datetime="([^"]+)"/);
    if (!weight || !at) continue;
    if (cutoff != null && Date.parse(at[1]) < cutoff) continue;
    entries.push({
      id: Number(id),
      weighedInAt: at[1],
      weight: Number(weight[1]),
      unit: weight[2],
      change: change ? Number(change[1]) : null,
      url: `${BASE_URL}/weigh_ins/${id}`,
    });
  }

  const totalMatch = html.match(/weigh-ins__total-entries">\s*(\d+) Weigh Ins/);
  return {
    memberId,
    totalWeighIns: totalMatch ? Number(totalMatch[1]) : null,
    entries,
  };
}

export async function getMovementHistory({ memberId, movementId, movementSlug, days = 365 }) {
  memberId ??= await getMemberId();
  const seconds = Math.round(days * 86400);
  const data = await fetchJson(
    `/members/${memberId}/movements/${movementId}-${movementSlug}/vmax?d=${seconds}`
  );
  // An empty body means the member has no logged sets for this movement in
  // the window - report an empty chart rather than failing.
  return data ?? { series: [], units: null };
}

const isPositiveInt = (n) => Number.isInteger(n) && n > 0;

// A real calendar date in YYYY-MM-DD form (rejects 2026-02-31, not just bad shapes).
function isValidIsoDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

// Metcon movement lists are posted into BTWB's shared library, so an empty or
// malformed one must fail here rather than create a junk definition.
function requireMovements(toolName, movements) {
  if (!Array.isArray(movements) || !movements.length) {
    throw new Error(`${toolName} needs at least one movement.`);
  }
  for (const m of movements) {
    if (!m || !m.movementName || !isPositiveInt(m.movementId)) {
      throw new Error(`${toolName}: every movement needs movementName and a numeric movementId.`);
    }
    if (m.reps != null && !isPositiveInt(m.reps)) {
      throw new Error(`${toolName}: reps must be a positive integer (got ${m.reps}).`);
    }
  }
}

// Posts a workout *definition* (a prescription, not a result) to BTWB's
// workout builder - the same request its "Build Workout" wizard submits when
// you press "Next: Confirm & Save". Captured by filling the wizard in and
// reading the POST it makes.
//
// The endpoint is find-OR-create: an identical prescription resolves to the
// workout already in BTWB's library instead of creating a duplicate (building
// "Bench Press, 3 sets of 3" answers "Workout Found: Bench Press : 3-3-3
// (id: 9385)"). That makes it safe to call repeatedly - it won't litter the
// library - and means the id you get back is usually one everyone already
// shares, so results are comparable across the site.
//
// Body is a single `definition` field holding JSON; the CSRF token rides in
// the X-CSRF-Token header, not the body, the same way postPrescribedSession
// sends it.
async function saveWorkoutDefinition({ toolName, prescription, contents, name, description }) {
  const csrfToken = await getCsrfToken();
  const definition = { type: "workout", prescription, contents };

  // Redirects are followed here (unlike the other writes): the builder answers
  // with a page, not a redirect.
  const { res, body: text } = await sendWrite(`${BASE_URL}/workouts/builder/save`, {
    csrfToken,
    form: new URLSearchParams({ definition: JSON.stringify(definition) }),
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`BTWB ${toolName} failed: HTTP ${res.status}. ${text.slice(0, 300)}`);
  }

  // Match found - BTWB resolved the prescription to a workout already in its
  // library and there's nothing to create.
  const found = text.match(/Workout Found:\s*([^<]+?)\s*\(id:\s*(\d+)\)/);
  if (found) {
    return {
      workoutId: Number(found[2]),
      workoutName: decodeHtmlEntities(found[1].trim()),
      existing: true,
      definition,
    };
  }

  // No match: BTWB answers with the "name it and save" form instead. Its
  // workout[name]/[description] fields come back EMPTY - the real page fills
  // them in client-side from the builder's knockout view model - so a caller
  // has to supply the name itself.
  const createForm = /id="new-workout-form"/.test(text);
  if (!createForm) {
    throw new Error(
      `BTWB ${toolName}: unrecognised builder response. ${text.slice(0, 300)}`
    );
  }
  if (!name) {
    return {
      workoutId: null,
      existing: false,
      created: false,
      needsName: true,
      message:
        "No workout in BTWB's library matches this prescription. Pass `name` " +
        "to create it (BTWB builds the display name in the browser, so it " +
        "can't be derived server-side).",
      definition,
    };
  }

  // The form's own token was minted against the session as it is *now* (the
  // save above may have rotated the cookie), so it goes in both the header and
  // the body rather than pairing it with the older token from /whiteboard.
  const formToken = text.match(/name="authenticity_token" value="([^"]+)"/)?.[1] || csrfToken;
  const { res: createRes, body: createBody } = await sendWrite(`${BASE_URL}/workouts`, {
    csrfToken: formToken,
    form: new URLSearchParams({
      authenticity_token: formToken,
      "workout[name]": name,
      "workout[description]": description || name,
      "workout[uiobject]": JSON.stringify(definition),
      commit: "Save",
    }),
  });

  // Rails answers a successful create with a redirect; a 200 or 422 is the
  // form re-rendered with errors.
  if (![302, 303].includes(createRes.status)) {
    throw new Error(
      `BTWB ${toolName} create failed: HTTP ${createRes.status}. ${createBody.slice(0, 300)}`
    );
  }

  const location = createRes.headers.get("location") || "";
  const idMatch = location.match(/\/workouts\/(\d+)-([^/?]+)/);
  return {
    workoutId: idMatch ? Number(idMatch[1]) : null,
    workoutSlug: idMatch ? idMatch[2] : null,
    workoutName: name,
    existing: false,
    created: true,
    redirectedTo: location,
    definition,
  };
}

// Defines a single-movement "Sets" workout (e.g. "Bench Press : 3-3-3",
// "Ring Dips : 3x Max Rep", "Bench Press : 5-5-5 at 65/75/85% 1RM").
//
// BTWB's builder has two branches for this - #single/weight for loaded
// movements and #single/reps for bodyweight gymnastics - and they post
// different prescriptions. Pass bodyweight: true for a gymnastics movement
// (search_movement reports those with modality "gymnastics").
//
// All combinations below were captured from the real wizard; none is
// predictable from the others, so the table is written out rather than derived:
//
//   branch      reps   type                 scoring      movement carries
//   ---------------------------------------------------------------------------
//   weight      fixed  weightlifting/sets   totalWeight  reps, inputs[weight]
//   weight      max    weightlifting/sets   totalWeight  inputs[reps,weight]
//   weight      %1RM   weightlifting/sets   completed    reps, weight, inputs[weight]
//   gymnastics  fixed  gymnastics/sets      completed    reps
//   gymnastics  max    gymnastics/sets      totalReps    inputs[reps]
//
// Note scoring flips to "completed" once the load is prescribed as a
// percentage - there's nothing left to score when the weight is dictated.
//
// `contents` repeats once PER SET, so a varying wave (5/3/1, or 65/75/85%)
// needs no special support: pass `setScheme` as one entry per set and each
// carries its own reps and percentage.
export async function createSetsWorkout({
  movementName,
  movementId,
  sets,
  reps,
  maxReps = false,
  percent,
  setScheme,
  bodyweight = false,
  weightPerSet = "heaviest",
  name,
  description,
}) {
  // One entry per set: either the explicit scheme, or `sets` copies of a
  // uniform one.
  const scheme = setScheme
    ? setScheme
    : Array.from({ length: sets || 0 }, () => ({ reps, maxReps, percent }));

  if (setScheme ? !Array.isArray(setScheme) : sets != null && !isPositiveInt(sets)) {
    throw new Error("create_sets_workout: sets must be a positive integer, or setScheme an array.");
  }
  if (!scheme.length) {
    throw new Error("create_sets_workout needs either sets (with reps or maxReps) or setScheme.");
  }
  for (const set of scheme) {
    if (!set.maxReps && !isPositiveInt(set.reps)) {
      throw new Error("Every set needs a positive integer reps, or maxReps: true.");
    }
    if (set.percent != null && (set.percent <= 0 || set.percent > 200)) {
      throw new Error(`percent looks wrong: ${set.percent} (expected a %1RM like 75).`);
    }
  }

  const usesPercent = scheme.some((set) => set.percent != null);
  // Scoring and the load unit are prescription-wide, so a scheme that gives some
  // sets a %1RM and others no load is not something BTWB can represent.
  if (usesPercent && !scheme.every((set) => set.percent != null)) {
    throw new Error("Either every set has a percent or none does.");
  }
  if (usesPercent && bodyweight) {
    throw new Error("percent applies to loaded movements; a bodyweight movement has no %1RM.");
  }

  const prescription = bodyweight
    ? {
        type: "gymnastics/sets",
        scoring: scheme.every((set) => set.maxReps) ? "totalReps" : "completed",
      }
    : {
        type: "weightlifting/sets",
        // %1RM loads dictate the weight, so weightPerSet is ignored when percent is set.
        weightPerSet: usesPercent ? "onerepmax" : weightPerSet,
        scoring: usesPercent ? "completed" : "totalWeight",
      };

  const contents = scheme.map((set) => {
    // inputs are what the logger collects afterwards: reps only when they
    // aren't prescribed, weight only when the movement is loaded. A
    // prescribed-reps gymnastics set collects nothing, so the key is dropped.
    const inputs = [...(set.maxReps ? ["reps"] : []), ...(bodyweight ? [] : ["weight"])];
    return {
      type: "movement",
      movementName,
      movementId,
      ...(set.maxReps ? {} : { reps: { value: set.reps, unit: "reps" } }),
      ...(set.percent != null ? { weight: { value: set.percent, unit: "onerepmax" } } : {}),
      ...(inputs.length ? { inputs } : {}),
    };
  });

  return saveWorkoutDefinition({
    toolName: "create_sets_workout",
    prescription,
    contents,
    name,
    description,
  });
}

// Defines a monostructural "For Distance" workout - run/row/bike/ski for a
// fixed time, scored on the distance covered (e.g. "Run : 30 mins"). This is
// BTWB's third builder branch, #single/distance, alongside #single/weight and
// #single/reps.
//
//   prescription: { type: "monostructural/sets", scoring: "totalDistance",
//                   tempo?: { value, unit: "RPE" } }
//   movement:     { time: { value, unit: "seconds" }, inputs: ["distance"] }
//
// `rpe` is optional and uses the Borg scale BTWB exposes (6-20): 9 is "very
// light", 11 "fairly light", 13 "steady pace", 15 "hard", 17 "very hard". It's
// the only way this API expresses intended effort - there's no heart-rate
// target - so an easy aerobic run is best said as a low RPE rather than left
// blank, which would otherwise read as "run this as hard as you can".
export async function createForDistanceWorkout({
  movementName,
  movementId,
  sets = 1,
  durationSeconds,
  rpe,
  name,
  description,
}) {
  if (!(durationSeconds > 0)) {
    throw new Error("create_for_distance_workout needs a positive durationSeconds.");
  }
  if (!isPositiveInt(sets)) {
    throw new Error(`create_for_distance_workout: sets must be a positive integer (got ${sets}).`);
  }
  if (rpe != null && (rpe < 6 || rpe > 20)) {
    throw new Error(`rpe must be on BTWB's Borg scale, 6-20 (got ${rpe}).`);
  }

  const movement = {
    type: "movement",
    movementName,
    movementId,
    time: { value: Math.round(durationSeconds), unit: "seconds" },
    inputs: ["distance"],
  };

  return saveWorkoutDefinition({
    toolName: "create_for_distance_workout",
    prescription: {
      type: "monostructural/sets",
      ...(rpe != null ? { tempo: { value: rpe, unit: "RPE" } } : {}),
      scoring: "totalDistance",
    },
    contents: Array.from({ length: sets }, () => movement),
    name,
    description,
  });
}

// Defines a monostructural "Intervals / Repeats" workout - repeated efforts
// over a fixed distance, each timed (e.g. "Run : 4x 800 m at 80%, rest 2
// mins"). Same #single/distance branch as createForDistanceWorkout; the two
// are mirror images and differ by which dimension is prescribed:
//
//   For Distance : fixed time,     collects distance, scoring totalDistance
//   Intervals    : fixed distance, collects time,     scoring totalTime
//
// `restSeconds` maps to BTWB's rest picker, which only offers 10/15/20/30/45/
// 60/90/120/150/180/240 - other values are rejected.
export async function createIntervalsWorkout({
  movementName,
  movementId,
  intervals,
  distance,
  distanceUnit = "m",
  restSeconds,
  rpe,
  name,
  description,
}) {
  if (!isPositiveInt(intervals) || !(distance > 0)) {
    throw new Error("create_intervals_workout needs a positive integer intervals and a positive distance.");
  }
  const UNITS = ["m", "km", "ft", "yd", "mi", "in"];
  if (!UNITS.includes(distanceUnit)) {
    throw new Error(`distanceUnit must be one of ${UNITS.join(", ")} (got "${distanceUnit}").`);
  }
  const RESTS = [10, 15, 20, 30, 45, 60, 90, 120, 150, 180, 240];
  if (restSeconds != null && !RESTS.includes(restSeconds)) {
    throw new Error(
      `restSeconds must be one of ${RESTS.join(", ")} - BTWB's picker offers no others ` +
        `(got ${restSeconds}).`
    );
  }
  if (rpe != null && (rpe < 6 || rpe > 20)) {
    throw new Error(`rpe must be on BTWB's Borg scale, 6-20 (got ${rpe}).`);
  }

  const movement = {
    type: "movement",
    movementName,
    movementId,
    distance: { value: distance, unit: distanceUnit },
    inputs: ["time"],
  };

  return saveWorkoutDefinition({
    toolName: "create_intervals_workout",
    prescription: {
      type: "monostructural/sets",
      ...(restSeconds != null ? { rest: { value: restSeconds, unit: "seconds" } } : {}),
      ...(rpe != null ? { tempo: { value: rpe, unit: "RPE" } } : {}),
      scoring: "totalTime",
    },
    contents: Array.from({ length: intervals }, () => movement),
    name,
    description,
  });
}

// One movement inside a metcon round. BTWB carries each prescribed measure as a
// separate top-level {value, unit} key - `reps` for counted work, `distance` for
// carries and monostructural pieces, `weight` for loaded movements - and a
// movement can hold several at once (8 Sandbag Over Shoulder at 100 lbs is both
// `reps` and `weight`; a 24 in Box Jump is `reps` and `height`). Calories are NOT a measure: BTWB models them as reps
// against a dedicated movement, e.g. "Row Calorie" (2073), whose posting_trait
// is `reps`. Unlike the sets builder these movements carry no `inputs` - the
// athlete's entry is declared once on the prescription, not per movement.
function metconMovement({
  movementName,
  movementId,
  reps,
  weight,
  weightUnit = "lbs",
  distance,
  distanceUnit = "m",
  height,
  heightUnit = "in",
}) {
  return {
    type: "movement",
    movementName,
    movementId,
    ...(reps != null ? { reps: { value: reps, unit: "reps" } } : {}),
    ...(distance != null ? { distance: { value: distance, unit: distanceUnit } } : {}),
    ...(weight != null ? { weight: { value: weight, unit: weightUnit } } : {}),
    ...(height != null ? { height: { value: height, unit: heightUnit } } : {}),
  };
}

// Defines an AMRAP - as many rounds as possible of the given movements in a
// fixed time. Scored on total rounds, which is the scoring type none of the
// log_* tools handle yet. Movement `reps` are optional: BTWB omits the key
// entirely when a movement has no prescribed reps.
export async function createAmrapWorkout({ minutes, movements, name, description }) {
  if (!(minutes > 0)) {
    throw new Error(`create_amrap_workout needs positive minutes (got ${minutes}).`);
  }
  requireMovements("create_amrap_workout", movements);
  const contents = movements.map((m) => metconMovement(m));

  return saveWorkoutDefinition({
    toolName: "create_amrap_workout",
    prescription: {
      type: "amrap",
      time: { value: Math.round(minutes * 60), unit: "seconds" },
      inputs: ["rounds"],
      scoring: "totalRounds",
    },
    contents,
    name,
    description,
  });
}

// Defines a "multiple movements every interval" EMOM - e.g. "Every 1:00 for
// 6:00: 10 Bench Press at 135 lb + 3 Strict Pull-ups", where ALL the movements
// are done inside each interval (as opposed to alternating/emom, which swaps
// movements between intervals, and single/emom, which is one movement). Shape
// taken from BTWB's own builder bundle (MultiEMOM in new-new-builder): the wire
// type is the bundle's "multiple-emom" with the first hyphen turned into "/",
// scored "totalRounds" with a `rounds` input - the number of intervals the
// athlete completed, at most ceil(until / every). Movements carry no `inputs`
// of their own, like the metcon builders. Verified live with a throwaway entry.
export async function createMultiEmomWorkout({
  everySeconds = 60,
  untilSeconds,
  movements,
  name,
  description,
}) {
  if (!isPositiveInt(everySeconds)) {
    throw new Error(`create_multi_emom_workout needs everySeconds as a positive integer (got ${everySeconds}).`);
  }
  if (!isPositiveInt(untilSeconds) || untilSeconds <= everySeconds) {
    throw new Error(
      `create_multi_emom_workout needs untilSeconds greater than everySeconds (got ${untilSeconds} vs ${everySeconds}).`
    );
  }
  requireMovements("create_multi_emom_workout", movements);

  return saveWorkoutDefinition({
    toolName: "create_multi_emom_workout",
    prescription: {
      type: "multiple/emom",
      every: { value: everySeconds, unit: "seconds" },
      until: { value: untilSeconds, unit: "seconds" },
      inputs: ["rounds"],
      scoring: "totalRounds",
    },
    contents: movements.map((m) => metconMovement(m)),
    name,
    description,
  });
}

// For time - one round, or N rounds of the same movements ("3 RFT: 9 Power
// Cleans, 9 Ring Dips, 12 Box Jumps").
//
// There is no `rounds` field. BTWB stores rounds by REPEATING the contents
// array, exactly as the sets builder repeats a movement per set - a 3-round
// Helen is nine movement entries, not three with a multiplier. Probing the
// live builder confirmed this: `{rounds: 3}` on the prescription matched
// nothing, while the flat 3x repeat resolved to an existing library workout
// whose name ends "and 6 more".
export async function createForTimeWorkout({
  rounds = 1,
  movements,
  name,
  description,
}) {
  if (!isPositiveInt(rounds)) {
    throw new Error(`create_for_time_workout: rounds must be a positive integer (got ${rounds}).`);
  }
  requireMovements("create_for_time_workout", movements);
  const round = movements.map((m) => metconMovement(m));
  const contents = Array.from({ length: rounds }, () => round).flat();

  return saveWorkoutDefinition({
    toolName: "create_for_time_workout",
    prescription: { type: "forTime", inputs: ["time"], scoring: "totalTime" },
    contents,
    name,
    description,
  });
}

// Loads a workout's "Plan" form - the page behind the Plan button on any
// workout - and returns what's needed to post it back: the form's own CSRF
// token, the pre-generated group name, and the tracks the member can schedule
// onto.
async function loadPlanForm(workoutId) {
  const html = await fetchHtml(`/plan/track_events/workouts/${workoutId}/new`);

  // The form is server-rendered but its authenticity_token input is NOT -
  // Rails/Turbo injects that client-side from the csrf-token meta tag ON THIS
  // PAGE. Take it from here rather than from getCsrfToken(), which reads
  // /whiteboard: that's a second request which can rotate the session cookie
  // out from under the token it just minted. Same reasoning for
  // track_event[task_id] - it's the workout id from the URL, not the markup.
  const csrfToken = html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
  if (!csrfToken) {
    throw new Error(
      `Could not read a CSRF token from the Plan form for workout ${workoutId}.`
    );
  }

  // BTWB pre-fills a random group name per form; workouts sharing one land in
  // the same session block on the calendar. Note value= precedes name= here.
  const groupName =
    html.match(/<input[^>]*value="([^"]+)"[^>]*name="track_event\[group_name\]"/)?.[1] || "";

  const selectHtml = html.match(
    /<select[^>]*name="track_event\[track_id\]"[\s\S]*?<\/select>/
  )?.[0];
  if (!selectHtml) {
    throw new Error(
      `Could not read the Plan form for workout ${workoutId} - check the id, ` +
        "or BTWB's planner may have changed."
    );
  }
  const tracks = [...selectHtml.matchAll(/<option value="(\d+)"[^>]*>\s*([^<]+?)\s*<\/option>/g)]
    .map(([, id, label]) => ({ trackId: Number(id), name: decodeHtmlEntities(label) }));

  return { csrfToken, groupName, tracks };
}

// The tracks this member can schedule onto, with their ids. Read from any
// workout's Plan form, since that's where BTWB exposes the picker.
export async function getTracks({ workoutId = 2 } = {}) {
  const { tracks } = await loadPlanForm(workoutId);
  return { tracks };
}

// Schedules an existing workout onto a track for a date - the same request
// BTWB's "Plan Workout" button sends. This is what puts a workout on the
// calendar; create_sets_workout and friends only define workouts, they don't
// schedule them.
//
// Pass the same groupName for several workouts on one date to group them into
// a single session block; omit it and each gets BTWB's own random group.
export async function scheduleWorkout({ workoutId, trackId, date, title = "", groupName }) {
  if (!Number.isInteger(workoutId) || workoutId <= 0) {
    throw new Error(`schedule_workout needs a positive integer workoutId (got ${workoutId}).`);
  }
  // A malformed date comes back as a 422 that looks just like a CSRF failure.
  if (!isValidIsoDate(date)) {
    throw new Error(`schedule_workout: date must be a real YYYY-MM-DD date (got "${date}").`);
  }
  const form = await loadPlanForm(workoutId);

  if (!trackId) {
    const names = form.tracks.map((t) => `${t.trackId} (${t.name})`).join(", ");
    throw new Error(`schedule_workout needs a trackId. Available: ${names || "none"}`);
  }

  // BTWB validates group_name as alphanumeric - anything else (a hyphen is
  // enough) comes back as a 422 with the form re-rendered, which looks exactly
  // like a CSRF rejection and is easy to misdiagnose as one. Its own values are
  // 12-char alphanumeric tokens.
  if (groupName && !/^[A-Za-z0-9]+$/.test(groupName)) {
    throw new Error(
      `schedule_workout: groupName must be alphanumeric (got "${groupName}"). ` +
        "BTWB rejects anything else with a 422."
    );
  }

  const body = new URLSearchParams({
    authenticity_token: form.csrfToken,
    "track_event[translations][content_locale]": "en-US",
    "track_event[task_type]": "Workout",
    "track_event[task_id]": String(workoutId),
    "track_event[track_id]": String(trackId),
    "track_event[event_date]": date,
    "track_event[title]": title,
    "track_event[group_name]": groupName || form.groupName,
  });

  const { res, body: text } = await sendWrite(`${BASE_URL}/plan/track_events/workouts`, {
    csrfToken: form.csrfToken,
    form: body,
  });

  if (![302, 303].includes(res.status)) {
    throw new Error(`BTWB schedule_workout failed: HTTP ${res.status}. ${text.slice(0, 300)}`);
  }

  const location = res.headers.get("location") || "";
  const trackEventId = location.match(/\/track_events\/workouts\/(\d+)/)?.[1];
  return {
    success: true,
    trackEventId: trackEventId ? Number(trackEventId) : null,
    workoutId,
    trackId,
    date,
    groupName: groupName || form.groupName,
    redirectedTo: location,
  };
}

// Removes a scheduled workout from the calendar. Unlike workout definitions -
// which live in BTWB's shared library and can't be deleted - a track event
// belongs to the member, so this is the undo for schedule_workout.
export async function deleteTrackEvent(trackEventId) {
  if (!Number.isInteger(trackEventId) || trackEventId <= 0) {
    throw new Error(`delete_track_event needs a positive integer id (got ${trackEventId}).`);
  }
  const csrfToken = await getCsrfToken();
  const { res, body: text } = await sendWrite(`${BASE_URL}/plan/track_events/${trackEventId}`, {
    method: "DELETE",
    csrfToken,
    headers: { Accept: "text/html" },
  });
  if (![200, 204, 302, 303].includes(res.status)) {
    throw new Error(
      `BTWB delete_track_event failed: HTTP ${res.status}. ${text.slice(0, 300)}`
    );
  }
  return { success: true, trackEventId };
}

// Rails' standard destroy action - the same request its own UJS delete links
// (data-method="delete") trigger, just issued directly as a real HTTP DELETE
// instead of simulating the link click.
export async function deleteWorkoutSession(sessionId) {
  const csrfToken = await getCsrfToken();

  const { res, body } = await sendWrite(`${BASE_URL}/workout_sessions/${sessionId}`, {
    method: "DELETE",
    csrfToken,
  });

  if (![200, 204, 302, 303].includes(res.status)) {
    throw new Error(
      `BTWB delete_workout_session failed: HTTP ${res.status}. ${body.slice(0, 300)}`
    );
  }

  return { success: true, sessionId };
}

// Same Rails destroy pattern as deleteWorkoutSession, but against /weigh_ins/{id}
// instead of /workout_sessions/{id} - the two are separate resources on BTWB.
export async function deleteWeighIn(weighInId) {
  const csrfToken = await getCsrfToken();

  const { res, body } = await sendWrite(`${BASE_URL}/weigh_ins/${weighInId}`, {
    method: "DELETE",
    csrfToken,
  });

  if (![200, 204, 302, 303].includes(res.status)) {
    throw new Error(`BTWB delete_weigh_in failed: HTTP ${res.status}. ${body.slice(0, 300)}`);
  }

  return { success: true, weighInId };
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

// There's no JSON endpoint for a single workout_session (unlike search/log/
// history) - this scrapes the session's page HTML instead. Built against the
// "Lifting Complex" (CrossFit Total) page template; other workout types
// (single-movement, named/benchmark WODs) use the same "Sets" / "Result"
// section labels as of this writing, but haven't all been tested - if BTWB
// changes their markup, or a workout type renders differently, the relevant
// field will just come back null/empty rather than throwing.
export async function getWorkoutSession(sessionId) {
  const html = await fetchHtml(`/workout_sessions/${sessionId}`);

  const nameMatch = html.match(
    /class="h4 fw-semibold text-dark text-uppercase text-decoration-none d-none d-lg-block"[^>]*>([^<]+)<\/a>/
  );
  const workoutName = nameMatch ? decodeHtmlEntities(nameMatch[1]) : null;

  const dateMatch = html.match(/mdi-calendar-blank"><\/span>\s*([\d-]+)/);
  const timeMatch = html.match(/mdi-clock-outline"><\/span>\s*([\d: ]+(?:AM|PM))/);
  const performedDate = dateMatch ? dateMatch[1].trim() : null;
  const performedTime = timeMatch ? timeMatch[1].trim() : null;

  const setsMatch = html.match(/<p>Sets\s*([\s\S]*?)<\/p>/);
  let sets = null;
  if (setsMatch) {
    sets = setsMatch[1]
      .split(/<br\s*\/?>/)
      .map((line) => decodeHtmlEntities(line.replace(/<[^>]+>/g, "")))
      .filter(Boolean);
  }

  const resultMatch = html.match(
    /Result<\/p>\s*<div class="row[^>]*>\s*<div class="d-inline[^>]*>\s*<span class="text-dark text-decoration-none"[^>]*>\s*([^<]+?)\s*<\/span>/
  );
  const result = resultMatch ? decodeHtmlEntities(resultMatch[1]) : null;

  const levelMatch = html.match(/Level (\d+)/);
  const wodRankMatch = html.match(/(\d+)(?:st|nd|rd|th) WOD/);

  return {
    sessionId,
    url: `${BASE_URL}/workout_sessions/${sessionId}`,
    workoutName,
    performedDate,
    performedTime,
    sets,
    result,
    level: levelMatch ? Number(levelMatch[1]) : null,
    wodRank: wodRankMatch ? Number(wodRankMatch[1]) : null,
  };
}

// "8 mins 40 secs" / "7 mins" / "1 hr 2 mins" / "45 secs" -> seconds, or null
// when the text isn't a duration (a reps or weight score).
function parseDurationSeconds(text) {
  if (!/^\s*(?:\d+\s*(?:hrs?|mins?|secs?)\s*)+$/.test(text)) return null;
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)\s*(hrs?|mins?|secs?)/g)) {
    total += Number(n) * (unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1);
  }
  return total;
}

// One leaderboard page -> { totalEntries, men, women }. Each <ul class="leaderboard">
// is one rank row with two <li> cells: Men first, Women second. A cell with no
// result is a bare placeholder <li> (no workout_session id) holding only the
// place, so cells are told apart by position, never by name.
function parseLeaderboardPage(html, { includeNames = false } = {}) {
  const totalMatch = html.match(/([\d,]+)\s+Results/);
  const men = [];
  const women = [];
  for (const [, ul] of html.matchAll(/<ul class="leaderboard[^"]*">([\s\S]*?)<\/ul>/g)) {
    const cells = ul.split(/(?=<li\b)/).filter((c) => c.startsWith("<li"));
    cells.slice(0, 2).forEach((cell, i) => {
      const idMatch = cell.match(/<li id="workout_session_(\d+)"/);
      if (!idMatch) return;
      const place = cell.match(/<div class="place">([^<]+)<\/div>/)?.[1].trim() ?? null;
      const title = decodeHtmlEntities(
        cell.match(/class="item_title">\s*<a[^>]*>([^<]*)<\/a>/)?.[1] ?? ""
      );
      const parts = title.split("|").map((p) => p.trim()).filter(Boolean);
      const rxd = /Rx'd/i.test(parts[parts.length - 1] ?? "");
      const scoreParts = rxd ? parts.slice(0, -1) : parts;
      const score = scoreParts[0] ?? null;
      const rounds = scoreParts[1]
        ? [...scoreParts[1].matchAll(/\(([^)]*)\)/g)].map((m) => parseDurationSeconds(m[1]))
        : [];
      const entry = {
        place,
        score,
        totalSeconds: score ? parseDurationSeconds(score) : null,
        roundSeconds: rounds.length && rounds.every((s) => s != null) ? rounds : null,
        rxd,
        gym: decodeHtmlEntities(cell.match(/label-feed"[^>]*>([^<]*)</)?.[1] ?? "") || null,
        date: cell.match(/<div class="time" title="([\d-]+)"/)?.[1] ?? null,
        sessionId: Number(idMatch[1]),
      };
      if (includeNames) {
        entry.name = decodeHtmlEntities(cell.match(/class="user_name">\s*<a[^>]*>([^<]*)</)?.[1] ?? "");
      }
      (i === 0 ? men : women).push(entry);
    });
  }
  return {
    totalEntries: totalMatch ? Number(totalMatch[1].replace(/,/g, "")) : null,
    men,
    women,
  };
}

// Read-only: the public results leaderboard on a workout's own page
// (/workouts/{id}), split into Men and Women. Defaults to Rx'd ("prescribed")
// results only - modified/scaled entries are a separate filter, and masters
// variants of a class workout are separate workouts with their own ids, so
// they never mix in. minAge/maxAge are the page's own age filter (the "Like
// Me" sa/ea params); members with no age on their profile are not in an
// age-filtered list. Never writes anything.
export async function getWorkoutLeaderboard({
  workoutId,
  performed = "prescribed",
  record = "best",
  minAge,
  maxAge,
  sinceDate,
  gymIds,
  pages = 1,
  includeNames = false,
} = {}) {
  if (!Number.isInteger(workoutId) || workoutId <= 0) {
    throw new Error("get_workout_leaderboard: workoutId must be a positive integer");
  }
  if (!["prescribed", "modified"].includes(performed)) {
    throw new Error('get_workout_leaderboard: performed must be "prescribed" or "modified"');
  }
  if (!["best", "latest"].includes(record)) {
    throw new Error('get_workout_leaderboard: record must be "best" or "latest"');
  }
  for (const [label, age] of [["minAge", minAge], ["maxAge", maxAge]]) {
    if (age != null && (!Number.isInteger(age) || age < 10 || age > 110)) {
      throw new Error(`get_workout_leaderboard: ${label} must be a whole number from 10 to 110`);
    }
  }
  if (minAge != null && maxAge != null && minAge > maxAge) {
    throw new Error("get_workout_leaderboard: minAge cannot be above maxAge");
  }
  if (sinceDate != null && !isValidIsoDate(sinceDate)) {
    throw new Error("get_workout_leaderboard: sinceDate must be YYYY-MM-DD");
  }
  if (!Number.isInteger(pages) || pages < 1 || pages > 10) {
    throw new Error("get_workout_leaderboard: pages must be a whole number from 1 to 10");
  }

  const query = new URLSearchParams({ p: performed, r: record });
  if (minAge != null) query.set("sa", String(minAge));
  if (maxAge != null) query.set("ea", String(maxAge));
  if (sinceDate) query.set("sd", sinceDate);
  for (const id of gymIds ?? []) query.append("g[]", String(id));

  const men = [];
  const women = [];
  let totalEntries = null;
  for (let page = 1; page <= pages; page++) {
    const q = new URLSearchParams(query);
    if (page > 1) q.set("page", String(page));
    const html = await fetchHtml(`/workouts/${workoutId}?${q}`);
    const parsed = parseLeaderboardPage(html, { includeNames });
    if (page === 1) totalEntries = parsed.totalEntries;
    men.push(...parsed.men);
    women.push(...parsed.women);
    if (!/class="load-more-results"/.test(html)) break;
  }

  return {
    workoutId,
    url: `${BASE_URL}/workouts/${workoutId}`,
    filters: { performed, record, minAge: minAge ?? null, maxAge: maxAge ?? null, sinceDate: sinceDate ?? null },
    totalEntries,
    returned: { men: men.length, women: women.length },
    men,
    women,
  };
}
