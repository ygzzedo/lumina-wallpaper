// Win32 integration: puts Electron windows behind the desktop icons (WorkerW trick),
// detects focused / maximized / fullscreen apps, and restores the static wallpaper.
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const DwmGetWindowAttribute = dwmapi.func('long __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32_t attr, _Out_ uint32_t *value, uint32_t size)');

const RECT = koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
const EnumWindowsProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');

const FindWindowW = user32.func('intptr_t __stdcall FindWindowW(str16 cls, str16 name)');
const FindWindowExW = user32.func('intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, str16 cls, str16 name)');
const SendMessageTimeoutW = user32.func('intptr_t __stdcall SendMessageTimeoutW(intptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, _Out_ uintptr_t *result)');
const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr_t lParam)');
const SetParent = user32.func('intptr_t __stdcall SetParent(intptr_t child, intptr_t parent)');
const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)');
const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)');
const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hwnd, int index, intptr_t value)');
const SetLayeredWindowAttributes = user32.func('bool __stdcall SetLayeredWindowAttributes(intptr_t hwnd, uint32_t key, uint8_t alpha, uint32_t flags)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const GetForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ RECT *rect)');
const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ uint8_t *buf, int max)');
const IsWindow = user32.func('bool __stdcall IsWindow(intptr_t hwnd)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
const IsZoomed = user32.func('bool __stdcall IsZoomed(intptr_t hwnd)');
const IsIconic = user32.func('bool __stdcall IsIconic(intptr_t hwnd)');
const GetClientRect = user32.func('bool __stdcall GetClientRect(intptr_t hwnd, _Out_ RECT *rect)');
const MapWindowPoints = user32.func('int __stdcall MapWindowPoints(intptr_t from, intptr_t to, _Inout_ RECT *pts, uint32_t count)');
const POINT = koffi.struct('POINT', { x: 'long', y: 'long' });
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ POINT *p)');
const SystemParametersInfoW = user32.func('bool __stdcall SystemParametersInfoW(uint32_t action, uint32_t param, void *pv, uint32_t winIni)');

const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CHILD = 0x40000000;
const WS_POPUP = 0x80000000;
// Everything that can give the window a (possibly invisible) non-client border.
const WS_FRAME_BITS = 0x00c00000 /* CAPTION */ | 0x00040000 /* THICKFRAME */ | 0x00080000 /* SYSMENU */
  | 0x00020000 /* MINIMIZEBOX */ | 0x00010000 /* MAXIMIZEBOX */ | 0x00800000 /* BORDER */ | 0x00400000 /* DLGFRAME */;
const WS_EX_FRAME_BITS = 0x00000100 /* WINDOWEDGE */ | 0x00000200 /* CLIENTEDGE */ | 0x00000001 /* DLGMODALFRAME */ | 0x00020000 /* STATICEDGE */;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_NOACTIVATE = 0x08000000;
const LWA_ALPHA = 0x2;
const SWP_NOSIZE = 0x1;
const SWP_NOMOVE = 0x2;
const SWP_NOZORDER = 0x4;
const SWP_NOACTIVATE = 0x10;
const SWP_FRAMECHANGED = 0x20;
const SWP_SHOWWINDOW = 0x40;
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SPI_SETDESKWALLPAPER = 0x0014;
const SPI_GETDESKWALLPAPER = 0x0073;
const SPIF_SENDCHANGE = 0x2;

const n = (v) => Number(v);

function className(hwnd) {
  const buf = Buffer.alloc(512);
  const len = GetClassNameW(hwnd, buf, 256);
  return buf.toString('utf16le', 0, len * 2);
}

function hwndOf(win) {
  const buf = win.getNativeWindowHandle();
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

/**
 * Finds the window that sits between the static wallpaper and the desktop icons.
 * Returns { mode: 'raised' | 'legacy', parent, defView }.
 *  - raised (Windows 11 24H2+): Progman hosts both SHELLDLL_DefView and the WorkerW.
 *    Our window becomes a child of Progman, z-ordered right below the icon view.
 *  - legacy: a top-level WorkerW behind the one hosting SHELLDLL_DefView.
 */
function findDesktopHost() {
  const progman = n(FindWindowW('Progman', null));
  if (!progman) return null;

  // Ask Progman to spawn the WorkerW that separates icons from the wallpaper.
  const out = [0];
  SendMessageTimeoutW(progman, 0x052c, 0xd, 0x1, 0, 1000, out);
  SendMessageTimeoutW(progman, 0x052c, 0, 0, 0, 1000, out);

  const defViewInProgman = n(FindWindowExW(progman, 0, 'SHELLDLL_DefView', null));
  const workerInProgman = n(FindWindowExW(progman, 0, 'WorkerW', null));
  if (defViewInProgman && workerInProgman) {
    return { mode: 'raised', parent: progman, defView: defViewInProgman, workerw: workerInProgman };
  }

  let workerw = 0;
  EnumWindows((top) => {
    const dv = n(FindWindowExW(top, 0, 'SHELLDLL_DefView', null));
    if (dv) workerw = n(FindWindowExW(0, top, 'WorkerW', null));
    return true;
  }, 0);
  if (workerw) return { mode: 'legacy', parent: workerw };
  return { mode: 'legacy', parent: progman };
}

function virtualOrigin() {
  return { x: GetSystemMetrics(SM_XVIRTUALSCREEN), y: GetSystemMetrics(SM_YVIRTUALSCREEN) };
}

/** Re-parents a BrowserWindow into the desktop layer and places it at `phys` (physical pixels). */
function attach(win, phys, host) {
  const hwnd = hwndOf(win);
  host = host || findDesktopHost();
  if (!host) return null;

  // Style values are 32-bit; work with unsigned ints so the bit masks behave.
  let style = n(GetWindowLongPtrW(hwnd, GWL_STYLE)) >>> 0;
  style = ((style & ~WS_POPUP & ~WS_FRAME_BITS) | WS_CHILD) >>> 0;
  SetWindowLongPtrW(hwnd, GWL_STYLE, style | 0);
  let ex = n(GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) >>> 0;
  ex = ((ex & ~WS_EX_FRAME_BITS) | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) >>> 0;
  if (host.mode === 'raised') ex = (ex | WS_EX_LAYERED) >>> 0;
  SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | 0);
  if (host.mode === 'raised') SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);

  SetParent(hwnd, host.parent);
  position(win, phys, host);
  return host;
}

