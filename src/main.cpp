// main.cpp — 周表工坊 原生宿主
// 只用系统自带的 WebView2 运行时，不打包浏览器内核、不起本地服务器。
// 所有前端资源（html/css/js）都编译进 exe，通过 WebResourceRequested 虚拟主机提供。
// 编译宏（UNICODE / _UNICODE / WIN32_LEAN_AND_MEAN / NOMINMAX）由 build.bat 传入。

#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <objbase.h>
#include <dwmapi.h>
#include <wincrypt.h>
#include <wrl.h>
#include <string>
#include <vector>
#include <algorithm>
#include <cwctype>
#include <cstdio>

#include "WebView2.h"
#include "resource.h"

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "crypt32.lib")

using namespace Microsoft::WRL;

// ---------------------------------------------------------------- 常量 / 全局
static const wchar_t* kHost      = L"app.local";
static const wchar_t* kOrigin    = L"https://app.local/";
static const wchar_t* kClassName = L"WSSMainWindow";
static const wchar_t* kTitle     = L"周表工坊 · Weekly Schedule Studio";
static const wchar_t* kMutexName = L"Local\\WeeklyScheduleStudio.SingleInstance";

static HWND  g_hwnd      = nullptr;
static bool  g_webviewOk = false;

static std::wstring DataDir();          // 前置声明：日志要写进数据目录

/*
 * ============ 宿主日志 ============
 *
 * 为什么要有它：这个 exe 是「无控制台」的 GUI 程序，OutputDebugString 要
 * 挂调试器才看得到，而用户机器上永远没有调试器。于是宿主侧一旦出问题
 * （资源 404、存盘失败、WebView2 初始化失败）就成了完全的黑盒 ——
 * 只能看到界面空白，没有任何线索。
 *
 * 落到 data\host.log，和 weeks.json 放一起：用户把整个文件夹拷走时
 * 日志跟着走，出问题直接把文件发过来就行，不必远程连过来看。
 *
 * 300KB 轮转到 host.log.1 —— 日志是用来查问题的，不该无限长。
 */
static void LogLine(const std::wstring& line)
{
    static bool tried = false;
    std::wstring dir = DataDir();
    if (dir.empty()) return;
    std::wstring path = dir + L"\\host.log";

    // 超过 300KB 就滚一次，只保留上一代
    if (!tried) {
        tried = true;
        HANDLE probe = ::CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                     OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (probe != INVALID_HANDLE_VALUE) {
            LARGE_INTEGER sz{};
            if (::GetFileSizeEx(probe, &sz) && sz.QuadPart > 300 * 1024) {
                ::CloseHandle(probe);
                ::MoveFileExW(path.c_str(), (dir + L"\\host.log.1").c_str(),
                              MOVEFILE_REPLACE_EXISTING);
            } else {
                ::CloseHandle(probe);
            }
        }
    }

    HANDLE h = ::CreateFileW(path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ, nullptr,
                             OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return;

    SYSTEMTIME st{};
    ::GetLocalTime(&st);
    wchar_t head[64]{};
    ::swprintf_s(head, L"%04d-%02d-%02d %02d:%02d:%02d ",
                 st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);

    std::wstring full = std::wstring(head) + line + L"\r\n";
    int need = ::WideCharToMultiByte(CP_UTF8, 0, full.c_str(), (int)full.size(),
                                     nullptr, 0, nullptr, nullptr);
    if (need > 0) {
        std::string utf8((size_t)need, '\0');
        ::WideCharToMultiByte(CP_UTF8, 0, full.c_str(), (int)full.size(),
                              &utf8[0], need, nullptr, nullptr);
        DWORD wrote = 0;
        ::WriteFile(h, utf8.data(), (DWORD)utf8.size(), &wrote, nullptr);
    }
    ::CloseHandle(h);
}

ComPtr<ICoreWebView2Environment> g_env;
ComPtr<ICoreWebView2Controller>  g_ctrl;
ComPtr<ICoreWebView2>            g_webview;

// ---------------------------------------------------------------- 资源映射
// 把所有前端文件编进 exe，运行时按 URL 取出。
// 注意：这里的路径必须与 index.html 中的引用完全一致（js/ 前缀）。
struct ResMap { const wchar_t* path; int id; const wchar_t* mime; };

static const ResMap kResMap[] = {
    { L"/",                  IDR_INDEX,     L"text/html; charset=utf-8" },
    { L"/index.html",        IDR_INDEX,     L"text/html; charset=utf-8" },
    { L"/style.css",         IDR_CSS,       L"text/css; charset=utf-8" },
    { L"/js/core.js",        IDR_CORE_JS,   L"application/javascript; charset=utf-8" },
    { L"/js/engine.js",      IDR_ENGINE_JS, L"application/javascript; charset=utf-8" },
    { L"/js/painter.js",     IDR_PAINTER_JS,L"application/javascript; charset=utf-8" },
    { L"/js/ui.js",          IDR_UI_JS,     L"application/javascript; charset=utf-8" },
};

static bool LoadRes(int id, std::string& out)
{
    HRSRC hr = ::FindResourceW(nullptr, MAKEINTRESOURCEW(id), RT_RCDATA);
    if (!hr) return false;
    HGLOBAL hg = ::LoadResource(nullptr, hr);
    if (!hg) return false;
    DWORD sz = ::SizeofResource(nullptr, hr);
    void* p  = ::LockResource(hg);
    if (!p || !sz) return false;
    out.assign(static_cast<const char*>(p), sz);
    return true;
}

static std::wstring ToPathLower(const std::wstring& s)
{
    std::wstring r = s;
    for (auto& c : r) c = (wchar_t)::towlower(c);
    return r;
}

/*
 * ============ 文件存储的读取通道 ============
 *
 * 为什么读走资源拦截器、而写走 postMessage：
 *
 * 前端的存储层是**同步**的（loadAll 直接返回数组，renderer 一启动就调它），
 * 而 postMessage 是异步的。若读写都走 postMessage，就得把 loadAll /
 * loadSettings / loadTemplates / loadDurations 全部改成 Promise ——
 * 这四个函数被十几处同步调用，改动面太大，且任何一处漏改就是
 * "启动后空白"这种最难查的故障。
 *
 * 而同步 XHR 在 WebView2 里能用，且同样经过 add_WebResourceRequested，
 * 于是宿主可以在这里直接把文件内容当响应体返回。
 * 前端拿到的是**同步**结果，一行 async 都不用加。
 *
 * 约定：https://app.local/__store/<name>  →  <DataDir>\<name>
 * 名字仍然过 SanitizeName，不许 ../ 跑出数据目录。
 */
static std::wstring HandleWebMessageBody(const std::wstring& msg);
static std::wstring DataDir();          // 前置声明，实现在文件下方
static std::wstring SanitizeName(std::wstring s);
static std::wstring ReadAllText(const std::wstring& path);
static std::string  ToUtf8(const std::wstring& s);

static bool ServeStore(const std::wstring& path, ICoreWebView2Environment* env,
                       ICoreWebView2WebResourceRequestedEventArgs* args)
{
    const std::wstring kPrefix = L"/__store/";
    std::wstring key = ToPathLower(path);
    if (key.rfind(kPrefix, 0) != 0) return false;

    std::wstring name = SanitizeName(path.substr(kPrefix.size()));
    std::wstring full = DataDir() + L"\\" + name;

    std::string body;
    int status = 200;
    std::wstring statusText = L"OK";
    if (::GetFileAttributesW(full.c_str()) == INVALID_FILE_ATTRIBUTES) {
        // 不存在不算错误：第一次启动本来就没有文件，前端按"空"处理
        status = 204;
        statusText = L"No Content";
    } else {
        std::wstring txt = ReadAllText(full);
        body = ToUtf8(txt);
    }

    ComPtr<IStream> stream;
    stream.Attach(::SHCreateMemStream(
        body.empty() ? nullptr : reinterpret_cast<const BYTE*>(body.data()),
        (UINT)body.size()));
    ComPtr<ICoreWebView2WebResourceResponse> resp;
    env->CreateWebResourceResponse(stream.Get(), status, statusText.c_str(),
        L"Content-Type: text/plain; charset=utf-8\r\n"
        L"Cache-Control: no-store\r\n"
        L"Access-Control-Allow-Origin: *\r\n",
        &resp);
    args->put_Response(resp.Get());
    return true;
}

static std::string ToUtf8(const std::wstring& s)
{
    if (s.empty()) return std::string();
    int n = ::WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(),
                                  nullptr, 0, nullptr, nullptr);
    if (n <= 0) return std::string();
    std::string r((size_t)n, '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(),
                          &r[0], n, nullptr, nullptr);
    return r;
}

