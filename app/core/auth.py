"""Password verification and private sessions shared by all web workers."""

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import tempfile
from contextlib import closing
from dataclasses import dataclass
from getpass import getpass
from pathlib import Path
from threading import Lock
from time import time
from urllib.parse import parse_qs

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from starlette.concurrency import run_in_threadpool

from app.core.templates import render_page

COOKIE = '__Host-bourseyar_session'
LOCAL_COOKIE = 'bourseyar_session'
SESSION_SECONDS = 8 * 60 * 60
ATTEMPT_WINDOW = 5 * 60
PASSWORD_ROUNDS = 600_000
TOKEN_PATTERN = re.compile(r'[A-Za-z0-9_-]{43}\.[0-9a-f]{64}')
MAX_LOGIN_BODY = 4096


def _password_hash(password, salt):
    return hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, PASSWORD_ROUNDS)


@dataclass(frozen=True)
class Credentials:
    username: str
    salt: bytes
    digest: bytes
    session_key: bytes

    def accepts(self, username, password):
        valid_name = hmac.compare_digest(username.encode('utf-8'), self.username.encode('utf-8'))
        valid_password = hmac.compare_digest(_password_hash(password, self.salt), self.digest)
        return valid_name and valid_password


def store_credentials(root, username, password):
    """Atomically replace the verifier and invalidate existing session signatures."""
    if not 1 <= len(username) <= 64 or not 12 <= len(password) <= 256:
        raise ValueError('نام کاربری باید ۱ تا ۶۴ و گذرواژه ۱۲ تا ۲۵۶ نویسه داشته باشد.')
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    salt = secrets.token_bytes(16)
    value = {
        'username': username,
        'salt': salt.hex(),
        'digest': _password_hash(password, salt).hex(),
        'session_key': secrets.token_hex(32),
    }
    with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=root, delete=False) as handle:
        temporary = Path(handle.name)
        json.dump(value, handle, ensure_ascii=False)
    try:
        os.replace(temporary, root / 'auth.json')
    finally:
        temporary.unlink(missing_ok=True)


class AuthStore:
    def __init__(self, root):
        self.root = Path(root)
        self.credentials_path = self.root / 'auth.json'
        self.database = self.root / 'auth.sqlite3'
        self._schema_ready = False
        self._schema_lock = Lock()

    def connect(self):
        if self._schema_ready:
            return sqlite3.connect(self.database, timeout=5)
        with self._schema_lock:
            self.root.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(self.database, timeout=5)
            try:
                if not self._schema_ready:
                    db.executescript('''
                        CREATE TABLE IF NOT EXISTS auth_sessions (
                            token_hash TEXT PRIMARY KEY, expires REAL NOT NULL
                        );
                        CREATE TABLE IF NOT EXISTS auth_attempts (client TEXT NOT NULL, attempted_at REAL NOT NULL);
                        CREATE INDEX IF NOT EXISTS auth_attempts_time ON auth_attempts(attempted_at);
                    ''')
                    self._schema_ready = True
            except sqlite3.Error:
                db.close()
                raise
            return db

    def credentials(self):
        try:
            value = json.loads(self.credentials_path.read_text(encoding='utf-8'))
            username = value['username']
            salt, digest, key = (bytes.fromhex(value[field]) for field in ('salt', 'digest', 'session_key'))
            if isinstance(username, str) and username and (len(salt), len(digest), len(key)) == (16, 32, 32):
                return Credentials(username, salt, digest, key)
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def reserve_attempt(self, client):
        """Rate limit before expensive password verification, including across workers."""
        now = time()
        with closing(self.connect()) as db, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('DELETE FROM auth_attempts WHERE attempted_at <= ?', (now - ATTEMPT_WINDOW,))
            total, local = db.execute(
                'SELECT COUNT(*),COUNT(CASE WHEN client=? THEN 1 END) FROM auth_attempts', (client,),
            ).fetchone()
            if total >= 60 or local >= 8:
                return False
            db.execute('INSERT INTO auth_attempts VALUES (?,?)', (client, now))
        return True

    @staticmethod
    def signature(token, credentials):
        return hmac.new(credentials.session_key, token.encode('ascii'), hashlib.sha256).hexdigest()

    def start_session(self, credentials, client, previous_cookie):
        token = secrets.token_urlsafe(32)
        now = time()
        with closing(self.connect()) as db, db:
            db.execute('DELETE FROM auth_sessions WHERE expires<=?', (now,))
            if previous_cookie:
                db.execute('DELETE FROM auth_sessions WHERE token_hash=?', (self.session_hash(previous_cookie),))
            db.execute('INSERT INTO auth_sessions VALUES (?,?)',
                       (self.session_hash(token), now + SESSION_SECONDS))
            db.execute('DELETE FROM auth_attempts WHERE client=?', (client,))
        return token + '.' + self.signature(token, credentials)

    @staticmethod
    def session_hash(token):
        return hashlib.sha256(token.encode('ascii')).hexdigest()

    def signed_token(self, cookie):
        if not cookie or not TOKEN_PATTERN.fullmatch(cookie):
            return None
        token, signature = cookie.split('.')
        credentials = self.credentials()
        if credentials and hmac.compare_digest(signature, self.signature(token, credentials)):
            return token
        return None

    def authenticated(self, cookie):
        token = self.signed_token(cookie)
        if token is None:
            return False
        with closing(self.connect()) as db:
            return db.execute('SELECT 1 FROM auth_sessions WHERE token_hash=? AND expires>?',
                              (self.session_hash(token), time())).fetchone() is not None

    def logout(self, cookie):
        token = self.signed_token(cookie)
        if token is not None:
            with closing(self.connect()) as db, db:
                db.execute('DELETE FROM auth_sessions WHERE token_hash=?', (self.session_hash(token),))


