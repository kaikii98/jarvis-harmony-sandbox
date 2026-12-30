# busybox dlopen 路线 · 写回清单（VM → D:\JarvisA）

日期：2026-12-29。背景：execve 真机全 errno=13（自签名 libbusybox.so 也拒），
childProcessManager 手机不支持。改进程内 dlopen 调 busybox 入口，不 exec。

## 产物 libbusybox_lib.so

- busybox 1.36.1 aarch64 共享库：`CONFIG_BUILD_LIBBUSYBOX=y` +
  `CONFIG_FEATURE_LIBBUSYBOX_STATIC=y`（musl 静态拉入，`-Wl,-static`）+
  `CONFIG_FEATURE_SHARED_BUSYBOX=y`（导出 lbb_main 的开关）+ 关 TC。
  注意 BUILD_LIBBUSYBOX 与 STATIC/PIE 互斥，不能开 CONFIG_STATIC。
- 大小 1,850,464 B，sha256
  `f95fb4414a8480bebbeb562a82824ecea4edadd197ddffe9c8d0bdaeac33bd9d`
- `file`：ELF 64-bit LSB shared object, ARM aarch64, dynamically linked（无 INTERP）
- DT_NEEDED：无（musl 已静态拉入，不依赖系统 libc 版本）；SONAME libbusybox.so.1.36.1
- 导出符号：`lbb_main`、`busybox_lib_run`（新增包装，见下）+ 约 685 个 musl 符号
  （RTLD_LOCAL 加载，符号污染风险见风险节）；未定义符号仅 5 个 weak
  （_ITM_*、__cxa_finalize、__register_frame_info 等，dlopen 可容忍）
- 未 strip（含 debug_info，VM 无 llvm-strip，strip wrapper 为拷贝占位）

### 关键补丁：exit 拦截

`lbb_main()` 结尾 `run_applet_and_exit()` 调 `exit()`，进程内直调会杀 App。
在 `libbb/appletlib.c` 末尾加 `busybox_lib_run(argv)`：setjmp 设防后调
lbb_main，库内 `exit()` 被同文件定义拦截（hidden 符号，内部调用绑定本地），
fflush 后 longjmp 回包装返回退出码。applet 正常 return 与 xfunc_die 都走此路。
`_exit()` 不拦截（ash 极少数路径可能用，命中即杀 App，真机观察）。

### 构建复现

```bash
# 源码 busybox-1.36.1.tar.bz2 + musl.cc aarch64 sysroot，clang wrapper 同前
# (src/wrap/aarch64-linux-musl-gcc；strip/nm/objcopy/ranlib 为占位脚本，
#  strip 占位把输入拷到 -o 输出)
make defconfig
# .config: 关 TC、关 STATIC/PIE，
#   CONFIG_BUILD_LIBBUSYBOX=y
#   CONFIG_FEATURE_LIBBUSYBOX_STATIC=y
#   CONFIG_FEATURE_SHARED_BUSYBOX=y
yes "" | make oldconfig
# appletlib.c 末尾追加 busybox_lib_run + exit 拦截（见上）
make -j$(nproc) CROSS_COMPILE=aarch64-linux-musl-
# 产物 0_lib/libbusybox.so.1.36.1_unstripped -> libbusybox_lib.so
```

## 接入方式

- NAPI `busybox_probe.cpp` 新增 `execLib(path, args)`：dlopen(RTLD_NOW|RTLD_LOCAL)
  缓存 handle、dlsym `busybox_lib_run`、独立线程调用（argv[0]="busybox"，
  args[0] 为 applet）、dup2 管道捕获 stdout/stderr（fd 1/2 全局，mutex 串行）、
  5 秒超时（超时线程 detach 留运行，进程内无法安全杀，探针限制）。
  dlopen 失败 exitCode=-10、dlsym 失败 -11，stderr 带 dlerror 原文。
  旧 fork+execve `exec` 保留未删。
