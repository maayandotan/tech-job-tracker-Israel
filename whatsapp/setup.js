// `npm run setup`: save the Gemini key to .env, link WhatsApp (QR) and pick groups. Safe to re-run.
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import dotenv from "dotenv";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  AUTH_DIR,
  BASE_DIR,
  checkGeminiKey,
  GROUPS_PATH,
  looksLikeJobGroup,
  normalizeGroupJid,
  parseSelection,
  readSavedGroups,
  saveGroups,
  setEnvValue
} from "./settings.js";

const envPath = join(BASE_DIR, ".env");
if (!existsSync(envPath)) copyFileSync(join(BASE_DIR, ".env.example"), envPath);

console.log("ℹ️ אם הסוכן כבר רץ ברקע (pm2), עצור אותו קודם: pm2 stop wa-jobs\n");

// Step 1: the Gemini key. Whatever is pasted here is written into .env by this script.
async function askGeminiKey() {
  const env = dotenv.parse(readFileSync(envPath, "utf8"));
  if (env.GEMINI_API_KEY) {
    console.log("✅ שלב 1/2: מפתח Gemini כבר שמור ב-.env.\n");
    return;
  }
  console.log(`🔑 שלב 1/2: מפתח Gemini (חינמי, לוקח דקה)
   Gemini קורא כל משרה ומחליט אם היא מתאימה לך. בלעדיו לא יישלחו התראות.
   1. היכנס ל- https://aistudio.google.com/apikey (עם חשבון Google)
   2. לחץ Create API key והעתק את המפתח
   3. הדבק אותו כאן ולחץ Enter. הוא יישמר אצלך בקובץ .env בלבד.
`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const key = (await rl.question("מפתח Gemini: ")).trim().replace(/^["']|["']$/g, "");
      if (!key) {
        console.log("⚠️ בלי מפתח לא יישלחו התראות. אפשר להוסיף אותו בכל שלב: npm run setup\n");
        return;
      }
      const ok = await checkGeminiKey(key);
      if (ok === false) {
        console.log("❌ Google לא קיבל את המפתח. בדוק שהעתקת את כולו ונסה שוב (או Enter לדלג).");
        continue;
      }
      writeFileSync(envPath, setEnvValue(readFileSync(envPath, "utf8"), "GEMINI_API_KEY", key));
      console.log(ok ? "✅ המפתח תקין ונשמר ב-.env.\n" : "✅ המפתח נשמר ב-.env (לא הצלחתי לבדוק אותו כרגע, אין חיבור).\n");
      return;
    }
  } finally {
    rl.close();
  }
}

async function pickGroups(sock) {
  const all = Object.values(await sock.groupFetchAllParticipating())
    .map((g) => ({ jid: normalizeGroupJid(g.id), name: g.subject || g.id, size: g.participants?.length || 0 }))
    .sort((a, b) => Number(looksLikeJobGroup(b.name)) - Number(looksLikeJobGroup(a.name)) || a.name.localeCompare(b.name));
  if (all.length === 0) {
    console.log("לא נמצאו קבוצות בחשבון הזה. הצטרף לקבוצות משרות והרץ שוב: npm run setup");
    return;
  }

  const saved = new Set(readSavedGroups().map((g) => g.jid));
  const defaults = all
    .map((g, i) => ((saved.size ? saved.has(g.jid) : looksLikeJobGroup(g.name)) ? i : -1))
    .filter((i) => i >= 0);

  console.log("\nהקבוצות שלך (✔ = מסומנת להאזנה):\n");
  all.forEach((g, i) => {
    const mark = defaults.includes(i) ? "✔" : " ";
    console.log(`${mark} ${String(i + 1).padStart(3)}. ${g.name}  (${g.size})`);
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let chosen = null;
  while (chosen === null) {
    const answer = await rl.question(
      `\nEnter = לאשר את המסומנות (${defaults.length}), או מספרים כמו 1,4,7 או 2-5, או all: `
    );
    chosen = parseSelection(answer, all.length, defaults);
    if (chosen === null) console.log("לא הבנתי, נסה שוב.");
    else if (chosen.length === 0) {
      console.log("לא נבחרה אף קבוצה.");
      chosen = null;
    }
  }
  rl.close();

  saveGroups(chosen.map((i) => all[i]), GROUPS_PATH);
  console.log(`\n✅ נשמרו ${chosen.length} קבוצות. כדי לשנות בעתיד: npm run setup`);
  console.log("▶️ להפעלה: npm start");
}

async function connect(attempt = 1) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    version = (await fetchLatestBaileysVersion())?.version;
  } catch {}
  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    browser: Browsers.ubuntu("Chrome"),
    logger: pino({ level: "silent" }),
    printQRInTerminal: false
  });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("📱 שלב 2/2: בוואטסאפ בטלפון: הגדרות ← מכשירים מקושרים ← קישור מכשיר, וסרוק:\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      console.log("✅ מחובר לוואטסאפ.");
      try {
        await pickGroups(sock);
      } finally {
        sock.end(undefined);
        process.exit(0);
      }
    }
    if (connection === "close") {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error("❌ החיבור נותק מהטלפון. מחק את התיקייה wa_auth_session והרץ שוב: npm run setup");
        process.exit(1);
      }
      // Right after scanning, WhatsApp asks for one reconnect (restartRequired).
      if (attempt >= 5) {
        console.error(`❌ לא הצלחתי להתחבר (קוד ${code}). נסה שוב בעוד כמה דקות.`);
        process.exit(1);
      }
      setTimeout(() => connect(attempt + 1), 2000);
    }
  });
}

await askGeminiKey();
if (existsSync(AUTH_DIR)) console.log("📱 שלב 2/2: מתחבר לוואטסאפ...");
connect();
