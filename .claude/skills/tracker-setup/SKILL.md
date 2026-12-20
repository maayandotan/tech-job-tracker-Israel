---
name: tracker-setup
description: Set up this job tracker for the user (their own fork, Gemini key, cloud crawler, job board, search preferences). Use when the user asks to install or set up ("תתקין לי"), or when `job_agent.py sync` finds no data on the user's fork.
---

# Set up the tracker

The README section "התקנה" is the source of truth: walk the user through the same steps, in order,
doing with `gh` what you can. Speak the user's language and keep each step short.
Check `gh auth status` first; if it is not logged in, ask the user to run `gh auth login` in a terminal.

## 0. Make sure this is the user's own fork
`gh repo view --json owner,isFork,parent` and `gh api user -q .login`.
- **A fork owned by the user:** continue.
- **The original repo, owned by someone else** (the user cloned without forking): run `gh repo fork --remote`
  (creates the fork, makes it `origin`, keeps the original as `upstream`).
- **The original repo, owned by the user** (the maintainer): never change `config.json` here, it is the public
  default. Skip steps 2-4 and the config part of step 1.

## 1. What the user is looking for (recommended)
Ask briefly: roles, years of experience, student/graduate, anything to exclude. Save it as
`candidate_profile.local.md` (template `candidate_profile.example.md`, git-ignored; the find-jobs skill uses it).
If it differs from the defaults in `config.json` (`min_yoe`, `max_yoe`, `include_student_and_graduate`,
`target_roles`, `excluded_roles`), show the user the change, then commit it and push to their fork
(`chore: Personal search settings`). Nothing personal beyond these fields goes into `config.json`.
If the user is happy with the defaults, change nothing.

## 2. Gemini key (README step 2)
The user creates a free key at https://aistudio.google.com/apikey. Never ask for the key in this chat.
- If `whatsapp/.env` already has it: `grep -E '^GEMINI_API_KEY=' whatsapp/.env | cut -d= -f2- | gh secret set GEMINI_API_KEY`
  (never print the value).
- Otherwise ask the user to run `gh secret set GEMINI_API_KEY` in a terminal tab and paste the key there.
Check with `gh secret list`.

## 3. Crawler (README step 3)
`gh api -X PUT repos/{owner}/{repo}/actions/permissions -F enabled=true`, then
`gh workflow enable job_crawler.yml` and `gh workflow run job_crawler.yml`.
The first run takes ~10 minutes: follow it in the background (`gh run watch`) and continue meanwhile.
If it fails on push, the fix is in the README under "אם משהו לא עובד".

## 4. Job board (README step 4)
`gh api -X POST repos/{owner}/{repo}/pages -f "source[branch]=main" -f "source[path]=/"`
(an "already exists" error is fine). Give the user `https://<owner>.github.io/<repo>/`.

## 5. WhatsApp (optional)
Ask whether they are in WhatsApp job groups. If yes, follow the whatsapp-agent skill.

## 6. Done
When the first run has finished: `python3 job_agent.py sync --days 14`, then continue with the find-jobs skill.
Tell the user that from now on "תמצא לי משרות" is all they need.
