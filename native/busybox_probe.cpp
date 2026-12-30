// JarvisAI busybox probe: NAPI fork + execve(libbusybox.so), pipe capture.
// ArkTS side: import probe from 'libbusybox_probe.so'; probe.exec(path, args)
// argv[0] is fixed to "busybox" so applet dispatch works (args[0] is applet).
#include <napi/native_api.h>

#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>
#include <chrono>
#include <dlfcn.h>
#include <mutex>
#include <thread>
#include <atomic>
#include <cstdio>
#include <memory>
#include <algorithm>
#include <limits.h>

extern char **environ;

namespace {

std::string ReadString(napi_env env, napi_value value) {
  size_t len = 0;
  napi_get_value_string_utf8(env, value, nullptr, 0, &len);
  std::string out(len, '\0');
  napi_get_value_string_utf8(env, value, out.data(), len + 1, &len);
  return out;
}

napi_value MakeResult(napi_env env, int exitCode, int errNo,
                      const std::string &out, const std::string &err,
                      bool truncatedOut = false, bool truncatedErr = false) {
  napi_value result = nullptr;
  napi_create_object(env, &result);
  napi_value v = nullptr;
  napi_create_int32(env, exitCode, &v);
  napi_set_named_property(env, result, "exitCode", v);
  napi_create_int32(env, errNo, &v);
  napi_set_named_property(env, result, "errno", v);
  napi_create_string_utf8(env, out.c_str(), out.size(), &v);
  napi_set_named_property(env, result, "stdout", v);
  napi_create_string_utf8(env, err.c_str(), err.size(), &v);
  napi_set_named_property(env, result, "stderr", v);
  napi_get_boolean(env, truncatedOut || truncatedErr, &v);
  napi_set_named_property(env, result, "truncated", v);
  napi_get_boolean(env, truncatedOut, &v);
  napi_set_named_property(env, result, "truncatedStdout", v);
  napi_get_boolean(env, truncatedErr, &v);
  napi_set_named_property(env, result, "truncatedStderr", v);
  return result;
}

napi_value Exec(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return MakeResult(env, -1, EINVAL, "", "exec(path, args) required");
  }
  std::string path = ReadString(env, argv[0]);
  uint32_t count = 0;
  napi_get_array_length(env, argv[1], &count);
  std::vector<std::string> args;
  for (uint32_t i = 0; i < count; i++) {
    napi_value item = nullptr;
    napi_get_element(env, argv[1], i, &item);
    args.push_back(ReadString(env, item));
  }

  int outPipe[2];
  int errPipe[2];
  int errnoPipe[2];
  if (pipe(outPipe) != 0 || pipe(errPipe) != 0 || pipe(errnoPipe) != 0) {
    return MakeResult(env, -1, errno, "", "pipe() failed");
  }
  fcntl(errnoPipe[1], F_SETFD, FD_CLOEXEC);

  pid_t pid = fork();
  if (pid < 0) {
    return MakeResult(env, -1, errno, "", "fork() failed");
  }
  if (pid == 0) {
    dup2(outPipe[1], STDOUT_FILENO);
    dup2(errPipe[1], STDERR_FILENO);
    close(outPipe[0]); close(outPipe[1]);
    close(errPipe[0]); close(errPipe[1]);
    close(errnoPipe[0]);
    std::vector<char *> cargv;
    cargv.push_back(const_cast<char *>("busybox"));
    for (auto &arg : args) {
      cargv.push_back(arg.data());
    }
    cargv.push_back(nullptr);
    execve(path.c_str(), cargv.data(), environ);
    int savedErrno = errno;
    (void)!write(errnoPipe[1], &savedErrno, sizeof(savedErrno));
    _exit(127);
  }

  close(outPipe[1]);
  close(errPipe[1]);
  close(errnoPipe[1]);