static bool ServeRequested(ICoreWebView2WebResourceRequestedEventArgs* args,
                           ICoreWebView2Environment* env)
{
    ComPtr<ICoreWebView2WebResourceRequest> req;
    if (FAILED(args->get_Request(&req)) || !req) return false;

    LPWSTR uriRaw = nullptr;
    req->get_Uri(&uriRaw);
    std::wstring uri = uriRaw ? uriRaw : L"";
    if (uriRaw) ::CoTaskMemFree(uriRaw);

    // 只处理本源请求，其他放行
    if (uri.rfind(L"https://app.local", 0) != 0) return false;

    /*
     * 每个本源请求都记一行。404 那条分支也会记，但只有"记录全部请求"
     * 才看得出 404 前后紧挨着什么 —— 比如是不是每次 reload 后紧接着
     * 就有一次同路径的重复请求。日志只在排查时看，平时不占多少。
     */
    LogLine(L"[req] " + uri);

    // 取 path 部分
    std::wstring path = L"/";
    size_t schemeEnd = uri.find(L"://");
    if (schemeEnd != std::wstring::npos) {
        size_t slash = uri.find(L'/', schemeEnd + 3);
        path = (slash == std::wstring::npos) ? L"/" : uri.substr(slash);
    }
    size_t q = path.find_first_of(L"?#");
    if (q != std::wstring::npos) path = path.substr(0, q);
    if (path.empty()) path = L"/";

    /*
     * 文件存储的读取通道优先。
     *
     * 必须先于 kResMap 判断：万一以后有人往 kResMap 里加了个
     * 同名的 /__store/... 路径，顺序反了就是"读文件变成读死资源"。
     */
    if (ServeStore(path, env, args)) return true;

    std::wstring key = ToPathLower(path);

    for (const auto& m : kResMap) {
        if (key != ToPathLower(m.path)) continue;

        std::string body;
        if (!LoadRes(m.id, body)) {
            LogLine(L"[res-miss] LoadRes 失败 id=" + std::to_wstring(m.id) +
                    L" path=" + path + L"  （资源没编进 exe？）");
            break;
        }

        ComPtr<IStream> stream;
        stream.Attach(::SHCreateMemStream(
            reinterpret_cast<const BYTE*>(body.data()), (UINT)body.size()));
        if (!stream) break;

        std::wstring headers = L"Content-Type: ";
        headers += m.mime;
        headers += L"\r\nCache-Control: no-store\r\n";
        headers += L"Access-Control-Allow-Origin: *\r\n";

        ComPtr<ICoreWebView2WebResourceResponse> resp;
        env->CreateWebResourceResponse(stream.Get(), 200, L"OK",
                                       headers.c_str(), &resp);
        args->put_Response(resp.Get());
        return true;
    }

    // 404 —— 带上路径，方便排查资源没打包进去的情况
    /*
     * 这条分支曾经出现过一个只在完整回归里复现的怪事：/js/core.js 明明
     * 在 kResMap 里、单独启动时也正常，跑完整套 verify 却报两次 404。
     * 光看浏览器那句 "Failed to load resource" 什么也查不出来，所以
     * 这里把「谁发的、是不是主框架、有没有 range/referer」一起写进日志，
     * 下次谁碰上都能一眼看出是哪种 404。
     */
    {
        LPWSTR method = nullptr;
        req->get_Method(&method);
        std::wstring m = method ? method : L"";
        if (method) ::CoTaskMemFree(method);

        /*
         * get_Headers 给的是 ICoreWebView2HttpRequestHeaders 接口，不是
         * 字符串 —— 想看 Referer / Range 得用 GetHeader 逐个头去问，
         * 遍历得另走 GetIterator。这里只挑几个真正能区分场景的问。
         */
        std::wstring hs;
        ComPtr<ICoreWebView2HttpRequestHeaders> hdrs;
        if (SUCCEEDED(req->get_Headers(&hdrs)) && hdrs) {
            const wchar_t* want[] = { L"Referer", L"Range", L"Cache-Control",
                                      L"If-None-Match", L"Sec-Fetch-Dest" };
            for (const wchar_t* k : want) {
                LPWSTR v = nullptr;
                if (SUCCEEDED(hdrs->GetHeader(k, &v)) && v) {
                    hs += k;
                    hs += L'=';
                    hs += v;
                    hs += L"; ";
                    ::CoTaskMemFree(v);
                }
            }
        }

        LogLine(L"[404] " + m + L" " + path + L"  {" + hs + L"}");
    }
    std::string body = "404 Not Found: " + ToUtf8(path) +
                       "\n\n该路径没有登记在 kResMap 中，或未编入 exe 资源。\n";
    ComPtr<IStream> stream;
    stream.Attach(::SHCreateMemStream(
        reinterpret_cast<const BYTE*>(body.data()), (UINT)body.size()));
    ComPtr<ICoreWebView2WebResourceResponse> resp;
    env->CreateWebResourceResponse(stream.Get(), 404, L"Not Found",
        L"Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\n",
        &resp);
    args->put_Response(resp.Get());
    return true;
}

