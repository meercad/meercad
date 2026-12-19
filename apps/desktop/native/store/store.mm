// meerCAD Pro in the Mac App Store build: Node-API around the StoreKit 2 code in bridge.swift.
//
//   call(method: string, arg?: string): Promise<string>   JSON answer (see bridge.swift)
//   listen(fn: (json: string) => void): void              changes that arrive on their own
#include <node_api.h>
#include <string>

typedef void (*StoreDone)(void* ctx, const char* json, const char* error);
extern "C" void meercad_store_call(const char* method, const char* arg, void* ctx, StoreDone done);
extern "C" void meercad_store_listen(void* ctx, StoreDone done);

struct Answer {
  bool ok;
  std::string text;
};

struct Call {
  napi_threadsafe_function tsfn;
  napi_deferred deferred;
};

static void Settle(napi_env env, napi_value, void* context, void* data) {
  Call* call = static_cast<Call*>(context);
  Answer* answer = static_cast<Answer*>(data);

  if (env) {
    napi_value value;
    napi_create_string_utf8(env, answer->text.c_str(), answer->text.size(), &value);

    if (answer->ok) {
      napi_resolve_deferred(env, call->deferred, value);
    } else {
      napi_value error;
      napi_create_error(env, nullptr, value, &error);
      napi_reject_deferred(env, call->deferred, error);
    }
  }

  delete answer;
}

static void CallDone(void* ctx, const char* json, const char* error) {
  Call* call = static_cast<Call*>(ctx);
  Answer* answer = new Answer{json != nullptr, json ? json : (error ? error : "failed")};
  napi_call_threadsafe_function(call->tsfn, answer, napi_tsfn_blocking);
  napi_release_threadsafe_function(call->tsfn, napi_tsfn_release);
}

static void Finalize(napi_env, void* data, void*) { delete static_cast<Call*>(data); }

static std::string StringArg(napi_env env, napi_value value) {
  size_t length = 0;
  napi_get_value_string_utf8(env, value, nullptr, 0, &length);
  std::string out(length, '\0');
  napi_get_value_string_utf8(env, value, &out[0], length + 1, &length);
  return out;
}

static napi_value CallStore(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  Call* call = new Call{};
  napi_value promise, name;
  napi_create_promise(env, &call->deferred, &promise);
  napi_create_string_utf8(env, "store", NAPI_AUTO_LENGTH, &name);
  napi_create_threadsafe_function(env, nullptr, nullptr, name, 0, 1, call, Finalize, call, Settle, &call->tsfn);

  std::string method = argc > 0 ? StringArg(env, argv[0]) : "";
  napi_valuetype type = napi_undefined;
  if (argc > 1) napi_typeof(env, argv[1], &type);
  std::string arg = type == napi_string ? StringArg(env, argv[1]) : "";

  meercad_store_call(method.c_str(), type == napi_string ? arg.c_str() : nullptr, call, CallDone);
  return promise;
}

static napi_threadsafe_function listener = nullptr;

static void Changed(napi_env env, napi_value fn, void*, void* data) {
  Answer* answer = static_cast<Answer*>(data);

  if (env && fn) {
    napi_value value, undefined;
    napi_create_string_utf8(env, answer->text.c_str(), answer->text.size(), &value);
    napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, fn, 1, &value, nullptr);
  }

  delete answer;
}

static void ListenDone(void*, const char* json, const char*) {
  if (listener && json) napi_call_threadsafe_function(listener, new Answer{true, json}, napi_tsfn_nonblocking);
}

static napi_value Listen(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value fn, name;
  napi_get_cb_info(env, info, &argc, &fn, nullptr, nullptr);
  if (listener || argc < 1) return nullptr;

  napi_create_string_utf8(env, "store-listen", NAPI_AUTO_LENGTH, &name);
  napi_create_threadsafe_function(env, fn, nullptr, name, 0, 1, nullptr, nullptr, nullptr, Changed, &listener);
  // The app keeps running without it: a pending change must not hold the process open.
  napi_unref_threadsafe_function(env, listener);
  meercad_store_listen(nullptr, ListenDone);
  return nullptr;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value call, listen;
  napi_create_function(env, "call", NAPI_AUTO_LENGTH, CallStore, nullptr, &call);
  napi_create_function(env, "listen", NAPI_AUTO_LENGTH, Listen, nullptr, &listen);
  napi_set_named_property(env, exports, "call", call);
  napi_set_named_property(env, exports, "listen", listen);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
