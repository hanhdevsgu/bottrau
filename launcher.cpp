#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <filesystem>
#include <string>

namespace fs = std::filesystem;

namespace {

struct UniqueHandle {
    HANDLE handle = nullptr;
    UniqueHandle() = default;
    explicit UniqueHandle(HANDLE h) : handle(h) {}
    ~UniqueHandle() { reset(); }
    UniqueHandle(const UniqueHandle&) = delete;
    UniqueHandle& operator=(const UniqueHandle&) = delete;
    UniqueHandle(UniqueHandle&& other) noexcept : handle(other.handle) { other.handle = nullptr; }
    UniqueHandle& operator=(UniqueHandle&& other) noexcept {
        if (this != &other) {
            reset();
            handle = other.handle;
            other.handle = nullptr;
        }
        return *this;
    }
    void reset(HANDLE h = nullptr) {
        if (handle && handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
        }
        handle = h;
    }
    explicit operator bool() const { return handle && handle != INVALID_HANDLE_VALUE; }
};

void showError(const std::wstring& msg) {
    MessageBoxW(nullptr, msg.c_str(), L"BotLauncher - Loi", MB_OK | MB_ICONERROR);
}

std::wstring getExeDir() {
    std::wstring buf(32768, L'\0');
    DWORD len = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (len == 0 || len >= buf.size()) {
        return fs::current_path().wstring();
    }
    buf.resize(len);
    return fs::path(buf).parent_path().wstring();
}

bool launchChild(
    const std::wstring& cmdLine,
    const std::wstring& workDir,
    HANDLE jobHandle,
    PROCESS_INFORMATION& outPi
) {
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;

    std::wstring mutableCmd = cmdLine;
    BOOL ok = CreateProcessW(
        nullptr,
        mutableCmd.data(),
        nullptr,
        nullptr,
        FALSE,
        CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB,
        nullptr,
        workDir.c_str(),
        &si,
        &outPi
    );
    if (!ok) {
        // Retry without CREATE_BREAKAWAY_FROM_JOB in case parent job forbids breakaway
        mutableCmd = cmdLine;
        ok = CreateProcessW(
            nullptr,
            mutableCmd.data(),
            nullptr,
            nullptr,
            FALSE,
            CREATE_NO_WINDOW,
            nullptr,
            workDir.c_str(),
            &si,
            &outPi
        );
    }
    if (!ok) {
        return false;
    }
    if (jobHandle) {
        AssignProcessToJobObject(jobHandle, outPi.hProcess);
    }
    return true;
}

} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    const std::wstring baseDir = getExeDir();
    SetCurrentDirectoryW(baseDir.c_str());

    const fs::path serverPath = fs::path(baseDir) / L"server.js";
    const fs::path pythonPath = fs::path(baseDir) / L"bot_ws.py";

    if (!fs::exists(serverPath)) {
        showError(L"Khong tim thay file server.js trong thu muc:\n" + baseDir);
        return 1;
    }
    if (!fs::exists(pythonPath)) {
        showError(L"Khong tim thay file bot_ws.py trong thu muc:\n" + baseDir);
        return 1;
    }

    UniqueHandle job(CreateJobObjectW(nullptr, nullptr));
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job.handle, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    PROCESS_INFORMATION nodePi{};
    if (!launchChild(L"node server.js", baseDir, job.handle, nodePi)) {
        DWORD err = GetLastError();
        showError(L"Khong khoi dong duoc 'node server.js' (ma loi " + std::to_wstring(err) + L").\nHay kiem tra Node.js da duoc cai va co trong PATH.");
        return 1;
    }
    UniqueHandle nodeProc(nodePi.hProcess);
    UniqueHandle nodeThread(nodePi.hThread);

    // Cho server.js mo WebSocket port 54322 truoc khi mo GUI Python
    Sleep(800);

    PROCESS_INFORMATION pyPi{};
    if (!launchChild(L"python bot_ws.py", baseDir, job.handle, pyPi)) {
        DWORD err = GetLastError();
        TerminateProcess(nodeProc.handle, 1);
        showError(L"Khong khoi dong duoc 'python bot_ws.py' (ma loi " + std::to_wstring(err) + L").\nHay kiem tra Python da duoc cai va co trong PATH.");
        return 1;
    }
    UniqueHandle pyProc(pyPi.hProcess);
    UniqueHandle pyThread(pyPi.hThread);

    WaitForSingleObject(pyProc.handle, INFINITE);

    if (WaitForSingleObject(nodeProc.handle, 0) == WAIT_TIMEOUT) {
        TerminateProcess(nodeProc.handle, 0);
        WaitForSingleObject(nodeProc.handle, 2000);
    }

    return 0;
}
