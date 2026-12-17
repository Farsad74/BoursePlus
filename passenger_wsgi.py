"""HTTP entry point for cPanel's Python Selector at the root of a domain."""

import os

from a2wsgi import ASGIMiddleware

os.environ['BOURSEYAR_EXTERNAL_COLLECTOR'] = '1'

from app.main import app


application = ASGIMiddleware(app)
