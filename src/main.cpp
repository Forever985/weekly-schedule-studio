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

    std::wstring key = ToPathLower(path);

    for (const auto& m : kResMap) {
        if (key != ToPathLower(m.path)) continue;

        std::string body;
        if (!LoadRes(m.id, body)) break;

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
    HANDLE h = ::CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr,
                             CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    bool ok = true;
    if (!data.empty()) {
        ok = ::WriteFile(h, data.data(), (DWORD)data.size(), &written, nullptr) != 0
             && written == (DWORD)data.size();
    }
    ::CloseHandle(h);
    if (!ok) ::DeleteFileW(path.c_str());
    return ok;
}

// 消息协议（避免 JSON，减少出错面）：
//   EXPORT\n<文件名>\n<dataURL>
//   OPENEXPORT
// 回复：
//   OK\n<完整路径>    /    ERR\n<原因>
static std::wstring HandleWebMessage(const std::wstring& msg)
{
    if (msg == L"OPENEXPORT") {
        std::wstring dir = ExportDir();
        ::ShellExecuteW(nullptr, L"open", dir.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        return L"OK\n" + dir;
    }

    if (msg.rfind(L"EXPORT\n", 0) != 0) return L"ERR\n未知指令";

    size_t p1 = msg.find(L'\n', 6);
    if (p1 == std::wstring::npos) return L"ERR\n消息格式错误";

    std::wstring name    = msg.substr(6, p1 - 6);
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
    ::ShowWindow(g_hwnd, maxed ? SW_SHOWMAXIMIZED : nShow);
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