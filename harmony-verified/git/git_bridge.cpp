// JarvisAI local git bridge: dlopen libjarvis_git.so (musl static libgit2,
// same route as busybox) and call jarvis_git_run(requestJson) -> JSON.
// ArkTS side: import git from 'libgit_bridge.so'; git.run(libPath, requestJson)
// Returns the JSON string from the library, or a synthesized error JSON
// with exitCode -10 (dlopen) / -11 (dlsym) mirroring busybox conventions.
#include <napi/native_api.h>

#include <dlfcn.h>
#include <mutex>
#include <string>

namespace {

using GitRunFn = char *(*)(const char *);
using GitFreeFn = void (*)(char *);

std::mutex g_mutex;
void *g_handle = nullptr;
GitRunFn g_run = nullptr;
GitFreeFn g_free = nullptr;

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
                           JsonEscape(msg) + "\"}");
}

napi_value Run(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 2) {
    return ErrorJson(env, -1, "run(libPath, requestJson) required");
  }
  const std::string libPath = ReadString(env, argv[0]);
  const std::string request = ReadString(env, argv[1]);

  // libgit2 calls are serialized: single in-process library instance,
  // same discipline as busybox (crash in library takes the app down).
  std::lock_guard<std::mutex> lock(g_mutex);
  if (!g_handle) {
    dlerror();
    g_handle = dlopen(libPath.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!g_handle) {
      const char *e = dlerror();
      return ErrorJson(env, -10,
                       std::string("dlopen failed: ") + (e ? e : "?"));
    }
    g_run = reinterpret_cast<GitRunFn>(dlsym(g_handle, "jarvis_git_run"));
    g_free = reinterpret_cast<GitFreeFn>(dlsym(g_handle, "jarvis_git_free"));
    if (!g_run || !g_free) {
      const char *e = dlerror();
      return ErrorJson(env, -11,
                       std::string("dlsym failed: ") + (e ? e : "?"));
    }
  }
  char *raw = g_run(request.c_str());
  if (!raw) {
    return ErrorJson(env, 1, "jarvis_git_run returned null");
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

extern "C" __attribute__((constructor)) void RegisterGitBridge() {
  static napi_module module = {1, 0, __FILE__, Init, "git_bridge", nullptr,
                               {nullptr}};
  napi_module_register(&module);
}
