// Shared, side-effect-free settings for the agent and `npm run setup`.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Every local file lives next to the code, whatever folder the agent is started from.
export const BASE_DIR = dirname(fileURLToPath(import.meta.url));
export const AUTH_DIR = join(BASE_DIR, "wa_auth_session");
export const GROUPS_PATH = join(BASE_DIR, "groups.local.json");

// Group names that usually mean "job postings"; `npm run setup` pre-selects them.
const JOB_GROUP_WORDS = [
  "משרות", "משרה", "דרושים", "דרושות", "גיוס", "השמה", "קריירה", "עבודה", "ג'וניור", "גוניור",
  "job", "jobs", "hiring", "career", "careers", "junior", "recruit", "position", "vacanc"
];

export function normalizeGroupJid(jid) {
  return typeof jid === "string" ? jid.trim().toLowerCase() : "";
}

export function looksLikeJobGroup(name) {
  const lower = String(name || "").toLowerCase();
  return JOB_GROUP_WORDS.some((word) => lower.includes(word));
}

export function readSavedGroups(path = GROUPS_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((g) => g && typeof g.jid === "string") : [];
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new Error(`${path} is not valid JSON: ${err.message}`);
  }
}

export function saveGroups(groups, path = GROUPS_PATH) {
  const clean = groups.map(({ jid, name }) => ({ jid: normalizeGroupJid(jid), name: name || "" }));
  writeFileSync(path, `${JSON.stringify(clean, null, 2)}\n`);
}

/** Groups picked in `npm run setup`, plus any listed in ALLOWED_GROUP_JIDS. Empty set = every group. */
export function loadAllowedGroups(env = process.env, path = GROUPS_PATH) {
  const fromEnv = String(env.ALLOWED_GROUP_JIDS || "").split(",");
  const fromFile = readSavedGroups(path).map((g) => g.jid);
  return new Set([...fromEnv, ...fromFile].map(normalizeGroupJid).filter(Boolean));
}

/**
 * Turn the user's answer into chosen indexes (0-based).
 * Empty answer keeps the defaults; "all" picks everything; "1,4,7" or "1-3 5" picks those.
 */
export function parseSelection(answer, total, defaults = []) {
  const text = String(answer || "").trim().toLowerCase();
  if (!text) return [...defaults];
  if (["all", "הכל", "הכול", "*"].includes(text)) return [...Array(total).keys()];
  const picked = new Set();
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    const range = token.match(/^(\d+)-(\d+)$/);
    const [from, to] = range ? [Number(range[1]), Number(range[2])] : [Number(token), Number(token)];
    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    for (let n = Math.min(from, to); n <= Math.max(from, to); n++) {
      if (n < 1 || n > total) return null;
      picked.add(n - 1);
    }
  }
  return [...picked].sort((a, b) => a - b);
}

/** Set KEY=value in .env text: replaces an existing line (commented or empty) or appends one. */
export function setEnvValue(text, key, value) {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^\\s*#?\\s*${key}\\s*=.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, line);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
}

/** Ask Google whether the key works (lists models; costs no quota). */
export async function checkGeminiKey(key, fetchImpl = fetch) {
  try {
    const res = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
      headers: { "x-goog-api-key": key }
    });
    return res.ok;
  } catch {
    return null; // offline: can't tell
  }
}
