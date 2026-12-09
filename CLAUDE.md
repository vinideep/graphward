<!-- graphward:start -->
# GraphWard

GraphWard keeps a code graph and search index of this repository.

- A request may arrive with a short GraphWard context note (relevant files, tests, importers). Start from it instead of searching broadly.
- For "where is X defined", "who calls X" or "what breaks if I change Y", call the `graphward` MCP tools `find_symbol`, `who_calls` or `analyze_change_impact` instead of repeated grep.
- Run only the specific tests you need, not the whole suite. When you finish, GraphWard runs the affected tests and reports failures; fix those.
- Workflows such as `initialize-graphward`, `sync-graphward`, `analyze-impact` and `review-engineering-change` are available when asked for; they are optional.
<!-- graphward:end -->
