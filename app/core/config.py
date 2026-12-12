"""Local paths and environment settings for BourseYar."""

import os
from pathlib import Path

from dotenv import dotenv_values

APP_DIR = Path(__file__).resolve().parents[1]
PROJECT_ROOT = APP_DIR.parent
STATIC_DIR = APP_DIR / 'static'
TEMPLATES_DIR = APP_DIR / 'templates'
ENV_FILE = PROJECT_ROOT / '.env'
MAX_CAPTURE_MIB = 48


def data_directory() -> Path:
    configured = os.environ.get('BOURSEYAR_DATA_DIR')
    return Path(configured).expanduser().resolve() if configured else PROJECT_ROOT / 'data'


def allowed_hosts() -> list[str]:
    hosts = os.environ.get('BOURSEYAR_ALLOWED_HOSTS', '127.0.0.1,localhost,testserver')
    return [host.strip() for host in hosts.split(',') if host.strip()]


def capture_storage_limit() -> int:
    name = 'BOURSEYAR_CAPTURE_MAX_MIB'
    limit = os.environ.get(name)
    if limit is None:
        limit = dotenv_values(ENV_FILE).get(name)
    configured_mib = int(limit) if limit else MAX_CAPTURE_MIB
    return min(configured_mib, MAX_CAPTURE_MIB) * 1024 * 1024
