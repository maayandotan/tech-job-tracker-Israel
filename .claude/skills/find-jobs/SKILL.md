---
name: find-jobs
description: Find and review job postings with this repo's crawler and review queue, judge each one against the user's own candidate profile, and hand the relevant ones to a CV-tailoring skill if one is installed. Use when the user asks to find jobs, review new jobs, check what the crawler found, or import jobs from another source (WhatsApp, e-mail, a list of links).
---

# Find jobs

This repo is public and shared. Everything personal (the profile, the review queue,
decisions, notes) stays in git-ignored local files. Never commit them, never write
personal details into tracked files, and never push from this workflow.

## Files
- `job_agent.py` - the review queue CLI. State lives in `.job_agent/queue.json`.
- `job_crawler.py --judge external` - local crawl with no Gemini key; `job_agent.py crawl` wraps it.
- `candidate_profile.local.md` - the user's profile (git-ignored). Template: `candidate_profile.example.md`.
- `master_companies_with_referrals.json` - optional private company list with the user's referral contacts
  (git-ignored). Never copy contact names into tracked files.
- `config.json` / `config.local.json` - the crawler's role and experience filters.

## Steps
0. **Set up first.** If the tracker is not set up yet (`sync` finds no data branch on `origin`), use the
   tracker-setup skill, then come back here.
1. **Profile.** Read `candidate_profile.local.md`. If it is missing, build it from
   `candidate_profile.example.md` with the user (or from a CV skill's data files if one is installed),
   save it as `candidate_profile.local.md`, and confirm it with the user before judging anything.
2. **Collect** (pick what the user asked for; default = `sync` plus `import --all`, which also picks up
   `whatsapp/jobs_inbox.jsonl` when the WhatsApp agent is installed):
   - `python3 job_agent.py sync --days 14` - jobs the cloud crawler already approved (fast, no scraping).
   - `python3 job_agent.py crawl` - full local crawl, ~5-15 min; run it in the background.
     Use `--companies "wix,monday"` or `--limit 30` for a quick run. No Gemini key needed: you are the judge.
   - `python3 job_agent.py import <file> --source whatsapp` - JSON list or JSONL with
     `company`, `title`, `url` and/or `text` per job. The path is remembered:
     later, `python3 job_agent.py import --all` re-reads every known source (safe to repeat).
     `python3 job_agent.py enrich` - fill HireMe (hiremetech.com) teasers from the site's JSON: full text,
     the employer guessed from the text, experience, and dead postings marked `closed`. No browser needed.
     Imported posts often have no company; infer it from the text and the link when reviewing,
     and record it with `mark <id> --company <name> ...` so `show` finds the referral.
3. **Triage cheaply.** `python3 job_agent.py list --status new`. Reject obvious misfits from the title
   alone (wrong field, senior, non-target location) in one `mark` call with several ids:
   `python3 job_agent.py mark <id> <id> --status rejected --note "senior title"`.
4. **Read the rest.** `python3 job_agent.py show <id> [<id> ...] --fetch` (job text is cached in the queue).
   Judge against the profile: must-haves met, years of experience, location, student vs. full-time,
   and anything listed under "Never" or "Deal-breakers" in the profile. A dead page or a closed posting is `closed`.
5. **Record every decision** so it is never reviewed twice:
   `python3 job_agent.py mark <id> --status relevant|maybe|rejected|closed --score NN --note "one line why"`.
   Score honestly: must-haves 60%, nice-to-haves 20%, seniority/years 20%.
6. **Report** to the user: a short table of `relevant` (and `maybe`) jobs, best first, with company, title,
   score, the main gap, the referral contact (`list` / `show` print it from the user's private,
   git-ignored `master_companies_with_referrals.json`; "none" means apply directly), and the link. Ask which ones to tailor a CV for, unless the user already said
   "make CVs for the relevant ones".
7. **Hand off.** For each job the user picks, if a CV-tailoring skill is available, invoke it with the
   job's full text (from `show`) plus the company, title and URL. Then
   `python3 job_agent.py mark <id> --status cv_ready`. If no such skill exists, just give the list.
   When the user says they applied, mark `applied`.

## Rules
- Never apply, send messages, or fill application forms on the user's behalf.
- Keep token use low: titles first, full text only for survivors, `--max-chars 2500` is usually enough.
- Jobs from the cloud were approved by Gemini; still check them against the personal profile.
- WhatsApp posts arrive whether or not Gemini approved them (note "Gemini: not forwarded"). Gemini only
  decides the live alert: judge every post yourself, and never reject one because of that note.
