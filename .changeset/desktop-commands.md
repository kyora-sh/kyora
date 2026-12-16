---
"kyora": minor
---

Add `kyora vms desktop <sandbox> [--no-open] [--stop]` to open or end a sandbox's browser desktop link, and `kyora vms share <sandbox> screen --control [--ttl 2h] [--json]` to print a full-control desktop link that works until its end (`--ttl`, 2 hours by default, 24 hours at most), listed and revocable, for accounts that have it, and the 60-second sign-in link for the others. `kyora vms create` also gains `--open` to open a new sandbox's desktop, `--arch arm64` for arm64 Linux sandboxes on kyora cloud, and `--stealth` for Linux or Windows sandboxes with a dedicated GPU passed through on kyora cloud (they boot that system's desktop image, `windows-desktop` on Windows, with or without `--open`, and wait long enough for its first start).
