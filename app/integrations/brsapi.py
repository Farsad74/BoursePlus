"""BrsApi HTTP client, credential loading and request failover."""

import json
import os
import re
import sys
from time import sleep
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone

import requests
from dotenv import dotenv_values
from app.core.config import ENV_FILE, data_directory

from app.repositories.request_budget import BudgetBlocked


class ApiAccessError(RuntimeError):
    def __init__(self, status_code):
        super().__init__(f'API access rejected (HTTP {status_code}).')
        self.status_code = status_code


def load_credentials(env_path=None):
    """Merge private dotenv values with process overrides and ignore placeholders."""
    config = {**dotenv_values(env_path or ENV_FILE), **os.environ}
    names = [('primary', 'BRS_API_KEY'), ('secondary', 'BRS_API_KEY_SECONDARY')]
    backups = sorted(
        (int(match.group(1)), name)
        for name in config
        if (match := re.fullmatch(r'BRS_API_KEY_BACKUP_([1-9][0-9]*)', name))
    )
    names.extend((f'backup_{number}', name) for number, name in backups)
    return {
        label: (config.get(name) or '').strip()
        for label, name in names
        if (config.get(name) or '').strip()
        and not (config.get(name) or '')
        .strip()
        .lower()
        .startswith(('replace-', 'your-', 'yourapi'))
    }


def key_error_status(content):
    """Recognize explicit credential/quota errors, including HTTP-200 envelopes."""
    if not isinstance(content, bytes) or len(content) > 65536:
        return None
    try:
        payload = json.loads(content)
    except (ValueError, UnicodeDecodeError):
        text = content.decode('utf-8', errors='replace')
    else:
        if not isinstance(payload, dict) or not any(
            k in payload for k in ('error', 'message', 'code', 'status', 'Error', 'Message')
        ):
            return None
        text = json.dumps(payload, ensure_ascii=False)
    text = text.lower().replace('\u200c', ' ')
    if any(
        token in text
        for token in (
            'quota_exceeded',
            'daily_limit_exceeded',
            'daily_quota_exceeded',
            'insufficient_quota',
            'insufficient_credit',
            'quota exhausted',
            'quota exceeded',
            'daily limit exceeded',
            'daily request limit',
            'requests per day',
            'daily quota',
            'سهمیه',
            'سقف درخواست روزانه',
            'تعداد درخواست روزانه',
            'تعداد درخواست های روزانه',
            'تعداد درخواستهای روزانه',
            'اعتبار کافی',
        )
    ):
        return 402
    if any(
        token in text
        for token in (
            'invalid_api_key',
            'api_key_invalid',
            'api_key_expired',
            'invalid api key',
            'api key expired',
            'کلید نامعتبر',
            'کلید منقضی',
        )
    ):
        return 401
    return None