- ArkTS `BusyboxProbeModule.ets` 改调 execLib，路径拼 nativeLibraryPath +
  `/libbusybox_lib.so`，结果加 `route: 'dlopen'`；JS 接口 execBusyboxAsync 不变，
  沙盒页按钮不变，输出行加 `route=` 显示。
- `sh -c` 设计：ash 在进程内跑，内置命令（echo/算术/管道中 nofork applet）
  应可用；ash 里 exec 外部命令仍会 EACCES 或 fork 后 exec 失败——
  四命令中 `sh -c 'echo $((40+2))'` 是纯内置，正好验证此边界。

## 改动文件（writeback3/ 同相对路径，共 6 个）

新增：
1. `harmony/entry/libs/arm64-v8a/libbusybox_lib.so` — 上述共享库（1,850,464 B）。
   电脑上自签名版 libbusybox.so 保持不动，两文件并存。

修改（整文件替换）：
2. `harmony/entry/src/main/cpp/busybox_probe.cpp` — 新增 execLib（8386 B）。
   CMakeLists 不用改（busybox_probe target 已有，dlopen 在 OHOS libc 内）。
3. `harmony/entry/src/main/ets/busybox/BusyboxProbeModule.ets` — dlopen 路线（2141 B）。
4. `harmony/entry/src/main/ets/busybox/BusyboxProbeBinding.d.ts` — 加 execLib 声明（334 B）。
5. `harmony/entry/oh-package.json5` — nativeComponents 加 libbusybox_lib.so（803 B）。
   注意：此版按电脑基线（writeback1，未含 child 桥条目）；若电脑已写回
   writeback2，需把 libbusybox_child.so 条目加回。
6. `src/services/sandbox/busyboxProbe.ts` — route 字段与显示（1667 B）。

## 写回前备份旧文件（D:\JarvisA 下）

