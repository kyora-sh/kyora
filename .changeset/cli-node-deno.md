---
"kyora": minor
---

The `kyora` CLI runs under Node.js (22.15 or later) and Deno as well as Bun: `npx kyora`, `npm i -g kyora`, `bunx kyora` and `deno run -A npm:kyora` all work, from the same package. The installed command uses Bun 1.3.3 or later when it is on your PATH and Node.js otherwise; under either, nothing is read from the working directory's `.env` or `bunfig.toml`. (Bun before 1.3.3 reads a `.env` despite `--no-env-file`; with no Node.js beside it, it still runs, and kyora refuses a `KYORA_*` value such a file planted, as before.)