def using_https(request):
    return request.url.scheme == 'https'


def cookie_name(request):
    return COOKIE if using_https(request) else LOCAL_COOKIE


def is_local_http(request):
    loopback = {'127.0.0.1', 'localhost', '::1'}
    return (request.url.scheme == 'http' and request.url.hostname in loopback
            and request.client is not None and request.client.host in loopback)


def configure_login(application: FastAPI, auth: AuthStore):
    template = render_page('login.html')

    def login_page(error='', *, status=200, headers=None):
        message = f'<p class="login-message" role="alert">{error}</p>' if error else ''
        return HTMLResponse(template.replace('<!-- login-message -->', message), status, headers=headers)

    @application.get('/login', include_in_schema=False)
    def login_form(request: Request):
        if auth.authenticated(request.cookies.get(cookie_name(request))):
            return RedirectResponse('/', status_code=303)
        if auth.credentials() is None:
            return login_page('ورود هنوز روی سرور تنظیم نشده است.', status=503)
        return login_page()

    @application.post('/login', include_in_schema=False)
    async def login_submit(request: Request):
        if request.headers.get('content-type', '').split(';', 1)[0] != 'application/x-www-form-urlencoded':
            return login_page('درخواست ورود معتبر نیست.', status=400)
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_LOGIN_BODY:
                return login_page('درخواست ورود بیش از حد بزرگ است.', status=413)
            body.extend(chunk)
        try:
            values = parse_qs(body.decode('ascii'), strict_parsing=True, max_num_fields=2,
                              keep_blank_values=True, errors='strict')
            (username,), (password,) = values['username'], values['password']
            if not 1 <= len(username) <= 64 or not 1 <= len(password) <= 256:
                raise ValueError
        except (ValueError, KeyError):
            return login_page('نام کاربری یا گذرواژه نادرست است.', status=401)

        def verify():
            credentials = auth.credentials()
            if credentials is None:
                return login_page('ورود هنوز روی سرور تنظیم نشده است.', status=503)
            client = request.client.host if request.client else ''
            if not auth.reserve_attempt(client):
                return login_page('تعداد تلاش‌ها زیاد است. چند دقیقه بعد دوباره تلاش کنید.', status=429,
                                  headers={'Retry-After': str(ATTEMPT_WINDOW)})
            if not credentials.accepts(username, password):
                return login_page('نام کاربری یا گذرواژه نادرست است.', status=401)
            name = cookie_name(request)
            previous = auth.signed_token(request.cookies.get(name))
            token = auth.start_session(credentials, client, previous)
            response = RedirectResponse('/', status_code=303)
            response.set_cookie(name, token, max_age=SESSION_SECONDS, httponly=True,
                                secure=using_https(request), samesite='strict')
            return response

        return await run_in_threadpool(verify)

    @application.post('/logout', include_in_schema=False)
    def logout(request: Request) -> Response:
        name = cookie_name(request)
        auth.logout(request.cookies.get(name))
        response = RedirectResponse('/login', status_code=303)
        response.delete_cookie(name, httponly=True, secure=using_https(request), samesite='strict')
        return response


def main():
    """Provision credentials locally through a hidden terminal prompt."""
    from app.core.config import data_directory

    first = getpass('Password for admin: ')
    if first != getpass('Repeat password: '):
        raise SystemExit('Passwords differ.')
    try:
        store_credentials(data_directory(), 'admin', first)
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    print('Login credentials saved for admin.')


if __name__ == '__main__':
    main()
