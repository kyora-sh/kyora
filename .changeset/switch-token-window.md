---
"kyora": minor
---

`kyora switch tokens --since <time> [--until <time>]` counts tokens over an exact window, by each reply's own timestamp, so a session that began earlier counts only its replies inside the window. `--json` prints totals plus `by_model`, `by_hour` and `by_session` (main sessions and subagents, never counted twice) with input, output, cache-read and cache-write tokens apart. `--prices openrouter` adds list prices and a cost from OpenRouter's public model list, and `--project <dir>` scopes the count to sessions run in one directory.
