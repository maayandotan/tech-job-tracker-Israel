import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  jidNormalizedUser
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import dotenv from "dotenv";
import { GoogleGenAI, Type } from "@google/genai";
import { createRateLimiter, retryDelayMs, isDailyQuotaError } from "./rate_limiter.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AUTH_DIR, BASE_DIR, loadAllowedGroups, normalizeGroupJid } from "./settings.js";
import { USER_PREFERENCES } from "./config.js";
import { appendToInbox, buildInboxRecords, dedupeKeys, isDuplicate, looksLikeJobPost } from "./job_links.js";

dotenv.config({ path: join(BASE_DIR, ".env") });

// --- אתחול והגדרות קבועות ---
// Gemini decides which posts deserve a live alert. Without a key there are no alerts:
// job-like posts are only saved to jobs_inbox.jsonl for Claude Code to review.
const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const DEBOUNCE_MS = 2500;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-flash-lite-latest";
const SENT_LINKS_PATH = join(BASE_DIR, "sent_links.json");
const WA_BROWSER = Browsers.ubuntu("Chrome");

const ALLOWED_GROUPS = loadAllowedGroups();
console.log(
  `ℹ️ Groups: ${ALLOWED_GROUPS.size || "all (run npm run setup to choose)"} | ` +
  `Alerts: ${ai ? "WhatsApp (to yourself)" : "off"} | Filter: ${ai ? "Gemini" : "none"}`
);
if (!ai) console.warn("⚠️ No GEMINI_API_KEY: live alerts are off; posts are only saved for Claude Code. Add a key: npm run setup");

const messageBuffers = new Map();
const reportedUnallowedGroups = new Set();
let messageSequence = 0;

let activeSock = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let startPromise = null;
let socketSequence = 0;
let sentLinks = null;
let sentLinksWrite = Promise.resolve();
const socketListeners = new WeakMap();

function waDiagnostic(event, details = {}) {
  try {
    console.log(`[WA-INGEST] ${JSON.stringify({
      timestamp: new Date().toISOString(),
      event,
      ...details
    })}`);
  } catch (err) {
    try {
      console.warn(`[WA-INGEST] diagnostic logging failed: ${err?.message || "unknown error"}`);
    } catch {}
  }
}

function safeIdentifier(value) {
  return typeof value === "string" ? value : value == null ? null : "[non-string]";
}

function getMessageContentTypes(message) {
  try {
    return Object.keys(unwrapMessageContent(message));
  } catch {
    return ["unavailable"];
  }
}

