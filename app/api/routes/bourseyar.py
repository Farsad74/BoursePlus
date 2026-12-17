"""Independent HTTP contract for the BourseYar workspace."""

import csv
from io import StringIO

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.schemas.bourseyar import BourseYarSettings
from app.schemas.settings import CollectionInterval
from app.services.bourseyar import BourseYarRevisionConflict


class OwnedStockNote(BaseModel):
    note: str = Field(max_length=1000)


def _csv_value(value):
    if isinstance(value, str) and (
        value.lstrip().startswith(('=', '+', '-', '@')) or value.startswith(('\t', '\r', '\n'))
    ):
        return "'" + value
    return value


def build_router(collector=None, *, get_collector=None, get_personal=None):
    if get_collector is None:
        def get_collector():
            return collector

    get_personal = get_personal or get_collector
    router = APIRouter(prefix='/api/bourseyar', tags=['bourseyar'])

    @router.get('')
    def results(runtime=Depends(get_personal)):
        return runtime.workspace.result()

    @router.get('/notifications')
    def notifications(runtime=Depends(get_personal)):
        return runtime.workspace.notifications()

    @router.post('/collection-interval')
    def save_collection_interval(interval: CollectionInterval, runtime=Depends(get_collector)):
        try:
            runtime.set_collection_interval(interval)
        except OSError:
            raise HTTPException(503, 'ذخیرهٔ فاصلهٔ دریافت API موقتاً ممکن نیست.',
                                headers={'Retry-After': '30'}) from None
        return interval

    @router.get('/filter-history')
    def filter_history(runtime=Depends(get_personal)):
        return runtime.workspace.filter_history()

    @router.get('/filter-log')
    def filter_log(filter_id: str | None = Query(default=None, max_length=48), runtime=Depends(get_personal)):
        return runtime.workspace.filter_match_log(filter_id)

    @router.get('/filter-log.csv', response_class=Response)
    def export_filter_log(filter_id: str | None = Query(default=None, max_length=48), runtime=Depends(get_personal)):
        log = runtime.workspace.filter_match_log(filter_id)
        output = StringIO(newline='')
        writer = csv.writer(output)
        fields = [column['field'] for column in log['columns']]
        labels = [f'{column["label"]} ({column["field"]})' for column in log['columns']]
        writer.writerow(['نام سهم', 'ساعت دادهٔ نماد (تهران)', *labels])
        for item in log['items']:
            name, symbol = item['name'], item['symbol']
            writer.writerow([
                _csv_value(f'{symbol} — {name}' if name and name != symbol else symbol),
                item['source_time'],
                *(_csv_value(item['values'].get(field)) for field in fields),
            ])
        suffix = f'-{log["filter"]["id"]}' if filter_id and log['filter'] else ''
        return Response(
            output.getvalue().encode('utf-8-sig'),
            media_type='text/csv',
            headers={'Content-Disposition': f'attachment; filename="bourseyar-filter-log{suffix}-{log["date"]}.csv"'},
        )

    @router.get('/owned')
    def owned(runtime=Depends(get_personal)):
        return runtime.workspace.owned_stocks()

    @router.get('/owned/{symbol_id}')
    def owned_stock(symbol_id: str, runtime=Depends(get_personal)):
        return runtime.workspace.owned_stock(symbol_id)

    @router.put('/owned/{symbol_id}/note')
    def save_owned_note(symbol_id: str, entry: OwnedStockNote, runtime=Depends(get_personal)):
        try:
            return runtime.workspace.save_owned_note(symbol_id, entry.note)
        except OSError:
            raise HTTPException(503, 'ذخیرهٔ یادداشت موقتاً ممکن نیست.', headers={'Retry-After': '30'}) from None

    @router.get('/symbols')
    def symbols(q: str = Query(default='', max_length=120), runtime=Depends(get_personal)):
        return {'items': runtime.workspace.symbols(q)}

    @router.post('/settings')
    def save(settings: BourseYarSettings, runtime=Depends(get_personal)):
        try:
            runtime.workspace.save(settings)
        except BourseYarRevisionConflict as exc:
            raise HTTPException(409, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        except OSError:
            raise HTTPException(503, 'ذخیرهٔ تنظیمات بورس پلاس موقتاً ممکن نیست.',
                                headers={'Retry-After': '30'}) from None
        return runtime.workspace.result()

    return router
