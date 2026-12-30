# JarvisAI 鸿蒙版 Linux 沙盒（busybox dlopen）

[English](README.md) | 简体中文

JarvisAI 本地 Linux 沙盒的鸿蒙（OpenHarmony / HarmonyOS NEXT）移植，回馈开源社区。

上游项目：https://github.com/marcuslong0618/JarvisAI-public
安卓沙盒插件：https://github.com/marcuslong0618/jarvis-minilinux-plugin

## 已跑通（真机验证）

设备：HUAWEI Pura 70 Pro，HarmonyOS 6.0.1（API 21+），release HAP。

- `echo`、`ls <工作区>`、`cat /proc/self/cmdline`、`sh -c 'echo $((40+2))'`
  均 exit=0，经进程内 busybox 执行。
- 已接入 JarvisAI 鸿蒙版的 `linux_exec` / `linux_file_ops` 工具：
  不配对电脑也能本地执行（如 `ls -la /workspace`，约 200–500 ms）。
- 流式输出、超时、取消（标记放弃）、危险命令拦截、工作区路径穿越拦截。

## 为什么用 dlopen（两条死路，真机实测）

- 直接 `execve` 随包 busybox 二进制：`errno=13 EACCES`，用
  binary-sign-tool 自签名后仍被拒。应用进程不能 exec 随包 ELF。
- `childProcessManager.startNativeChildProcess`：手机不支持
  （仅 PC / 2in1 / 平板）。
- 可行路线：把 busybox 编成共享库（`libbusybox_lib.so`，
  BUILD_LIBBUSYBOX），随 HAP 放 `libs/arm64-v8a/`，`dlopen` 后在
  工作线程内进程内调用 `busybox_lib_run()`，用 dup2 管道捕获
  stdout/stderr。

## busybox 构建要点

- busybox 1.36.1，aarch64，musl 静态拉入，无 DT_NEEDED。
- 关闭 `CONFIG_FEATURE_SUID*`（setgid 在真机触发 seccomp SIGSYS）。
- 关闭 `ASH_JOB_CONTROL`、`ASH_MAIL`、`ASH_IDLE_TIMEOUT`。
- 拦截（hidden 本地绑定）：`exit/_exit/_Exit` 用 setjmp/longjmp
  返回退出码；`setuid/setgid/...` 空操作；`fork/vfork` 返回
  -1/EAGAIN；`setpgid/tcsetpgrp/tcgetpgrp` 空操作。
- 不要链接 `-Wl,-Bsymbolic-functions`（会把 libc 调用绑到未初始化的
  静态 musl 副本，applet 内崩溃）。

## 限制（如实说明）

- `sh -c` 不能 exec 外部命令（fork 被拦截）；shell 内置命令可用。
  直调 applet 是主要路径。
- 命令崩溃可能带崩宿主 App（进程内执行）。
- busybox 本身不含 python/node/git；另有独立 dlopen 移植
  （libgit2 本地子集已在 VM 验证、CPython PoC 已备包，均未真机验证）。

## 目录结构

- `native/busybox_probe.cpp` — NAPI 桥：dlopen、工作线程、管道捕获、
  超时/流式。
- `arkts/` — ExpoModule 包装（`BusyboxProbeModule.ets` + binding 类型）。
- `ts/` — JS 侧：命令路由、工作区守卫、`linux_exec` 后端。
- `docs/` — 真机 bring-up 实施记录。
- `harmony-verified/` — 真机已验代码扩充（见下）。

## 协议

- busybox 为 GPL-2.0。源码：https://busybox.net/downloads/
  （busybox-1.36.1.tar.bz2）。修改点见上文；对应源码可从
  busybox.net 获取并结合本文说明复现。
- JarvisAI 上游代码为 Apache-2.0，版权归 marcuslong0618。
- 本移植的胶水代码以 Apache-2.0 提供。

## 真机已验代码扩充（harmony-verified/，2026-12-30）

设备 HUAWEI Pura 70 Pro / HarmonyOS 6.0.1，release HAP。以下均真机验证通过：

- `workbench/` 本地工作台五段（项目/文件树/编辑/终端/变更）、红绿 Diff、长任务流式+取消
- `sandbox/` 沙盒后端 linux_exec/linux_file_ops 接 busybox、工具注册、passwd 噪音修复、工作区统一+旧文件迁移、快照 Diff
- `chat/` 键盘空白修复（ChatComposer）、HTML 预览标题栏避让、chatEngine 动态工具系统提示
- `harmony/Index.ets` 键盘 RESIZE 压缩模式（根治键盘开着点发送无反应）
- `harmony/oh-package.json5` WebView 本地 HAR 引用（ohpm registry 无 13.16.4 时的解法）

基线说明：以 VM 工程副本为准整理；电脑端 A+C 文件可能略有差异。
未包含：libgit2 本地 git、CPython（均已备包、未真机验证，验证后另行补充；
workbench/sandbox 中个别 git 路由代码为预留，未验部分请勿当作已验证功能）。
不含签名材料、API Key、个人数据；完整工程构建需按上文接入 JarvisAI 鸿蒙工程。

## 2026-12-31 更新：libgit2 + CPython 真机验证通过

包名已改为 `com.jarvisai.harmony`（原 `com.jarvisai.app`；
新包名装机是新 App、旧数据不带过去，DevEco 需按新包名重新
自动签名生成 profile）。

HUAWEI Pura 70 Pro、release HAP 真机验证：

- `harmony-verified/git/` libgit2 1.9.8 本地子集（dlopen
  `libjarvis_git.so`，约 1.67 MB，无 DT_NEEDED）：工作台变更页
  git init → 暂存 → 提交 → 日志真机全通。
  无网络命令（clone/push 不支持，如实报错）。
- `harmony-verified/python/` CPython 3.12.15 内嵌
  （`libjarvis_python.so` 约 14.2 MB + 标准库 zip 约 2.6 MB）：
  验证套件 version/print、json、hashlib、zlib、sqlite3 真机
  均 exit=0；`ssl` 预期失败（无 `_ssl`、无 https、无 pip、无 ctypes）。
- Python 已接进工具：`linux_exec`/工作台终端路由
  `python3`/`python`（`-c`、脚本文件、heredoc stdin、`--version`）；
  真机验 `python3 --version` 与 `python3 -c "print(1+1)"` 输出 2。
- `sandbox/`（沙盒路由 git+python、桥、工具描述）与
  `workbench/LocalWorkbenchScreen.tsx`（变更页 Git 区）已更新为
  真机验证版。

二进制（`.so`、标准库 zip）不在本仓；按桥源码自行构建后放
HAP `libs/arm64-v8a/`。不含签名材料、API Key、个人数据。
