#!/usr/bin/env python3
"""
Job review queue for AI agents (Claude Code, etc.) and humans.

The crawler finds jobs; this tool keeps one local review queue so an agent can
read each posting, judge it against the user's own profile, and remember the
decision between sessions. All state lives in `.job_agent/` (git-ignored), so
nothing personal is ever committed to the public repository.

Sources that feed the queue:
  sync    jobs already approved by the cloud crawler (the `data` branch)
  crawl   a local crawl with no Gemini key: every pre-filtered candidate,
          with its full job text, for the agent to judge itself
  import  any JSON / JSONL list of jobs (e.g. from a WhatsApp or e-mail scanner)
  enrich  fill HireMe teasers with the full posting and the employer's name

Typical agent loop:
  python job_agent.py sync
  python job_agent.py list --status new
  python job_agent.py show <id> --fetch
  python job_agent.py mark <id> --status relevant --score 80 --note "..."
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(BASE_DIR, ".job_agent")
QUEUE_FILE = os.path.join(STATE_DIR, "queue.json")
CLOUD_SEEN_FILE = os.path.join(STATE_DIR, "cloud_seen_jobs.json")
CRAWL_OUT_FILE = os.path.join(STATE_DIR, "crawl_candidates.json")
SOURCES_FILE = os.path.join(STATE_DIR, "import_sources.json")
BUILTIN_SOURCES = {"whatsapp": os.path.join(BASE_DIR, "whatsapp", "jobs_inbox.jsonl")}

# Private referral map (git-ignored). Same lookup order as the crawler.
REFERRAL_FILES = [
    os.path.join(BASE_DIR, "master_companies_with_referrals.json"),
    os.path.join(BASE_DIR, "master_companies.json"),
]
NO_REFERRAL_MARKERS = ("ללא רפרל", "הגשה ישירה")

STATUSES = ["new", "relevant", "maybe", "rejected", "cv_ready", "applied", "closed"]
OPEN_STATUSES = {"new", "relevant", "maybe"}


def _now():
    return datetime.now(timezone.utc).isoformat()


def _load(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


def load_queue():
    data = _load(QUEUE_FILE, {"jobs": {}})
    data.setdefault("jobs", {})
    return data


def save_queue(queue):
    _save(QUEUE_FILE, queue)


def job_id(company, title, url, text=""):
    # Same hash as the crawler so cloud, local and imported records de-duplicate.
    from job_crawler import compute_job_hash
    if url:
        return compute_job_hash(company or "", title or "", url)
    import hashlib
    return hashlib.sha256(f"text::{(company or '').lower()}::{text.strip().lower()}".encode()).hexdigest()[:16]


def upsert(queue, record, source):
    """Add a job if it is new; never overwrite a review decision."""
    jid = record.get("hash") or job_id(
        record.get("company", ""), record.get("title", ""), record.get("url", ""),
        record.get("requirements_text", "") or record.get("text", ""),
    )
    existing = queue["jobs"].get(jid)
    if existing:
        sources = set(existing.get("sources", []))
        sources.add(source)
        existing["sources"] = sorted(sources)
        # Fill gaps (e.g. job text) without touching review fields.
        for key in ("requirements_text", "page_location", "location", "experience"):
            if record.get(key) and not existing.get(key):
                existing[key] = record[key]
        return jid, False
    queue["jobs"][jid] = {
        "id": jid,
        "company": record.get("company", "") or "Unknown",
        "title": record.get("title", "") or "Untitled",
        "url": record.get("url", ""),
        "location": record.get("location") or record.get("page_location") or "",
        "experience": record.get("experience", ""),
        "referral_contact": record.get("referral_contact", ""),
        "requirements_text": record.get("requirements_text", "") or record.get("text", ""),
        "discovered_at": record.get("discovered_at") or _now(),
        "added_at": _now(),
        "sources": [source],
        "status": "new",
        "score": None,
        "note": record.get("note", "") or "",
        "reviewed_at": None,
    }
    return jid, True


def _norm_company(name):
    return "".join(ch for ch in str(name or "").lower() if ch.isalnum())


_REFERRALS = None


def referral_for(company):
    """Look up the user's referral contact for a company from the private registry, at read time."""
    global _REFERRALS
    if _REFERRALS is None:
        _REFERRALS = {}
        for path in REFERRAL_FILES:
            if os.path.exists(path):
                for c in _load(path, []):
                    contact = str(c.get("referral_contact", "")).strip()
                    if contact and not any(m in contact for m in NO_REFERRAL_MARKERS):
                        _REFERRALS[_norm_company(c.get("name"))] = {
                            "contact": contact,
                            "type": str(c.get("referral_type", "")).strip(),
                        }
                break
    return _REFERRALS.get(_norm_company(company))


