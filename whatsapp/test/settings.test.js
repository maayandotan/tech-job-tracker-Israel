import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadAllowedGroups,
  looksLikeJobGroup,
  parseSelection,
  saveGroups
} from "../settings.js";
import { looksLikeJobPost } from "../job_links.js";

test("group selection: Enter keeps defaults, numbers, ranges and all", () => {
  assert.deepEqual(parseSelection("", 5, [0, 2]), [0, 2]);
  assert.deepEqual(parseSelection("1,4 2-3", 5), [0, 1, 2, 3]);
  assert.deepEqual(parseSelection("all", 3), [0, 1, 2]);
  assert.equal(parseSelection("9", 5), null);
  assert.equal(parseSelection("abc", 5), null);
});

test("job groups are recognised by name", () => {
  assert.ok(looksLikeJobGroup("משרות הייטק לג'וניורים"));
  assert.ok(looksLikeJobGroup("Junior Jobs IL"));
  assert.ok(!looksLikeJobGroup("משפחה"));
});

test("allowed groups merge the saved file with ALLOWED_GROUP_JIDS", () => {
  const path = join(mkdtempSync(join(tmpdir(), "wa-")), "groups.local.json");
  saveGroups([{ jid: "A@g.us", name: "a" }], path);
  const allowed = loadAllowedGroups({ ALLOWED_GROUP_JIDS: "b@g.us, " }, path);
  assert.deepEqual([...allowed].sort(), ["a@g.us", "b@g.us"]);
  assert.equal(loadAllowedGroups({}, join(path, "..", "missing.json")).size, 0);
  writeFileSync(path, "{bad");
  assert.throws(() => loadAllowedGroups({}, path));
});

test("keyword job check without Gemini", () => {
  assert.ok(looksLikeJobPost("דרוש/ה מפתח/ת Full Stack לחברה בתל אביב"));
  assert.ok(looksLikeJobPost("https://www.comeet.com/jobs/acme/1.2/dev"));
  assert.ok(!looksLikeJobPost("בוקר טוב לכולם, מישהו הולך למיטאפ מחר?"));
});

test("the Gemini key is written into .env, replacing the empty line", async () => {
  const { setEnvValue } = await import("../settings.js");
  const template = "# comment\nGEMINI_API_KEY=\nOTHER=\n";
  assert.equal(setEnvValue(template, "GEMINI_API_KEY", "abc"), "# comment\nGEMINI_API_KEY=abc\nOTHER=\n");
  assert.equal(setEnvValue("A=1", "GEMINI_API_KEY", "abc"), "A=1\nGEMINI_API_KEY=abc\n");
  assert.equal(setEnvValue("", "GEMINI_API_KEY", "abc"), "GEMINI_API_KEY=abc\n");
});

test("key check: accepted, rejected, offline", async () => {
  const { checkGeminiKey } = await import("../settings.js");
  assert.equal(await checkGeminiKey("k", async () => ({ ok: true })), true);
  assert.equal(await checkGeminiKey("k", async () => ({ ok: false })), false);
  assert.equal(await checkGeminiKey("k", async () => { throw new Error("offline"); }), null);
});