function place(hwnd, host, x, y, w, h) {
  if (host && host.mode === 'raised') {
    // Insert right after (= below) the icon view so icons stay on top.
    SetWindowPos(hwnd, host.defView, x, y, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
  } else {
    SetWindowPos(hwnd, 0, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
  }
}

/** Client area of `hwnd` expressed in its parent's coordinates. */
function clientInParent(hwnd, parent) {
  const r = {};
  GetClientRect(hwnd, r);
  const pts = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  MapWindowPoints(hwnd, parent, pts, 2);
  return { x: pts.left, y: pts.top, width: pts.right - pts.left, height: pts.bottom - pts.top };
}

function position(win, phys, host) {
  const hwnd = hwndOf(win);
  // Children of Progman/WorkerW use coordinates relative to the virtual screen origin.
  const o = virtualOrigin();
  const x = phys.x - o.x;
  const y = phys.y - o.y;
  place(hwnd, host, x, y, phys.width, phys.height);
  // If any non-client border survived, grow the window so the *drawn* area covers the monitor exactly.
  if (host) {
    const c = clientInParent(hwnd, host.parent);
    const dl = c.x - x;
    const dt = c.y - y;
    const dw = phys.width - c.width;
    const dh = phys.height - c.height;
    if (dl || dt || dw || dh) place(hwnd, host, x - dl, y - dt, phys.width + dw, phys.height + dh);
  }
}

/** Debug helper: where the drawn area really is, in physical screen pixels. */
function metrics(win, host) {
  const hwnd = hwndOf(win);
  const c = clientInParent(hwnd, host.parent);
  const o = virtualOrigin();
  return { x: c.x + o.x, y: c.y + o.y, width: c.width, height: c.height };
}

function hostAlive(host) {
  return !!host && IsWindow(host.parent) && (host.mode !== 'raised' || IsWindow(host.defView));
}

/** Forces Windows to repaint the user's static wallpaper (used when we quit/clear). */
function refreshStaticWallpaper() {
  const buf = Buffer.alloc(1040);
  if (!SystemParametersInfoW(SPI_GETDESKWALLPAPER, 520, buf, 0)) return;
  let path = buf.toString('utf16le');
  path = path.slice(0, path.indexOf('\0') === -1 ? path.length : path.indexOf('\0'));
  const set = Buffer.from(path + '\0', 'utf16le');
  SystemParametersInfoW(SPI_SETDESKWALLPAPER, 0, set, SPIF_SENDCHANGE);
}

const DESKTOP_CLASSES = new Set(['WorkerW', 'Progman', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'SHELLDLL_DefView', 'NotifyIconOverflowWindow', 'Windows.UI.Core.CoreWindow', 'XamlExplorerHostIslandWindow', 'TopLevelWindowForOverflowXamlIsland']);

/**
 * Describes the foreground window: whether it is a real app, and its rect in physical pixels.
 * `ownHwnds` are our own UI windows (they do not count as "another application").
 */
function foregroundInfo(ownHwnds = []) {
  const fg = n(GetForegroundWindow());
  if (!fg || !IsWindowVisible(fg) || IsIconic(fg)) return { kind: 'desktop' };
  if (ownHwnds.includes(fg)) return { kind: 'self' };
  const cls = className(fg);
  if (DESKTOP_CLASSES.has(cls)) return { kind: 'desktop' };
  // Cloaked windows (suspended store apps, other virtual desktops) can hold the focus unseen.
  try { const v = [0]; if (DwmGetWindowAttribute(fg, 14 /* DWMWA_CLOAKED */, v, 4) === 0 && v[0]) return { kind: 'desktop' }; } catch { /* no DWM */ }
  const r = {};
  GetWindowRect(fg, r);
  return {
    kind: 'app',
    maximized: !!IsZoomed(fg),
    // Borderless fullscreen windows (games, video players) have no caption even when zoomed.
    captioned: (Number(GetWindowLongPtrW(fg, -16)) & 0x00C00000) === 0x00C00000,
    rect: { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top },
  };
}

/** Cursor position in physical screen pixels. */
function cursorPos() {
  const p = {};
  return GetCursorPos(p) ? { x: p.x, y: p.y } : null;
}

const GetAsyncKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int key)');
const WindowFromPoint = user32.func('intptr_t __stdcall WindowFromPoint(POINT p)');
const GetAncestor = user32.func('intptr_t __stdcall GetAncestor(intptr_t hwnd, uint32_t flags)');
const DESKTOP_SURFACE = new Set(['SysListView32', 'SHELLDLL_DefView', 'WorkerW', 'Progman']);

/**
 * Pointer state for interactive wallpapers: cursor position, left button, and whether the cursor
 * is over the desktop itself (not over another application's window).
 */
function pointerState() {
  const p = {};
  if (!GetCursorPos(p)) return null;
  const down = (GetAsyncKeyState(0x01) & 0x8000) !== 0;
  let onDesktop = false;
  try {
    const h = n(WindowFromPoint({ x: p.x, y: p.y }));
    if (h) {
      const root = n(GetAncestor(h, 2 /* GA_ROOT */));
      onDesktop = DESKTOP_SURFACE.has(className(h)) && DESKTOP_SURFACE.has(className(root || h));
    }
  } catch { /* keep false */ }
  return { x: p.x, y: p.y, down, onDesktop };
}

/** Current static Windows wallpaper path. */
function getStaticWallpaper() {
  const buf = Buffer.alloc(1040);
  if (!SystemParametersInfoW(SPI_GETDESKWALLPAPER, 520, buf, 0)) return '';
  const s = buf.toString('utf16le');
  const end = s.indexOf('\0');
  return end === -1 ? s : s.slice(0, end);
}

/** Sets (and persists) the static Windows wallpaper. */
function setStaticWallpaper(file) {
  const SPIF_UPDATEINIFILE = 0x1;
  return !!SystemParametersInfoW(SPI_SETDESKWALLPAPER, 0, Buffer.from(String(file) + '\0', 'utf16le'), SPIF_UPDATEINIFILE | SPIF_SENDCHANGE);
}

// ---------------------------------------------------------------- display power
// Windows reports the console display's power state (off / on / dimmed) to a window registered for
// GUID_CONSOLE_DISPLAY_STATE: once right away, then on every change, as WM_POWERBROADCAST with
// PBT_POWERSETTINGCHANGE and a POWERBROADCAST_SETTING (GUID, DWORD length, DWORD state) in lParam.
const kernel32 = koffi.load('kernel32.dll');
const RegisterPowerSettingNotification = user32.func('intptr_t __stdcall RegisterPowerSettingNotification(intptr_t recipient, const uint8_t *guid, uint32_t flags)');
const UnregisterPowerSettingNotification = user32.func('bool __stdcall UnregisterPowerSettingNotification(intptr_t handle)');
const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(_Out_ uint8_t *dst, intptr_t src, uintptr_t len)');
const GUID_CONSOLE_DISPLAY_STATE = Buffer.from([0x56, 0x95, 0xe6, 0x6f, 0x4a, 0x70, 0xa0, 0x47, 0x8f, 0x24, 0xc2, 0x8d, 0x93, 0x6f, 0xda, 0x47]);
const WM_POWERBROADCAST = 0x0218;
const PBT_POWERSETTINGCHANGE = 0x8013;
const word = (b) => (b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0)));

