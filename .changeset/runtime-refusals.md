---
"kyora": patch
---

Under Node.js 22, `kyora vms shell` acts on a refused terminal attach at once instead of after 30 seconds, and under Deno an upload whose reply was cut off is sent again.
