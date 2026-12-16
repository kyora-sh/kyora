---
"kyora": minor
---

Add `kyora vms desktop <sandbox> [--no-open] [--stop]` to open or end a sandbox's browser desktop link, and `kyora vms share <sandbox> screen --control [--json]` to print a 60-second full-control desktop sign-in link. `kyora vms create` also gains `--open` to open a new sandbox's desktop, `--arch arm64` for arm64 Linux sandboxes on kyora cloud, and `--stealth` for Linux or Windows sandboxes with a dedicated GPU passed through on kyora cloud (defaulting `--os windows --stealth --open` to `windows-desktop` with longer create and queue timeouts for Windows desktop setup).