def referral_text(company):
    ref = referral_for(company)
    if not ref:
        return "none (apply directly)"
    return f"{ref['contact']} ({ref['type']})" if ref["type"] else ref["contact"]


# --- commands ---------------------------------------------------------------

def cmd_sync(args):
    """Pull jobs the cloud crawler approved (seen_jobs.json on the data branch)."""
    if args.file:
        jobs = _load(args.file, [])
    else:
        try:
            subprocess.run(["git", "fetch", "--quiet", args.remote, args.branch], cwd=BASE_DIR, check=True)
            raw = subprocess.run(
                ["git", "show", f"{args.remote}/{args.branch}:seen_jobs.json"],
                cwd=BASE_DIR, check=True, capture_output=True, text=True,
            ).stdout
        except subprocess.CalledProcessError as exc:
            sys.exit(f"Could not read seen_jobs.json from {args.remote}/{args.branch}: {exc}")
        jobs = json.loads(raw)
        _save(CLOUD_SEEN_FILE, jobs)
    queue = load_queue()
    cutoff = None
    if args.days:
        cutoff = datetime.now(timezone.utc) - timedelta(days=args.days)
    added = 0
    for job in jobs:
        if cutoff:
            try:
                ts = datetime.fromisoformat(str(job.get("discovered_at", "")).replace("Z", "+00:00"))
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=timezone.utc)
                if ts < cutoff:
                    continue
            except ValueError:
                pass
        _, is_new = upsert(queue, job, "cloud")
        added += is_new
    save_queue(queue)
    print(f"Synced {len(jobs)} cloud job(s); {added} new in queue.")


def cmd_crawl(args):
    """Run the crawler locally without Gemini and queue every pre-filtered candidate."""
    seen = CLOUD_SEEN_FILE if os.path.exists(CLOUD_SEEN_FILE) else os.path.join(BASE_DIR, "seen_jobs.json")
    crawler_args = [
        sys.executable, os.path.join(BASE_DIR, "job_crawler.py"),
        "--judge", "external", "--candidates-out", CRAWL_OUT_FILE, "--seen-file", seen,
    ]
    if args.companies:
        crawler_args += ["--companies", args.companies]
    if args.limit:
        crawler_args += ["--limit", str(args.limit)]
    log_path = os.path.join(STATE_DIR, "last_crawl.log")
    os.makedirs(STATE_DIR, exist_ok=True)
    print(f"Crawling (log: {log_path}) ...")
    with open(log_path, "w", encoding="utf-8") as log:
        result = subprocess.run(crawler_args, cwd=BASE_DIR, stdout=log, stderr=subprocess.STDOUT)
    if result.returncode != 0:
        sys.exit(f"Crawler failed (exit {result.returncode}); see {log_path}")
    _import_crawl_output(CRAWL_OUT_FILE)


def _import_crawl_output(path):
    payload = _load(path, {})
    queue = load_queue()
    added = 0
    for cand in payload.get("candidates", []):
        _, is_new = upsert(queue, cand, "local-crawl")
        added += is_new
    save_queue(queue)
    failed = payload.get("failed_companies", [])
    print(
        f"Crawled {payload.get('companies_crawled', 0)} companies: "
        f"{len(payload.get('candidates', []))} candidate(s), {added} new in queue, "
        f"{len(failed)} company page(s) could not be read."
    )


def cmd_import(args):
    """Import jobs from another source. Accepts a JSON list, {"jobs": [...]}, or JSONL.

    Every imported file is remembered, so `import --all` re-reads all of them later
    (imports are idempotent: known jobs keep their review decision).
    """
    sources = _load(SOURCES_FILE, {})
    if args.all:
        # The WhatsApp agent in this repo writes here; pick it up without any setup.
        for label, path in BUILTIN_SOURCES.items():
            if label not in sources and os.path.exists(path):
                sources[label] = path
        if not sources:
            sys.exit("No remembered sources yet. Import a file once with --source <label>.")
        for label, path in sources.items():
            if os.path.exists(path):
                _import_file(path, label)
            else:
                print(f"!! {label}: {path} not found")
        return
    if not args.file:
        sys.exit("Give a file to import, or --all.")
    path = os.path.abspath(args.file)
    sources[args.source] = path
    _save(SOURCES_FILE, sources)
    _import_file(path, args.source)


