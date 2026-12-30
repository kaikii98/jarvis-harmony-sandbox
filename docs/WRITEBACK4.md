# busybox 第二次闪退定位 · 分步日志写回清单

日期：2026-12-29。背景：第一次 SIGSYS setgid 已修（关 SUID + 拦截 setxid，
新库 1,822,520 B 已写回构建），点验证仍闪退；faultlog 无权限，
hilog 只看到 cppcrash 文件名。本批只加定位手段，不改路线。

## 审计结论（echo 路径崩溃点，按嫌疑排序）

1. **套件四条连跑，崩溃未必在 echo**：旧版依次 echo/ls/cat/sh -c，
   sh -c 的 ash 会 fork、可能 _exit（未拦截）、exec 外部命令；
   ls/cat 走 getenv/locale/目录遍历。无日志时无法区分崩在哪条。
   本批改只跑 echo 一条，先定性。
2. **-Bsymbolic-functions 是第二版新增变量**：第一版库内 setgid 解析到
   系统 ld-musl（崩溃栈实证符号 interposition）；第二版库内调用改绑
   静态 musl 副本。静态 musl 未经 __libc_start_main 初始化：
   environ 为空、auxv/页大小未设、malloc 锁与 arena、stdio FILE 锁、
   errno/TLS（__errno_location 靠 TP 偏移，OHOS musl fork 布局若不同
   会写坏内存）。echo 的 puts/fflush/malloc 都可能在此崩。
3. **exit 拦截**：库内 exit() 导出符号 + setjmp/longjmp；fflush(NULL)
   刷的是库内 musl 的 FILE 链表，未初始化时可能崩；longjmp 跨
   C++ 帧（worker lambda）跳过析构，探针可接受但属未定义行为边缘。
4. **dup2 全局 fd 1/2**：捕获期间 RN/Chromium 等线程写 stdout 进管道，
   reader 线程排空；若某线程写满且 reader 先退出会 SIGPIPE。
5. **数据竞争**：旧版 finished/exitCode 普通 bool/int 跨线程读写（UB）；
   本批改 std::atomic。超时 detach 后 worker 仍写 out/err 引用是 UAF，
   echo 不触发，未改（探针限制）。
6. **重复调用全局状态**：applet_name/getopt/option_mask 不重置，
   第二条起可能异常——只跑 echo 后此项暂排除。
7. seccomp 其他 syscall：echo 路径除 setxid 外无 mount/chroot 类调用，
   嫌疑低；若 step9 后崩且非上述原因，再逐个拦。

## 改动（writeback4/ 同相对路径，共 5 个，整文件替换）

1. `harmony/entry/src/main/cpp/busybox_probe.cpp`（9959 B）—
   execLib(path,args,logPath)：每步 append 写 logPath 并 fsync：
   step1 start / step2 mutex / step3 before dlopen / step4 after dlopen /
   step5 after dlsym / step6 pipe 前 / step7 dup2 后 / step8 worker 启动 /
   step9 before busybox_lib_run / step10 after（带 exit）/ step11 wait 完 /
   step12 fd 恢复返回。finished/exitCode 改 atomic。
2. `harmony/entry/src/main/ets/busybox/BusyboxProbeModule.ets`（2360 B）—
   解析 JS 传的 {args, logPath}（兼容旧数组格式），logPath 传给 execLib。
   含 catch {} 与 BusyboxExecResult 显式类型两处 ArkTS 修复。
3. `harmony/entry/src/main/ets/busybox/BusyboxProbeBinding.d.ts`（351 B）—
   execLib 三参声明。
4. `src/services/sandbox/busyboxProbe.ts`（2450 B）— 只跑 echo；
   logPath = documentDirectory + busybox-probe.log（去 file:// 前缀）；
   新增 readBusyboxProbeLog()；套件结果末尾附 step log。
   注：filesDir 路径由 JS documentDirectory 提供、ArkTS 转传 NAPI
   （VM 无 oh_modules，ExpoModule context 拿 filesDir 的签名无法核实，
   不冒险猜 API）。
5. `src/features/sandbox/LinuxSandboxScreen.tsx`（42951 B）—
   harmony 时挂载即读上次 step log 显示在验证按钮下方。

libbusybox_lib.so 不变（电脑上 1,822,520 B 自签名无关版保持）。

## 写回前备份（D:\JarvisA 下，建议 D:\JarvisA-backup-20261229-busybox4\）

- harmony\entry\src\main\cpp\busybox_probe.cpp
- harmony\entry\src\main\ets\busybox\BusyboxProbeModule.ets
- harmony\entry\src\main\ets\busybox\BusyboxProbeBinding.d.ts
- src\services\sandbox\busyboxProbe.ts
- src\features\sandbox\LinuxSandboxScreen.tsx

注意 LinuxSandboxScreen.tsx 电脑基线含键盘批次外改动时先核哈希，
冲突只贴 busybox 相关增量（import + 挂载 useEffect）。

## 构建装机（PowerShell，只粘一次）

```powershell
$env:Path = "D:\Huawei\DevEco Studio\tools\node;D:\Huawei\DevEco Studio\tools\ohpm\bin;D:\Huawei\DevEco Studio\tools\hvigor\bin;" + $env:Path
cd D:\JarvisA
node node_modules\@expo-harmony\cli\build\bin\expo-harmony.js run --variant release --no-bundler --device <device-hdc-address>
```

真机地址以 hdc list targets 为准。DevEco 直接 Run 是 debug 会覆盖 release。

## 真机验证

1. 打开 App → 本地编程环境页（先看有无「上次 step log」，有则截图）。
2. 点「busybox 真机验证」（现在只跑 echo）。
3. 不闪退：截图结果（含 step log，应到 step12、stdout hello-harmony）。
4. 闪退：重开 App → 本地编程环境页，按钮下方显示上次 step log，
   截图最后一行 step——崩溃就在该步与下一步之间。

## 判读

| 最后一步 | 崩溃点 | 下一步 |
|---|---|---|
| 无日志/不到 step1 | JS→ArkTS→NAPI 没进来或 logPath 不可写 | 查 documentDirectory 路径与模块注册 |
| step3 | dlopen 本身 | dlerror 拿不到即崩，查签名/重定位 |
| step7/step8 | dup2/线程创建 | fd 捕获路线问题 |
| step9 | busybox_lib_run 内部（静态 musl 未初始化/TLS/fflush/exit 拦截） | 转 OHOS NDK 编译版（libc 同源）或给库补 musl 初始化 |
| step10/step11 | 返回后恢复 fd/reader join | 捕获收尾问题 |
| step12 齐全 | echo 通 | 再逐条加回 ls/cat/sh -c 定位 |

## 已验证 / 未验证

- VM：npx tsc --noEmit 无 busybox/LinuxSandbox 新错误。
- 未验证：ArkTS/C++ 真编译（VM 无鸿蒙 SDK）、documentDirectory 在
  鸿蒙 expo-file-system 下的实际路径形态（若带 file:// 已剥离，
  若为空则日志写不进、step 全无，按判读表第一行处理）。
