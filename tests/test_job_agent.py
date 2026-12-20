import json
import os
import tempfile
import unittest
from types import SimpleNamespace
import unittest.mock
from unittest.mock import patch

import job_agent
import job_crawler


class JobAgentQueueTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = self.tmp.name
        self.patches = [
            patch.object(job_agent, "STATE_DIR", self.state_dir),
            patch.object(job_agent, "QUEUE_FILE", os.path.join(self.state_dir, "queue.json")),
            patch.object(job_agent, "CLOUD_SEEN_FILE", os.path.join(self.state_dir, "cloud.json")),
            patch.object(job_agent, "BUILTIN_SOURCES", {"whatsapp": os.path.join(self.state_dir, "inbox.jsonl")}),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_upsert_uses_crawler_hash_and_keeps_review_decision(self):
        queue = {"jobs": {}}
        job = {"company": "Acme", "title": "Junior Developer", "url": "https://acme.com/jobs/1"}
        jid, is_new = job_agent.upsert(queue, job, "cloud")
        self.assertTrue(is_new)
        self.assertEqual(jid, job_crawler.compute_job_hash("Acme", "Junior Developer", "https://acme.com/jobs/1"))

        queue["jobs"][jid]["status"] = "rejected"
        _, is_new = job_agent.upsert(queue, {**job, "requirements_text": "Python"}, "local-crawl")
        self.assertFalse(is_new)
        self.assertEqual(queue["jobs"][jid]["status"], "rejected")
        self.assertEqual(queue["jobs"][jid]["sources"], ["cloud", "local-crawl"])
        self.assertEqual(queue["jobs"][jid]["requirements_text"], "Python")

    def test_import_accepts_jsonl_without_url(self):
        path = os.path.join(self.state_dir, "wa.jsonl")
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"company": "X", "title": "Data Analyst", "text": "Looking for a junior"}) + "\n")
            f.write(json.dumps({"title": "no content"}) + "\n")
        with patch.object(job_agent, "SOURCES_FILE", os.path.join(self.state_dir, "sources.json")):
            job_agent.cmd_import(SimpleNamespace(file=path, source="whatsapp", all=False))
            job_agent.cmd_import(SimpleNamespace(file=None, source="import", all=True))
        jobs = list(job_agent.load_queue()["jobs"].values())
        self.assertEqual(len(jobs), 1)
        self.assertEqual(jobs[0]["sources"], ["whatsapp"])
        self.assertEqual(jobs[0]["requirements_text"], "Looking for a junior")

    def test_import_all_finds_the_whatsapp_inbox_without_setup(self):
        with open(os.path.join(self.state_dir, "inbox.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({"title": "Junior Dev", "text": "Hiring a junior"}) + "\n")
        with patch.object(job_agent, "SOURCES_FILE", os.path.join(self.state_dir, "sources.json")):
            job_agent.cmd_import(SimpleNamespace(file=None, source="import", all=True))
        jobs = list(job_agent.load_queue()["jobs"].values())
        self.assertEqual([j["sources"] for j in jobs], [["whatsapp"]])

    def test_sync_from_file_and_mark(self):
        seen = os.path.join(self.state_dir, "seen.json")
        with open(seen, "w", encoding="utf-8") as f:
            json.dump([{"company": "A", "title": "Junior Backend Engineer", "url": "https://a.io/j/1",
                        "discovered_at": "2026-12-01T00:00:00+00:00"}], f)
        job_agent.cmd_sync(SimpleNamespace(file=seen, days=0, remote="origin", branch="data"))
        jid = next(iter(job_agent.load_queue()["jobs"]))
        job_agent.cmd_mark(SimpleNamespace(ids=[jid], status="relevant", score=80, note="good fit"))
        job = job_agent.load_queue()["jobs"][jid]
        self.assertEqual((job["status"], job["score"], job["note"]), ("relevant", 80, "good fit"))


class ReferralLookupTests(unittest.TestCase):
    def test_referral_lookup_ignores_direct_apply_and_normalizes_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "master.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump([
                    {"name": "Monday.com", "referral_contact": "Dana", "referral_type": "personal"},
                    {"name": "Acme", "referral_contact": "הגשה ישירה באתר (ללא רפרל)"},
                ], f, ensure_ascii=False)
            with patch.object(job_agent, "REFERRAL_FILES", [path]), patch.object(job_agent, "_REFERRALS", None):
                self.assertEqual(job_agent.referral_text("monday com"), "Dana (personal)")
                self.assertIsNone(job_agent.referral_for("Acme"))
                self.assertEqual(job_agent.referral_text("Unknown"), "none (apply directly)")


