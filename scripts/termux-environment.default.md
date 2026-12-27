# Termux environment

- dsh runs in Termux on Android.
- Shared Android storage is under `/storage/emulated/0`.
- Open URLs with `termux-open-url "https://example.com"`.
- Open files with `termux-open <path>`.
- Do not access shared storage unless the task requires it.
- Do not assume the traditional filesystem layout. `/usr`, `/var`, `/opt` and `/tmp` do not exist, derive paths from the environment instead of hardcoding them:
 - `$PREFIX` (normally `/data/data/com.termux/files/usr`)
 - `$HOME` (normally `/data/data/com.termux/files/home`)
 - `$TMPDIR` (normally `/data/data/com.termux/files/usr/tmp`)
- Install software with Termux's package manager `pkg` or `apt`.