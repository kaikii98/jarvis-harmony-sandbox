# JarvisAI HarmonyOS Linux Sandbox (busybox dlopen)

HarmonyOS (OpenHarmony/HarmonyOS NEXT) port of the JarvisAI local Linux
sandbox, contributed back to the community.

Upstream project: https://github.com/marcuslong0618/JarvisAI-public
Android sandbox plugin: https://github.com/marcuslong0618/jarvis-minilinux-plugin

## What works (verified on device)

Device: HUAWEI Pura 70 Pro, HarmonyOS 6.0.1 (API 21+), release HAP.

- `echo`, `ls <workspace>`, `cat /proc/self/cmdline`, `sh -c 'echo $((40+2))'`
  all exit=0 via in-process busybox.
- Integrated as `linux_exec` / `linux_file_ops` tools in JarvisAI HarmonyOS:
  local execution without a paired PC (e.g. `ls -la /workspace`, ~200-500 ms).
- Streaming output, timeout, cancel-as-abandon, dangerous-command guard,
  workspace path-traversal guard.

## Why dlopen (dead ends, verified on device)

- `execve` of a bundled busybox binary: `errno=13 EACCES`, even after
  self-signing with binary-sign-tool. App processes cannot exec bundled ELF.
- `childProcessManager.startNativeChildProcess`: phone unsupported
  (PC/2in1/Tablet only).
- Working route: build busybox as a shared library
  (`libbusybox_lib.so`, BUILD_LIBBUSYBOX), ship it in HAP `libs/arm64-v8a/`,
  `dlopen` + call `busybox_lib_run()` in-process on a worker thread,
  capture stdout/stderr via dup2 pipes.

## busybox build notes

- busybox 1.36.1, aarch64, musl static, no DT_NEEDED.
- Disable `CONFIG_FEATURE_SUID*` (setgid hits seccomp SIGSYS on device).
- Disable `ASH_JOB_CONTROL`, `ASH_MAIL`, `ASH_IDLE_TIMEOUT`.
- Intercept (hidden, local binding): `exit/_exit/_Exit` via setjmp/longjmp
  returning the exit code; `setuid/setgid/...` no-op; `fork/vfork` return
  -1/EAGAIN; `setpgid/tcsetpgrp/tcgetpgrp` no-op.
- Do NOT link `-Wl,-Bsymbolic-functions` (binds libc calls to an
  uninitialized static musl copy, crashes inside applets).

## Limitations (honest)

- `sh -c` cannot exec external commands (fork blocked); shell builtins work.
  Direct applet invocation is the primary path.
- A crashing command can crash the host app (in-process).
- No python/node/git in busybox itself; separate dlopen ports exist
  (libgit2 local subset verified in VM, CPython PoC prepared).

## Layout

- `native/busybox_probe.cpp` — NAPI bridge: dlopen, worker thread,
  pipe capture, timeout/streaming.
- `arkts/` — ExpoModule wrapper (`BusyboxProbeModule.ets` + binding types).
- `ts/` — JS side: command routing, workspace guard, `linux_exec` backend.
- `docs/` — implementation notes from the device bring-up.

## License

- busybox is GPL-2.0. Source: https://busybox.net/downloads/
  (busybox-1.36.1.tar.bz2). Modifications are described above; the
  corresponding source is available from busybox.net plus these notes.
- JarvisAI upstream code is Apache-2.0, copyright marcuslong0618.
- This port's glue code is offered under Apache-2.0.
