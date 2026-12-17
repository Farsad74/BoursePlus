"""BourseYar application package."""

import sys

if sys.version_info[:3] != (3, 12, 13) or sys.version_info.releaselevel != 'final':
    raise RuntimeError(f"Python 3.12.13 is required. Found {sys.version.split()[0]}.")
