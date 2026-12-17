"""Render the shared navigation and product signature in page templates."""

from app.core.config import TEMPLATES_DIR
from app.schemas.bourseyar import CLASSIC_MATCH_LABELS


def render_filter_log() -> str:
    columns = '\n            '.join(
        f'<th scope="col" data-field="{field}">{label}<bdi dir="ltr">{field}</bdi></th>'
        for field, label in CLASSIC_MATCH_LABELS.items()
    )
    page = render_page('filter-log.html', 'filter-log', alert_controls=True)
    return page.replace('<!-- filter-log-columns -->', columns)


def render_page(name: str, current: str = '', *, alert_controls: bool = False) -> str:
    page = (TEMPLATES_DIR / name).read_text(encoding='utf-8')
    footer = (TEMPLATES_DIR / '_footer.html').read_text(encoding='utf-8')
    if '<!-- workspace-header -->' in page:
        header = (TEMPLATES_DIR / '_header.html').read_text(encoding='utf-8')
        for view in ('dashboard', 'filters', 'filter-log', 'watchlist', 'owned'):
            header = header.replace(
                f'<!-- current:{view} -->',
                ' aria-current="page"' if current == view else '',
            )
        page = page.replace('<!-- workspace-header -->', header)
    sound_buttons = ''
    if alert_controls:
        sound_buttons = '\n'.join(
            f'''<button class="header-action header-sound" data-alert-sound="{kind}" type="button"
                aria-label="{label}" aria-pressed="false" title="{label}">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="{icon}"/><path class="sound-off" d="m4 4 16 16"/></svg>
              <span>{text}</span>
            </button>'''
            for kind, label, text, icon in (
                ('match', 'صدای سهم‌های منطبق', 'صدای تطابق', 'M4 5h16M4 12h8m-8 7h6m4-3 2 2 4-5'),
                ('drop', 'صدای هشدار ریزش', 'صدای ریزش', 'm4 6 6 6 4-3 6 8m-5 0h5v-5'),
            )
        )
        footer += '\n' + (TEMPLATES_DIR / '_alert-popups.html').read_text(encoding='utf-8')
    page = page.replace('<!-- alert-sound -->', sound_buttons)
    return page.replace('<!-- site-footer -->', footer)
