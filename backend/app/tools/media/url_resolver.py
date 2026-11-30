from urllib.parse import urlsplit
from app.tools.base import Tool, ToolManifest, ToolRunContext, ToolResult


class UrlResolverTool(Tool):
    manifest = ToolManifest(
        id="media.download.resolve",
        name="URL Resolver",
        description="Validate an HTTP media URL and return it as data (not a file artifact).",
        category="Media",
        tags=["media", "download", "url"],
        input_kinds=["any"],
        output_kinds=["any"],
        parameters_schema={"url": {"type": "string", "title": "Media URL"}},
    )

    async def execute(self, context: ToolRunContext) -> ToolResult:
        url = (context.params or {}).get("url", "")
        if not url:
            return ToolResult(artifacts=[], status="failed", error="input file not found: url is required")
        try:
            parts = urlsplit(url)
            if parts.scheme not in ("http", "https") or not parts.hostname:
                raise ValueError
        except (ValueError, TypeError):
            return ToolResult(status="failed", error="A valid HTTP or HTTPS URL is required")
        return ToolResult(status="completed", data={"url": url}, output_text=url)