// ---------------------------------------------------------------- 目录
static std::wstring ExeDir()
{
    wchar_t buf[MAX_PATH]{};
    ::GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring s(buf);
    size_t p = s.find_last_of(L'\\');
    return (p == std::wstring::npos) ? std::wstring(L".") : s.substr(0, p);
}

static void EnsureDir(const std::wstring& d)
{
    ::CreateDirectoryW(d.c_str(), nullptr);
}

static bool IsWritable(const std::wstring& d)
{
    EnsureDir(d);
    std::wstring probe = d + L"\\.wtest";
    HANDLE h = ::CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr,
                             CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    ::CloseHandle(h);
    ::DeleteFileW(probe.c_str());
    return true;
}

// 绿色便携优先：exe\data 可写就用它，否则退回 %LOCALAPPDATA%
static std::wstring DataDir()
{
    static std::wstring cached;
    if (!cached.empty()) return cached;

    /*
     * 测试用开关：WSS_DATA_DIR 把整个数据目录挪走。
     *
     * --- 为什么必须要有它 ---
     *
     * 回归脚本启动的是**真的 exe**，默认落在 exe\data ——
     * 也就是用户真实的周表。而测试会把自己造的周表 setWeek 进界面再保存，
     * 只要 start 撞上用户的某一天（2026-11-30 / 2026-12-07 都撞上了），
     * 那一周的标题、副标题、背景图就被测试数据覆盖。
     *
     * 2026-12-02 就是这么把用户 12-07 那周 670KB 的背景图弄没的。
     * 靠"跑完再备份还原"治不好：中途崩了就还原不了，而且还原本身
     * 也可能被宿主的排队写盘盖掉。**从一开始就不碰**才是对的。
     *
     * 设了它之后：读、写、导出、日志、浏览器 profile 全部落在这个目录里，
     * 和用户的数据完全隔离。正常双击启动不设这个变量，行为一点不变。
     */
    wchar_t envBuf[1024]{};
    DWORD envLen = ::GetEnvironmentVariableW(L"WSS_DATA_DIR", envBuf,
                                             (DWORD)(sizeof(envBuf) / sizeof(envBuf[0])));
    if (envLen > 0 && envLen < sizeof(envBuf) / sizeof(envBuf[0])) {
        std::wstring forced(envBuf, envLen);
        if (!forced.empty()) {
            EnsureDir(forced);
            cached = forced;
            return cached;
        }
    }

    /*
     * 无头模式（WSS_HEADLESS）也默认隔离。
     *
     * 自动化脚本有十几支，各自拼 env，不都会记得设 WSS_DATA_DIR。
     * 与其去改十支脚本（还得指望以后新写的也记得），不如在这里兜底：
     * **窗口不上屏 = 不是人在用**，那就别碰用户的真实数据。
     */
    wchar_t headless[8]{};
    if (::GetEnvironmentVariableW(L"WSS_HEADLESS", headless, 8) > 0) {
        std::wstring testDir = ExeDir() + L"\\data-test";
        EnsureDir(testDir);
        cached = testDir;
        return cached;
    }

    std::wstring portable = ExeDir() + L"\\data";
    if (IsWritable(portable)) {
        cached = portable;
        return cached;
    }

    PWSTR appdata = nullptr;
    std::wstring dir;
    if (SUCCEEDED(::SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &appdata))) {
        dir = std::wstring(appdata) + L"\\WeeklyScheduleStudio";
        ::CoTaskMemFree(appdata);
    } else {
        dir = portable;
    }
    EnsureDir(dir);
    cached = dir;
    return cached;
}

// 浏览器内核的 profile 单独放一层，别和导出文件混在一起
static std::wstring ProfileDir()
{
    std::wstring d = DataDir() + L"\\.profile";
    EnsureDir(d);
    return d;
}

static std::wstring ExportDir()
{
    std::wstring d = DataDir() + L"\\exports";
    EnsureDir(d);
    return d;
}

// ---------------------------------------------------------------- base64
static bool Base64Decode(const std::wstring& b64, std::vector<BYTE>& out)
{
    if (b64.empty()) return false;
    DWORD need = 0;
    if (!::CryptStringToBinaryW(b64.c_str(), (DWORD)b64.size(), CRYPT_STRING_BASE64,
                                nullptr, &need, nullptr, nullptr))
        return false;
    out.assign(need, 0);
    if (need == 0) return true;
    DWORD got = need;
    if (!::CryptStringToBinaryW(b64.c_str(), (DWORD)b64.size(), CRYPT_STRING_BASE64,
                                out.data(), &got, nullptr, nullptr))
        return false;
    out.resize(got);
    return true;
}