/**
 * Calls onChange(on) with whether the console display is powered (a dimmed display counts as on): now,
 * and whenever it changes. Returns a function that stops watching.
 */
function watchDisplayPower(win, onChange) {
  win.hookWindowMessage(WM_POWERBROADCAST, (wParam, lParam) => {
    try {
      if (word(wParam) !== BigInt(PBT_POWERSETTINGCHANGE)) return;
      const addr = word(lParam);
      if (!addr) return;
      const buf = Buffer.alloc(24);
      RtlMoveMemory(buf, addr, 24);
      if (!buf.subarray(0, 16).equals(GUID_CONSOLE_DISPLAY_STATE) || buf.readUInt32LE(16) < 4) return;
      onChange(buf.readUInt32LE(20) !== 0);
    } catch { /* not a setting we read */ }
  });
  let handle = 0;
  try { handle = RegisterPowerSettingNotification(hwndOf(win), GUID_CONSOLE_DISPLAY_STATE, 0 /* DEVICE_NOTIFY_WINDOW_HANDLE */); } catch { handle = 0; }
  return () => {
    if (handle) { try { UnregisterPowerSettingNotification(handle); } catch { /* gone */ } handle = 0; }
    try { if (!win.isDestroyed()) win.unhookWindowMessage(WM_POWERBROADCAST); } catch { /* gone */ }
  };
}

module.exports = { findDesktopHost, attach, position, metrics, hostAlive, refreshStaticWallpaper, foregroundInfo, hwndOf, cursorPos, pointerState, getStaticWallpaper, setStaticWallpaper, watchDisplayPower };
