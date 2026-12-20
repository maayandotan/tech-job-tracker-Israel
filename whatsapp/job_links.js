// Link extraction, duplicate detection and the local job inbox.
// Kept free of WhatsApp/Gemini side effects so it can be unit tested (`npm test`).
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Next to the code (not the shell's folder), where `job_agent.py import --all` looks for it.
export const JOB_INBOX_PATH = process.env.JOB_INBOX_PATH ||
  join(dirname(fileURLToPath(import.meta.url)), "jobs_inbox.jsonl");

// Bare domains written without http(s):// or www. are only treated as links when the
// TLD is a real, common one. This stops text such as "Node.js" or "B.Sc" from
// becoming https://node.js / https://b.sc.
const BARE_DOMAIN_TLDS = new Set([
  "com", "io", "il", "net", "org", "ai", "app", "dev", "co", "me", "link", "jobs", "tech", "info", "ly"
]);

// Links that appear in many unrelated posts (app stores, sign-up or upsell pages,
// link shorteners' home pages). They never identify a specific job.
const BOILERPLATE_LINK_PATTERNS = [
  /^https:\/\/(apps\.apple\.com|play\.google\.com)\//,
  /^https:\/\/[^/]+\/?(\?.*)?$/, // a site's home page
  /\/(register|signup|sign-up|login|upgrade|pricing|download)(\/|$|\?)/,
  /^https:\/\/(chat\.whatsapp\.com|wa\.me|t\.me)\//,
  /setmore\.com\//,
  // group-promo pages (communities, referrer lists, CV services, generic job boards)
  /^https:\/\/[^/]+\/(meetups(\/groups)?|communities|referers|top1-cv|jobs)\/?(\?.*|#.*)?$/
];

export function extractNormalizedLinks(messageText) {
  const candidates = String(messageText || "").match(
    /(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi
  ) || [];

  return [...new Set(candidates.map((candidate) => {
    const trimmed = candidate.replace(/[.,!?;:)}\]*_]+$/, "");
    const explicit = /^(https?:\/\/|www\.)/i.test(trimmed);
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const url = new URL(withProtocol);
      if (!explicit) {
        const tld = url.hostname.split(".").pop().toLowerCase();
        if (!BARE_DOMAIN_TLDS.has(tld)) return null;
      }
      const query = [...url.searchParams.entries()]
        .filter(([key]) => !key.toLowerCase().startsWith("utm_"))
        .sort(([keyA, valueA], [keyB, valueB]) =>
          keyA.localeCompare(keyB) || valueA.localeCompare(valueB)
        );
      const pathname = url.pathname.replace(/\/+$/, "");
      const search = new URLSearchParams(query).toString();
      return `${url.origin}${pathname}${search ? `?${search}` : ""}`.toLowerCase();
    } catch {
      return null;
    }
  }).filter(Boolean))];
}

export function isBoilerplateLink(link) {
  return BOILERPLATE_LINK_PATTERNS.some((pattern) => pattern.test(link));
}

/** Links that can identify a specific job posting. */
export function jobLinksOf(links) {
  return links.filter((link) => !isBoilerplateLink(link));
}

// Words that mark a hiring post, used when no Gemini key is set.
const JOB_POST_WORDS = /(דרוש|דרושה|דרושים|דרושות|משרה|משרות|מגייס|מגייסת|גיוס|הגשת מועמדות|קורות חיים|\bhiring\b|\bwe'?re looking for\b|\bjob\b|\bjobs\b|\bposition\b|\bopening\b|\bapply\b|\bcv\b|\bjunior\b|\bdeveloper\b|\bengineer\b|מפתח|מפתחת|מהנדס|מהנדסת)/i;

/** Cheap "is this a job post?" check: a job link, or hiring words. */
export function looksLikeJobPost(messageText) {
  const text = String(messageText || "");
  return jobLinksOf(extractNormalizedLinks(text)).length > 0 || JOB_POST_WORDS.test(text);
}

/** Fingerprint for messages with no job link, so re-posted text is still de-duplicated. */
export function textFingerprint(messageText) {
  const normalized = String(messageText || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return `text:${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`;
}

/**
 * Keys used to remember a forwarded message. A message with job links is a duplicate
 * only when ALL of its job links were already sent; a message without job links is
 * matched by its text.
 */
export function dedupeKeys(messageText) {
  const jobLinks = jobLinksOf(extractNormalizedLinks(messageText));
  return jobLinks.length ? jobLinks : [textFingerprint(messageText)];
}

export function isDuplicate(messageText, sentKeys) {
  const keys = dedupeKeys(messageText);
  return keys.every((key) => sentKeys.has(key));
}

function cleanLine(line) {
  return line.replace(/[*_~`#>\u200e\u200f]+/g, "").replace(/\p{Extended_Pictographic}/gu, "").trim();
}

function guessTitle(text) {
  const lines = String(text || "").split("\n");
  // Group posts usually put each job title in *bold*; prefer that over the first line.
  const bold = lines.find((line) => /^[\s\u200e\u200f]*\*(?!\s*>>)[^*]{3,}\*/.test(line) && !/https?:\/\//.test(line));
  const pick = bold || lines.find((line) => cleanLine(line).length >= 3 && !/^https?:\/\//.test(cleanLine(line)));
  return (pick ? cleanLine(pick) : "WhatsApp job post").slice(0, 120) || "WhatsApp job post";
}

function recordFor({ text, url, links, groupName, date, forwarded }) {
  const idSource = url || textFingerprint(text);
  return {
    hash: createHash("sha256").update(`wa::${idSource}`).digest("hex").slice(0, 16),
    source: "whatsapp",
    company: "",
    title: guessTitle(text),
    url,
    links,
    text,
    group: groupName || "",
    discovered_at: new Date().toISOString(),
    message_date: date || "",
    forwarded,
    note: forwarded === false
      ? "Gemini: not forwarded"
      : forwarded === null ? "Gemini error: not classified" : ""
  };
}

/**
 * Splits a buffered message that lists several jobs into one text segment per job link:
 * the lines since the previous job link, up to and including this link's line, plus a
 * directly following "(...)" details line.
 */
export function splitJobPosts(messageText) {
  const lines = String(messageText || "").split("\n");
  const posts = [];
  const seen = new Set();
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const links = jobLinksOf(extractNormalizedLinks(lines[i])).filter((l) => !seen.has(l));
    if (!links.length) continue;
    let end = i;
    if (i + 1 < lines.length && /^[\s\u200e]*\(/.test(lines[i + 1])) end = i + 1;
    links.forEach((l) => seen.add(l));
    posts.push({ url: links[0], links, text: lines.slice(start, end + 1).join("\n").trim() });
    start = end + 1;
    i = end;
  }
  return posts;
}

/** JSONL records in the format `job_agent.py import` reads: one per job link in the message. */
export function buildInboxRecords({ messageText, groupName, date, forwarded }) {
  const posts = splitJobPosts(messageText);
  if (posts.length <= 1) {
    const jobLinks = jobLinksOf(extractNormalizedLinks(messageText));
    return [recordFor({ text: messageText, url: jobLinks[0] || "", links: jobLinks, groupName, date, forwarded })];
  }
  return posts.map((post) => recordFor({ ...post, groupName, date, forwarded }));
}

/** Kept for callers that want a single record for the whole message. */
export function buildInboxRecord(args) {
  const jobLinks = jobLinksOf(extractNormalizedLinks(args.messageText));
  return recordFor({ text: args.messageText, url: jobLinks[0] || "", links: jobLinks, ...args });
}

export async function appendToInbox(record, path = JOB_INBOX_PATH) {
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
}