// ---------------------------------------------------------------- 导出落盘
static std::wstring SanitizeName(std::wstring s)
{
    const std::wstring bad = L"\\/:*?\"<>|";
    for (auto& c : s) {
        if (bad.find(c) != std::wstring::npos || c < 32) c = L'_';
    }
    if (s.empty()) s = L"周表.png";
    if (s.size() > 120) s = s.substr(0, 120);
    return s;
}

static std::wstring UniquePath(const std::wstring& dir, const std::wstring& name)
{
    std::wstring full = dir + L"\\" + name;
    if (::GetFileAttributesW(full.c_str()) == INVALID_FILE_ATTRIBUTES) return full;

    std::wstring base = name, ext;
    size_t dot = name.find_last_of(L'.');
    if (dot != std::wstring::npos && dot > 0) {
        base = name.substr(0, dot);
        ext  = name.substr(dot);
    }
    for (int i = 2; i < 9999; ++i) {
        wchar_t suffix[16]{};
        ::swprintf_s(suffix, L" (%d)", i);
        std::wstring cand = dir + L"\\" + base + suffix + ext;
        if (::GetFileAttributesW(cand.c_str()) == INVALID_FILE_ATTRIBUTES) return cand;
    }
    return full;
}

static bool WriteAllBytes(const std::wstring& path, const std::vector<BYTE>& data)
{
    /*
     * 先写临时文件，再原子替换。
     *
     * --- 原来只有一句 CreateFileW(CREATE_ALWAYS) + WriteFile ---
     *
     * CREATE_ALWAYS 会**先把文件截断**。而前端读数据走的是同步 XHR
     * （core.js 的 readStoreFile → /__store/weeks.json）：
     * 读的那一瞬间如果正撞上"已经截断、还没写回"，就会读到 0 字节，
     * loadAll() 返回空数组，紧接着 save() 把「只有当前这一周」的列表
     * 写回去 —— 其余周表全部消失。
     *
     * 这不是理论风险：2026-12-02 实测丢过两份周表（跑回归时触发），
     * 数据是从备份里捞回来的。
     *
     * 写 tmp + MoveFileEx(REPLACE_EXISTING) 之后，读的人要么看到旧文件、
     * 要么看到新文件，中间不存在"半个文件"的窗口。
     *
     * 顺带把失败处理也改对了：原来写失败会 DeleteFileW 删掉**原文件**
     * （等于把好好的数据删了），现在失败只删临时文件，原文件原封不动。
     */
    std::wstring tmp = path + L".tmp";
    HANDLE h = ::CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr,
                             CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    bool ok = true;
    if (!data.empty()) {
        ok = ::WriteFile(h, data.data(), (DWORD)data.size(), &written, nullptr) != 0
             && written == (DWORD)data.size();
    }
    /*
     * 改名之前先 FlushFileBuffers。
     * 不然断电时可能出现"文件名已经指向新文件、内容还在缓存里"，
     * 结果是一个大小正常但内容全 0 的 weeks.json —— 比丢一份更糟。
     */
    if (ok) ::FlushFileBuffers(h);
    ::CloseHandle(h);
    if (!ok) {
        ::DeleteFileW(tmp.c_str());
        return false;
    }
    if (!::MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) {
        ::DeleteFileW(tmp.c_str());
        return false;
    }
    return true;
}

// 消息协议（避免 JSON，减少出错面）：
//   EXPORT\n<文件名>\n<dataURL>      导出 PNG 到 data\exports\
//   OPENEXPORT                       打开导出目录
//   DATADIR                          问「数据存在哪个目录」
//   SAVE\n<文件名>\n<内容>            把文本写进 data\（覆盖同名）
//   LOAD\n<文件名>                    读回文本
// 回复：
//   OK\n<完整路径或内容>    /    ERR\n<原因>
static std::wstring ReadAllText(const std::wstring& path)
{
    HANDLE h = ::CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                             OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return std::wstring();
    LARGE_INTEGER sz{};
    if (!::GetFileSizeEx(h, &sz) || sz.QuadPart <= 0) { ::CloseHandle(h); return std::wstring(); }
    std::string buf((size_t)sz.QuadPart, '\0');
    DWORD got = 0;
    BOOL ok = ::ReadFile(h, &buf[0], (DWORD)buf.size(), &got, nullptr);
    ::CloseHandle(h);
    if (!ok) return std::wstring();
    buf.resize(got);
    // 数据一律按 UTF-8 存，读的时候按 UTF-8 解
    int need = ::MultiByteToWideChar(CP_UTF8, 0, buf.data(), (int)buf.size(), nullptr, 0);
    if (need <= 0) return std::wstring();
    std::wstring w((size_t)need, L'\0');
    ::MultiByteToWideChar(CP_UTF8, 0, buf.data(), (int)buf.size(), &w[0], need);
    return w;
}

static bool WriteAllText(const std::wstring& path, const std::wstring& text)
{
    int need = ::WideCharToMultiByte(CP_UTF8, 0, text.data(), (int)text.size(),
                                     nullptr, 0, nullptr, nullptr);
    std::string buf(need > 0 ? (size_t)need : 0, '\0');
    if (need > 0) {
        ::WideCharToMultiByte(CP_UTF8, 0, text.data(), (int)text.size(),
                              &buf[0], need, nullptr, nullptr);
    }
    std::vector<BYTE> bytes(buf.begin(), buf.end());
    return WriteAllBytes(path, bytes);
}

