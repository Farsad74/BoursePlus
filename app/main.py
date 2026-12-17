"""HTTP entry point for the standalone BourseYar dashboard."""

import asyncio
import os
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Lock

from fastapi import FastAPI
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from app.api.routes.bourseyar import build_router
from app.core.auth import AuthStore, configure_login
from app.core.config import STATIC_DIR, data_directory
from app.core.middleware import configure_middleware
from app.core.responses import FastJSONResponse
from app.core.templates import render_filter_log, render_page
from app.services.collector import Collector


def create_app(root=None, client_factory=None, clock=None, *, read_only=False) -> FastAPI:
    root = Path(root) if root is not None else data_directory()
    collector_lock = Lock()
    auth = AuthStore(root)

    def get_collector():
        with collector_lock:
            if application.state.collector is None:
                application.state.collector = Collector(root, client_factory, clock, read_only=read_only)
            return application.state.collector

    @asynccontextmanager
    async def lifespan(application):
        async def run():
            while True:
                try:
                    collector = await run_in_threadpool(get_collector)
                    break
                except (OSError, sqlite3.Error):
                    await asyncio.sleep(30)
            async with collector.lifespan(application):
                await asyncio.Future()

        task = asyncio.create_task(run())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    application = FastAPI(
        title='BourseYar', version='1.0.0',
        lifespan=None if read_only else lifespan, default_response_class=FastJSONResponse,
    )
    configure_middleware(application, auth)
    configure_login(application, auth)
    application.state.collector = None
    application.include_router(build_router(get_collector=get_collector))

    @application.get('/', include_in_schema=False)
    def index(view: str = 'dashboard'):
        current = view if view in ('filters', 'watchlist') else 'dashboard'
        return HTMLResponse(render_page('bourseyar.html', current, alert_controls=True))

    @application.get('/history', include_in_schema=False)
    def filter_history():
        return HTMLResponse(render_page('history.html', alert_controls=True))

    @application.get('/filter-log', include_in_schema=False)
    def filter_log():
        return HTMLResponse(render_filter_log())

    @application.get('/owned', include_in_schema=False)
    def owned_stocks():
        return HTMLResponse(render_page('owned.html', 'owned', alert_controls=True))

    @application.get('/api/health')
    def health():
        get_collector().store.latest_identity()
        return {'status': 'ok', 'service': 'bourseyar'}

    application.mount('/static', StaticFiles(directory=STATIC_DIR), name='static')
    return application


app = create_app(read_only=os.environ.get('BOURSEYAR_EXTERNAL_COLLECTOR') == '1')
