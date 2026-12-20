---
name: whatsapp-agent
description: Install, run or change the WhatsApp job agent in whatsapp/ (live alerts from WhatsApp job groups). Use when the user asks to set up WhatsApp, choose which groups to listen to, change where alerts go, or check why alerts stopped.
---

# WhatsApp job agent

Code in `whatsapp/`. Personal files there are git-ignored: `.env`, `wa_auth_session/`,
`groups.local.json`, `jobs_inbox.jsonl`, `sent_links.json`. Never commit them.

## First install
1. Check `node -v` is 20+. Run `npm install` in `whatsapp/`.
2. `npm run setup` needs the user's phone and keyboard (QR scan, then picking groups).
   Do not run it yourself: ask the user to run it in a terminal tab (`cd whatsapp && npm run setup`).
   It asks for a Gemini key and writes it to `.env`, links WhatsApp and saves the groups.
   Before that, help the user get a free key at https://aistudio.google.com/apikey.
   Never ask the user to paste the key into this chat: they paste it into `npm run setup`.
3. Start: `npm start`, or in the background `pm2 start agent.js --name wa-jobs` from `whatsapp/`.
   Ask before installing pm2 globally or running `pm2 startup`.

## How it decides
- `GEMINI_API_KEY` is needed for live alerts: Gemini reads each post (and job images) against `config.js`.
- Alerts go to the user's own WhatsApp chat ("message yourself"), with the poster's number when known.
- With no key there are no alerts; job-like posts are only saved for review. Recommend adding a key.
- Every post is also written to `whatsapp/jobs_inbox.jsonl`; `python job_agent.py import --all` picks it up
  (the find-jobs skill does this).

## Troubleshooting
- Logs: `pm2 logs wa-jobs` (or `~/.pm2/logs/wa-jobs-*.log`). The first log line shows groups, alert mode and filter.
- "logged out": delete `whatsapp/wa_auth_session/` and have the user run `npm run setup` again.
- Changing groups: stop the agent, the user runs `npm run setup`, start it again.
- Code changes take effect only after a restart (`pm2 restart wa-jobs`).
