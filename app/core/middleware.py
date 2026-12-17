"""Reject unauthenticated traffic before it reaches the product routes."""

import sqlite3

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from starlette.concurrency import run_in_threadpool

from app.core.auth import AuthStore, cookie_name, is_local_http, using_https
from app.core.config import allowed_hosts


LOGIN_ASSETS = {
    '/static/brand/bourseyar.webp',
    '/static/brand/bourseyar.svg',
    '/static/brand/bourseyar-favicon.svg',
    '/static/brand/perai.jpg',
    '/static/css/footer.css',
    '/static/css/login.css',
    '/static/css/theme.css',
    '/static/fonts/Vazirmatn-Variable.woff2',
}


def configure_middleware(application: FastAPI, auth: AuthStore) -> None:
    application.add_middleware(GZipMiddleware, minimum_size=1500, compresslevel=1)

    async def route(request, call_next):
        if not using_https(request) and not is_local_http(request):
            return JSONResponse({'detail': 'برای دسترسی به سامانه از نشانی HTTPS استفاده کنید.'}, status_code=403)

        path, method = request.url.path, request.method
        origin = request.headers.get('origin')
        if method in {'POST', 'PUT', 'PATCH', 'DELETE'}:
            expected = f'{request.url.scheme}://{request.url.netloc}'
            login_request = path in {'/login', '/logout'} or hasattr(auth,'identity')
            if ((origin and origin.rstrip('/') != expected)
                    or (not origin and login_request)
                    or request.headers.get('sec-fetch-site') in {'cross-site', 'same-site'}):
                return JSONResponse({'detail': 'درخواست باید از همین داشبورد ارسال شود.'}, status_code=403)

        if hasattr(auth,'identity'):
            if method == 'GET' and path in {'/','/login','/static/css/portal.css','/static/js/access.js',*LOGIN_ASSETS}:
                return await call_next(request)
            if method == 'POST' and (path == '/logout' or path in {
                    '/api/account/'+action for action in ('login','verify','register','forgot','reset')}):
                return await call_next(request)
            user = await run_in_threadpool(auth.identity,request.cookies.get(cookie_name(request)))
            if user:
                request.state.user = user
                if (path.startswith(('/admin','/api/admin','/api/bourseyar/collection-interval'))
                        and not user['admin']):
                    return JSONResponse({'detail':'فقط مدیر دسترسی دارد.'},status_code=403)
                return await call_next(request)
            if path.startswith('/api/') or method not in {'GET','HEAD'}:
                return JSONResponse({'detail':'ابتدا وارد شوید.'},status_code=401)
            return RedirectResponse('/login',303)

        if (path == '/login' and method in {'GET', 'HEAD', 'POST'}) or (path == '/logout' and method == 'POST'):
            return await call_next(request)
        if method in {'GET', 'HEAD'} and path in LOGIN_ASSETS:
            return await call_next(request)
        if await run_in_threadpool(auth.authenticated, request.cookies.get(cookie_name(request))):
            return await call_next(request)
        if path.startswith('/api/') or method not in {'GET', 'HEAD'}:
            return JSONResponse({'detail': 'برای ادامه وارد بورس پلاس شوید.'}, status_code=401)
        return RedirectResponse('/login', status_code=303)

    @application.middleware('http')
    async def headers(request: Request, call_next):
        try:
            response = await route(request, call_next)
        except (sqlite3.Error, OSError):
            response = JSONResponse({'detail': 'دسترسی به داده‌های سامانه موقتاً ممکن نیست.'},
                                    status_code=503, headers={'Retry-After': '30'})
        response.headers['Cache-Control'] = 'no-store'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'same-origin'
        response.headers['X-Frame-Options'] = 'DENY'
        response.headers['Content-Security-Policy'] = "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        if using_https(request):
            response.headers['Strict-Transport-Security'] = 'max-age=31536000'
        return response

    application.add_middleware(TrustedHostMiddleware, allowed_hosts=allowed_hosts())
