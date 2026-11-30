from app.tools.base import Tool, ToolManifest, ToolRunContext, ToolResult


class ThumbnailFetcherTool(Tool):
    manifest = ToolManifest(
        id="media.thumbnail.get",
        name="Thumbnail Fetcher",
        description="Fetch the thumbnail image for a media source (stub).",
        category="Media",
        tags=["media", "thumbnail", "image"],
        input_kinds=["video"],
        output_kinds=["image"],
        parameters_schema={
            "input_path": {"type": "string", "title": "Input media path"},
            "url": {"type": "string", "title": "Media URL"},
        },
    )

    async def execute(self, context: ToolRunContext) -> ToolResult:
        return ToolResult(status="failed", error="Thumbnail fetching is not implemented as a separate tool. Use the downloader options instead.")
