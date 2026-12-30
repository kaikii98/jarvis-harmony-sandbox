// JarvisAI embedded Python bridge: dlopen libjarvis_python.so
// (musl static CPython 3.12, same route as busybox/libgit2) and call
// jarvis_python_run(code, cwd, homeDir, timeoutMs) -> JSON.
// ArkTS side: import python from 'libpython_bridge.so';
// python.run(libPath, code, cwd, homeDir, timeoutMs)
// Returns the JSON string from the library, or a synthesized error
// JSON with exitCode -10 (dlopen) / -11 (dlsym), mirroring git_bridge.
#include <napi/native_api.h>

#include <dlfcn.h>
#include <mutex>
#include <string>

namespace {

using PythonRunFn = char *(*)(const char *, const char *, const char *, int);
using PythonFreeFn = void (*)(char *);

std::mutex g_mutex;
void *g_handle = nullptr;
PythonRunFn g_run = nullptr;
PythonFreeFn g_free = nullptr;

std::string ReadString(napi_env env, napi_value value) {
  size_t len = 0;
  napi_get_value_string_utf8(env, value, nullptr, 0, &len);
  std::string out(len, '\0');
  napi_get_value_string_utf8(env, value, out.data(), len + 1, &len);
  return out;
}

std::string JsonEscape(const std::string &in) {
  std::string out;
  for (char c : in) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

napi_value MakeJson(napi_env env, const std::string &json) {
  napi_value v = nullptr;
  napi_create_string_utf8(env, json.c_str(), json.size(), &v);
  return v;
}

napi_value ErrorJson(napi_env env, int exitCode, const std::string &msg) {
  return MakeJson(env, "{\"ok\":false,\"exitCode\":" +
                           std::to_string(exitCode) +
                           ",\"stdout\":\"\",\"stderr\":\"" +
                           JsonEscape(msg) +
                           "\",\"truncated\":false,\"timedOut\":false}");
}

napi_value Run(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5] = {nullptr, nullptr, nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 5) {
    return ErrorJson(env, -1,
                     "run(libPath, code, cwd, homeDir, timeoutMs) required");
  }
  const std::string libPath = ReadString(env, argv[0]);
  const std::string code = ReadString(env, argv[1]);
  const std::string cwd = ReadString(env, argv[2]);
  const std::string homeDir = ReadString(env, argv[3]);
  int32_t timeoutMs = 0;
  napi_get_value_int32(env, argv[4], &timeoutMs);

  // Interpreter is resident and runs are serialized inside the
  // library too; this mutex also guards the dlopen handle.
  // NOTE: this blocks the calling ArkTS thread for the whole run,
  // same as git_bridge/busybox probe. timeoutMs interrupts pure
  // Python loops (exitCode -3); blocking C calls can overrun it.
  std::lock_guard<std::mutex> lock(g_mutex);
  if (!g_handle) {
    dlerror();
    g_handle = dlopen(libPath.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!g_handle) {
      const char *e = dlerror();
      return ErrorJson(env, -10,
                       std::string("dlopen failed: ") + (e ? e : "?"));
    }
    g_run = reinterpret_cast<PythonRunFn>(
        dlsym(g_handle, "jarvis_python_run"));
    g_free = reinterpret_cast<PythonFreeFn>(
        dlsym(g_handle, "jarvis_python_free"));
    if (!g_run || !g_free) {
      const char *e = dlerror();
      return ErrorJson(env, -11,
                       std::string("dlsym failed: ") + (e ? e : "?"));
    }
  }
  char *raw = g_run(code.c_str(), cwd.c_str(), homeDir.c_str(), timeoutMs);
  if (!raw) {
    return ErrorJson(env, 1, "jarvis_python_run returned null");
  }
  std::string json(raw);
  g_free(raw);
  return MakeJson(env, json);
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor desc[1] = {
      {"run", nullptr, Run, nullptr, nullptr, nullptr, napi_default, nullptr}};
  napi_define_properties(env, exports, 1, desc);
  return exports;
}

} // namespace

extern "C" __attribute__((constructor)) void RegisterPythonBridge() {
  static napi_module module = {1, 0, __FILE__, Init, "python_bridge", nullptr,
                               {nullptr}};
  napi_module_register(&module);
}
