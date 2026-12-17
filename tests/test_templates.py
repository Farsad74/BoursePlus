import unittest

from app.core.templates import render_filter_log, render_page
from app.schemas.bourseyar import CLASSIC_MATCH_LABELS


class PageTemplateTests(unittest.TestCase):
    def test_owned_stock_page_keeps_all_navigation_links_and_active_state(self):
        page = render_page('owned.html', 'owned', alert_controls=True)

        for label in ('دیده‌بان', 'فیلترها', 'واچ‌لیست', 'سهم‌های خریداری‌شده', 'خروج'):
            self.assertIn(label, page)
        self.assertIn('data-view="filters"', page)
        self.assertIn('href="/?view=watchlist"', page)
        self.assertEqual(page.count('aria-current="page"'), 1)
        self.assertIn('href="/owned" aria-current="page"', page)
        self.assertIn('site-footer-logo', page)

    def test_dashboard_retains_its_active_navigation(self):
        page = render_page('bourseyar.html', 'filters', alert_controls=True)

        self.assertIn('href="/?view=filters" data-view="filters" aria-current="page"', page)
        self.assertIn('بورس پلاس، محصولی از همراه سرمایه', page)
        self.assertNotIn('<!-- workspace-header -->', page)
        self.assertNotIn('<!-- alert-sound -->', page)
        self.assertNotIn('<!-- site-footer -->', page)

    def test_filter_history_uses_the_same_complete_navigation_and_footer(self):
        page = render_page('history.html', alert_controls=True)

        self.assertIn('دیده‌بان', page)
        self.assertIn('فیلترها', page)
        self.assertIn('واچ‌لیست', page)
        self.assertIn('سهم‌های خریداری‌شده', page)
        self.assertIn('id="page-main"', page)
        self.assertIn('محصولی از', page)

    def test_workspace_pages_render_both_audio_controls_and_shared_popups(self):
        pages = [render_page(name, alert_controls=True) for name in ('bourseyar.html', 'owned.html', 'history.html')]
        for page in [*pages, render_filter_log()]:
            self.assertEqual(page.count('data-alert-sound="match"'), 1)
            self.assertEqual(page.count('data-alert-sound="drop"'), 1)
            self.assertEqual(page.count('id="bourseyar-toasts"'), 1)
            self.assertIn('id="bourseyar-match-popup"', page)
            self.assertEqual(page.count('<dialog id="bourseyar-sell-dialog"'), 1)
        self.assertNotIn('data-alert-sound', render_page('login.html'))

    def test_match_log_links_and_columns(self):
        filters = render_page('bourseyar.html', 'filters', alert_controls=True)
        history = render_page('history.html', alert_controls=True)
        owned = render_page('owned.html', 'owned', alert_controls=True)
        for page in (filters, history, owned):
            self.assertIn('href="/filter-log" aria-label="لاگ تطابق فیلتر"', page.split('</header>', 1)[0])

        log = render_filter_log()
        self.assertIn('href="/filter-log" aria-current="page"', log)
        self.assertEqual(log.count('aria-current="page"'), 1)
        self.assertIn('href="/api/bourseyar/filter-log.csv" download', log)
        self.assertIn('ساعت دادهٔ نماد', log)
        for field, label in CLASSIC_MATCH_LABELS.items():
            self.assertIn(f'data-field="{field}">{label}<bdi dir="ltr">{field}</bdi>', log)

    def test_all_workspace_and_login_pages_link_the_new_tab_icon(self):
        for template in ('bourseyar.html', 'history.html', 'owned.html', 'login.html'):
            with self.subTest(template=template):
                page = render_page(template)
                self.assertIn('rel="icon" href="/static/brand/bourseyar-favicon.svg"', page)

    def test_company_and_product_on_every_page(self):
        for name in ('home','access','login','admin','bourseyar','history','owned','filter-log'):
            page = render_page(name+'.html')
            title = page.split('<title>')[1].split('</title>')[0]
            self.assertIn('بورس پلاس',title)
            self.assertIn('همراه سرمایه',title)
            self.assertNotRegex(page, r'بورس[ ‌]*یار|BourseYar')


if __name__ == '__main__':
    unittest.main()