function normalizeMessageText(text) {
  return text
    .toLowerCase()
    .replace(/[*_\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function markerPattern(marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "iu");
}

function hasAnyMarker(text, markers) {
  return markers.some((marker) => markerPattern(marker).test(text));
}

function shouldRejectDeterministically(messageText) {
  const normalized = normalizeMessageText(messageText);
  const hasEntryCue = hasAnyMarker(normalized, USER_PREFERENCES.entryLevelCues);
  if (!hasEntryCue && hasAnyMarker(normalized, USER_PREFERENCES.nonTargetSeniorityMarkers)) {
    return true;
  }

  const hasTargetRole = hasAnyMarker(normalized, USER_PREFERENCES.targetRoleMarkers);
  return !hasTargetRole &&
    hasAnyMarker(normalized, USER_PREFERENCES.nonTargetRoleMarkers);
}

async function loadSentLinks() {
  if (sentLinks !== null) return sentLinks;
  try {
    const contents = await readFile(SENT_LINKS_PATH, "utf8");
    const parsed = JSON.parse(contents);
    if (!Array.isArray(parsed) || parsed.some((link) => typeof link !== "string")) {
      throw new Error(`${SENT_LINKS_PATH} must contain a JSON array of URLs`);
    }
    sentLinks = new Set(parsed);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    sentLinks = new Set();
  }
  return sentLinks;
}

async function persistSentLinks(links) {
  const allSentLinks = await loadSentLinks();
  for (const link of links) allSentLinks.add(link);
  sentLinksWrite = sentLinksWrite.catch(() => {}).then(() =>
    writeFile(SENT_LINKS_PATH, `${JSON.stringify([...allSentLinks], null, 2)}\n`)
  );
  await sentLinksWrite;
}

// --- Gemini request with retry for transient failures ---
// Free tier allows 15 requests/minute; every attempt (retries too) waits for a slot.
const GEMINI_RPM = Math.max(1, Number(process.env.GEMINI_RPM) || 14);
const geminiLimiter = createRateLimiter({ limit: GEMINI_RPM, windowMs: 60_000 });
const MAX_RETRY_WAIT_MS = 65_000;

async function callGeminiWithRetry(params, maxRetries = 4) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    await geminiLimiter.acquire();
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      const serialized = `${err?.message || ""} ${JSON.stringify(err || {})}`;
      const normalizedError = serialized.toLowerCase();
      const isRetryable =
        serialized.includes("503") ||
        serialized.includes("429") ||
        serialized.includes("UNAVAILABLE") ||
        serialized.includes("RESOURCE_EXHAUSTED") ||
        normalizedError.includes("fetch failed");
      if (!isRetryable || attempt === maxRetries || isDailyQuotaError(serialized)) throw err;
      const suggested = retryDelayMs(serialized);
      const delayMs = suggested ? Math.min(suggested + 500, MAX_RETRY_WAIT_MS) : attempt * 3000;
      console.warn(`⏳ Gemini retry ${attempt}/${maxRetries - 1} in ${Math.round(delayMs / 1000)}s.`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// --- Binary forwarding classification ---
const responseSchema = {
  type: Type.OBJECT,
  properties: {
    should_forward: {
      type: Type.BOOLEAN,
      description: "True for a job matching or plausibly/borderline matching the candidate profile; false for a clear non-job or obvious mismatch."
    }
  },
  required: ["should_forward"]
};

async function shouldForwardWithGemini(messageText, imageBuffers) {
  const prompt = `
You are a binary forwarding classifier for incoming WhatsApp group messages.

Candidate profile:
- Target roles: ${USER_PREFERENCES.targetRoles.join(", ")}
- Experience: up to ${USER_PREFERENCES.maxExperienceYears} years
- Clear exclusions: ${USER_PREFERENCES.excludedKeywords.join(", ")}

Decide confidently from the message when the evidence is clear. Return should_forward=false for roles clearly outside the target software/full-stack/backend/frontend/AI/LLM roles, or when a clearly stated experience requirement exceeds the ${USER_PREFERENCES.maxExperienceYears}-year cap. Return true for a matching role within the cap. If the role, seniority, or experience requirement is genuinely uncertain or ambiguous, return true rather than guessing. Do not extract, summarize, rewrite, or return any message fields.

WhatsApp message text:
---
${messageText}
---
`;

  const contents = [prompt];
  for (const img of imageBuffers) {
    contents.push({
      inlineData: {
        data: img.buffer.toString("base64"),
        mimeType: img.mimeType
      }
    });
  }

  const response = await callGeminiWithRetry({
    model: GEMINI_MODEL,
    contents,
    config: {
      responseMimeType: "application/json",
      responseSchema,
      temperature: 0.1
    }
  });

  const result = JSON.parse(response.text);
  if (typeof result.should_forward !== "boolean") {
    throw new Error("Gemini response is missing boolean should_forward");
  }
  return result.should_forward;
}

async function sendWhatsAppSelfAlert(groupName, senderPhone, messageText) {
  const sock = activeSock;
  if (!sock?.user?.id) {
    console.warn("⚠️ WhatsApp is not connected; alert skipped.");
    return false;
  }
  try {
    const poster = senderPhone && senderPhone !== "unknown" ? `\n👤 פורסם על ידי: ${senderPhone}` : "";
    await sock.sendMessage(jidNormalizedUser(sock.user.id), { text: `💼 ${groupName}${poster}\n\n${messageText}` });
    console.log(`✅ נשלחה התראה לצ'אט של עצמך עבור ${groupName}.`);
    return true;
  } catch (err) {
    console.error("❌ שגיאה בשליחת התראה בוואטסאפ:", err.message);
    return false;
  }
}

// --- Process messages batched by group and sender ---
async function processBufferedMessages(bufferKey) {
  const bundle = messageBuffers.get(bufferKey);
  messageBuffers.delete(bufferKey);
  if (!bundle) return;

  const parts = bundle.parts.sort((a, b) => a.sequence - b.sequence);
  const messageText = parts.map((part) => part.text).filter(Boolean).join("\n");
  const imageBuffers = parts.flatMap((part) => part.images);
  if (!messageText.trim() && imageBuffers.length === 0) {
    // Undecryptable placeholders, reactions and protocol messages: nothing to classify.
    console.log(`⏭️ Forwarding decision: empty message skipped (group=${bundle.groupName}).`);
    return;
  }
  try {
    if (shouldRejectDeterministically(messageText)) {
      console.log(`⏭️ Forwarding decision: rejected by deterministic filter (group=${bundle.groupName}, chars=${messageText.length}).`);
      return;
    }
    const sentKeys = await loadSentLinks();
    if (isDuplicate(messageText, sentKeys)) {
      console.log(`⏭️ Forwarding decision: duplicate skipped (group=${bundle.groupName}).`);
      return;
    }

    if (!ai && !looksLikeJobPost(messageText)) {
      console.log(`⏭️ Forwarding decision: not a job post (group=${bundle.groupName}).`);
      return;
    }
    let shouldForward = null;
    try {
      if (ai) shouldForward = await shouldForwardWithGemini(messageText, imageBuffers);
    } finally {
      // Keep every candidate locally (git-ignored) so an agent can review it later,
      // including posts Gemini rejected or could not classify.
      const records = buildInboxRecords({
        messageText,
        groupName: bundle.groupName,
        date: bundle.date,
        forwarded: shouldForward
      });
      for (const record of records) {
        await appendToInbox(record).catch((err) => console.warn(`⚠️ Could not write job inbox: ${err.message}`));
      }
    }
    console.log(`🧠 Forwarding decision: should_forward=${shouldForward} (group=${bundle.groupName}, chars=${messageText.length}, images=${imageBuffers.length}).`);
    if (shouldForward) {
      const sent = await sendWhatsAppSelfAlert(bundle.groupName, bundle.senderPhone, messageText);
      if (sent) await persistSentLinks(dedupeKeys(messageText));
    }
  } catch (err) {
    console.error("❌ שגיאה בסיווג או העברת הודעה:", err.message);
  }
}

function phoneFromIdentifier(identifier) {
  if (typeof identifier !== "string" && typeof identifier !== "number" &&
      typeof identifier !== "bigint") return null;

  const value = String(identifier).trim();
  if (!value) return null;

  let phone = value;
  if (value.includes("@")) {
    const [user, server] = value.split("@");
    if (!["s.whatsapp.net", "c.us"].includes(server?.toLowerCase())) return null;
    phone = user.split(":")[0];
  } else {
    phone = value.split(":")[0];
    if (!/^\+?\d+$/.test(phone)) return null;
  }

  const digits = phone.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
}

function extractSenderPhone(msg, user) {
  const key = msg.key || {};
  const candidates = [];
  const addPhoneFields = (record) => {
    if (!record || typeof record !== "object") return;
    for (const [field, value] of Object.entries(record)) {
      if (/(pn|jid|lid|participant|sender|phone)/i.test(field)) {
        candidates.push(value);
      }
    }
  };

  if (key.fromMe) {
    candidates.push(user?.id, user?.pn, user?.jid, user?.phoneNumber, user?.lid);
    addPhoneFields(user);
  }
  candidates.push(
    key.participant,
    key.participantAlt,
    msg.participant,
    msg.participantPn,
    msg.participantJid,
    msg.participantLid
  );
  addPhoneFields(msg);
  addPhoneFields(key);
  if (!key.fromMe) {
    candidates.push(user?.id, user?.pn, user?.jid, user?.phoneNumber, user?.lid);
    addPhoneFields(user);
  }

  for (const candidate of candidates) {
    const phone = phoneFromIdentifier(candidate);
    if (phone) return phone;
  }
  return "unknown";
}

function formatMessageDate(timestamp) {
  const formatInJerusalem = (date) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
  };

  let value;
  try {
    if (typeof timestamp === "bigint") {
      value = Number(timestamp);
    } else if (typeof timestamp === "number" || typeof timestamp === "string") {
      value = Number(timestamp);
    } else if (timestamp && typeof timestamp === "object") {
      if (typeof timestamp.toNumber === "function") {
        value = timestamp.toNumber();
      } else if (timestamp.seconds !== undefined) {
        value = Number(timestamp.seconds);
      } else if (timestamp.low !== undefined && timestamp.high !== undefined) {
        value = Number((BigInt(timestamp.high) << 32n) | BigInt(timestamp.low >>> 0));
      }
    }

    if (!Number.isFinite(value) || value <= 0) throw new Error("Invalid message timestamp");
    const milliseconds = value > 1e12 ? value : value * 1000;
    const date = new Date(milliseconds);
    if (Number.isNaN(date.getTime())) throw new Error("Invalid message date");
    return formatInJerusalem(date);
  } catch {
    return formatInJerusalem(new Date());
  }
}

function unwrapMessageContent(message) {
  let content = message;
  for (let depth = 0; depth < 5; depth++) {
    const wrapped =
      content?.ephemeralMessage?.message ||
      content?.viewOnceMessage?.message ||
      content?.viewOnceMessageV2?.message ||
      content?.viewOnceMessageV2Extension?.message ||
      content?.documentWithCaptionMessage?.message ||
      content?.editedMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return content || {};
}

function scheduleReconnect(statusCode) {
  if (reconnectTimer) return;
  const isConnectionFailure = statusCode === 405;
  const baseDelay = isConnectionFailure ? 60000 : statusCode === 408 ? 10000 : 5000;
  const maxDelay = isConnectionFailure ? 15 * 60 * 1000 : 60000;
  const delayMs = Math.min(baseDelay * 2 ** reconnectAttempts, maxDelay);
  reconnectAttempts++;
  console.log(`🔁 WhatsApp reconnect scheduled in ${delayMs}ms (attempt ${reconnectAttempts}).`);
  if (isConnectionFailure) {
    console.warn("⚠️ WhatsApp returned 405 (Connection Failure); if it persists, the saved auth session may need to be re-linked.");
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWhatsAppAgent();
  }, delayMs);
}

function removeSocketListener(emitter, event, listener) {
  if (!emitter || typeof listener !== "function") return;
  const remove = typeof emitter.off === "function"
    ? emitter.off
    : typeof emitter.removeListener === "function"
      ? emitter.removeListener
      : null;
  if (!remove) return;
  try {
    remove.call(emitter, event, listener);
  } catch (err) {
    console.warn(`⚠️ לא ניתן להסיר מאזין ${event}:`, err?.message || err);
  }
}

function detachSocketListeners(sock) {
  const listeners = socketListeners.get(sock);
  if (!listeners) return;
  removeSocketListener(sock.ev, "connection.update", listeners.connectionUpdate);
  removeSocketListener(sock.ev, "messages.upsert", listeners.messagesUpsert);
  removeSocketListener(sock.ev, "creds.update", listeners.credsUpdate);
  removeSocketListener(sock.ws, "CB:message", listeners.wireMessage);
  removeSocketListener(sock.ws, "CB:ib,,offline", listeners.offlineSync);
  socketListeners.delete(sock);
}

// --- WhatsApp connection and message handling ---
async function startWhatsAppAgent() {
  if (startPromise) return startPromise;
  startPromise = (async () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (activeSock) {
      const previousSock = activeSock;
      activeSock = null;
      detachSocketListeners(previousSock);
      try {
        previousSock.end(undefined);
      } catch (err) {
        console.warn("⚠️ שגיאה בסגירת חיבור וואטסאפ קודם:", err.message);
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    // 405 (Connection Failure) usually means the bundled WhatsApp Web version is stale.
    // Fetch the current version; fall back to Baileys' built-in default if the lookup fails.
    let waVersion;
    try {
      const latest = await fetchLatestBaileysVersion();
      if (latest?.version) waVersion = latest.version;
      console.log(`ℹ️ WhatsApp Web version: ${waVersion ? waVersion.join(".") : "default"} (isLatest: ${latest?.isLatest})`);
    } catch (err) {
      console.warn("⚠️ fetchLatestBaileysVersion failed, using Baileys default:", err?.message || err);
    }
    const sock = makeWASocket({
      auth: state,
      ...(waVersion ? { version: waVersion } : {}),
      browser: WA_BROWSER,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    const socketId = ++socketSequence;
    activeSock = sock;
    let eventBufferWatchdog = null;
    let wireFlushTimer = null;
    let eventBufferingSince = null;
    let lastBufferWarningAt = 0;
    let sawPendingNotifications = false;
    let eventBufferRecoveryAttempted = false;
    waDiagnostic("socket-created", {
      socketId,
      active: true,
      linkedDeviceLabel: WA_BROWSER.join("/")
    });
    const credsUpdate = () => {
      Promise.resolve(saveCreds()).catch((err) => {
        console.error("❌ שגיאה בשמירת פרטי WhatsApp:", err.message);
      });
    };
    const wireMessage = (node) => {
      const attrs = node?.attrs || {};
      waDiagnostic("wire.message", {
        socketId,
        from: safeIdentifier(attrs.from),
        participant: safeIdentifier(attrs.participant),
        category: safeIdentifier(attrs.category),
        type: safeIdentifier(attrs.type),
        stanzaId: safeIdentifier(attrs.id),
        active: activeSock === sock
      });
      if (
        eventBufferRecoveryAttempted &&
        !sawPendingNotifications &&
        !wireFlushTimer
      ) {
        wireFlushTimer = setTimeout(() => {
          wireFlushTimer = null;
          if (activeSock !== sock || sawPendingNotifications) return;
          try {
            if (sock.ev.isBuffering()) {
              sock.ev.flush();
              waDiagnostic("baileys-live-message-buffer-flush", {
                socketId,
                reason: "pending-notifications event still absent"
              });
            }
          } catch (err) {
            waDiagnostic("baileys-live-message-buffer-flush-error", {
              socketId,
              error: err?.message || "unknown error"
            });
          }
        }, 250);
      }
    };
    const offlineSync = (node) => {
      waDiagnostic("wire.offline-sync", {
        socketId,
        count: safeIdentifier(node?.content?.[0]?.attrs?.count),
        active: activeSock === sock
      });
    };

    const connectionUpdate = async (update) => {
      const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;
      const active = activeSock === sock;
      if (receivedPendingNotifications === true) {
        sawPendingNotifications = true;
      }
      let eventBuffering = null;
      try {
        eventBuffering = typeof sock.ev.isBuffering === "function"
          ? sock.ev.isBuffering()
          : null;
      } catch {}
      let statusCode = null;
      let disconnectReason = null;
      if (connection === "close") {
        try {
          const error = lastDisconnect?.error;
          statusCode = new Boom(error)?.output?.statusCode ?? null;
          disconnectReason = error?.message || null;
        } catch {
          disconnectReason = "unavailable";
        }
      }
      waDiagnostic("connection.update", {
        socketId,
        connection: connection || "unknown",
        receivedPendingNotifications: receivedPendingNotifications ?? null,
        eventBuffering,
        active,
        messageListenerAttached: socketListeners.has(sock),
        statusCode,
        disconnectReason
      });
      if (!active) return;

      if (qr) {
        console.log("\n📱 עדיף להריץ קודם npm run setup. לחלופין סרוק כאן (הגדרות ← מכשירים מקושרים):\n");
        qrcode.generate(qr, { small: true });
      }
      if (connection === "close") {
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(`⚠️ החיבור לוואטסאפ נסגר (קוד ${statusCode}). מתחבר מחדש: ${shouldReconnect}`);
        if (eventBufferWatchdog) clearInterval(eventBufferWatchdog);
        if (wireFlushTimer) clearTimeout(wireFlushTimer);
        eventBufferWatchdog = null;
        wireFlushTimer = null;
        activeSock = null;
        detachSocketListeners(sock);
        if (shouldReconnect) scheduleReconnect(statusCode);
      } else if (connection === "open") {
        reconnectAttempts = 0;
        console.log("✅ WhatsApp connection opened; message listener is active.");
        if (!eventBufferWatchdog) {
          eventBufferWatchdog = setInterval(() => {
            if (activeSock !== sock) {
              clearInterval(eventBufferWatchdog);
              eventBufferWatchdog = null;
              return;
            }
            let buffering;
            try {
              buffering = typeof sock.ev.isBuffering === "function"
                ? sock.ev.isBuffering()
                : null;
            } catch {
              buffering = null;
            }
            if (!buffering) {
              eventBufferingSince = null;
              return;
            }
            const now = Date.now();
            eventBufferingSince ??= now;
            if (
              now - eventBufferingSince >= 20000 &&
              !sawPendingNotifications &&
              !eventBufferRecoveryAttempted
            ) {
              eventBufferRecoveryAttempted = true;
              waDiagnostic("baileys-buffer-recovery-flush", {
                socketId,
                bufferingForMs: now - eventBufferingSince,
                reason: "pending-notifications event not received"
              });
              try {
                sock.ev.flush();
              } catch (err) {
                waDiagnostic("baileys-buffer-recovery-error", {
                  socketId,
                  error: err?.message || "unknown error"
                });
              }
            }
            if (now - eventBufferingSince >= 20000 && now - lastBufferWarningAt >= 30000) {
              lastBufferWarningAt = now;
              waDiagnostic("baileys-event-buffer-still-buffering", {
                socketId,
                bufferingForMs: now - eventBufferingSince,
                connectionOpen: true,
                messageListenerAttached: socketListeners.has(sock)
              });
            }
          }, 5000);
        }
      }
    };

    const messagesUpsert = async ({ messages, type }) => {
      try {
        const eventMessages = Array.isArray(messages) ? messages : [];
        waDiagnostic("messages.upsert", {
          socketId,
          type: type || "unknown",
          messageCount: eventMessages.length,
          active: activeSock === sock,
          messageListenerAttached: socketListeners.has(sock)
        });
        for (const msg of eventMessages) {
          const key = msg?.key || {};
          waDiagnostic("message.raw", {
            socketId,
            remoteJid: safeIdentifier(key.remoteJid),
            remoteJidAlt: safeIdentifier(key.remoteJidAlt),
            participant: safeIdentifier(key.participant),
            participantAlt: safeIdentifier(key.participantAlt),
            fromMe: typeof key.fromMe === "boolean" ? key.fromMe : null,
            id: safeIdentifier(key.id),
            contentTypes: getMessageContentTypes(msg?.message),
            stubType: msg?.messageStubType ?? null,
            stubParams: Array.isArray(msg?.messageStubParameters) ? msg.messageStubParameters.slice(0, 2) : null,
            active: activeSock === sock
          });
        }
        if (activeSock !== sock) {
          waDiagnostic("messages.upsert.ignored-stale-socket", { socketId });
          return;
        }

        for (const msg of eventMessages) {
          const remoteJid = msg.key.remoteJid;
          const normalizedRemoteJid = normalizeGroupJid(remoteJid);
          if (!normalizedRemoteJid.endsWith("@g.us")) continue;
          if (ALLOWED_GROUPS.size > 0 && !ALLOWED_GROUPS.has(normalizedRemoteJid)) {
            if (!reportedUnallowedGroups.has(normalizedRemoteJid)) {
              reportedUnallowedGroups.add(normalizedRemoteJid);
              console.log(`⏭️ Group message ignored: not one of the chosen groups (${normalizedRemoteJid}).`);
            }
            continue;
          }

          const content = unwrapMessageContent(msg.message);
          const messageText =
            content.conversation ||
            content.extendedTextMessage?.text ||
            content.imageMessage?.caption ||
            content.videoMessage?.caption ||
            content.documentMessage?.caption ||
            "";

          const isImage = Boolean(content.imageMessage);
          console.log(`📥 Incoming allowed-group message: group=${normalizedRemoteJid}, upsert=${type || "unknown"}, fromMe=${Boolean(msg.key.fromMe)}, content=${Object.keys(content).join(",") || "none"}, chars=${messageText.length}.`);
          const senderJid = msg.key.participant || msg.key.participantAlt || msg.participant || "";
          const sequence = messageSequence++;
          const bufferKey = `${remoteJid}_${senderJid || msg.key.id || `unknown_${sequence}`}`;
          let bundle = messageBuffers.get(bufferKey);

          if (!bundle) {
            bundle = {
              groupName: remoteJid,
              senderPhone: extractSenderPhone(msg, sock.user),
              date: formatMessageDate(msg.messageTimestamp),
              parts: [],
              pending: 0,
              timer: null
            };
            messageBuffers.set(bufferKey, bundle);
          }
          if (bundle.senderPhone === "unknown") {
            bundle.senderPhone = extractSenderPhone(msg, sock.user);
          }
          const part = { sequence, text: messageText, images: [] };
          bundle.parts.push(part);
          bundle.pending++;
          console.log(`📦 Message buffered: group=${normalizedRemoteJid}, parts=${bundle.parts.length}, pending=${bundle.pending}.`);
          if (bundle.timer) clearTimeout(bundle.timer);

          if (bundle.parts.length === 1) {
            try {
              const meta = await sock.groupMetadata(remoteJid);
              bundle.groupName = meta.subject || remoteJid;
            } catch (err) {
              console.warn(`⚠️ לא ניתן לקבל את שם הקבוצה (${remoteJid}):`, err.message);
            }
          }

          if (isImage) {
            try {
              const buffer = await downloadMediaMessage(msg, "buffer", {});
              const mimeType = content.imageMessage.mimetype || "image/jpeg";
              part.images.push({ buffer, mimeType });
            } catch (err) {
              console.warn("⚠️ לא ניתן להוריד תמונה מההודעה:", err.message);
            }
          }

          bundle.pending--;
          if (bundle.pending === 0) {
            bundle.timer = setTimeout(() => processBufferedMessages(bufferKey), DEBOUNCE_MS);
          }
        }
      } catch (err) {
        waDiagnostic("messages.upsert.handler-error", {
          socketId,
          error: err?.message || "unknown error"
        });
        console.error("❌ שגיאה בטיפול באירוע WhatsApp messages.upsert:", err?.message || err);
      }
    };

    socketListeners.set(sock, {
      connectionUpdate,
      messagesUpsert,
      credsUpdate,
      wireMessage,
      offlineSync
    });
    sock.ev.on("creds.update", credsUpdate);
    sock.ev.on("connection.update", connectionUpdate);
    sock.ev.on("messages.upsert", messagesUpsert);
    sock.ws.on("CB:message", wireMessage);
    sock.ws.on("CB:ib,,offline", offlineSync);
    waDiagnostic("socket-listeners-attached", {
      socketId,
      events: ["creds.update", "connection.update", "messages.upsert", "CB:message", "CB:ib,,offline"],
      messageListenerAttached: socketListeners.has(sock),
      active: activeSock === sock
    });
  })()
    .catch((err) => {
      console.error("❌ שגיאה בהפעלת חיבור וואטסאפ:", err.message);
      scheduleReconnect();
    })
    .finally(() => {
      startPromise = null;
    });
  return startPromise;
}

startWhatsAppAgent();