def _import_file(path, source):
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    try:
        data = json.loads(raw)
        items = data.get("jobs", data.get("candidates", [data])) if isinstance(data, dict) else data
    except json.JSONDecodeError:
        items = [json.loads(line) for line in raw.splitlines() if line.strip()]
    queue = load_queue()
    added = 0
    for item in items:
        if not (item.get("url") or item.get("text") or item.get("requirements_text")):
            continue
        _, is_new = upsert(queue, item, source)
        added += is_new
    save_queue(queue)
    print(f"Imported {len(items)} item(s) from {source}; {added} new in queue.")


def _filtered(queue, args):
    jobs = list(queue["jobs"].values())
    if getattr(args, "status", None):
        wanted = set(args.status.split(","))
        if "open" in wanted:
            wanted |= OPEN_STATUSES
        jobs = [j for j in jobs if j["status"] in wanted]
    if getattr(args, "source", None):
        jobs = [j for j in jobs if args.source in j.get("sources", [])]
    if getattr(args, "days", None):
        cutoff = (datetime.now(timezone.utc) - timedelta(days=args.days)).isoformat()
        jobs = [j for j in jobs if (j.get("discovered_at") or "") >= cutoff]
    if getattr(args, "query", None):
        q = args.query.lower()
        jobs = [j for j in jobs if q in f"{j['company']} {j['title']}".lower()]
    jobs.sort(key=lambda j: j.get("discovered_at") or "", reverse=True)
    return jobs


def cmd_list(args):
    jobs = _filtered(load_queue(), args)
    if args.limit:
        jobs = jobs[: args.limit]
    if args.json:
        print(json.dumps(
            [{**{k: j[k] for k in ("id", "company", "title", "location", "status", "score", "url")},
              "referral": referral_text(j["company"])} for j in jobs],
            ensure_ascii=False, indent=1,
        ))
        return
    for j in jobs:
        score = "" if j.get("score") is None else f" {j['score']}%"
        text = "T" if j.get("requirements_text") else "-"
        ref = " | ref: " + referral_for(j["company"])["contact"] if referral_for(j["company"]) else ""
        print(f"{j['id']} [{j['status']}{score}] {text} {j['company']} | {j['title']} | {j.get('location','')}{ref} | {j['url']}")
    print(f"-- {len(jobs)} job(s). T = job text cached (use `show <id> --fetch` to fetch it).")


def _fetch_text(job):
    from job_crawler import fetch_job_details, fetch_missing_details_with_playwright, has_meaningful_job_details
    fetched = fetch_job_details({"company": job["company"], "title": job["title"], "url": job["url"],
                                 "requirements_text": job.get("requirements_text", "")})
    if not has_meaningful_job_details(fetched.get("requirements_text", "")):
        fetched = fetch_missing_details_with_playwright([fetched], max_pages=1)[0]
    return fetched.get("requirements_text", ""), fetched.get("page_location", "Unspecified")


# --- HireMe (hiremetech.com) -------------------------------------------------
# WhatsApp posts from HireMe carry only a teaser, and the web page hides the
# employer field. The site's own JSON endpoint returns the full posting, and
# the employer's name is usually written in the description itself.
HIREME_JOB_RE = re.compile(r"hiremetech\.com/job/(\d+)")
HIREME_API = "https://hiremetech.com/api/jobs/{}"
UNKNOWN_COMPANIES = {"", "unknown", "company", "n/a"}
_NAME = r"[A-Za-z][\w.&'\-]*(?: [A-Z][\w.&'\-]*){0,2}"
_NOT_NAMES = {"us", "the", "this", "our", "you", "me", "we", "it", "position", "role", "job", "company"}
_COMPANY_PATTERNS = [
    re.compile(r"\|\s*(" + _NAME + r")\s+About\s+\1\b"),          # "Title | YESOD  About YESOD"
    re.compile(r"\bAbout (" + _NAME + r")\b"),                      # "About Earnix"
    re.compile(r"^\s*(?:Position_Intro:\s*)?(" + _NAME + r")(?:, (?:an?|the) | is (?:the|an?) )"),  # "inManage, a ..." / "Earnix is the ..."
]


