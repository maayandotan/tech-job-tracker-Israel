# WhatsApp Job Agent

מאזין לקבוצות המשרות שלך בוואטסאפ ושולח לך הודעה ברגע שמתפרסמת משרה שמתאימה לך. כל משרה נשמרת גם בתור של ה-tracker, כדי ש-Claude יוכל לעבור עליה ולהכין קורות חיים.

## התקנה (3 דקות)

צריך:
* [Node.js](https://nodejs.org/) 20 ומעלה.
* מפתח Gemini חינמי, כדי ש-AI יקרא כל משרה ויחליט אם היא מתאימה לך: נכנסים ל-[Google AI Studio](https://aistudio.google.com/apikey), לוחצים **Create API key** ומעתיקים.

מתוך עותק מקומי של ה-Fork שלכם (`git clone https://github.com/<שם-המשתמש-שלכם>/tech-job-tracker-Israel.git`):

```bash
cd tech-job-tracker-Israel/whatsapp
npm install
npm run setup
```

`setup` עובר איתך על שלושה דברים:
1. **מפתח Gemini:** מדביקים את המפתח בטרמינל, והוא נבדק ונשמר אוטומטית בקובץ `.env` שנשאר רק אצלך.
2. **חיבור לוואטסאפ:** סורקים QR מהטלפון (הגדרות ← מכשירים מקושרים).
3. **בחירת קבוצות:** קבוצות המשרות כבר מסומנות, אז מספיק ללחוץ Enter.

```bash
npm start
```

זהו. ההתראות יגיעו לצ'אט "הודעה לעצמי" שלך בוואטסאפ.

> ⚠️ החיבור לוואטסאפ נעשה דרך ספרייה לא רשמית ([Baileys](https://github.com/WhiskeySockets/Baileys)). הסוכן רק קורא הודעות ושולח הודעות לך בלבד, אבל תמיד קיים סיכון קטן שוואטסאפ תגביל את החשבון.

<details>
<summary><b>הגדרות נוספות (לא חובה)</b></summary>

* **מפתח Gemini:** נשמר בקובץ `.env` על ידי `npm run setup`. כדי להחליף מפתח, עורכים את השורה `GEMINI_API_KEY` בקובץ.
* **החלפת קבוצות:** מריצים שוב `npm run setup` (אם הסוכן רץ ב-pm2, עוצרים אותו קודם).
* **תפקידים ורמת ניסיון:** בקובץ `config.js`.

</details>

<details>
<summary><b>הרצה קבועה ברקע (pm2)</b></summary>

```bash
npm install -g pm2
pm2 start agent.js --name wa-jobs
pm2 save && pm2 startup   # עלייה אוטומטית אחרי הפעלה מחדש של המחשב
pm2 logs wa-jobs          # לוגים
```

</details>

<details>
<summary><b>חיבור ל-tracker ול-Claude</b></summary>

כל משרה נכתבת לקובץ `whatsapp/jobs_inbox.jsonl`, שנשמר רק אצלך. מתיקיית השורש של ה-repo:

```bash
python job_agent.py import --all   # מוסיף את משרות הוואטסאפ לתור הסקירה
```

ב-Claude Code מספיק לכתוב "תמצא לי משרות", והסקירה כוללת גם את הוואטסאפ.

</details>

<details>
<summary><b>פיתוח</b></summary>

`npm test` מריץ את הבדיקות. הקבצים המקומיים, שלא עולים ל-git: `.env`, `wa_auth_session/`, `groups.local.json`, `jobs_inbox.jsonl`, `sent_links.json`.

</details>
