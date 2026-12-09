// Windows Job Object 的最小绑定：建 job、收编进程、整树杀掉、关句柄。
// 只在 win32 上编译（binding.gyp 里按 OS 挂 sources）。
#include <node_api.h>
#include <windows.h>

namespace {

struct Job {
  HANDLE handle;
};

void Finalize(napi_env, void* data, void*) {
  Job* job = static_cast<Job*>(data);
  if (job->handle != nullptr) CloseHandle(job->handle); // KILL_ON_JOB_CLOSE 会顺手收尸
  delete job;
}

napi_value Undefined(napi_env env) {
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

napi_value Fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

bool Arg(napi_env env, napi_callback_info info, size_t want, napi_value* argv) {
  size_t argc = want;
  return napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) == napi_ok && argc == want;
}

napi_value Create(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!Arg(env, info, 2, argv)) return Fail(env, "create(memoryBytes, maxProcesses) 需要两个参数");

  double memory = 0;
  double processes = 0;
  napi_get_value_double(env, argv[0], &memory);
  napi_get_value_double(env, argv[1], &processes);

  HANDLE handle = CreateJobObjectW(nullptr, nullptr);
  if (handle == nullptr) return Fail(env, "CreateJobObject 失败");

  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
  if (processes > 0) {
    limits.BasicLimitInformation.ActiveProcessLimit = static_cast<DWORD>(processes);
    limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
  }
  if (memory > 0) {
    limits.JobMemoryLimit = static_cast<SIZE_T>(memory);
    limits.ProcessMemoryLimit = static_cast<SIZE_T>(memory);
    limits.BasicLimitInformation.LimitFlags |=
        JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
  }
  if (SetInformationJobObject(handle, JobObjectExtendedLimitInformation, &limits,
                              sizeof(limits)) == 0) {
    CloseHandle(handle);
    return Fail(env, "SetInformationJobObject 失败");
  }

  Job* job = new Job{handle};
  napi_value object;
  if (napi_create_object(env, &object) != napi_ok ||
      napi_wrap(env, object, job, Finalize, nullptr, nullptr) != napi_ok) {
    CloseHandle(handle);
    delete job;
    return Fail(env, "包装 job 失败");
  }
  return object;
}

Job* Unwrap(napi_env env, napi_value object) {
  Job* job = nullptr;
  if (napi_unwrap(env, object, reinterpret_cast<void**>(&job)) != napi_ok || job == nullptr) {
    Fail(env, "不是 job 对象");
    return nullptr;
  }
  return job;
}

napi_value Assign(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!Arg(env, info, 2, argv)) return Fail(env, "assign(job, pid) 需要两个参数");
  Job* job = Unwrap(env, argv[0]);
  if (job == nullptr) return nullptr;

  double pid = 0;
  if (napi_get_value_double(env, argv[1], &pid) != napi_ok) return Fail(env, "pid 必须是数字");

  HANDLE process = OpenProcess(
      PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE,
      static_cast<DWORD>(pid));
  if (process == nullptr) return Fail(env, "OpenProcess 失败");
  BOOL ok = AssignProcessToJobObject(job->handle, process);
  DWORD error = ok ? 0 : GetLastError();
  CloseHandle(process);
  if (!ok) {
    if (error == ERROR_ACCESS_DENIED) return Fail(env, "进程已在别的不允许嵌套的 job 里");
    return Fail(env, "AssignProcessToJobObject 失败");
  }
  return Undefined(env);
}

napi_value Terminate(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Arg(env, info, 1, argv)) return Fail(env, "terminate(job) 需要一个参数");
  Job* job = Unwrap(env, argv[0]);
  if (job == nullptr) return nullptr;
  if (TerminateJobObject(job->handle, 1) == 0 && GetLastError() != ERROR_ACCESS_DENIED) {
    return Fail(env, "TerminateJobObject 失败");
  }
  return Undefined(env);
}

napi_value Close(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!Arg(env, info, 1, argv)) return Fail(env, "close(job) 需要一个参数");
  Job* job = Unwrap(env, argv[0]);
  if (job == nullptr) return nullptr;
  if (job->handle != nullptr) {
    CloseHandle(job->handle);
    job->handle = nullptr;
  }
  return Undefined(env);
}

napi_value Init(napi_env env, napi_value exports) {
  napi_value create;
  napi_value assign;
  napi_value terminate;
  napi_value close;
  napi_create_function(env, "create", NAPI_AUTO_LENGTH, Create, nullptr, &create);
  napi_create_function(env, "assign", NAPI_AUTO_LENGTH, Assign, nullptr, &assign);
  napi_create_function(env, "terminate", NAPI_AUTO_LENGTH, Terminate, nullptr, &terminate);
  napi_create_function(env, "close", NAPI_AUTO_LENGTH, Close, nullptr, &close);
  napi_set_named_property(env, exports, "create", create);
  napi_set_named_property(env, exports, "assign", assign);
  napi_set_named_property(env, exports, "terminate", terminate);
  napi_set_named_property(env, exports, "close", close);
  return exports;
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
