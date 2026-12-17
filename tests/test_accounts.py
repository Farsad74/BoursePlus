import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from fastapi.testclient import TestClient
from app.main import create_app
from app.services.collector import Collector
from tests.test_bourseyar import equity, NOW

BASE = "https://testserver"
ADMIN = "admin@example.org"
PERSON = "person@example.org"
PW = "only-in-this-test"
API = "/api/bourseyar"


class AccountTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        env = patch.dict(os.environ, ADMIN_EMAIL=ADMIN, APP_URL=BASE)
        env.start()
        self.addCleanup(env.stop)
        self.mail = {}
        self.upstream = Mock()
        self.app = create_app(
            self.root,
            lambda: self.upstream,
            lambda: NOW,
            sender=lambda to, subject, text: self.mail.update(
                {to: text.splitlines()[-1]}
            ),
        )

    def client(self):
        c = TestClient(self.app, base_url=BASE, headers={"origin": BASE})
        self.addCleanup(c.close)
        return c

    def signup(self, email):
        c = self.client()
        self.assertEqual(
            c.post("/api/account/register", json={"email": email}).status_code, 200
        )
        data = dict(email=email, code=self.mail[email], password=PW)
        self.assertEqual(c.post("/api/account/verify", json=data).status_code, 200)
        self.assertEqual(c.post("/api/account/login", json=data).status_code, 200)
        return c

    def test_isolation(self):
        a, b = self.signup(ADMIN), self.signup(PERSON)
        self.assertIn("/admin", a.get("/dashboard").text)
        self.assertNotIn("/admin", b.get("/dashboard").text)
        self.assertEqual(b.get("/api/admin").status_code, 403)
        self.assertEqual(b.post("/api/admin/collection/start").status_code, 403)
        self.assertEqual(
            b.post(
                API + "/collection-interval", json={"interval_seconds": 5}
            ).status_code,
            403,
        )
        self.assertFalse(a.get("/api/admin").json()["enabled"])
        runtime = self.app.state.collector
        row = equity(123, 10000)
        row.update(
            l18="فولاد",
            l30="شرکت فولاد",
            pl=1000,
            pc=1000,
            pf=1000,
            py=1000,
            tmin=900,
            tmax=1100,
            pmin=900,
            pmax=1100,
            plp=0,
            time="10:00:00",
        )
        runtime.report, runtime.states = runtime.store.record(
            [row], NOW, NOW, 0.1, runtime.states
        )
        original = a.get(API).json()["settings"]
        changed = dict(original, drop_pct=6, holdings=[{"id": "123", "kind": "owned"}])
        changed["filters"] = [
            dict(id="mine", name="شخصی", enabled=True, expressions=["pl > 1"])
        ]
        result = b.post(API + "/settings", json=changed)
        self.assertEqual(result.status_code, 200, result.text[:250])
        self.assertEqual(b.post(API + "/settings", json=changed).status_code, 409)
        self.assertEqual(
            b.put(API + "/owned/123/note", json={"note": "private"}).status_code, 200
        )
        self.assertEqual(a.get(API + "/owned/123").status_code, 404)
        self.assertEqual(a.get(API).json()["settings"], original)
        self.assertEqual(
            b.get(API).json()["settings"]["holdings"][0]["note"], "private"
        )
        self.assertNotIn("شخصی", a.get(API + "/filter-history").text)
        self.assertIn("شخصی", b.get(API + "/filter-history").text)
        self.assertEqual(
            b.post(
                API + "/settings", json={**changed, "interval_seconds": 3}
            ).status_code,
            422,
        )
        self.assertFalse(runtime.enabled())
        self.assertTrue(a.post("/api/admin/collection/start").json()["enabled"])
        self.assertEqual(
            a.post(
                API + "/collection-interval", json={"interval_seconds": 8}
            ).status_code,
            200,
        )
        other = Collector(self.root, lambda: self.upstream, lambda: NOW, managed=True)
        self.assertTrue(other.enabled())
        self.assertEqual(other.collection_interval.interval_seconds, 8)
        self.assertFalse(a.post("/api/admin/collection/stop").json()["enabled"])
        self.assertFalse(other.enabled())
        from fastapi import HTTPException

        with self.assertRaises(HTTPException):
            other.fetch()
        self.upstream.fetch.assert_not_called()
        uid = next(
            u["id"] for u in a.get("/api/admin").json()["users"] if not u["admin"]
        )
        url = "/api/admin/users/" + uid + "/"
        self.assertTrue(a.post(url + "lock").is_success)
        self.assertEqual(b.get(API).status_code, 401)
        self.assertTrue(a.post(url + "unlock").is_success)
        self.assertEqual(b.get(API).status_code, 401)
        self.assertTrue(
            b.post(
                "/api/account/login", json=dict(email=PERSON, password=PW)
            ).is_success
        )
        self.assertTrue(a.post(url + "delete").is_success)
        self.assertEqual(b.get(API).status_code, 401)
        self.assertFalse((self.root / "profiles" / (uid + ".sqlite3")).exists())

    def test_reset(self):
        c = self.client()
        self.assertEqual(c.get("/").status_code, 200)
        self.assertEqual(c.get(API).status_code, 401)
        self.assertEqual(
            c.post(
                "/api/account/register",
                json={"email": PERSON},
                headers={"origin": "https://example.org"},
            ).status_code,
            403,
        )
        c = self.signup(PERSON)
        self.assertTrue(
            c.post("/api/account/forgot", json={"email": PERSON}).is_success
        )
        data = dict(
            email=PERSON, code=self.mail[PERSON].split("#reset=")[1], password=PW + "2"
        )
        self.assertTrue(c.post("/api/account/reset", json=data).is_success)
        self.assertEqual(c.get(API).status_code, 401)
        self.assertEqual(c.post("/api/account/reset", json=data).status_code, 400)
        self.assertEqual(
            c.post("/api/account/login", json=dict(data, password=PW)).status_code, 401
        )
        self.assertTrue(c.post("/api/account/login", json=data).is_success)

    def test_one_capture_for_two_workers_and_private_activity(self):
        import json
        from fastapi import HTTPException
        from app.services.personal import process_activity

        a, b = self.signup(ADMIN), self.signup(PERSON)
        a.post("/api/admin/collection/start")
        first = self.app.state.collector
        second = Collector(self.root, lambda: self.upstream, lambda: NOW, managed=True)
        changed = dict(
            filters=[dict(id="mine", name="شخصی", enabled=True, expressions=["pl > 1"])]
        )
        self.assertTrue(b.post(API + "/settings", json=changed).is_success)
        raw = dict(
            equity(123, 15000),
            l18="فولاد",
            l30="فولاد مبارکه",
            pl=1025,
            pc=1000,
            pf=1000,
            py=1000,
            tmin=900,
            tmax=1100,
            time="10:00:00",
        )
        self.upstream.fetch.return_value = json.dumps([raw]).encode()
        first.fetch()
        with self.assertRaises(HTTPException):
            second.fetch()
        self.upstream.fetch.assert_called_once()
        process_activity(first, *first.jobs.get_nowait())
        self.assertIn("شخصی", b.get(API + "/filter-history").text)
        self.assertNotIn("شخصی", a.get(API + "/filter-history").text)
        self.assertTrue(b.put("/api/preferences/sound/match/true").is_success)
        self.assertIn('data-sounds="match"', b.get("/dashboard").text)
        self.assertNotIn('data-sounds="match"', a.get("/dashboard").text)
        profile = b.get(API).json()["settings"]
        profile.update(
            groups={"123": "فلزات"}, holdings=[{"id": "123"}], min_scan_volume=10000
        )
        result = b.post(API + "/settings", json=profile).json()
        self.assertEqual(result["settings"]["groups"], {"123": "فلزات"})
        self.assertEqual(result["filter_matches"], [])
        self.assertEqual(a.get(API).json()["settings"]["groups"], {})
        self.upstream.fetch.assert_called_once()

    def test_expired_code_and_failure_cleanup(self):
        import sqlite3

        c = self.client()
        body = dict(email=PERSON)
        c.post("/api/account/register", json=body)
        with sqlite3.connect(self.root / "accounts.sqlite3") as db:
            db.execute("UPDATE challenges SET expires=0")
        self.assertEqual(
            c.post(
                "/api/account/verify",
                json=dict(body, password=PW, code=self.mail[PERSON]),
            ).status_code,
            400,
        )
        broken = create_app(self.root, sender=Mock(side_effect=OSError("private")))
        with TestClient(broken, base_url=BASE, headers={"origin": BASE}) as other:
            result = other.post("/api/account/register", json=body)
            self.assertTrue(result.is_success)
        with sqlite3.connect(self.root / "accounts.sqlite3") as db:
            self.assertEqual(
                db.execute("SELECT count(*) FROM challenges").fetchone()[0], 0
            )
            self.assertEqual(
                db.execute(
                    "SELECT state FROM deliveries WHERE ref=?", (result.json()["ref"],)
                ).fetchone()[0],
                "failed OSError",
            )
