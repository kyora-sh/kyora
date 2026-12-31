---
"@kyora-sh/sdk": patch
---

Python: a download that the server sends gzip-compressed, `files.download_tar` for example, comes in larger pieces and takes far less time and CPU. Rust: its pieces are larger too. Objects from storage and downloads that aren't compressed stay as they were.
