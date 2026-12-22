---
"kyora": patch
---

Under Node.js 22.15 and 23.11, a request that gets no answer, or only part of one, times out, as it already did under Bun, Deno and the other supported Node.js versions. Before, commands such as `kyora vms ls` could wait for ever.