static std::wstring HandleWebMessage(const std::wstring& msg)
{
    /*
     * 请求序号。
     *
     * 前端每次发消息都带 `#<seq>\n` 前缀，这里原样带回去。
     * 原因：前端既要"一问一答"（导出要拿落盘路径），
     * 又要"发完不管"（每次保存都写盘）。两种混在一条通道上，
     * 不按序号配对就会串台 —— 保存的回复被当成导出的结果。
     *
     * 所以：切出前缀 → 处理正文 → 回复时把 `#<seq>` 顶回去。
     * 不带前缀的（老前端 / 手工调试）照旧处理，回复也不带序号。
     */
    std::wstring tag;
    std::wstring body = msg;
    if (!msg.empty() && msg[0] == L'#') {
        size_t nl = msg.find(L'\n');
        if (nl != std::wstring::npos) {
            tag = msg.substr(0, nl);      // 形如 "#17"
            body = msg.substr(nl + 1);
        }
    }

    std::wstring reply = HandleWebMessageBody(body);
    if (tag.empty()) return reply;

    // 把 #seq 放到第一行，前端按它配对
    return tag + L"\n" + reply;
}

static std::wstring HandleWebMessageBody(const std::wstring& msg)
{
    if (msg == L"OPENEXPORT") {
        std::wstring dir = ExportDir();
        ::ShellExecuteW(nullptr, L"open", dir.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        return L"OK\n" + dir;
    }

    /*
     * 打开导出目录里**某一个文件**的家（选中它）。
     *
     * 用户的要求：「我要能简单访问到我的导出的 png 图片的位置。
     * 不能每次导出之后再点击弹出的文件夹，这太麻烦了。」
     *
     * `explorer /select,<path>` 是 Windows 自带的做法：打开文件夹并把
     * 那个文件选中高亮。比 `open <dir>` 好在——目录里有几十张导出图时，
     * 用户不必再自己找刚才那张是哪一张。
     *
     * 注意 `/select,` 后面**不能有空格**，这是 explorer 的怪癖：
     * 写成 `/select, xxx` 会被当成两个参数，explorer 只打开"我的文档"。
     * 路径要加引号，因为路径里可能有空格和中文。
     */
    if (msg.rfind(L"REVEALEXPORT\n", 0) == 0) {
        std::wstring name = msg.substr(13);
        // 只接受纯文件名，不允许路径穿越（和存储层的 SanitizeName 同一套口径）
        if (name.find(L'\\') != std::wstring::npos || name.find(L'/') != std::wstring::npos
            || name.find(L"..") != std::wstring::npos) {
            return L"ERR\n文件名非法";
        }
        std::wstring full = ExportDir() + L"\\" + SanitizeName(name);
        if (::GetFileAttributesW(full.c_str()) == INVALID_FILE_ATTRIBUTES) {
            return L"ERR\n文件不存在";
        }
        std::wstring args = L"/select,\"" + full + L"\"";
        ::ShellExecuteW(nullptr, L"open", L"explorer.exe", args.c_str(),
                        nullptr, SW_SHOWNORMAL);
        return L"OK\n" + full;
    }

    /*
     * 列出导出目录里的 PNG。
     *
     * 界面要显示"最近导出的几张"，让用户**不用先导出**也能一键打开
     * 上一次的结果、或者直接去翻目录。所以这里返回的是磁盘上的真实
     * 文件名 + 时间 + 大小，不是前端自己记的"我以为导过什么"。
     *
     * 为什么不只返回最新一个：导出图是要发到不同平台的，用户经常
     * 隔一小时回来找"刚才那张横版的"。给最近 8 个，够翻。
     *
     * 格式：OK\n<目录>\n<文件名>\t<修改时间ms>\t<字节数>\n...
     *      用 tab 分隔而不是逗号 —— 文件名里可能有逗号（中文标点）。
     */
    if (msg == L"LISTEXPORT") {
        std::wstring dir = ExportDir();
        std::wstring out = L"OK\n" + dir + L"\n";

        WIN32_FIND_DATAW fd{};
        HANDLE h = ::FindFirstFileW((dir + L"\\*.png").c_str(), &fd);
        if (h != INVALID_HANDLE_VALUE) {
            struct Item { std::wstring name; ULONGLONG ticks; ULONGLONG size; };
            std::vector<Item> items;
            do {
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                ULARGE_INTEGER t;
                t.LowPart = fd.ftLastWriteTime.dwLowDateTime;
                t.HighPart = fd.ftLastWriteTime.dwHighDateTime;
                ULARGE_INTEGER sz;
                sz.LowPart = fd.nFileSizeLow;
                sz.HighPart = fd.nFileSizeHigh;
                items.push_back({ fd.cFileName, t.QuadPart, sz.QuadPart });
            } while (::FindNextFileW(h, &fd));
            ::FindClose(h);

            // 新的在前。文件名里带导出时刻，但排序按修改时间更可靠
            std::sort(items.begin(), items.end(),
                      [](const Item& a, const Item& b) { return a.ticks > b.ticks; });
            if (items.size() > 8) items.resize(8);

            for (auto& it : items) {
                wchar_t buf[96]{};
                ::swprintf_s(buf, L"\t%llu\t%llu\n", it.ticks, it.size);
                out += it.name + buf;
            }
        }
        return out;
    }

    // 打开数据目录（data\ 本身，不是 exports\）—— 用户要备份、要拷走
    if (msg == L"OPENDATA") {
        std::wstring dir = DataDir();
        ::ShellExecuteW(nullptr, L"open", dir.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        return L"OK\n" + dir;
    }

    /*
     * 数据存哪。界面要显示出来 ——
     * 「东西存在哪」是绿色版用户第一个会问的问题，答不上来
     * 就没法自己备份、也没法确认到底是不是便携的。
     */
    if (msg == L"DATADIR") {
        return L"OK\n" + DataDir();
    }

    /*
     * 文本落盘 / 读回。
     *
     * 存在的理由：localStorage 有硬配额（实测 6MB 就 QuotaExceededError），
     * 而立绘是 base64 进数据的 —— 一张大图就能把整个存储撑爆，
     * 连排期内容一起存不进去。写文件没有这个天花板，
     * 而且绿色版本来就该把东西放在自己目录下，方便整包拷走、方便备份。
     *
     * 文件名由调用方给，这里仍然过一遍 SanitizeName：
     * 只允许落在 data\ 里，不给它 ../ 出去的机会。
     */
    if (msg.rfind(L"SAVE\n", 0) == 0) {
        size_t p1 = msg.find(L'\n', 5);
        if (p1 == std::wstring::npos) return L"ERR\n消息格式错误";
        std::wstring name = SanitizeName(msg.substr(5, p1 - 5));
        std::wstring body = msg.substr(p1 + 1);
        std::wstring full = DataDir() + L"\\" + name;
        if (!WriteAllText(full, body)) {
            DWORD e = ::GetLastError();
            wchar_t buf[128]{};
            ::swprintf_s(buf, L"ERR\n写入失败（错误码 %lu）", e);
            return buf;
        }
        return L"OK\n" + full;
    }

    if (msg.rfind(L"LOAD\n", 0) == 0) {
        std::wstring name = SanitizeName(msg.substr(5));
        std::wstring full = DataDir() + L"\\" + name;
        if (::GetFileAttributesW(full.c_str()) == INVALID_FILE_ATTRIBUTES) {
            return L"ERR\n文件不存在";
        }
        std::wstring body = ReadAllText(full);
        if (body.empty()) return L"ERR\n读取失败或文件为空";
        return L"OK\n" + body;
    }

    if (msg.rfind(L"EXPORT\n", 0) != 0) return L"ERR\n未知指令";

    /*
     * 从 7 开始找，不是从 6。
     *
     * --- 这里原来是个 off-by-one，藏了很久 ---
     *
     * "EXPORT" 正好 6 个字符，所以 msg[6] 就是那个 '\n' 本身。
     * 原来写的是 find(L'\n', 6)，找到的就是 index 6，
     * 于是 substr(6, 6 - 6) = substr(6, 0) = **空串**。
     *
     * 后果：文件名永远是空 → SanitizeName 兜底成「周表.png」→
     * UniquePath 编成「周表 (2).png」「周表 (3).png」……
     * 前端明明拼好了「周表_2026-11-30_landscape_20261201-214155.png」
     * （带周次、尺寸、导出时刻），到这儿全丢了。
     *
     * 这个 bug 的表现特别容易被误判成"设计如此"：导出的图能用、
     * 目录能打开，只是名字没意义。直到用户说「我要能简单访问到
     * 我的导出的 png 图片的位置」才发现——真正麻烦的不是找不到
     * 文件夹，是**一个文件夹里 13 张 周表 (N).png 根本分不清哪张是哪张**。
     *
     * 同类分支（SAVE / LOAD）没有这个问题：它们的指令词是 4 个字符，
     * find(L'\n', 5) / substr(5) 都不会撞上。只有 EXPORT 这一处。
     *
     * 起点也要跟着改：名字从 **7** 开始（6 是 '\n'），
     * 长度是 p1 - 7。只改 find 不改 substr 的话，
     * 名字会多带一个前导字符 —— 实测就是文件名前面多一个下划线。
     */
    size_t p1 = msg.find(L'\n', 7);
    if (p1 == std::wstring::npos) return L"ERR\n消息格式错误";

    std::wstring name    = msg.substr(7, p1 - 7);
    std::wstring dataUrl = msg.substr(p1 + 1);

    size_t mark = dataUrl.find(L";base64,");
    if (mark == std::wstring::npos) return L"ERR\n不是 base64 数据";

    std::vector<BYTE> bytes;
    if (!Base64Decode(dataUrl.substr(mark + 8), bytes) || bytes.empty())
        return L"ERR\n解码失败";

    std::wstring full = UniquePath(ExportDir(), SanitizeName(name));
    if (!WriteAllBytes(full, bytes)) {
        DWORD e = ::GetLastError();
        wchar_t buf[128]{};
        ::swprintf_s(buf, L"ERR\n写入失败（错误码 %lu）", e);
        return buf;
    }
    return L"OK\n" + full;
}

// ---------------------------------------------------------------- 窗口位置记忆
static std::wstring StateFile() { return DataDir() + L"\\window.ini"; }

static void SaveWindowState(HWND hwnd)
{
    WINDOWPLACEMENT wp{ sizeof(wp) };
    if (!::GetWindowPlacement(hwnd, &wp)) return;
    bool maxed = (wp.showCmd == SW_SHOWMAXIMIZED);
    RECT r = wp.rcNormalPosition;
    FILE* f = nullptr;
    if (_wfopen_s(&f, StateFile().c_str(), L"w") == 0 && f) {
        ::fwprintf(f, L"%d %d %d %d %d\n", (int)r.left, (int)r.top,
                   (int)(r.right - r.left), (int)(r.bottom - r.top), maxed ? 1 : 0);
        ::fclose(f);
    }
}

static bool LoadWindowState(RECT& rc, bool& maxed)
{
    FILE* f = nullptr;
    if (_wfopen_s(&f, StateFile().c_str(), L"r") != 0 || !f) return false;
    int l = 0, t = 0, w = 0, h = 0, m = 0;
    int n = ::fwscanf_s(f, L"%d %d %d %d %d", &l, &t, &w, &h, &m);
    ::fclose(f);
    if (n < 4 || w < 600 || h < 400) return false;
    rc.left = l; rc.top = t; rc.right = l + w; rc.bottom = t + h;
    maxed = (n >= 5 && m == 1);
    return true;
}

// 窗口是否还落在某块屏幕里（防止拔掉副屏后跑到看不见的地方）
static bool RectVisible(const RECT& rc)
{
    POINT c{ (rc.left + rc.right) / 2, (rc.top + rc.bottom) / 2 };
    HMONITOR hm = ::MonitorFromPoint(c, MONITOR_DEFAULTTONULL);
    return hm != nullptr;
}

// ---------------------------------------------------------------- WebView 初始化
static HRESULT OnCreateEnvironment(HRESULT result, ICoreWebView2Environment* env)
{
    if (FAILED(result) || !env) {
        MessageBoxW(g_hwnd,
            L"未能初始化 WebView2 运行时。\n\n"
            L"本程序复用系统自带的 Edge WebView2（不携带浏览器内核），\n"
            L"Win11 与较新的 Win10 均已预装。若提示缺失，请安装：\n\n"
            L"https://developer.microsoft.com/microsoft-edge/webview2/\n\n"
            L"（选 Evergreen Standalone Installer 的 x64 版本即可）",
            L"周表工坊", MB_ICONERROR | MB_OK);
        ::DestroyWindow(g_hwnd);
        return result;
    }
    g_env = env;

    HRESULT hr = env->CreateCoreWebView2Controller(g_hwnd,
        Microsoft::WRL::Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [](HRESULT r, ICoreWebView2Controller* ctrl) -> HRESULT
            {
                if (FAILED(r) || !ctrl) {
                    MessageBoxW(g_hwnd, L"WebView2 控制器创建失败。", L"周表工坊",
                                MB_ICONERROR | MB_OK);
                    return r;
                }
                g_ctrl = ctrl;
                g_ctrl->get_CoreWebView2(&g_webview);
                if (!g_webview) return E_FAIL;

                RECT rc{}; ::GetClientRect(g_hwnd, &rc);
                g_ctrl->put_Bounds(rc);
                g_ctrl->put_IsVisible(TRUE);

                ComPtr<ICoreWebView2Controller2> ctrl2;
                if (SUCCEEDED(g_ctrl.As(&ctrl2)) && ctrl2) {
                    // 先给个中性底色，避免加载瞬间的白闪
                    COREWEBVIEW2_COLOR bg{ 255, 255, 255, 255 };
                    ctrl2->put_DefaultBackgroundColor(bg);
                }

                ComPtr<ICoreWebView2Settings> st;
                if (SUCCEEDED(g_webview->get_Settings(&st)) && st) {
                    st->put_AreDefaultContextMenusEnabled(TRUE);
                    st->put_AreDevToolsEnabled(TRUE);
                    st->put_IsStatusBarEnabled(FALSE);
                    st->put_IsZoomControlEnabled(FALSE);
                    st->put_IsBuiltInErrorPageEnabled(FALSE);

                    ComPtr<ICoreWebView2Settings3> st3;
                    if (SUCCEEDED(st.As(&st3)) && st3)
                        st3->put_AreBrowserAcceleratorKeysEnabled(TRUE);
                }

                // 拦截本源请求 → 从 exe 内取数据
                EventRegistrationToken tok{};
                g_webview->AddWebResourceRequestedFilter(
                    L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);
                g_webview->add_WebResourceRequested(
                    Microsoft::WRL::Callback<ICoreWebView2WebResourceRequestedEventHandler>(
                        [](ICoreWebView2*, ICoreWebView2WebResourceRequestedEventArgs* args) -> HRESULT
                        {
                            ServeRequested(args, g_env.Get());
                            return S_OK;
                        }).Get(), &tok);

                // 前端要落盘 / 开目录，走 postMessage
                g_webview->add_WebMessageReceived(
                    Microsoft::WRL::Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                        [](ICoreWebView2* sender, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT
                        {
                            LPWSTR raw = nullptr;
                            std::wstring msg;
                            if (SUCCEEDED(args->TryGetWebMessageAsString(&raw)) && raw) {
                                msg = raw;
                                ::CoTaskMemFree(raw);
                            }
                            std::wstring reply = HandleWebMessage(msg);
                            sender->PostWebMessageAsString(reply.c_str());
                            return S_OK;
                        }).Get(), &tok);

                // 外部链接：用系统浏览器打开，不在应用内跳走
                std::wstring navFilter = std::wstring(kOrigin);
                g_webview->add_NavigationStarting(
                    Microsoft::WRL::Callback<ICoreWebView2NavigationStartingEventHandler>(
                        [navFilter](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT
                        {
                            LPWSTR uri = nullptr;
                            args->get_Uri(&uri);
                            std::wstring u = uri ? uri : L"";
                            if (uri) ::CoTaskMemFree(uri);
                            if (u.rfind(navFilter, 0) != 0 && u.rfind(L"about:", 0) != 0) {
                                ::ShellExecuteW(nullptr, L"open", u.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
                                args->put_Cancel(TRUE);
                            }
                            return S_OK;
                        }).Get(), &tok);

                // target=_blank 同样交给系统浏览器
                g_webview->add_NewWindowRequested(
                    Microsoft::WRL::Callback<ICoreWebView2NewWindowRequestedEventHandler>(
                        [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT
                        {
                            LPWSTR uri = nullptr;
                            args->get_Uri(&uri);
                            if (uri) {
                                ::ShellExecuteW(nullptr, L"open", uri, nullptr, nullptr, SW_SHOWNORMAL);
                                ::CoTaskMemFree(uri);
                            }
                            args->put_Handled(TRUE);
                            return S_OK;
                        }).Get(), &tok);

                // 把数据目录告知前端（只用于展示导出位置）
                std::wstring dataUrl = DataDir();
                std::wstring js = L"window.__WSS_DATA_DIR__ = \"";
                for (wchar_t ch : dataUrl) {
                    if (ch == L'\\') js += L"\\\\";
                    else if (ch == L'"') js += L"\\\"";
                    else js += ch;
                }
                js += L"\";";
                g_webview->AddScriptToExecuteOnDocumentCreated(js.c_str(), nullptr);

                g_webviewOk = true;
                g_webview->Navigate(kOrigin);
                return S_OK;
            }).Get());

    if (FAILED(hr)) {
        MessageBoxW(g_hwnd, L"WebView2 初始化调用失败。", L"周表工坊",
                    MB_ICONERROR | MB_OK);
    }
    return hr;
}

// ---------------------------------------------------------------- 主窗口
static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg) {
    case WM_SIZE:
        if (g_ctrl) {
            RECT rc{}; ::GetClientRect(hwnd, &rc);
            g_ctrl->put_Bounds(rc);
        }
        return 0;

    case WM_SETFOCUS:
        if (g_ctrl) g_ctrl->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        return 0;

    case WM_GETMINMAXINFO: {
        auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
        mmi->ptMinTrackSize.x = 1080;
        mmi->ptMinTrackSize.y = 700;
        return 0;
    }

    case WM_DPICHANGED: {
        auto* sug = reinterpret_cast<RECT*>(lp);
        ::SetWindowPos(hwnd, nullptr, sug->left, sug->top,
                       sug->right - sug->left, sug->bottom - sug->top,
                       SWP_NOZORDER | SWP_NOACTIVATE);
        if (g_ctrl) {
            RECT rc{}; ::GetClientRect(hwnd, &rc);
            g_ctrl->put_Bounds(rc);
        }
        return 0;
    }

    case WM_CLOSE:
        SaveWindowState(hwnd);
        ::DestroyWindow(hwnd);
        return 0;

    case WM_DESTROY:
        if (g_ctrl) g_ctrl->Close();
        ::PostQuitMessage(0);
        return 0;
    }
    return ::DefWindowProcW(hwnd, msg, wp, lp);
}

// 深色标题栏（Win10 1809+ / Win11）
static void TryDarkTitleBar(HWND hwnd)
{
    BOOL dark = TRUE;
    ::DwmSetWindowAttribute(hwnd, 20, &dark, sizeof(dark));
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR, int nShow)
{
    // 单实例：第二次启动就把已有窗口拉到前面
    HANDLE mutex = ::CreateMutexW(nullptr, TRUE, kMutexName);
    if (mutex && ::GetLastError() == ERROR_ALREADY_EXISTS) {
        HWND old = ::FindWindowW(kClassName, nullptr);
        if (old) {
            if (::IsIconic(old)) ::ShowWindow(old, SW_RESTORE);
            ::SetForegroundWindow(old);
        }
        ::CloseHandle(mutex);
        return 0;
    }

    ::SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    ::SetCurrentProcessExplicitAppUserModelID(L"WeeklyScheduleStudio");

    WNDCLASSEXW wc{};
    wc.cbSize        = sizeof(wc);
    wc.style         = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc   = WndProc;
    wc.hInstance     = hInst;
    wc.hCursor       = ::LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)::GetStockObject(WHITE_BRUSH);
    wc.lpszClassName = kClassName;
    wc.hIcon         = (HICON)::LoadImageW(hInst, MAKEINTRESOURCEW(IDR_ICON),
                                           IMAGE_ICON, 0, 0, LR_DEFAULTSIZE);
    wc.hIconSm       = (HICON)::LoadImageW(hInst, MAKEINTRESOURCEW(IDR_ICON),
                                           IMAGE_ICON, 16, 16, 0);
    if (!::RegisterClassExW(&wc)) return 1;

    int sw = ::GetSystemMetrics(SM_CXSCREEN);
    int sh = ::GetSystemMetrics(SM_CYSCREEN);

    RECT saved{};
    bool maxed = false;
    int x, y, w, h;
    if (LoadWindowState(saved, maxed) && RectVisible(saved)) {
        x = saved.left;
        y = saved.top;
        w = saved.right - saved.left;
        h = saved.bottom - saved.top;
    } else {
        // 按屏幕可用区域取比例：三栏界面很吃宽度，开小了预览区会被挤扁
        RECT wa{};
        if (!::SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0)) {
            wa.left = 0; wa.top = 0; wa.right = sw; wa.bottom = sh;
        }
        int availW = wa.right - wa.left;
        int availH = wa.bottom - wa.top;

        w = (int)(availW * 0.90);
        h = (int)(availH * 0.92);
        if (w > 2000) w = 2000;
        if (h > 1240) h = 1240;
        if (w < 1180) w = availW < 1180 ? availW : 1180;
        if (h < 760)  h = availH < 760 ? availH : 760;

        x = wa.left + (availW - w) / 2;
        y = wa.top + (availH - h) / 2;
    }

    g_hwnd = ::CreateWindowExW(0, kClassName, kTitle,
        WS_OVERLAPPEDWINDOW, x, y, w, h,
        nullptr, nullptr, hInst, nullptr);
    if (!g_hwnd) return 1;

    TryDarkTitleBar(g_hwnd);

    /*
     * 自检模式：窗口不上屏。
     *
     * 自动化测试要反复启动本程序几十次去连 CDP 取数据，而 WebView2
     * 不建窗口就不跑脚本（没有 HWND 就没有渲染管线）。所以不能简单
     * 不创建窗口，只能让它"存在但看不见、不抢焦点"：
     *
     *   WS_EX_TOOLWINDOW  不进任务栏、不出现在 Alt+Tab 里
     *   SW_SHOWNOACTIVATE 显示出来但不激活，不抢用户当前焦点
     *   移到屏幕外         哪怕真的画出来，也不会盖住用户正在做的事
     *
     * 这三条一起用，才能做到"跑测试时人完全无感"。只做最后一条不够：
     * 窗口在屏幕外但被激活时，全屏游戏照样会跳回桌面。
     *
     * 由环境变量 WSS_HEADLESS=1 触发，正常双击运行时这个变量不存在，
     * 行为和以前完全一致。
     */
    bool headless = false;
    {
        wchar_t buf[8]{};
        DWORD n = ::GetEnvironmentVariableW(L"WSS_HEADLESS", buf, 8);
        headless = (n > 0 && buf[0] == L'1');
    }
    if (headless) {
        LONG_PTR ex = ::GetWindowLongPtrW(g_hwnd, GWL_EXSTYLE);
        ::SetWindowLongPtrW(g_hwnd, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW);
        // 挪到屏幕左上角之外，尺寸保持原样（WebView2 需要真实的可用区域）
        ::SetWindowPos(g_hwnd, nullptr, -32000, -32000, w, h,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
        ::ShowWindow(g_hwnd, SW_SHOWNOACTIVATE);
    } else {
        ::ShowWindow(g_hwnd, maxed ? SW_SHOWMAXIMIZED : nShow);
    }
    ::UpdateWindow(g_hwnd);

    ::CreateCoreWebView2EnvironmentWithOptions(nullptr, ProfileDir().c_str(), nullptr,
        Microsoft::WRL::Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [](HRESULT r, ICoreWebView2Environment* env) -> HRESULT {
                return OnCreateEnvironment(r, env);
            }).Get());

    MSG msg{};
    while (::GetMessageW(&msg, nullptr, 0, 0)) {
        ::TranslateMessage(&msg);
        ::DispatchMessageW(&msg);
    }
    ::CoUninitialize();
    if (mutex) ::CloseHandle(mutex);
    return 0;
}