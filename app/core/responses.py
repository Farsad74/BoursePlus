"""Fast, UTF-8 JSON serialization."""
import orjson
from fastapi.responses import JSONResponse

class FastJSONResponse(JSONResponse):

    def render(self, content):
        return orjson.dumps(content)