class BrsApiClient:
    """Reuse this client across calls to reuse the HTTP connection."""

    def __init__(self, env_path=None, budget=None, credentials=None):
        config = {**dotenv_values(env_path or ENV_FILE), **os.environ}
        active = (config.get('BRS_API_ACTIVE_KEY') or 'primary').strip().lower()
        self._keys = dict(credentials) if credentials is not None else load_credentials(env_path)
        key = self._keys.get(active) or next(iter(self._keys.values()), '')
        url = (
            config.get('BRS_API_URL') or 'https://api.brsapi.ir/Tsetmc/AllSymbols.php?type=1'
        ).strip()
        if not key or not url:
            raise ValueError('Set BRS_API_KEY and BRS_API_URL in .env.')
        parts = urlsplit(url)
        if parts.scheme != 'https' or not parts.hostname or parts.username or parts.password:
            raise ValueError('BRS_API_URL must be an HTTPS URL without embedded credentials.')
        query = [
            (k, v)
            for k, v in parse_qsl(parts.query, keep_blank_values=True)
            if k.lower() not in ('key', 'type')
        ]
        self._url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ''))
        self._params = {'key': key, 'type': 1}
        if budget is None:
            from app.repositories.key_budget_pool import KeyBudgetPool

            budget = KeyBudgetPool(data_directory() / 'request_usage.sqlite3', self._keys)
        self._budget = budget
        self._session = requests.Session()
        self._session.headers.update(
            {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                'Accept': 'application/json',
            }
        )

    def fetch(self, manual=True):
        """Return bytes directly, avoiding JSON parsing and re-encoding overhead."""
        return self._fetch_with_keys(self._url, {'type': 1}, manual=manual)

    def _fetch_with_keys(self, url, params, manual):
        """Retry explicit credential failures without bypassing shared accounting."""
        if not hasattr(self._budget, 'reserve_key'):
            return self._request(url, {'key': self._params['key'], **params}, manual=manual)
        for attempt in range(len(self._keys)):
            if attempt:
                status = self._budget.status()
                if status['blocked_by_provider'] or not status['remaining']:
                    raise BudgetBlocked(
                        'سهمیهٔ قابل‌استفادهٔ کلیدها تمام شده یا سرویس موقتاً متوقف است.',
                        status['retry_after'],
                    )
                # Only wait for the short shared spacing, never a provider cooldown.
                wait = status['retry_after_ms'] / 1000
                if wait > self._budget.MIN_INTERVAL + 0.01:
                    raise BudgetBlocked(
                        'مهلت فاصلهٔ درخواست هنوز نگذشته است.', status['retry_after']
                    )
                if wait:
                    sleep(wait + 0.001)
            label = self._budget.reserve_key()
            try:
                return self._request(
                    url,
                    {'key': self._keys[label], **params},
                    manual=manual,
                    reserved=True,
                    key_label=label,
                )
            except ApiAccessError:
                if attempt == len(self._keys) - 1:
                    raise

    def fetch_history(self, symbol):
        """Support legacy Python callers; the dashboard does not expose this flow."""
        if not isinstance(symbol, str) or not symbol.strip() or len(symbol) > 120:
            raise ValueError('Invalid symbol for historical prices.')
        parts = urlsplit(self._url)
        url = urlunsplit((parts.scheme, parts.netloc, '/Tsetmc/History.php', '', ''))
        return self._fetch_with_keys(url, {'type': 0, 'l18': symbol}, manual=True)

    def _request(self, url, params, manual=False, reserved=False, key_label=None):
        """Reserve before network I/O and avoid credential-bearing error messages."""
        if not reserved:
            self._budget.reserve(allow_unconfigured=manual)
        try:
            with self._session.get(
                url, params=params, timeout=(5, 20), allow_redirects=False
            ) as response:
                key_status = (
                    key_error_status(response.content)
                    if response.status_code in (200, 400, 429)
                    else None
                )
                if response.status_code in (401, 402, 403) or key_status:
                    if key_label and hasattr(self._budget, 'block_key'):
                        self._budget.block_key(key_label)
                    raise ApiAccessError(key_status or response.status_code)
                if response.status_code == 429:
                    retry = response.headers.get('Retry-After', '300')
                    try:
                        retry = float(retry)
                    except ValueError:
                        try:
                            retry = max(
                                300,
                                (
                                    parsedate_to_datetime(retry) - datetime.now(timezone.utc)
                                ).total_seconds(),
                            )
                        except (ValueError, TypeError, OverflowError):
                            retry = 300
                    self._budget.defer(retry)
                    raise BudgetBlocked(
                        'سرویس محدودیت درخواست اعلام کرده؛ دریافت خودکار متوقف شد.',
                        self._budget.status()['retry_after'],
                    )
                if 300 <= response.status_code < 400:
                    raise RuntimeError(
                        'API URL redirected; update BRS_API_URL using the official documentation.'
                    )
                if not response.ok:
                    raise RuntimeError(f'API returned HTTP {response.status_code}.')
                return response.content
        except requests.Timeout:
            raise RuntimeError('API request timed out.') from None
        except requests.RequestException:
            # Do not expose exception URLs, which may contain the API key.
            raise RuntimeError(
                'API request failed; check connection and API configuration.'
            ) from None

    def close(self):
        self._session.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def main():
    # Preserve the existing `python -m app.integrations.brsapi` command.
    from scripts.collect_market import main as collect_market

    return collect_market()


if __name__ == '__main__':
    sys.exit(main())