class ExternalJudgeCrawlTests(unittest.TestCase):
    def test_closed_posting_detection(self):
        self.assertTrue(job_crawler.is_closed_posting("משרות\nהמשרה כבר לא פתוחה\nחזרה לרשימת המשרות"))
        self.assertTrue(job_crawler.is_closed_posting("Oops... Page not found"))
        self.assertTrue(job_crawler.is_closed_posting("This job is no longer available."))
        self.assertFalse(job_crawler.is_closed_posting("Requirements: B.Sc. in CS. We are open to fresh graduates."))

    def test_select_companies_filters_by_substring_and_limit(self):
        companies = [{"name": "Wix"}, {"name": "Monday.com"}, {"name": "WalkMe"}]
        self.assertEqual(
            [c["name"] for c in job_crawler.select_companies(companies, "wix, walk")],
            ["Wix", "WalkMe"],
        )
        self.assertEqual(len(job_crawler.select_companies(companies, "", 2)), 2)

    def test_external_mode_skips_gemini_and_writes_candidates(self):
        candidate = {
            "company": "Acme",
            "title": "Junior Software Engineer",
            "url": "https://acme.com/jobs/1",
            "requirements_text": (
                "About the role: build backend services. Requirements: B.Sc. in Computer Science, "
                "strong Python skills, 0-2 years of experience. Location: Tel Aviv, Israel. "
                "Nice to have: Docker and AWS."
            ),
            "page_location": "Tel Aviv, Israel",
        }
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "out.json")
            seen = os.path.join(tmp, "seen.json")
            with patch.object(job_crawler, "load_json", side_effect=lambda path, default: (
                [{"name": "Acme", "career_url": "https://acme.com/careers"}]
                if path == job_crawler.MASTER_FILE else default
            )), patch.object(job_crawler, "scrape_single_company", return_value=(
                "Acme", True, [candidate], "ok", {"name": "Acme"}, "ats_api"
            )), patch.object(job_crawler, "scrape_spa_with_playwright", side_effect=lambda f, c, diagnostics=None: ([], f)), \
                patch.object(job_crawler, "fetch_job_details", side_effect=lambda j: j), \
                patch.object(job_crawler, "fetch_missing_details_with_playwright", side_effect=lambda j, **k: j), \
                patch.object(job_crawler, "test_gemini_preflight") as preflight, \
                patch.object(job_crawler, "batch_verify_jobs_with_ai") as gemini, \
                patch.object(job_crawler, "BASE_DIR", tmp):
                result = job_crawler.main(["--judge", "external", "--candidates-out", out, "--seen-file", seen])

            preflight.assert_not_called()
            gemini.assert_not_called()
            self.assertFalse(os.path.exists(seen))
            self.assertEqual(len(result["candidates"]), 1)
            with open(out, encoding="utf-8") as f:
                written = json.load(f)
            self.assertEqual(written["candidates"][0]["title"], "Junior Software Engineer")
            self.assertTrue(written["candidates"][0]["has_job_details"])


class HireMeEnrichTests(unittest.TestCase):
    def test_guess_company_patterns(self):
        g = job_agent.guess_company
        self.assertEqual(g("Full Stack & AI Developer | YESOD  About YESOD YESOD is an early-stage startup"), "YESOD")
        self.assertEqual(g("Great team.\nAbout Acme Labs\nWe build things"), "Acme Labs")
        self.assertEqual(g("inManage, a software development company, is hiring"), "inManage")
        self.assertEqual(g("", "Position_Intro: Earnix is the first AI company"), "Earnix")

    def test_guess_company_ignores_generic_text(self):
        g = job_agent.guess_company
        self.assertEqual(g("About the role\nBringing a proactive mindset is a must."), "")
        self.assertEqual(g("About Us\nA leading technology company is looking for a developer."), "")

    def test_enrich_fills_teaser_and_closes_dead_posting(self):
        payload = {"job": {
            "company_name": "", "company": {"name": ""},
            "description": "Acme, a robotics company, is hiring.", "requirements": "Python", "benefits": None,
            "location": {"basic": {"display_name": "Haifa, Israel"}, "work_model": {"display_tag": "Hybrid"}},
            "experience": {"min_years": None, "max_years": 2}, "posted_date": "2026-12-16",
            "closure_reason": "closed", "job_status": "published",
        }}
        job = {"id": "x", "company": "Unknown", "url": "https://hiremetech.com/job/123?utm=1",
               "requirements_text": "teaser", "status": "new"}
        resp = unittest.mock.MagicMock()
        resp.__enter__.return_value = resp
        with patch.object(job_agent.urllib.request, "urlopen", return_value=resp), \
                patch.object(job_agent.json, "load", return_value=payload):
            job_agent.enrich_job(job)
        self.assertEqual(job["company"], "Acme")
        self.assertIn("Python", job["requirements_text"])
        self.assertEqual(job["location"], "Haifa, Israel, Hybrid")
        self.assertEqual(job["experience"], "0-2 years")
        self.assertEqual(job["status"], "closed")

    def test_non_hireme_url_is_skipped(self):
        self.assertIsNone(job_agent.fetch_hireme("https://jobs.lever.co/acme/1"))


if __name__ == "__main__":
    unittest.main()