  std::string out;
  std::string err;
  pollfd fds[2] = {{outPipe[0], POLLIN, 0}, {errPipe[0], POLLIN, 0}};
  int openCount = 2;
  char buffer[4096];
  while (openCount > 0) {
    if (poll(fds, 2, 10000) <= 0) {
      break;
    }
    for (int i = 0; i < 2; i++) {
      if (fds[i].fd < 0 || !(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) {
        continue;
      }
      ssize_t n = read(fds[i].fd, buffer, sizeof(buffer));
      if (n > 0) {
        (i == 0 ? out : err).append(buffer, static_cast<size_t>(n));
      } else {
        close(fds[i].fd);
        fds[i].fd = -1;
        openCount--;
      }
    }
  }
  for (int i = 0; i < 2; i++) {
    if (fds[i].fd >= 0) {
      close(fds[i].fd);
    }
  }

  int childErrno = 0;
  ssize_t got = read(errnoPipe[0], &childErrno, sizeof(childErrno));
  close(errnoPipe[0]);
  if (got != static_cast<ssize_t>(sizeof(childErrno))) {
    childErrno = 0;
  }

  int status = 0;
  waitpid(pid, &status, 0);
  int exitCode = WIFEXITED(status) ? WEXITSTATUS(status) : -WTERMSIG(status);
  return MakeResult(env, exitCode, childErrno, out, err);
}


// ---- dlopen route: in-process busybox_lib_run (no execve) ----
// execLib(libPath, args, logPath, options?) -> {exitCode, errno, stdout,
// stderr, truncated, truncatedStdout, truncatedStderr}
// options: {cwd?: string, timeoutMs?: number, streamPath?: string}
// (default timeout 30s). streamPath is a real-path prefix: both
// streamPath+".out" and +".err" are truncated before the run starts
// (after the busy check, so a -4 rejection never wipes a still-running
// command's files) and every chunk DrainFd reads is appended to the
// matching file via a fd held open for the run, so JS can poll the
// files for streaming output. Stream files are NOT capped at 64KB
// like the in-memory result; a runaway command can grow them until
// it ends/times out. Best effort: if a stream file cannot be opened,
// that stream simply is not written and execution proceeds.
// dlopen failure: exitCode=-10, dlsym failure: -11, stderr=dlerror().
// chdir(cwd) failure: -2. Timeout: -3, worker thread keeps running
// (in-process code cannot be killed safely); while that worker is still
// alive new calls are rejected with -4 instead of racing it.

namespace {

using BusyboxLibRun = int (*)(char **);
std::mutex g_libMutex;
void *g_libHandle = nullptr;
BusyboxLibRun g_libRun = nullptr;
std::string g_libPath;
std::atomic<bool> g_busy{false};
std::atomic<bool> g_busyTimedOut{false};

constexpr size_t kMaxKeptOutput = 65536;

// Heap state shared with worker/reader threads so a timeout return
// never leaves detached threads touching dead stack variables.
struct ExecLibState {
  std::vector<std::string> args;
  std::string logPath;
  std::string streamPath;
  // Held-open stream fds (streamPath+".out"/".err"), -1 when unused
  // or failed to open. Ownership: before the reader threads start the
  // main thread closes them on early return (CloseStreamFds); once a
  // reader starts it owns its fd and closes it at pipe EOF, including
  // after a timeout detach -- the main thread must not touch them
  // after that. Each fd is written by exactly one reader thread, so
  // no locking is needed for the file writes themselves.
  int streamOutFd = -1;
  int streamErrFd = -1;
  std::mutex outMutex;
  std::string out;
  std::string err;
  std::atomic<int> exitCode{-3};
  std::atomic<bool> finished{false};
  std::atomic<bool> truncatedOut{false};
  std::atomic<bool> truncatedErr{false};
};

void LogStep(const std::string &logPath, const std::string &msg);

// Truncate/open the stream files. Called under g_libMutex after the
// busy check and before chdir, so a relative streamPath resolves
// against the app cwd, not the sandbox cwd.
void OpenStreamFiles(const std::shared_ptr<ExecLibState> &state) {
  if (state->streamPath.empty()) return;
  state->streamOutFd = open((state->streamPath + ".out").c_str(),
                            O_WRONLY | O_CREAT | O_TRUNC, 0644);
  int outErrno = state->streamOutFd < 0 ? errno : 0;
  state->streamErrFd = open((state->streamPath + ".err").c_str(),
                            O_WRONLY | O_CREAT | O_TRUNC, 0644);
  int errErrno = state->streamErrFd < 0 ? errno : 0;
  if (state->streamOutFd < 0 || state->streamErrFd < 0) {
    LogStep(state->logPath,
            "stream open failed outFd=" +
                std::to_string(state->streamOutFd) +
                " outErrno=" + std::to_string(outErrno) +
                " errFd=" + std::to_string(state->streamErrFd) +
                " errErrno=" + std::to_string(errErrno));
  }
}

// Early-return cleanup before reader threads take ownership.
void CloseStreamFds(const std::shared_ptr<ExecLibState> &state) {
  if (state->streamOutFd >= 0) close(state->streamOutFd);
  if (state->streamErrFd >= 0) close(state->streamErrFd);
  state->streamOutFd = -1;
  state->streamErrFd = -1;
}

// Drain until EOF (never stop early: a full pipe would block the
// worker), keeping only the first 64KB in memory. Every chunk is
// also written in full to the stream file (when open) so a JS
// poller sees output as it arrives; no fsync -- same-device page
// cache is immediately visible to the reader. A stream write error
// (e.g. disk full) disables that stream file but never stops the
// drain. After a timeout detach this keeps appending to the same
// file until EOF; if JS has already deleted the file the writes go
// to the unlinked inode and do not recreate it.
void DrainFd(int fd, std::shared_ptr<ExecLibState> state, bool isOut) {
  int streamFd = isOut ? state->streamOutFd : state->streamErrFd;
  char buffer[4096];
  ssize_t n;
  while ((n = read(fd, buffer, sizeof(buffer))) > 0) {
    if (streamFd >= 0) {
      const char *p = buffer;
      size_t left = static_cast<size_t>(n);
      while (left > 0) {
        ssize_t w = write(streamFd, p, left);
        if (w <= 0) {
          if (w < 0 && errno == EINTR) continue;
          close(streamFd);
          streamFd = -1;
          break;
        }
        p += w;
        left -= static_cast<size_t>(w);
      }
    }
    std::lock_guard<std::mutex> lock(state->outMutex);
    std::string &dst = isOut ? state->out : state->err;
    if (dst.size() < kMaxKeptOutput) {
      size_t keep = std::min(static_cast<size_t>(n),
                             kMaxKeptOutput - dst.size());
      dst.append(buffer, keep);
      if (keep < static_cast<size_t>(n)) {
        (isOut ? state->truncatedOut : state->truncatedErr) = true;
      }
    } else {
      (isOut ? state->truncatedOut : state->truncatedErr) = true;
    }
  }
  if (streamFd >= 0) close(streamFd);
  close(fd);
}

// Step log: append one line + fsync per step, survives crash.
void LogStep(const std::string &logPath, const std::string &msg) {
  if (logPath.empty()) return;
  int fd = open(logPath.c_str(), O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (fd < 0) return;
  std::string line = msg + "\n";
  (void)!write(fd, line.data(), line.size());
  fsync(fd);
  close(fd);
}

napi_value ExecLib(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {nullptr, nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return MakeResult(env, -1, EINVAL, "", "execLib(path, args) required");
  }
  std::string logPath = argc >= 3 ? ReadString(env, argv[2]) : "";
  std::string cwd;
  std::string streamPath;
  int timeoutMs = 30000;
  if (argc >= 4 && argv[3] != nullptr) {
    napi_valuetype type = napi_undefined;
    napi_value prop = nullptr;
    if (napi_get_named_property(env, argv[3], "cwd", &prop) == napi_ok &&
        napi_typeof(env, prop, &type) == napi_ok && type == napi_string) {
      cwd = ReadString(env, prop);
    }
    if (napi_get_named_property(env, argv[3], "timeoutMs", &prop) == napi_ok &&
        napi_typeof(env, prop, &type) == napi_ok && type == napi_number) {
      int32_t v = 0;
      if (napi_get_value_int32(env, prop, &v) == napi_ok && v > 0) {
        timeoutMs = v;
      }
    }
    if (napi_get_named_property(env, argv[3], "streamPath", &prop) ==
            napi_ok &&
        napi_typeof(env, prop, &type) == napi_ok && type == napi_string) {
      streamPath = ReadString(env, prop);
    }
  }
  if (timeoutMs < 1000) timeoutMs = 1000;
  if (timeoutMs > 120000) timeoutMs = 120000;
  std::string path = ReadString(env, argv[0]);
  uint32_t count = 0;
  napi_get_array_length(env, argv[1], &count);
  auto state = std::make_shared<ExecLibState>();
  state->logPath = logPath;
  state->streamPath = streamPath;
  for (uint32_t i = 0; i < count; i++) {
    napi_value item = nullptr;
    napi_get_element(env, argv[1], i, &item);
    state->args.push_back(ReadString(env, item));
  }

  if (g_busy && g_busyTimedOut) {
    return MakeResult(env, -4, EBUSY, "",
                      "busybox busy: previous command timed out and is "
                      "still running");
  }
  LogStep(logPath, "step1 execLib start args=" +
                       (state->args.empty() ? std::string("(none)")
                                            : state->args[0]));
  std::lock_guard<std::mutex> lock(g_libMutex);
  if (g_busy && g_busyTimedOut) {
    return MakeResult(env, -4, EBUSY, "",
                      "busybox busy: previous command timed out and is "
                      "still running");
  }
  LogStep(logPath, "step2 mutex acquired");
  // Truncate stream files only now: a -4 rejection above must not
  // wipe the files of the still-running timed-out command.
  OpenStreamFiles(state);
  if (g_libHandle == nullptr || g_libPath != path) {
    LogStep(logPath, "step3 before dlopen " + path);
    dlerror();
    g_libHandle = dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
    LogStep(logPath, std::string("step4 after dlopen handle=") +
                         (g_libHandle ? "ok" : "null"));
    if (g_libHandle == nullptr) {
      const char *e = dlerror();
      int savedErrno = errno;
      CloseStreamFds(state);
      return MakeResult(env, -10, savedErrno, "",
                        std::string("dlopen failed: ") + (e ? e : "?"));
    }
    g_libPath = path;
    dlerror();
    g_libRun = reinterpret_cast<BusyboxLibRun>(
        dlsym(g_libHandle, "busybox_lib_run"));
    LogStep(logPath, std::string("step5 after dlsym run=") +
                         (g_libRun ? "ok" : "null"));
    if (g_libRun == nullptr) {
      const char *e = dlerror();
      int savedErrno = errno;
      CloseStreamFds(state);
      return MakeResult(env, -11, savedErrno, "",
                        std::string("dlsym busybox_lib_run failed: ") +
                            (e ? e : "?"));
    }
  }

  // chdir into the requested cwd, restoring the app cwd afterwards.
  // On timeout the restore happens while the worker may still run:
  // leaving the whole app in the sandbox cwd would be worse, and
  // g_busy blocks new busybox calls until the worker finishes.
  std::string savedCwd;
  if (!cwd.empty()) {
    char buf[PATH_MAX];
    if (getcwd(buf, sizeof(buf)) != nullptr) savedCwd = buf;
    if (chdir(cwd.c_str()) != 0) {
      int e = errno;
      CloseStreamFds(state);
      return MakeResult(env, -2, e, "",
                        "chdir failed: " + cwd + ": " + strerror(e));
    }
  }

  LogStep(logPath, "step6 lib ready, before pipe/dup2");
  int outPipe[2];
  int errPipe[2];
  if (pipe(outPipe) != 0 || pipe(errPipe) != 0) {
    int savedErrno = errno;
    LogStep(logPath, "step6b pipe failed");
    CloseStreamFds(state);
    if (!savedCwd.empty()) (void)chdir(savedCwd.c_str());
    return MakeResult(env, -1, savedErrno, "", "pipe() failed");
  }
  int savedOut = dup(STDOUT_FILENO);
  int savedErr = dup(STDERR_FILENO);
  fflush(nullptr);
  dup2(outPipe[1], STDOUT_FILENO);
  dup2(errPipe[1], STDERR_FILENO);
  close(outPipe[1]);
  close(errPipe[1]);
  LogStep(logPath, "step7 dup2 done, before threads");

  std::thread outReader([state, fd = outPipe[0]] { DrainFd(fd, state, true); });
  std::thread errReader(
      [state, fd = errPipe[0]] { DrainFd(fd, state, false); });

  BusyboxLibRun run = g_libRun;
  g_busy = true;
  g_busyTimedOut = false;
  std::thread worker([state, run] {
    LogStep(state->logPath, "step8 worker thread start");
    std::vector<char *> cargv;
    cargv.push_back(const_cast<char *>("busybox"));
    for (auto &arg : state->args) cargv.push_back(arg.data());
    cargv.push_back(nullptr);
    LogStep(state->logPath, "step9 before busybox_lib_run");
    state->exitCode = run(cargv.data());
    LogStep(state->logPath,
            "step10 after busybox_lib_run exit=" +
                std::to_string(state->exitCode.load()));
    state->finished = true;
    g_busy = false;
    g_busyTimedOut = false;
  });
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(timeoutMs);
  while (!state->finished &&
         std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  const bool finished = state->finished.load();
  LogStep(logPath, std::string("step11 wait done finished=") +
                       (finished ? "1" : "0"));
  if (finished) {
    worker.join();
  } else {
    if (!state->finished) g_busyTimedOut = true;
    worker.detach();
    std::lock_guard<std::mutex> outLock(state->outMutex);
    state->err += "\n[busybox] timeout " + std::to_string(timeoutMs) +
                  "ms, worker thread left running";
  }
  fflush(nullptr);
  dup2(savedOut, STDOUT_FILENO);
  dup2(savedErr, STDERR_FILENO);
  close(savedOut);
  close(savedErr);
  if (!savedCwd.empty()) (void)chdir(savedCwd.c_str());
  // Readers own and close the pipe read ends; on timeout do not block
  // joining them (they exit at EOF once the worker stops writing).
  if (finished) {
    outReader.join();
    errReader.join();
  } else {
    outReader.detach();
    errReader.detach();
  }
  std::string out;
  std::string err;
  {
    std::lock_guard<std::mutex> outLock(state->outMutex);
    out = state->out;
    err = state->err;
  }
  LogStep(logPath, "step12 fd restored, return exit=" +
                       std::to_string(state->exitCode.load()));
  return MakeResult(env, state->exitCode.load(), 0, out, err,
                    state->truncatedOut.load(), state->truncatedErr.load());
}

} // namespace

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor desc[2] = {
      {"exec", nullptr, Exec, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"execLib", nullptr, ExecLib, nullptr, nullptr, nullptr, napi_default,
       nullptr}};
  napi_define_properties(env, exports, 2, desc);
  return exports;
}

} // namespace

extern "C" __attribute__((constructor)) void RegisterBusyboxProbe() {
  static napi_module module = {1, 0, __FILE__, Init, "busybox_probe",
                               nullptr, {nullptr}};
  napi_module_register(&module);
}