建议目录 `D:\JarvisA-backup-20261229-busybox3\` 保持相对路径：
- harmony\entry\src\main\cpp\busybox_probe.cpp
- harmony\entry\src\main\ets\busybox\BusyboxProbeModule.ets
- harmony\entry\src\main\ets\busybox\BusyboxProbeBinding.d.ts
- harmony\entry\oh-package.json5
- src\services\sandbox\busyboxProbe.ts
（libbusybox_lib.so 为新增，无旧文件。）

## 构建装机（PowerShell，只粘一次）

```powershell
$env:Path = "D:\Huawei\DevEco Studio\tools\node;D:\Huawei\DevEco Studio\tools\ohpm\bin;D:\Huawei\DevEco Studio\tools\hvigor\bin;" + $env:Path
cd D:\JarvisA
node node_modules\@expo-harmony\cli\build\bin\expo-harmony.js run --variant release --no-bundler --device <device-hdc-address>
```

真机地址以 `hdc list targets` 为准（无线调试端口会变）。DevEco 直接 Run 是
debug 包会覆盖 release。

## 真机验证

打开 App → 本地编程环境页 → 点「busybox 真机验证」，预期：
- echo：route=dlopen exit=0 stdout="hello-harmony\n"
- ls /：exit=0 列根目录（沙箱视图）
- cat /proc/self/cmdline：exit=0 有内容
- sh -c echo $((40+2))：exit=0 stdout="42\n"（ash 内置命令）
截图含 route/exit/errno/path。

## 失败判读

| 现象 | 判读 | 下一步 |
|---|---|---|
| exit=-10，stderr dlopen failed: … | .so 加载被拒（签名域/重定位/符号） | 看 dlerror 原文：cannot locate symbol → OHOS libc 缺符号；Permission denied → 预置 .so 未签名，试 binary-sign-tool selfSign 后重构建 |
| exit=-11 dlsym failed | 入口符号未导出 | 核对 libbusybox_lib.so sha256 与本清单一致 |
| 点按钮 App 直接闪退 | _exit 命中或 musl 全局状态与 OHOS libc 冲突（malloc/environ/TLS） | hilog 看崩溃栈；转 OHOS NDK 编译版（libc 同源）或 WASM 路线 |
| echo 通、ls/cat 通、sh -c 不通 | ash 进程内限制（fork/exec 外部命令） | 符合预期边界：产品化用白名单 applet 直调，不经 sh |
| 第一条通、后续异常/输出串扰 | busybox 全局状态未重置（getopt/applet_name） | 产品化需每命令重置或单次 dlclose 重载 |
| exit=-3 timeout | 命令卡死，线程留运行 | 重启 App；记录卡在哪条 |

## 已验证 / 未验证

- VM：libbusybox_lib.so 编译成功，lbb_main/busybox_lib_run 已导出，
  无 DT_NEEDED；busybox_probe.cpp 用 stub napi 头 clang 语法检查通过；
  `npx tsc --noEmit` 无 busybox 新错误（存量 hvigorfile/global/ChatScreen
  harmony 比较错误与本次无关）。
- 未验证：ArkTS/C++ 真编译（VM 无鸿蒙 SDK）、dlopen 是否被签名域放行、
  musl 静态库与 OHOS libc 共存（符号 interposition、TLS、malloc 双份）、
  重复调用全局状态、ash 进程内行为——正是真机验证要回答的。
- 风险：命令崩溃带崩 App、无进程隔离、fd 1/2 捕获期间 App 其他日志被吞；
  探针可接受，产品化需评估。busybox GPLv2，分发保留许可证与源码获取方式。

## 真机崩溃判读与修复（2026-12-29 12:44）

- 现象：点验证按钮 App 闪退，cppcrash.log 为 SIGSYS(SYS_SECCOMP)，
  busybox 线程 libbusybox_lib.so 调 setgid → 系统 ld-musl __synccall →
  do_setxid syscall 被 seccomp 杀。dlopen 本身已成功（库加载并运行到
  applet 入口），证明签名域放行 dlopen。
- 根源：CONFIG_FEATURE_SUID=y 时 check_suid() 对 BB_SUID_DROP applet
  调 setgid(rgid)/setuid(ruid) 降权，鸿蒙 seccomp 禁 setxid 类 syscall。
- 修复：关 CONFIG_FEATURE_SUID / FEATURE_SUID_CONFIG /
  FEATURE_SUID_CONFIG_QUIET（check_suid 变空操作）；appletlib.c 包装区
  另加 hidden no-op 拦截 setuid/setgid/seteuid/setegid/setreuid/
  setregid/setresuid/setresgid/setgroups（返回 0），链接加
  -Wl,-Bsymbolic-functions 使库内调用绑定本地拦截。chroot/mount 等
  只在对应 applet 内、入口路径不触发，未动。
- 新产物 libbusybox_lib.so：1,822,520 B，sha256
  8d6c0f75e9f364684f5ef80f4d4f3a24f188638bda70ac44725184aa532dc715
  （旧版 1,850,464 B f95fb441… 作废）。已覆盖 busybox-poc/ 与
  writeback3/harmony/entry/libs/arm64-v8a/ 两处。nm -D 核对：
  busybox_lib_run/lbb_main 已导出，setuid/setgid 无未定义引用。
- 写回：只需替换电脑 harmony\entry\libs\arm64-v8a\libbusybox_lib.so
  一个文件后重构建装机，其余 5 文件不变。

## 真机崩溃判读与修复二（2026-12-29 13:02 step log）

- 现象：分步日志 step1–9 全过（dlopen/dlsym/dup2/worker 线程 ok），
  死在 step9 before busybox_lib_run 之后、echo applet 内，无 step10。
- 判读：上一版链接带 -Wl,-Bsymbolic-functions，库内 libc 函数调用
  （puts/malloc/fflush 等）被绑到静态拉入的 musl 副本；该副本未经
  __libc_start_main 初始化（environ/stdio/malloc 锁/TLS），与系统
  musl 的 stdout FILE 等数据符号混用，echo 内崩溃。
- 修复（路线 A）：去掉 -Bsymbolic-functions 重编。libc 函数经 PLT
  按全局作用域优先绑系统 musl（已初始化）；exit/setxid 拦截不受
  影响——编译本就带 -fvisibility=hidden，exit 定义与 setuid/setgid
  等 hidden alias 均本地绑定、未导出（nm -D 核对无 exit/setuid），
  check_suid 已关、echo 路径不调 setxid。未选 B（OHOS NDK 动态版，
  更重，A 不通再上）与 C（手动初始化静态 musl，易漏）。
- 新产物 libbusybox_lib.so：1,845,504 B，sha256
  9418f5189d3cfa4801d326522f122103bac7ee483764469ead41e008f78e86ad
  （旧版 1,822,520 B 8d6c0f75… 作废）。无 DT_NEEDED、无
  DF_SYMBOLIC；导出 679 符号含 busybox_lib_run/lbb_main；未定义
  符号仅 5 个 weak（_ITM_*、__cxa_finalize、__deregister/
  __register_frame_info）。已覆盖 busybox-poc/ 与
  writeback3/harmony/entry/libs/arm64-v8a/ 两处。
- 写回：只需替换电脑 harmony\entry\libs\arm64-v8a\libbusybox_lib.so
  一个文件后重构建装机，点验证看 step log 是否过 step10、
  echo stdout=hello-harmony。仍崩则转路线 B（OHOS NDK 编动态版，
  DT_NEEDED 系统 libc）。

## 真机四命令与 sh 修复（2026-12-29 13:17）

- 四命令结果：echo exit=0、ls / exit=1（根目录权限，预期内）、
  cat exit=0、sh -c 死在 step9 busybox_lib_run 内（ash，无 step10）。
- ash 进程内嫌疑：ASH_JOB_CONTROL=y 时 job control 初始化
  （tcgetpgrp/setpgid/tcsetpgrp 触碰宿主进程组/终端）；ash 子命令
  fork/vfork 克隆宿主进程、子进程 _exit 未拦截（旧版只拦 exit）；
  ASH_MAIL/ASH_IDLE_TIMEOUT 的 stat/定时；environ 为空时 ash
  变量初始化遍历空指针。
- 修复：关 CONFIG_ASH_JOB_CONTROL / ASH_MAIL / ASH_IDLE_TIMEOUT；
  appletlib.c 包装区加 hidden 拦截——_exit/_Exit 同 exit 走
  setjmp/longjmp 返回（非激活时 syscall exit_group），fork/vfork
  返回 -1/EAGAIN（外部命令在 sh 内将报 fork 失败，纯内置命令不受
  影响），setpgid/tcsetpgrp/tcgetpgrp no-op 返回 0；busybox_lib_run
  入口 environ 为空时填空环境数组。
- JS：ls 改验工作区目录（documentDirectory 运行时拼路径，
  '@workspace' 占位），不再 ls /。
- 新产物 libbusybox_lib.so：1,830,784 B，sha256
  3c856fe950ea9e2b1a217cbbae30f8912e6f428fb638eb95dcac360cd4affc2b
  （旧版 1,845,504 B 9418f518… 作废）。nm -D 核对：
  busybox_lib_run/lbb_main 已导出，fork/_exit/setpgid 未导出
  （hidden 本地绑定），未定义符号仅 5 个 weak，无 DT_NEEDED。
  已覆盖 busybox-poc/ 与 writeback3 对应路径；busyboxProbe.ts
  已更新 app/ 与 writeback3/writeback4 三处。
- 写回：替换电脑 harmony\entry\libs\arm64-v8a\libbusybox_lib.so
  与 src\services\sandbox\busyboxProbe.ts 两文件后重构建装机，
  点验证预期四条：echo hello-harmony、ls 工作区列文件、
  cat 有内容、sh -c 输出 42，均 exit=0。sh 仍死则看 step log
  与新 cppcrash，下一嫌疑为 ash 信号处理/全局状态二次调用。
