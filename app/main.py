"""HTTP entry point for the standalone BourseYar dashboard."""

import asyncio
import os
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from app.api.routes.bourseyar import build_router
from app.core.accounts import Accounts, routes
from app.services.personal import personal_runtime
from dotenv import load_dotenv
from app.core.config import TEMPLATES_DIR, ENV_FILE
from app.core.config import STATIC_DIR, data_directory
from app.core.middleware import configure_middleware
from app.core.responses import FastJSONResponse
from app.core.templates import render_filter_log, render_page
from app.services.collector import Collector


load_dotenv(ENV_FILE)


def create_app(
    root=None, client_factory=None, clock=None, *, read_only=False, sender=None
) -> FastAPI:
    root = Path(root) if root is not None else data_directory()
    collector_lock = Lock()
    auth = Accounts(root.resolve(), sender)

    def get_collector():
        with collector_lock:
            if application.state.collector is None:
                application.state.collector = Collector(
                    root.resolve(),
                    client_factory,
                    clock,
                    read_only=read_only,
                    managed=True,
                )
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
        title="BoursePlus | همراه سرمایه",
        version="2.0.0",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=None if read_only else lifespan,
        default_response_class=FastJSONResponse,
    )
    configure_middleware(application, auth)
    routes(application, auth, get_collector)
    application.state.collector = None

    def get_personal(request: Request):
        return personal_runtime(get_collector(), request.state.user["id"])

    application.include_router(
        build_router(get_collector=get_collector, get_personal=get_personal)
    )

    def page(request, markup):
        uid = request.state.user["id"]
        sounds = " ".join(request.state.user["sounds"])
        markup = markup.replace(
            "<html ", f'<html data-owner="{uid}" data-sounds="{sounds}" ', 1
        )
        if request.state.user["admin"]:
            markup = markup.replace(
                "<!-- admin-link -->",
                '<a class="toolbar-link" href="/admin">مدیریت</a>',
            )
        return HTMLResponse(markup)

    @application.get("/", include_in_schema=False)
    def home(view: str = ""):
        if view in ("filters", "watchlist", "dashboard"):
            return RedirectResponse("/dashboard?view=" + view, 303)
        return FileResponse(TEMPLATES_DIR / "home.html")

    @application.get("/dashboard", include_in_schema=False)
    def index(request: Request, view: str = "dashboard"):
        current = view if view in ("filters", "watchlist") else "dashboard"
        return page(
            request, render_page("bourseyar.html", current, alert_controls=True)
        )

    @application.get("/history", include_in_schema=False)
    def filter_history(request: Request):
        return page(request, render_page("history.html", alert_controls=True))

    @application.get("/filter-log", include_in_schema=False)
    def filter_log(request: Request):
        return page(request, render_filter_log())

    @application.get("/owned", include_in_schema=False)
    def owned_stocks(request: Request):
        return page(request, render_page("owned.html", "owned", alert_controls=True))

    @application.get("/api/health")
    def health():
        get_collector().store.latest_identity()
        return {"status": "ok", "service": "BoursePlus"}

    application.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    return application


app = create_app(read_only=os.environ.get("BOURSEYAR_EXTERNAL_COLLECTOR") == "1")
