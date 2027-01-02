# Research Agent

A supervisor coordinates a researcher and a writer to produce polished reports from web research.

## Run it

```bash
npm run example:research "the topic you want"
```

Researches a topic you pass in and streams the report as it is written. With a reasoning model most tokens are thinking rather than answer text, so progress shows as dots until the report begins.

## Architecture

```mermaid
graph TD
    User([Query]) --> S[research_supervisor]

    S -->|1. research| R[researcher]
    S -->|2. write report| W[writer]

    R --> R1[web_search]
    R --> R2[scrape_url]

    W --> Out([Polished Report])

    style S fill:#7C3AED,color:#fff
    style R fill:#3B82F6,color:#fff
    style W fill:#10B981,color:#fff
```

**research_supervisor** routes tasks:
1. Sends the query to **researcher** for web search and data gathering
2. Sends the findings to **writer** for a polished, structured report

## Tools

| Tool | Description |
|---|---|
| `web_search` | Tavily web search — returns title, URL, and snippet per result (needs `TAVILY_API_KEY`) |
| `scrape_url` | Fetch and extract text from any URL |

`web_search` calls the Tavily Search API. Set `TAVILY_API_KEY` in `.env` (free tier available at [tavily.com](https://tavily.com); see `.env.example`). Without a key it returns a clear "not configured" message instead of results. HTTP errors, non-JSON responses, and network failures are returned to the model as readable messages rather than thrown exceptions.

## Usage

```bash
curl -X POST http://localhost:3000/researcher/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "Research the latest trends in multi-agent AI systems"}]}'
```

## Files

- `src/apps/researcher.ts` — Agent composition
- `src/tools/web.ts` — Web search and scraping tools
- `tests/tools/web.test.ts` — Tool unit tests

## Customizing

- Swap Tavily in `web_search` for another provider (Brave, Serper, SerpAPI) if you prefer a different search backend
- Add more specialized researchers (e.g., one for academic papers, one for news)
- Add a `fact_checker` agent between researcher and writer
