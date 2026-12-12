"""Verify that the login boundary protects web pages and API responses."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.auth import COOKIE, AuthStore, configure_login, store_credentials
from app.core.middleware import configure_middleware


class AuthTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.auth = AuthStore(self.root)
        self.password = 'sample-only-test-password'
        self.application = FastAPI()
        configure_middleware(self.application, self.auth)
        configure_login(self.application, self.auth)
        self.application.get('/')(lambda: {'private': True})
        self.application.get('/api/bourseyar')(lambda: {'private': True})
        self.client = TestClient(self.application, base_url='https://testserver', follow_redirects=False)
        self.addCleanup(self.client.close)
        self.origin = {'Origin': 'https://testserver'}

    def login(self, password=None):
        return self.client.post('/login', headers=self.origin,
                                data={'username': 'admin', 'password': password or self.password})

    def test_no_credentials_fails_closed_for_pages_docs_and_api(self):
        for path in ('/', '/docs', '/openapi.json'):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual((response.status_code, response.headers['location']), (303, '/login'))
        self.assertEqual(self.client.get('/api/bourseyar').status_code, 401)
        self.assertEqual(self.client.get('/login').status_code, 503)
        self.assertEqual(self.login().status_code, 503)

    def test_valid_cookie_opens_private_routes_and_logout_revokes_it(self):
        store_credentials(self.root, 'admin', self.password)
        self.assertNotIn(self.password, self.auth.credentials_path.read_text(encoding='utf-8'))
        self.assertEqual(self.client.get('/login').status_code, 200)
        self.assertEqual(self.login('incorrect').status_code, 401)

        response = self.login()
        self.assertEqual(response.status_code, 303)
        cookie_header = response.headers['set-cookie'].lower()
        for option in ('httponly', 'secure', 'samesite=strict'):
            self.assertIn(option, cookie_header)
        self.assertEqual(self.client.get('/api/bourseyar').json(), {'private': True})
        cookie = self.client.cookies.get(COOKIE)
        self.assertEqual(self.client.post('/logout', headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(self.client.post('/logout', headers=self.origin).status_code, 303)
        self.client.cookies.set(COOKIE, cookie)
        self.assertEqual(self.client.get('/api/bourseyar').status_code, 401)

    def test_failed_login_attempts_are_limited_across_stores(self):
        store_credentials(self.root, 'admin', self.password)
        worker = AuthStore(self.root)
        for _ in range(8):
            self.assertTrue(worker.reserve_attempt('testclient'))
        self.assertEqual(self.login().status_code, 429)

    def test_sessions_expire_and_credential_rotation_invalidates_prior_cookies(self):
        store_credentials(self.root, 'admin', self.password)
        self.assertEqual(self.login().status_code, 303)
        with closing(sqlite3.connect(self.auth.database)) as db, db:
            db.execute('UPDATE auth_sessions SET expires=0')
        self.assertEqual(self.client.get('/api/bourseyar').status_code, 401)
        self.assertEqual(self.login().status_code, 303)

        store_credentials(self.root, 'admin', 'new-sample-only-test-password')
        self.assertEqual(self.client.get('/api/bourseyar').status_code, 401)

    def test_remote_http_cannot_send_login_credentials(self):
        with TestClient(self.application, base_url='http://testserver', follow_redirects=False) as client:
            self.assertEqual(client.get('/login').status_code, 403)


if __name__ == '__main__':
    unittest.main()