def guess_company(*texts):
    """Best-effort employer name from posting text; '' when unsure."""
    for pattern in _COMPANY_PATTERNS:
        for text in texts:
            # the "^" pattern looks at each line's start, the others at the whole text
            chunks = (text or "").splitlines() if pattern.pattern.startswith("^") else [text or ""]
            for chunk in chunks:
                m = pattern.search(chunk)
                if not m:
                    continue
                name = m.group(1).strip()
                # a brand name starts uppercase or has an inner capital ("inManage")
                if name.split()[0].lower() not in _NOT_NAMES and (name[0].isupper() or any(c.isupper() for c in name[1:])):
                    return name
    return ""


def fetch_hireme(url, timeout=20):
    """Full posting from HireMe's JSON endpoint, or None if the link is not a HireMe job."""
    m = HIREME_JOB_RE.search(url or "")
    if not m:
        return None
    req = urllib.request.Request(HIREME_API.format(m.group(1)),
                                 headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.load(resp)
    job = data.get("job", data)
    loc = job.get("location") or {}
    basic = loc.get("basic", {}) if isinstance(loc, dict) else {}
    model = (loc.get("work_model") or {}).get("display_tag", "") if isinstance(loc, dict) else ""
    exp = job.get("experience") or {}
    years = ""
    if isinstance(exp, dict) and (exp.get("min_years") is not None or exp.get("max_years") is not None):
        lo, hi = exp.get("min_years"), exp.get("max_years")
        years = f"{lo or 0}-{hi} years" if hi is not None else f"{lo}+ years"
    parts = [job.get(k) or "" for k in ("description", "requirements", "benefits")]
    text = "\n\n".join(p.strip() for p in parts if p and p.strip())
    company = (job.get("company_name") or (job.get("company") or {}).get("name") or "").strip()
    return {
        "company": company or guess_company(*parts),
        "location": ", ".join(x for x in (basic.get("display_name", ""), model) if x),
        "experience": years,
        "posted": job.get("posted_date", ""),
        "closed": bool(job.get("closure_reason")) or job.get("job_status") not in (None, "published"),
        "text": text,
    }


def enrich_job(job):
    """Fill a HireMe job's text, company, location and experience. Returns a short status line."""
    info = fetch_hireme(job.get("url"))
    if info is None:
        return None
    if info["text"]:
        job["requirements_text"] = info["text"]
    if info["company"] and (job.get("company") or "").strip().lower() in UNKNOWN_COMPANIES:
        job["company"] = info["company"]
    for key in ("location", "experience"):
        if info[key] and not job.get(key):
            job[key] = info[key]
    if info["posted"]:
        job["posted"] = info["posted"]
    job["hireme_enriched"] = _now()
    if info["closed"] and job.get("status") in OPEN_STATUSES:
        job["status"] = "closed"
        job["note"] = "closed on HireMe"
        job["reviewed_at"] = _now()
    return f"{job['company']} | {job.get('experience', '')} | posted {info['posted']}" + (" | CLOSED" if info["closed"] else "")


def cmd_enrich(args):
    queue = load_queue()
    if args.ids:
        jobs = [queue["jobs"][i] for i in args.ids if i in queue["jobs"]]
    else:
        jobs = [j for j in queue["jobs"].values() if j.get("status") == "new"
                and HIREME_JOB_RE.search(j.get("url") or "") and (args.refetch or not j.get("hireme_enriched"))]
    done = 0
    for n, job in enumerate(jobs):
        if n:
            time.sleep(args.delay)
        try:
            line = enrich_job(job)
        except Exception as exc:  # network / bad JSON: leave the job as it is
            print(f"!! {job['id']} {exc}")
            continue
        if line:
            done += 1
            print(f"{job['id']} {line}")
    save_queue(queue)
    print(f"-- enriched {done} HireMe job(s).")


def cmd_show(args):
    queue = load_queue()
    for jid in args.ids:
        job = queue["jobs"].get(jid)
        if not job:
            print(f"!! unknown id {jid}")
            continue
        if args.fetch and HIREME_JOB_RE.search(job.get("url") or "") and (args.refetch or not job.get("hireme_enriched")):
            try:
                enrich_job(job)
                save_queue(queue)
            except Exception as exc:
                print(f"!! HireMe fetch failed: {exc}")
        elif args.fetch and job.get("url") and (args.refetch or not job.get("requirements_text")):
            text, loc = _fetch_text(job)
            if text:
                job["requirements_text"] = text
            if loc and loc != "Unspecified" and not job.get("location"):
                job["location"] = loc
            save_queue(queue)
        text = job.get("requirements_text") or "(no job text cached; rerun with --fetch)"
        if args.max_chars:
            text = text[: args.max_chars]
        print(f"=== {job['id']} | {job['company']} | {job['title']}")
        print(f"url: {job['url']}\nlocation: {job.get('location','')}\nexperience: {job.get('experience','')}")
        print(f"referral: {referral_text(job['company'])}")
        print(f"status: {job['status']}  score: {job.get('score')}  sources: {','.join(job.get('sources', []))}")
        if job.get("note"):
            print(f"note: {job['note']}")
        print(text)
        print()


def cmd_mark(args):
    queue = load_queue()
    for jid in args.ids:
        job = queue["jobs"].get(jid)
        if not job:
            print(f"!! unknown id {jid}")
            continue
        job["status"] = args.status
        if getattr(args, "company", None):
            job["company"] = args.company
        if args.score is not None:
            job["score"] = args.score
        if args.note is not None:
            job["note"] = args.note
        job["reviewed_at"] = _now()
        print(f"{jid} -> {args.status}")
    save_queue(queue)


def cmd_stats(args):
    jobs = load_queue()["jobs"].values()
    counts = {}
    for j in jobs:
        counts[j["status"]] = counts.get(j["status"], 0) + 1
    print(json.dumps({"total": len(jobs), **counts}, indent=1))


def build_parser():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("sync", help="queue jobs approved by the cloud crawler")
    s.add_argument("--remote", default="origin")
    s.add_argument("--branch", default="data")
    s.add_argument("--file", help="read a local seen_jobs.json instead of the data branch")
    s.add_argument("--days", type=int, default=0, help="only jobs discovered in the last N days")
    s.set_defaults(func=cmd_sync)

    s = sub.add_parser("crawl", help="local crawl without Gemini; queue candidates for agent review")
    s.add_argument("--companies", default="", help="comma-separated name substrings")
    s.add_argument("--limit", type=int, default=0)
    s.set_defaults(func=cmd_crawl)

    s = sub.add_parser("import", help="import jobs from another source (JSON or JSONL)")
    s.add_argument("file", nargs="?")
    s.add_argument("--source", default="import", help="label, e.g. whatsapp")
    s.add_argument("--all", action="store_true", help="re-import every remembered source")
    s.set_defaults(func=cmd_import)

    s = sub.add_parser("list", help="list queued jobs")
    s.add_argument("--status", help=f"comma list of {STATUSES} or 'open'")
    s.add_argument("--source")
    s.add_argument("--days", type=int)
    s.add_argument("--query", help="substring in company/title")
    s.add_argument("--limit", type=int, default=0)
    s.add_argument("--json", action="store_true")
    s.set_defaults(func=cmd_list)

    s = sub.add_parser("show", help="print a job's full text")
    s.add_argument("ids", nargs="+")
    s.add_argument("--fetch", action="store_true", help="download the job page if no text is cached")
    s.add_argument("--refetch", action="store_true", help="with --fetch, download even if cached")
    s.add_argument("--max-chars", type=int, default=4000)
    s.set_defaults(func=cmd_show)

    s = sub.add_parser("enrich", help="fill HireMe jobs (text, company, experience) from the site's JSON")
    s.add_argument("ids", nargs="*", help="default: every new HireMe job not enriched yet")
    s.add_argument("--refetch", action="store_true")
    s.add_argument("--delay", type=float, default=1.5, help="seconds between requests")
    s.set_defaults(func=cmd_enrich)

    s = sub.add_parser("mark", help="record a review decision")
    s.add_argument("ids", nargs="+")
    s.add_argument("--status", required=True, choices=STATUSES)
    s.add_argument("--score", type=int)
    s.add_argument("--note")
    s.add_argument("--company", help="set the company (e.g. for WhatsApp posts) so its referral is found")
    s.set_defaults(func=cmd_mark)

    s = sub.add_parser("stats", help="count jobs per status")
    s.set_defaults(func=cmd_stats)
    return p


if __name__ == "__main__":
    parsed = build_parser().parse_args()
    parsed.func(parsed)
