# Israeli Tech Job Tracker

סורק יותר מ-350 עמודי קריירה של חברות הייטק בישראל 4 פעמים ביום, נעזר ב-AI כדי להשאיר רק משרות שמתאימות לך, ומציג אותן בלוח משרות אישי. אפשר להוסיף גם התראות מקבוצות המשרות בוואטסאפ.

> **עובדים עם Claude Code?** עשו Fork (שלב 1), הורידו אותו (`git clone`), פתחו את התיקייה ב-Claude Code וכתבו **"תתקין לי"**. Claude יעבור איתכם על השלבים ויתאים את החיפוש למה שאתם מחפשים.

## התקנה (5 דקות, הכול באתר של GitHub)

1. **Fork:** לחצו על **Fork** בראש העמוד, ואז **Create fork**. כל השלבים הבאים נעשים ב-Fork שלכם.
2. **מפתח Gemini (חינמי):** צרו מפתח ב-[Google AI Studio](https://aistudio.google.com/apikey) (**Create API key**). ב-Fork היכנסו ל-**Settings** ← **Secrets and variables** ← **Actions** ← **New repository secret**. בשדה Name כתבו `GEMINI_API_KEY`, הדביקו את המפתח ולחצו **Add secret**.
3. **הפעלת הסורק:** בלשונית **Actions** לחצו על **I understand my workflows, go ahead and enable them**. אחר כך בחרו **Daily Israeli Tech Job Crawler** ← **Run workflow**. הריצה הראשונה לוקחת כ-10 דקות.
4. **לוח המשרות:** **Settings** ← **Pages**. תחת **Branch** בחרו `main` ו-`/ (root)` ולחצו **Save**. אחרי דקה הלוח יהיה זמין בכתובת:
   `https://<שם-המשתמש-שלכם>.github.io/tech-job-tracker-Israel/`

זהו. מעכשיו הסורק רץ לבד 4 פעמים ביום, והלוח מתעדכן.

**מה הסורק מחפש:** כברירת מחדל, משרות בישראל ל-0–2 שנות ניסיון (כולל סטודנטים ובוגרים) בפיתוח תוכנה, AI/ML, דאטה ואלגוריתמים. מחפשים משהו אחר? ערכו את `config.json` ב-Fork (לחיצה על הקובץ ← אייקון העיפרון). זה לא חובה:
* `min_yoe` / `max_yoe`: טווח שנות הניסיון.
* `include_student_and_graduate`: האם לכלול משרות סטודנט ובוגרים (`true` / `false`).
* `target_roles`: התחומים שמחפשים.
* `excluded_roles`: תחומים לפסול (למשל `"DevOps"`).

## התראות מוואטסאפ (לא חובה)

סוכן שמאזין לקבוצות המשרות שלכם בוואטסאפ ושולח הודעה ברגע שמתפרסמת משרה מתאימה. ההתקנה היא 3 פקודות: [whatsapp/README.md](whatsapp/README.md).

## מה Claude Code מוסיף

* **"תתקין לי":** עובר איתכם על שלבי ההתקנה, ושואל מה אתם מחפשים כדי להתאים את `config.json`.
* **"תמצא לי משרות":** עובר על המשרות החדשות מהסורק ומהוואטסאפ, מסנן אותן לפי הפרופיל האישי שלכם ומדרג אותן. אם מותקן אצלכם skill לקורות חיים, הוא גם מעביר אליו את המשרות שבחרתם.

---

<details>
<summary><b>שימוש בלוח, ברפרלים פרטיים ובדוחות</b></summary>

* **לוח המשרות באתר (`index.html`):** ב-GitHub Pages טוען את `seen_jobs.json` מענף `data` (ובמקרה הצורך משתמש בקובץ המקומי), מאפשר חיפוש וסינון לפי תחום או סוג רפרל, ומאפשר לסמן משרות כ**"הגשתי"**, לשמור להמשך או להסיר משרות לא מתאימות (הסימונים נשמרים מקומית בדפדפן ב-`localStorage`).
* **טעינת רפרלים אישיים (פרטי בדפדפן בלבד):** ניתן ללחוץ באתר על כפתור **"רפרלים אישיים"** ולטעון פעם אחת קובץ JSON מקומי מהמחשב בפורמט:
  ```json
  [
    {
      "name": "Company Name",
      "referral_contact": "שם איש הקשר",
      "referral_type": "איש קשר אישי"
    }
  ]
  ```
  המיפוי נשמר אך ורק ב-`localStorage` בדפדפן שלך ואינו עולה ל-GitHub, כך שתוכל לראות את שמות אנשי הקשר שלך על כל משרה מבלי לחשוף מידע פרטי במאגר ציבורי.
* **קובץ אקסל יומי:** בסיום כל ריצה ב-**Actions**, ניתן להיכנס לריצה האחרונה ולהוריד מתחתית העמוד (תחת **Artifacts**) את הקובץ `daily-jobs-excel`.

</details>

<details>
<summary><b>אם משהו לא עובד</b></summary>

* **הריצה נכשלת בשלב שמירת הנתונים (push):** ב-Fork היכנסו ל-**Settings** ← **Actions** ← **General** ← **Workflow permissions**, סמנו **Read and write permissions** ולחצו **Save**.
* **הלוח מציג "לא נמצא קובץ seen_jobs.json":** הריצה הראשונה עוד לא הסתיימה. בדקו בלשונית **Actions**.
* **אין משרות חדשות כבר כמה ימים:** בדקו בלשונית **Actions** שהריצות מצליחות, ושהסוד `GEMINI_API_KEY` קיים.

</details>

<details>
<summary><b>פקודות לסוכן AI ולעבודה מקומית</b></summary>

```bash
python job_agent.py sync --days 14          # משרות שהסורק בענן כבר אישר (מענף data)
python job_agent.py crawl --limit 30        # סריקה מקומית ללא Gemini: הסוכן הוא השופט
python job_agent.py import jobs.jsonl --source whatsapp   # משרות ממקור אחר
python job_agent.py list --status new
python job_agent.py show <id> --fetch       # הטקסט המלא של המשרה
python job_agent.py mark <id> --status relevant --score 80 --note "..."
```

* כל המידע האישי נשמר מקומית בלבד: תור הסקירה ב-`.job_agent/` והפרופיל שלך ב-`candidate_profile.local.md` (שניהם ב-`.gitignore`). התחל מהתבנית `candidate_profile.example.md`.
* ב-Claude Code, ה-skill שבתיקייה `.claude/skills/find-jobs` מגדיר את התהליך המלא: איסוף, סינון, דירוג מול הפרופיל, והעברת המשרות הרלוונטיות ל-skill של התאמת קורות חיים (אם מותקן).
* `job_crawler.py --judge external` מריץ את שלבי הסריקה והסינון הדטרמיניסטי בלבד וכותב את המועמדים עם הטקסט המלא לקובץ JSON. ברירת המחדל (`--judge gemini`) לא השתנתה.
* **סקירה אוטומטית:** ב-Claude Code אפשר להגדיר משימה מתוזמנת (למשל 4 פעמים ביום) עם ההוראה "תמצא לי משרות חדשות; אם אין, תענה רק 'אין משרות חדשות'". ריצה בלי משרות חדשות עולה מעט מאוד.

1. שכפול המאגר והתקנת התלויות:
```bash
git clone https://github.com/<your-username>/tech-job-tracker-Israel.git
cd tech-job-tracker-Israel
pip install -r requirements.txt
playwright install chromium
```

2. יצירת קובץ `.env` על בסיס `.env.example` עם מפתח ה-Gemini שלך:
```env
GEMINI_API_KEY="your-free-gemini-api-key"
```

3. התאמת `config.json` (במידת הצורך) והפעלת הסורק:
```bash
python job_crawler.py
```

</details>

<details>
<summary><b>מבנה הקבצים</b></summary>

* `config.json` — קובץ הגדרות הדרישות (שנות ניסיון, תפקידים, מיקום).
* `job_crawler.py` — מנוע הסריקה המקבילי והסינון מול Gemini AI.
* `index.html` — ממשק הווב האינטראקטיבי למעקב אחר משרות וטעינת רפרלים מקומית.
* `seen_jobs.json` — מאגר המשרות שאותרו (מתעדכן אוטומטית על ידי הבוט).
* `companies_registry_public.json` — רשימת החברות והקישורים לעמודי הקריירה.
* `.env.example` — קובץ תבנית למשתני הסביבה להרצה מקומית.
* `.github/workflows/job_crawler.yml` — הגדרת התזמון האוטומטי ב-GitHub Actions (4 פעמים ביום).
* `whatsapp/` — סוכן הוואטסאפ (ראו [whatsapp/README.md](whatsapp/README.md)).
* `job_agent.py` — תור הסקירה האישי שסוכן ה-AI עובד מולו.

</details>
