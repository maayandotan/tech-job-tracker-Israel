import test from "node:test";
import assert from "node:assert/strict";
import {
  buildInboxRecord,
  dedupeKeys,
  extractNormalizedLinks,
  isDuplicate,
  jobLinksOf
} from "../job_links.js";

test("plain-text tech words are not links", () => {
  const links = extractNormalizedLinks("Junior Node.js developer, B.Sc required, React.js a plus");
  assert.deepEqual(links, []);
});

test("explicit and bare job links are kept and normalized", () => {
  const links = extractNormalizedLinks(
    "Apply: https://hiremetech.com/job/154533913?utm_source=wa or comeet.com/jobs/acme/1.2/dev"
  );
  assert.deepEqual(links, [
    "https://hiremetech.com/job/154533913",
    "https://comeet.com/jobs/acme/1.2/dev"
  ]);
});

test("boilerplate links never identify a job", () => {
  const links = [
    "https://apps.apple.com/il/app/hireme-lite/id6833974939",
    "https://hiremetech.com/company/register",
    "https://secrethunter.io/upgrade",
    "https://referally.link",
    "https://hiremetech.com/job/1"
  ];
  assert.deepEqual(jobLinksOf(links), ["https://hiremetech.com/job/1"]);
});

test("a new job sharing only boilerplate links with an old post is not a duplicate", () => {
  const sent = new Set(["https://apps.apple.com/il/app/hireme-lite/id6833974939", "https://hiremetech.com/job/1"]);
  const newPost = "Junior Backend\nhttps://hiremetech.com/job/2\nGet the app https://apps.apple.com/il/app/hireme-lite/id6833974939";
  assert.equal(isDuplicate(newPost, sent), false);
  const repost = "Junior Backend (again)\nhttps://hiremetech.com/job/1";
  assert.equal(isDuplicate(repost, sent), true);
});

test("messages without job links are de-duplicated by text", () => {
  const text = "*Junior Python Developer* in Haifa, send CV to jobs@example.com";
  const sent = new Set(dedupeKeys(text));
  assert.equal(isDuplicate(`${text}  `, sent), true);
  assert.equal(isDuplicate("Student developer position in Tel Aviv", sent), false);
});

test("inbox record has a stable id across groups and a readable title", () => {
  const text = "🚀 *Junior Full Stack Developer* 🚀\nTel Aviv\nhttps://www.comeet.com/jobs/acme/1/dev";
  const a = buildInboxRecord({ messageText: text, groupName: "Group A", date: "x", forwarded: true });
  const b = buildInboxRecord({ messageText: text, groupName: "Group B", date: "y", forwarded: false });
  assert.equal(a.hash, b.hash);
  assert.equal(a.title, "Junior Full Stack Developer");
  assert.equal(a.url, "https://www.comeet.com/jobs/acme/1/dev");
  assert.equal(b.note, "Gemini: not forwarded");
});

test("a message listing several jobs becomes one record per job", async () => {
  const { buildInboxRecords } = await import("../job_links.js");
  const text = [
    "*AI Engineer*", "Level: Junior", "תל אביב", "פרטים מלאים:",
    "https://hiremetech.com/job/111?utm_source=wa",
    "משרה פתוחה",
    "*Algorithm Student*", "Level: Student",
    "https://hiremetech.com/job/222?utm_source=wa",
    "iOS: https://apps.apple.com/il/app/hireme-lite/id1",
    "*Software Storage Developer*",
    "https://nvidia.wd5.myworkdayjobs.com/job/Storage_JR1",
    "(1+ ניסיון, רעננה)"
  ].join("\n");
  const recs = buildInboxRecords({ messageText: text, groupName: "G", date: "d", forwarded: false });
  assert.deepEqual(recs.map((r) => r.title), ["AI Engineer", "Algorithm Student", "Software Storage Developer"]);
  assert.ok(recs[2].text.includes("1+ ניסיון"));
  assert.equal(new Set(recs.map((r) => r.hash)).size, 3);
});

test("group promo links are not job links", async () => {
  const { isBoilerplateLink } = await import("../job_links.js");
  for (const l of ["https://hiremetech.com/meetups/groups?utm_source=x", "https://hiremetech.com/communities?utm_source=x",
    "https://secrethunter.io/referers", "https://referally.link/jobs", "https://referally.link/top1-cv"]) {
    assert.ok(isBoilerplateLink(l), l);
  }
  assert.ok(!isBoilerplateLink("https://hiremetech.com/job/156198551"));
  assert.ok(!isBoilerplateLink("https://www.comeet.com/jobs/dealhub/86.005/it-junior/69.675"));
});
