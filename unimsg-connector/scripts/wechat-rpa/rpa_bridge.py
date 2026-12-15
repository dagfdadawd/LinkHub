#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
微信 RPA 桥 —— LinkHub 的"微信个人版"通道（本地独立进程）。

微信个人版没有官方收发 API，本桥用 RPA（模拟键鼠 + UI Automation）实现消息采集与发送，
并通过 HTTP 与 LinkHub 后端对接。设计上分两态，绝不把模拟冒充真实：

  - MOCK 态（默认，零依赖）：不发真实消息、不碰微信窗口，仅供链路自测与演示。
      POST /send 只回一个 rpa-mock 凭证（后端会核对 mode，不会当成真实送达）；
      收消息用 POST /mock/inject 手动注入。
  - RPA  态（需 pyautogui / pyperclip / pywin32 / uiautomation）：真实操作本机微信桌面端。
      发：定位好友 → 粘贴文本/文件 → 回车；
      收：UI Automation 轮询窗口消息 → 转发 LinkHub webhook（会切换会话，见下）。

HTTP 接口（端口默认 8787，只监听 127.0.0.1）：
  GET  /health        运行状态、当前模式、依赖可用性、**接收能力（receive）**
  GET  /file?path=…   回吐微信已落盘的入站文件（白名单目录 + 50MB 上限）
  POST /send          后端 connector.send() 调用：{text, conversation, senderId, attachments, traceId}
  POST /ingest        微信侧消息入库（RPA 轮询器内部调用 / 手工补录）
  POST /mock/inject   MOCK 态手动注入一条入站消息（自测用）
  GET  /queue         MOCK 态查看已注入待处理队列

关键约定：
  - 入站转发到 LinkHub 的 /api/webhook/wechat，带 x-signature: dev-rpa
    （后端 wechat.verify() 接受 dev* 前缀，等同"本机可信来源"）。
  - externalId 由"时间戳+发送方+正文"哈希生成，作为幂等键，避免重复入库。
  - 每条消息随机延迟（300–900ms）模拟真人节奏；严禁高频群发。
  - **绝不虚报能力**：/health 里 receive.supported 只有在 UI Automation 真正可用、
    且能找到微信主窗口时才为 true；后端据此决定能否说"接收已就绪"。

用法：
  python rpa_bridge.py                       # MOCK 态，零依赖，立即能跑
  python rpa_bridge.py --mode rpa            # RPA 态，需装依赖且微信已登录
  python rpa_bridge.py --mode rpa --no-switch  # 只读当前打开的会话（不抢焦点）
  python rpa_bridge.py --mode mock --port 8787 --linkhub http://127.0.0.1:3001

Windows 控制台中文乱码：本脚本启动时已把 stdout/stderr 切到 UTF-8；
如果仍乱码，先执行 `set PYTHONIOENCODING=utf-8`（PowerShell：$env:PYTHONIOENCODING="utf-8"）。
"""

import argparse
import hashlib
import json
import mimetypes
import os
import random
import re
import shutil
import sys
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError, HTTPError
from urllib.parse import parse_qs, quote, urlparse
from urllib.request import Request, urlopen

# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
LINKHUB_BASE = os.environ.get("LINKHUB_BASE", "http://127.0.0.1:3001").rstrip("/")
LINKHUB_WEBHOOK = LINKHUB_BASE + "/api/webhook/wechat"
SIGNATURE = "dev-rpa"          # 后端 verifyMock 接受 dev* 前缀
OUTBOX_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "outbox")

MODE = "mock"                  # 由命令行覆盖
POLL_INTERVAL = 2.0            # RPA 态收消息轮询间隔（秒）
SCAN_ALL = False               # True=不只扫未读会话（会频繁切换会话，默认关闭）
NO_SWITCH = False              # True=只读当前打开的会话，不点击会话列表
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_SESSIONS_PER_POLL = 5      # 每轮最多切几个会话（避免抢焦点太久）
MAX_MESSAGES_PER_CONV = 20
MAX_CLIPBOARD_CODEPOINTS = 32_000

_watch_thread = None
_stop = threading.Event()
_lock = threading.Lock()
_desktop_lock = threading.Lock()  # 搜索、收取、粘贴共用窗口和剪贴板，不并发操作。
_queue = deque()               # MOCK 态：注入待转发的消息
_sent_log = deque(maxlen=50)   # 最近发送记录（/health 可见条数）
_pulled_seen = set()           # 按需拉取已转发的 externalId（桥侧重去重；后端幂等键兜底）
_pulled_log = deque(maxlen=50) # 最近拉取记录
_reader = None
_file_tokens = {}              # token -> 本机绝对路径；只存在于桥进程内，绝不写进消息
_file_tokens_lock = threading.Lock()

# 接收能力的真实状态：由轮询线程写、/health 读。绝不预设为"可用"。
RECEIVE = {
    "implemented": True,       # read_new_messages 已实现（不再是空钩子）
    "supported": False,        # 当前环境是否真的能读（UIA 可用 + 找到窗口）
    "reason": "尚未启动（mock 模式不读取微信窗口）",
    "forwarded": 0,
    "lastPollAt": None,
    "lastError": None,
}

# 本机微信客户端形态。3.x 是原生控件（UIA 可读）；4.x（Weixin）是 Qt 5 自绘，
# UIA 与 MSAA 都只有空壳，任何基于控件树的读取都会拿到 0 条消息。
# 与其笼统报「找不到窗口」让用户以为是没登录，不如把版本不兼容这一点讲明白。
CLIENT = {
    "kind": "unknown",       # wechat3 | weixin4 | none | unknown
    "class": None,           # 窗口类名（WeChatMainWndForPC / Qt51514QWindowIcon）
    "title": None,
    "hwnd": None,
    "uiaUsable": False,      # 是否暴露可访问性控件树
    "visible": None,         # 窗口当前是否可见（最小化到托盘时为 False）
    "reason": "尚未探测微信客户端",
    "checkedAt": None,
}
_client_checked_at = 0.0
CLIENT_CACHE_SEC = 3.0


def detect_client(force=False):
    """
    识别当前微信是 3.x 还是 4.x，并给出「能不能读」的结论。

    判定依据（都是实测出来的，不是猜的）：
      - 微信 3.x：主窗口 ClassName = WeChatMainWndForPC，UIA 树完整（会话列表/消息列表都是 ListControl）
      - 微信 4.x：主窗口 ClassName = Qt51514QWindowIcon、Name = 微信/Weixin，
                  根节点只有 2 个空 Pane，渲染子窗口 childCount=0（MSAA 也只到窗口层）
    """
    global _client_checked_at
    now = time.time()
    if not force and CLIENT["kind"] != "unknown" and now - _client_checked_at < CLIENT_CACHE_SEC:
        return CLIENT

    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    hits = []

    def _area(hwnd):
        rect = wintypes.RECT()
        try:
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            return max(0, rect.right - rect.left) * max(0, rect.bottom - rect.top)
        except Exception:
            return 0

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def _cb(hwnd, _lparam):
        try:
            cbuf = ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, cbuf, 256)
            cls = cbuf.value
            is3 = cls == "WeChatMainWndForPC"
            is4 = cls.startswith("Qt5") and cls.endswith("QWindowIcon")
            if not (is3 or is4):
                return True
            tbuf = ctypes.create_unicode_buffer(512)
            user32.GetWindowTextW(hwnd, tbuf, 512)
            title = tbuf.value
            if is4 and not ("微信" in title or "Weixin" in title):
                return True
            # 不按可见性过滤：4.x 最小化到托盘时主窗口只是被隐藏（IsWindowVisible=0），
            # 但它仍然存在，拉取前可以用 ShowWindow 拉回来。过滤掉会造成
            # "明明登录着却说没找到微信"的假结论。
            visible = bool(user32.IsWindowVisible(hwnd))
            hits.append(("wechat3" if is3 else "weixin4", cls, title, hwnd, visible, _area(hwnd)))
        except Exception:
            pass
        return True

    try:
        user32.EnumWindows(_cb, 0)
    except Exception as e:
        CLIENT.update({"kind": "unknown", "reason": f"枚举窗口失败：{e}", "checkedAt": now_iso()})
        return CLIENT

    # 3.x 优先（同时开着两个客户端时，能读的那个才是我们要的）；
    # 4.x 可能有主窗口和若干小窗，取面积最大的那个当主窗口
    pick = next((h for h in hits if h[0] == "wechat3"), None)
    if pick is None and hits:
        pick = max(hits, key=lambda h: h[5])
    visible = bool(pick[4]) if pick else False

    if pick is None:
        CLIENT.update({
            "kind": "none", "class": None, "title": None, "hwnd": None, "uiaUsable": False,
            "visible": False,
            "reason": "未找到微信主窗口：请先登录并打开微信桌面端（进程在运行但还没有主窗口）",
            "checkedAt": now_iso(),
        })
    elif pick[0] == "wechat3":
        CLIENT.update({
            "kind": "wechat3", "class": pick[1], "title": pick[2], "hwnd": pick[3],
            "uiaUsable": True, "visible": visible,
            "reason": "微信 3.x：暴露可访问性控件树，可读取会话与消息",
            "checkedAt": now_iso(),
        })
    else:
        CLIENT.update({
            "kind": "weixin4", "class": pick[1], "title": pick[2], "hwnd": pick[3],
            "uiaUsable": False, "visible": visible,
            "reason": (
                "检测到微信 4.x（Weixin，Qt 自绘）：不暴露可访问性控件树"
                f"（窗口类 {pick[1]}，UIA/MSAA 均为空），无法自动轮询读消息；"
                "接收走「按需拉取」（拖选复制），或在 3.9.x 上自动接收。发送前需确认目标聊天"
                + ("" if visible else "；当前窗口已最小化到托盘，拉取时会临时拉回可见")
            ),
            "checkedAt": now_iso(),
        })
    _client_checked_at = now
    return CLIENT


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def log(msg):
    print("[rpa-bridge] " + str(msg), flush=True)


def init_console_encoding():
    """Windows 控制台默认 GBK：中文日志/异常会乱码。统一切 UTF-8，失败也不影响功能。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def init_dpi_awareness():
    """
    声明 per-monitor DPI 感知。

    不声明的话 Windows 会把坐标按缩放虚拟化（本机 150%：同一个微信窗口
    win32 报 1011x729、UIA 报 1516x1093），而 pyautogui 点击/截图走物理像素，
    两套坐标混用必然点错位置 —— 这是 RPA 最容易踩、又最难查的坑。
    """
    try:
        import ctypes
        try:
            # PROCESS_PER_MONITOR_DPI_AWARE
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            ctypes.windll.user32.SetProcessDPIAware()
    except Exception as e:
        log(f"DPI 感知设置失败（坐标可能偏移）：{e}")


# ---------------------------------------------------------------------------
# 微信文件目录（入站文件白名单：/file 只允许读这些目录下的文件）
# ---------------------------------------------------------------------------
def wechat_file_roots():
    roots = []
    explicit = os.environ.get("WECHAT_FILE_ROOT", "").strip()
    if explicit:
        roots.append(explicit)
    home = os.path.expanduser("~")
    candidates = [
        os.path.join(home, "Documents", "WeChat Files"),
        os.path.join(home, "Documents", "xwechat_files"),   # 微信 4.x
        os.path.join(home, "Documents", "WeChat Files", "All Users"),
    ]
    for p in candidates:
        if os.path.isdir(p):
            roots.append(p)
    if os.path.isdir(OUTBOX_DIR):
        roots.append(OUTBOX_DIR)
    return [os.path.realpath(p) for p in roots]


def issue_file_token(path):
    """给本机文件签发不透明 token；真实路径只留在桥进程内。"""
    token = "wxfile_" + uuid.uuid4().hex
    real = os.path.abspath(path)
    with _file_tokens_lock:
        if len(_file_tokens) >= 2000:
            _file_tokens.pop(next(iter(_file_tokens)), None)
        _file_tokens[token] = real
    return token


def resolve_file_token(token):
    if not token:
        return None
    with _file_tokens_lock:
        return _file_tokens.get(token)


def resolve_servable_path(raw):
    """把请求里的路径落到白名单目录内才允许读。返回 (realpath, error)。"""
    if not raw or not isinstance(raw, str):
        return None, "缺少 path 参数"
    try:
        path = os.path.realpath(os.path.abspath(raw))
    except Exception as e:
        return None, f"非法路径：{e}"
    if not os.path.isfile(path):
        return None, "文件不存在或已被移动/删除"
    roots = wechat_file_roots()
    if not any(path == r or path.startswith(r + os.sep) for r in roots):
        return None, "路径不在微信文件目录/桥的 outbox 白名单内，拒绝读取"
    try:
        size = os.path.getsize(path)
    except OSError as e:
        return None, f"读取文件信息失败：{e}"
    if size > MAX_FILE_BYTES:
        return None, f"文件过大（{size} 字节），超过 50MB 上限"
    return path, None


# ---------------------------------------------------------------------------
# RPA 适配器：真实操作微信桌面端（可选依赖，缺失时明确报错，不静默降级）
# ---------------------------------------------------------------------------
class WechatDesktop:
    """封装对微信 Windows 桌面端的模拟操作。只在 --mode rpa 时使用。"""

    def __init__(self):
        self.pyautogui = None
        self.pyperclip = None
        errs = []
        try:
            import pyautogui
            self.pyautogui = pyautogui
            self.pyautogui.FAILSAFE = True   # 鼠标移到左上角可紧急停止
            self.pyautogui.PAUSE = 0.15
        except Exception:
            errs.append("pyautogui")
        try:
            import pyperclip
            self.pyperclip = pyperclip
        except Exception:
            errs.append("pyperclip")
        if errs:
            raise RuntimeError(
                "RPA 态缺少依赖: " + ", ".join(errs)
                + "。请 pip install pyautogui pyperclip uiautomation（Windows 还需 pywin32）。"
            )

    def _human_pause(self):
        time.sleep(random.uniform(0.3, 0.9))

    def _backup_clipboard(self):
        try:
            return self.pyperclip.paste()
        except Exception:
            return None

    def _restore_clipboard(self, value):
        if value is None:
            return
        try:
            self.pyperclip.copy(value)
        except Exception:
            pass

    def focus_wechat(self):
        """找到微信主窗口并固定本次发送使用的窗口句柄。"""
        import win32con
        import win32gui

        client = detect_client(force=True)
        hwnd = client.get("hwnd")
        if not hwnd:
            raise RuntimeError("找不到微信窗口。请登录并打开微信桌面端。")
        if not win32gui.IsWindowVisible(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
        if not _force_foreground(hwnd):
            raise RuntimeError("无法聚焦微信窗口。请打开微信主窗口后重试。")
        return hwnd, client["kind"]

    def current_chat_name(self, hwnd):
        """读取 3.x 当前选中的会话。"""
        try:
            reader = WechatUiaReader()
            with reader.auto.UIAutomationInitializerInThread():
                window = reader.auto.ControlFromHandle(hwnd)
                if window is None:
                    return None
                sessions, _ = reader._lists(window)
                current = reader._current_conversation(sessions, allow_first=False)
                if current is None or not current.Name:
                    return None
                return current.Name.strip().partition("\n")[0].strip()
        except Exception:
            return None

    @staticmethod
    def require_foreground(hwnd, allow_owned=False):
        import win32con
        import win32gui

        foreground = win32gui.GetForegroundWindow()
        if foreground != hwnd and not (allow_owned and foreground and win32gui.GetWindow(foreground, win32con.GW_OWNER) == hwnd):
            raise RuntimeError("微信窗口已切换，发送已停止。请检查微信中的发送结果。")

    def require_chat(self, target, contact, allow_owned=False):
        hwnd, kind = target
        self.require_foreground(hwnd, allow_owned=allow_owned)
        if kind == "wechat3" and self.current_chat_name(hwnd) != contact:
            raise RuntimeError(f"无法核对当前聊天为「{contact}」。请检查好友备注名或群名后重试。")
        self.require_foreground(hwnd, allow_owned=allow_owned)

    def open_chat(self, contact):
        """搜索并确认收件人，返回本次发送固定的微信主窗口。"""
        hwnd, kind = self.focus_wechat()
        g = self.pyautogui
        backup = self._backup_clipboard()
        try:
            self.require_foreground(hwnd)
            g.hotkey("ctrl", "f")
            self._human_pause()
            self.require_foreground(hwnd, allow_owned=True)
            self.pyperclip.copy(contact)
            g.hotkey("ctrl", "v")
            self._human_pause()
            self.require_foreground(hwnd, allow_owned=True)
            g.press("enter")
            self._human_pause()
        finally:
            self._restore_clipboard(backup)
        target = hwnd, kind
        self.require_chat(target, contact)
        confirm_wechat_recipient(contact)
        if not _force_foreground(hwnd):
            raise RuntimeError("确认后无法回到微信窗口，发送已停止。")
        self.require_chat(target, contact)
        return target

    def send_text(self, target, contact, text):
        """在已确认的聊天中粘贴正文并按回车。"""
        self.require_chat(target, contact)
        backup = self._backup_clipboard()
        try:
            g = self.pyautogui
            # 文本走剪贴板粘贴，避免中文/emoji 逐字输入失真
            self.pyperclip.copy(text)
            self.require_foreground(target[0])
            g.hotkey("ctrl", "v")
            self._human_pause()
            self.require_chat(target, contact)
            g.press("enter")
            self._human_pause()
        finally:
            self._restore_clipboard(backup)

    def send_files(self, target, contact, paths):
        """
        一次粘贴多个文件（微信支持 Ctrl+V 一次发多个）。

        以前只取 paths[0]，多附件会静默丢文件——这里构造多文件 CF_HDROP：
        DROPFILES 头（20 字节）+ UTF-16LE 的双 \0 结尾文件列表。
        纯附件发送也必须先聚焦微信，否则 Ctrl+V 会落到别的窗口。
        """
        if not paths:
            return True
        self.require_chat(target, contact)
        backup = self._backup_clipboard()
        try:
            import struct
            import win32clipboard
            import win32con

            files = []
            for p in paths:
                ap = os.path.abspath(p)
                with open(ap, "rb"):
                    pass
                files.append(ap)
            if not files:
                return True
            # DROPFILES: pFiles(DWORD)=20, pt(POINT, 8B), fNC(BOOL), fWide(BOOL)=1
            header = struct.pack("<Iiiii", 20, 0, 0, 0, 1)
            listing = "\0".join(files) + "\0\0"
            payload = header + listing.encode("utf-16-le")

            win32clipboard.OpenClipboard()
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32con.CF_HDROP, payload)
            finally:
                win32clipboard.CloseClipboard()

            self.require_chat(target, contact)
            self.pyautogui.hotkey("ctrl", "v")
            self._human_pause()
            self.require_chat(target, contact, allow_owned=True)
            self.pyautogui.press("enter")
            self._human_pause()
        except Exception as e:
            raise RuntimeError("文件粘贴失败（需 pywin32）：" + str(e))
        finally:
            self._restore_clipboard(backup)
        return True


def confirm_wechat_recipient(contact):
    """请用户核对搜索打开的会话。确认窗口到期时自动取消。"""
    import tkinter as tk

    confirmed = False
    dialog = tk.Tk()
    try:
        def confirm():
            nonlocal confirmed
            confirmed = True
            dialog.quit()

        dialog.title("LinkHub · 确认微信收件人")
        dialog.attributes("-topmost", True)
        dialog.resizable(False, False)
        body = tk.Frame(dialog, padx=18, pady=14)
        body.pack()
        tk.Label(body, text=f"收件人：{contact}", wraplength=340, justify="left").pack(anchor="w")
        tk.Label(
            body,
            text="请核对微信窗口顶部的聊天名称，并将光标点入空白的消息输入框。确认后 LinkHub 会粘贴并发送。",
            wraplength=340,
            justify="left",
            pady=10,
        ).pack(anchor="w")
        actions = tk.Frame(body)
        actions.pack(anchor="e")
        tk.Button(actions, text="取消", command=dialog.quit).pack(side="left", padx=6)
        tk.Button(actions, text="确认并发送", command=confirm).pack(side="left")
        dialog.protocol("WM_DELETE_WINDOW", dialog.quit)
        dialog.bind("<Escape>", lambda _event: dialog.quit())
        dialog.geometry("+32+120")
        timeout = dialog.after(20_000, dialog.quit)
        dialog.mainloop()
        dialog.after_cancel(timeout)
    finally:
        dialog.destroy()
    if not confirmed:
        raise RuntimeError("未确认微信收件人，消息未发送。")


# ---------------------------------------------------------------------------
# 入站消息：生成统一 externalId，转发 LinkHub webhook
# ---------------------------------------------------------------------------
def make_external_id(sender, text, ts_ms):
    seed = f"{ts_ms}|{sender}|{text}".encode("utf-8", "replace")
    return "wx-" + hashlib.sha1(seed).hexdigest()[:20]


def make_stable_id(conversation, sender, text, index=None):
    """
    轮询读到的消息用「会话 + 发送方 + 正文 + 列表位置」作稳定指纹。

    为什么不用时间戳：桥重启后会重新看到同一批消息，时间戳一变就成了新消息，
    后端幂等键形同虚设，会重复入库。加消息列表位置后：
      - 同一会话里两条「好的」在不同位置 → 不同 ID，不会再被永久去重；
      - 同一位置重启重读 → 同一 ID，后端仍会幂等丢弃。
    位置依赖微信消息列表的稳定顺序；列表被裁剪/滚动导致位置变化时，
    极端情况下可能重复入库，但比“所有相同短回复都丢”更可接受。
    """
    seed = f"{conversation}|{sender}|{text}"
    if index is not None:
        seed += f"|#{index}"
    return "wx-" + hashlib.sha1(seed.encode("utf-8", "replace")).hexdigest()[:20]


# ---------------------------------------------------------------------------
# 按需拉取（微信 4.x）：拖选 → 复制 → 解析
#
# 4.x 是 Qt 5 自绘，Weixin.dll 里连 QWindowsAccessib / QT_ACCESSIBILITY 都没有
# （编译期裁掉），UIA 与 MSAA 都是空树，控件树方案在 4.x 上拿不到任何消息。
# 但"选中复制"走的是系统剪贴板这条正规路径，拿到的是精确原文（零 OCR 误差；
# 实测 Windows OCR 在深色主题小字上会整句丢字，不可用）。
# ---------------------------------------------------------------------------
_SELF_NAME = os.environ.get("WECHAT_SELF_NAME", "").strip()

_CLOCK = r"\s*(上午|下午|中午|晚上|凌晨)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?$"
_TIME_FULL = re.compile(r"^(\d{4})年(\d{1,2})月(\d{1,2})日" + _CLOCK)
_TIME_REL = re.compile(r"^(今天|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天])" + _CLOCK)
_TIME_TODAY = re.compile("^" + _CLOCK)
# 仅完整日期或制表符分隔时接受同行昵称，避免把正文「开会 15:30」拆成新消息。
_INLINE_DATE = re.compile(r"^(.{1,100}?)\s+(\d{4}(?:年|[-/.]).+)$")
_WEEKDAY_INDEX = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}


def _apply_meridiem(hour, pad):
    if pad in ("下午", "晚上") and hour < 12:
        return hour + 12
    if pad == "凌晨" and hour == 12:
        return 0
    return hour


def parse_msg_time(text, now=None):
    """把微信复制文本里的时间行解析成本地 datetime；认不出返回 None。"""
    now = now or datetime.now()
    s = (text or "").strip().strip("\ufeff\u200e\u200f").strip().replace("：", ":")
    s = re.sub(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=\s)", r"\1年\2月\3日", s)
    if not s:
        return None

    m = _TIME_FULL.match(s)
    if m:
        y, mo, d, pad, hh, mm, ss = m.groups()
        try:
            return datetime(int(y), int(mo), int(d), _apply_meridiem(int(hh), pad), int(mm), int(ss or 0))
        except ValueError:
            return None

    m = _TIME_REL.match(s)
    if m:
        rel, pad, hh, mm, ss = m.groups()
        hour, minute = _apply_meridiem(int(hh), pad), int(mm)
        if rel == "今天":
            day = now
        elif rel == "昨天":
            day = now - timedelta(days=1)
        elif rel == "前天":
            day = now - timedelta(days=2)
        else:
            target = _WEEKDAY_INDEX.get(rel[-1])
            if target is None:
                return None
            # 微信只在非今天显示"星期X"；这里取最近的那个过去日期
            delta = (now.weekday() - target) % 7 or 7
            day = now - timedelta(days=delta)
        try:
            return day.replace(hour=hour, minute=minute, second=int(ss or 0), microsecond=0)
        except ValueError:
            return None

    m = _TIME_TODAY.match(s)
    if m:
        pad, hh, mm, ss = m.groups()
        try:
            return now.replace(hour=_apply_meridiem(int(hh), pad), minute=int(mm), second=int(ss or 0), microsecond=0)
        except ValueError:
            return None
    return None


_MEDIA_PREFIXES = ("[图片]", "[视频]", "[语音]", "[动画表情]", "[表情]")


def _classify_body(body):
    """消息正文 → (统一类型, 文件名)。微信复制的媒体消息只有方括号标记，拿不到内容。"""
    t = (body or "").strip()
    if t.startswith("[文件]"):
        name = t[len("[文件]"):].strip()
        return "file", (name or None)
    for tag in _MEDIA_PREFIXES:
        if t.startswith(tag):
            rest = t[len(tag):].strip()
            return "file", (rest or None)
    return "text", None


def parse_clipboard(raw, conversation="微信当前会话", self_name=None, now=None):
    """
    解析微信「拖选 → Ctrl+C」得到的纯文本。

    实测两种格式（同一版本微信，取决于选择范围/滚动位置）：

        紧凑：  发送者\n2026年11月19日 12:03\n正文
        宽松：  发送者\n\n2026年11月19日 12:03\n\n正文

    所以统一以「时间行」为锚点，允许时间行前面是 0 或 1 个空行；
    这样正文里孤立出现的时间（有人发了"15:30"）不会被误当锚点
    （它前面通常是正文行而不是昵称行，且紧邻关系不成立）。
    返回 (messages, stats)：自己发的消息也保留（标 isSelf，供 LinkHub 显示在右侧）；
    stats 记录自己消息数与空正文数，不静默丢弃。
    """
    raw = (raw or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    lines = raw.split("\n")
    now = now or datetime.now()
    anchors = []
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or len(stripped) > 200:
            continue
        at = parse_msg_time(stripped, now)
        if at is None:
            inline = _INLINE_DATE.fullmatch(stripped)
            if inline:
                sender, stamp = inline.groups()
            elif "\t" in stripped:
                sender, stamp = stripped.rsplit("\t", 1)
            else:
                continue
            at = parse_msg_time(stamp, now)
            if at and sender.strip() and len(sender.strip()) <= 100:
                anchors.append((i, i, sender.strip(), at))
            continue
        j = i - 1
        if j >= 0 and not lines[j].strip():
            j -= 1
        if j < 0 or not lines[j].strip() or len(lines[j].strip()) > 100:
            continue
        if parse_msg_time(lines[j], now) is not None:
            continue
        # 紧接时间戳的首行是正文，不应被正文里的孤立时间误判成下一条昵称。
        if anchors and (j <= anchors[-1][1] or j == anchors[-1][1] + 1 and _TIME_TODAY.match(stripped)):
            continue
        anchors.append((j, i, lines[j].strip(), at))

    out, self_count, skipped_empty = [], 0, 0
    me = (self_name or "").strip()
    for k, (_si, ti, sender, at) in enumerate(anchors):
        end = anchors[k + 1][0] if k + 1 < len(anchors) else len(lines)
        body = "\n".join(lines[ti + 1:end]).strip()
        if not body:
            skipped_empty += 1
            continue
        is_self = bool(me and sender == me)
        if is_self:
            self_count += 1
        mtype, fname = _classify_body(body)
        out.append({
            "sender": sender,
            "at": at,
            "text": body,
            "type": mtype,
            "fileName": fname,
            "isSelf": is_self,
        })
    return out, {
        "anchors": len(anchors),
        "selfCount": self_count,
        "skippedSelf": 0,
        "skippedEmpty": skipped_empty,
    }


def locate_wechat_file(name, months=6):
    """
    按文件名在微信落盘目录里找工作副本（只扫最近几个月，不做全盘 walk）。

    微信收到的文件会落到 `msg/file/<YYYY-MM>/<原文件名>`（4.x）
    或 `FileStorage/File/<YYYY-MM>/<原文件名>`（3.x）。
    找到就带上绝对路径，LinkHub 可通过桥的 /file 下载；找不到就不给路径，
    前端不会显示下载按钮（不假装能下）。
    """
    safe = os.path.basename((name or "").strip())
    if not safe:
        return None
    now = datetime.now()
    stems = []
    for i in range(max(1, months)):
        y = now.year - (now.month - 1 - i) // 12
        mo = (now.month - 1 - i) % 12 + 1
        stems.append(f"{y:04d}-{mo:02d}")

    for root in wechat_file_roots():
        # 真实结构是「根目录 / 账号目录 / ...」：
        #   4.x: <root>/<wxid_xxx>/msg/file/<YYYY-MM>/<name>
        #   3.x: <root>/<wxid_xxx>/FileStorage/File/<YYYY-MM>/<name>
        # outbox 直接就是平铺的，所以根目录本身也试一次。
        bases = [root]
        try:
            bases += [
                os.path.join(root, d)
                for d in sorted(os.listdir(root))[:40]
                if os.path.isdir(os.path.join(root, d))
            ]
        except OSError:
            pass
        for base_root in bases:
            for sub in (("msg", "file"), ("FileStorage", "File")):
                d = os.path.join(base_root, *sub)
                if not os.path.isdir(d):
                    continue
                for stem in stems:
                    p = os.path.join(d, stem, safe)
                    if os.path.isfile(p):
                        return os.path.abspath(p)
    return None


def build_pulled_inbound(item, conversation, conv_type="p2p", *, allow_local_files=True):
    """
    解析出的一条 → 后端约定的事件体。

    externalId 用「会话+发送者+时间+正文」的稳定指纹：同一屏重复拉取、桥重启后再拉，
    后端都按幂等键去重，不会重复入库。
    """
    at = item.get("at")
    iso = at.isoformat() if isinstance(at, datetime) else now_iso()
    msg = {
        "externalId": make_stable_id(conversation, item["sender"], f"{iso}|{item['text']}"),
        "from": item["sender"],
        "senderId": item["sender"],
        "conversation": conversation,
        "conversationType": conv_type,
        "text": item["text"],
        "type": item["type"],
        "at": iso,
        # 按需拉取保留自己的消息：必须标 out，LinkHub 才能渲染在右侧、不计未读。
        "direction": "out" if item.get("isSelf") else "in",
    }
    # 文件/图片能定位到本机落盘副本就给绝对路径：LinkHub 通过桥 /file 下载
    fname = item.get("fileName")
    if fname:
        # 不能仅凭粘贴的文件名在电脑上寻找同名文件。
        local = locate_wechat_file(fname) if allow_local_files else None
        size = 0
        if local:
            try:
                size = os.path.getsize(local)
            except OSError:
                size = 0
        msg["attachments"] = [{
            "name": os.path.basename(fname),
            # 不把绝对路径写进消息：后端只拿到不透明 token，桥按 token 回吐字节。
            "token": issue_file_token(local) if local else "",
            "mimeType": mimetypes.guess_type(fname)[0] or "application/octet-stream",
            "size": size,
        }]
    return msg


def _force_foreground(hwnd, timeout=2.0):
    """
    把窗口可靠地置前。

    Windows 有前台锁定：后台进程直接 SetForegroundWindow 常常静默失败。
    失败却不校验，后续拖选就作用在**别的窗口**上，会复制到无关文字——
    那正是"假装成功"的典型形态。所以这里用 AttachThreadInput 绕开前台锁，
    并且**逐次校验** GetForegroundWindow 是否真的变成了目标窗口。
    """
    import win32api
    import win32con
    import win32gui
    import win32process

    if win32gui.GetForegroundWindow() == hwnd:
        return True

    cur_tid = win32api.GetCurrentThreadId()
    fg = win32gui.GetForegroundWindow()
    fg_tid = 0
    if fg:
        try:
            fg_tid, _ = win32process.GetWindowThreadProcessId(fg)
        except Exception:
            fg_tid = 0

    attached = False
    try:
        if fg_tid and fg_tid != cur_tid:
            try:
                win32process.AttachThreadInput(cur_tid, fg_tid, True)
                attached = True
            except Exception:
                attached = False
        if win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        win32gui.BringWindowToTop(hwnd)
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            pass
    finally:
        if attached:
            try:
                win32process.AttachThreadInput(cur_tid, fg_tid, False)
            except Exception:
                pass

    deadline = time.time() + timeout
    while time.time() < deadline:
        if win32gui.GetForegroundWindow() == hwnd:
            return True
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            pass
        time.sleep(0.12)
    return win32gui.GetForegroundWindow() == hwnd


class _PullCancelled(Exception):
    """只保留可向用户展示的原因，不在异常中夹带消息正文。"""


class _PullClipboard:
    """以剪贴板序号和所有者校验复制来源；不把旧内容或其他应用的内容当作消息。"""

    def __init__(self, hwnd):
        import win32clipboard as clip
        import win32con
        import win32process
        self.clip = clip
        self.text_format = win32con.CF_UNICODETEXT
        self.pid_of = lambda window: win32process.GetWindowThreadProcessId(window)[1]
        self.pid = self.pid_of(hwnd)
        self.changed = False
        self._open()
        try:
            if (any(clip.IsClipboardFormatAvailable(fmt) for fmt in (2, 3, 8, 14, 15, 17))
                    or clip.CountClipboardFormats() and not clip.IsClipboardFormatAvailable(self.text_format)):
                raise _PullCancelled("剪贴板里有图片或文件，已停止以免覆盖。请先保存它，再复制文字或手动粘贴聊天记录。")
            # 原剪贴板只保留 Windows 分配的不透明句柄副本，不将原文解码到 Python。
            self.saved = []
            if clip.CountClipboardFormats():
                import ctypes
                duplicate = ctypes.windll.ole32.OleDuplicateData
                duplicate.argtypes = [ctypes.c_void_p, ctypes.c_ushort, ctypes.c_uint]
                duplicate.restype = ctypes.c_void_p
                try:
                    for fmt in (self.text_format, clip.RegisterClipboardFormat("HTML Format"),
                                clip.RegisterClipboardFormat("Rich Text Format")):
                        if not clip.IsClipboardFormatAvailable(fmt):
                            continue
                        h = duplicate(int(clip.GetClipboardDataHandle(fmt)), fmt, 0x0002)  # GMEM_MOVEABLE
                        if not h:
                            raise _PullCancelled("无法安全保留原剪贴板，请改用手动粘贴。")
                        self.saved.append((fmt, h))
                except Exception:
                    self._free()
                    raise
            self.sequence = clip.GetClipboardSequenceNumber()
        finally:
            clip.CloseClipboard()

    def _open(self, owner=0):
        for _ in range(8):
            try:
                self.clip.OpenClipboard(owner)
                return
            except Exception:
                time.sleep(0.03)
        raise _PullCancelled("剪贴板正被占用。请稍后重试，或手动粘贴微信聊天记录。")

    def check_unchanged(self):
        if self.clip.GetClipboardSequenceNumber() != self.sequence:
            raise _PullCancelled("导入期间剪贴板已变化，为避免导入其他内容，本次已停止。")

    def _owner_is_wechat(self):
        owner = self.clip.GetClipboardOwner()
        try:
            return bool(owner and self.pid_of(owner) == self.pid)
        except Exception:
            return False

    def read_copy(self):
        # Qt 可能异步填充剪贴板；未出现新序号就不读取，绝不拿旧剪贴板兜底。
        clip = self.clip
        timeout = time.monotonic() + 0.85
        while clip.GetClipboardSequenceNumber() == self.sequence:
            if time.monotonic() >= timeout:
                return ""
            time.sleep(0.04)
        self._open()
        try:
            if not self._owner_is_wechat():
                raise _PullCancelled("无法确认复制的是当前微信窗口的内容，已停止。请改用手动粘贴。")
            self.changed = True
            self.sequence = clip.GetClipboardSequenceNumber()
            if not clip.IsClipboardFormatAvailable(self.text_format):
                return ""
            value = clip.GetClipboardData(self.text_format)
            self.sequence = clip.GetClipboardSequenceNumber()
            return value if isinstance(value, str) else ""
        finally:
            clip.CloseClipboard()

    def _free(self):
        import ctypes
        while self.saved:
            _, handle = self.saved.pop()
            ctypes.windll.kernel32.GlobalFree(ctypes.c_void_p(handle))

    def restore(self):
        import ctypes
        import win32con
        import win32gui
        owner = None
        try:
            if not self.changed:
                return True
            if self.clip.GetClipboardSequenceNumber() != self.sequence or not self._owner_is_wechat():
                return False  # 用户已复制其他内容，不覆盖
            owner = win32gui.CreateWindowEx(0, "STATIC", "", 0, 0, 0, 0, 0, win32con.HWND_MESSAGE, 0, 0, None)
            self._open(owner)
            try:
                if self.clip.GetClipboardSequenceNumber() != self.sequence or not self._owner_is_wechat():
                    return False
                self.clip.EmptyClipboard()
                put = ctypes.windll.user32.SetClipboardData
                put.argtypes = [ctypes.c_uint, ctypes.c_void_p]
                put.restype = ctypes.c_void_p
                while self.saved:
                    fmt, handle = self.saved[0]
                    if not put(fmt, handle):
                        return False
                    self.saved.pop(0)  # 系统接管，不再释放
                return True
            finally:
                self.clip.CloseClipboard()
        finally:
            self._free()
            if owner:
                win32gui.DestroyWindow(owner)


def _pull_window_bounds(gui, hwnd):
    l, t, r, b = gui.GetClientRect(hwnd)
    return (*gui.ClientToScreen(hwnd, (l, t)), *gui.ClientToScreen(hwnd, (r, b)))


def _require_pull_window(gui, hwnd, bounds, *points):
    if not gui.IsWindowVisible(hwnd) or gui.IsIconic(hwnd) or gui.GetForegroundWindow() != hwnd:
        raise _PullCancelled("微信已失去焦点，已停止导入。请打开目标聊天后重试。")
    if _pull_window_bounds(gui, hwnd) != bounds:
        raise _PullCancelled("微信窗口位置或尺寸已变化，已停止导入。请重试。")
    for point in points:
        hit = gui.WindowFromPoint(point)
        if not hit or (hit != hwnd and gui.GetAncestor(hit, 2) != hwnd):  # GA_ROOT
            raise _PullCancelled("微信聊天区域被遮挡或超出屏幕，请将窗口完整显示后重试。")


def _bubble_points(img, scale=1.0):
    """从消息区的颜色连续性找气泡内侧起点，不识别、不保存聊天文字。

    4.x 文本气泡从右侧贴近头像（自己发出的绿色）或从左侧贴近头像
    （浅色主题白色、深色主题灰色）。跳过预估的头像列、时间标签和输入区。
    依照屏幕从下到上返回；先拖到最近的消息，避免固定坐标错过短文本。
    """
    from PIL import Image
    width, height = img.size
    if width < 80 or height < 40:
        return []
    step = max(1, round(scale * 2))
    thumb = img.convert("RGB").resize((width // step, height // step), Image.Resampling.NEAREST)
    w, h = thumb.size
    px = thumb.load()
    # 会话背景通常是占比最大的近灰色；气泡内的黑字和表情不参与判断。
    common = thumb.getcolors(thumb.width * thumb.height) or []
    bg = max(((count, rgb) for count, rgb in common if max(rgb) - min(rgb) < 12), default=(0, None))[1]
    if not bg:
        return []
    base = sum(bg) / 3
    # 已避开右侧工具栏和头像，图中最右边预留约 5～15 像素。
    max_gap = max(2, round(2 * scale / step))
    min_h = max(4, round(12 * scale / step))
    band = min(w // 3, round(155 * scale / step))
    samples = max(4, round(10 * scale / step))
    points = []
    for outgoing in (True, False):
        x_range = range(w - 1, w - band - 1, -1) if outgoing else range(0, band)
        # 每列检查同色填充的连续高度。文字造成的短缺口允许略过。
        for x in x_range:
            start, last = None, None
            for y in range(h):
                r, g, b = px[x, y]
                green = g - r >= 26 and g - b >= 24 and g > 90
                neutral = max(r, g, b) - min(r, g, b) < 12
                incoming = neutral and (r >= base + 5 and (r >= 237 if base > 125 else r <= 125))
                if (green if outgoing else incoming):
                    if start is None:
                        start = y
                    last = y
                if start is None or (y < h - 1 and y - last <= max_gap):
                    continue
                if last - start + 1 >= min_h and start > 0:
                    yy = (start + last) // 2
                    # 避免细边框、滚动条和字形：上下边内侧须有足够的同色像素。
                    direction = -1 if outgoing else 1
                    xs = [x + direction * i for i in range(samples) if 0 <= x + direction * i < w]
                    matched = 0
                    for xx in xs:
                        r, g, b = px[xx, start + 2]
                        same_fill = (g - r >= 26 and g - b >= 24) if outgoing else (
                            max(r, g, b) - min(r, g, b) < 12 and r >= base + 5)
                        if same_fill:
                            matched += 1
                    if matched >= samples * 0.7 and not any(abs(y0 - yy) < min_h for _, y0 in points):
                        points.append((x + direction * round(samples * 0.8), yy))
                start, last = None, None
    return [(x * step, y * step) for x, y in sorted(points, key=lambda item: -item[1])[:6]]


class WechatVisualReader:
    """
    置前微信 → 消息区从右下往左上拖选 → Ctrl+C → 读剪贴板 → 还原剪贴板与前台窗口。

    能力边界（如实告知，不夸大）：
      - 只覆盖**当前打开的那一个会话**：4.x 没有可访问性树，外部无法定位并点击会话列表；
      - 只覆盖**可视区**：滚出屏幕的历史拉不到；
      - 执行期间会短暂切到微信并选中文本，不向没有选区的窗口发送 Esc。
    """

    # 消息区相对窗口的位置（按 4.2 默认布局实测）。
    # 右侧必须留足余量：贴着右边缘会按在消息区的滚动条上，拖动变成滚屏、
    # 剪贴板一个字节都不会变（这正是"复制成功但解析出 0 条"的元凶）。
    LEFT_RATIO = 0.33
    RIGHT_RATIO = 0.935
    TOP_RATIO = 0.125
    BOTTOM_RATIO = 0.815

    def __init__(self, ratios=None, background_only=False):
        self.last_meta = {}
        # 自动收取用：只在微信已经是前台窗口时复制，绝不把微信抢到前台、不从托盘拉出来。
        self.background_only = background_only
        if ratios:
            self.LEFT_RATIO, self.RIGHT_RATIO, self.TOP_RATIO, self.BOTTOM_RATIO = ratios

    def _start_points(self, left, right, top, bottom, image=None, scale=1.0):
        if image is None:
            return []
        return [(left + x, top + y) for x, y in _bubble_points(image, scale)]

    def pull_text(self, start_offset=0):
        """按需导入：只接收当前微信进程新复制的、可解析的聊天记录。"""
        self.last_meta = {
            "source": "window", "focusForced": False, "focusRestored": False,
            "windowRestored": False, "clipboardRestored": None, "region": None, "attempts": 0,
        }
        try:
            import ctypes
            import pyautogui
            import win32api
            import win32con
            import win32gui
            from PIL import ImageGrab
        except Exception:
            return None, "缺少窗口操作组件，请安装 pyautogui、Pillow 和 pywin32，或手动粘贴消息记录。"
        client = detect_client(force=True)
        hwnd = client.get("hwnd")
        if not hwnd:
            return None, client.get("reason") or "没找到微信主窗口"
        prev_fg = win32gui.GetForegroundWindow()
        was_hidden = not win32gui.IsWindowVisible(hwnd)
        was_minimized = bool(win32gui.IsIconic(hwnd))
        if self.background_only and (was_hidden or was_minimized or prev_fg != hwnd):
            return None, "background-skip"

        clip = None
        prev_pos = win32gui.GetCursorPos()
        moved_to = None
        try:
            if was_hidden:
                win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
            if was_minimized:
                win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            if self.background_only:
                if win32gui.GetForegroundWindow() != hwnd:
                    return None, "background-skip"
            elif not _force_foreground(hwnd):
                return None, "请先点一下微信窗口，确认目标聊天已打开，再重试导入。"
            self.last_meta["focusForced"] = True
            time.sleep(0.32)
            # 必须在还原后取客户区坐标；最小化的窗口可能报告 -32000 或任务栏按钮尺寸。
            bounds = _pull_window_bounds(win32gui, hwnd)
            L, T, R, B = bounds
            w, h = R - L, B - T
            try:
                scale = max(1.0, ctypes.windll.user32.GetDpiForWindow(hwnd) / 96)
            except Exception:
                scale = 1.0
            if w < 540 * scale or h < 390 * scale:
                return None, "微信窗口太小，请先放大到正常尺寸再导入，或手动粘贴消息记录。"
            # 仅截取当前会话的消息区；不取左侧会话列表、标题、头像或底部输入框。
            left = L + int(max(335 * scale, min(410 * scale, w * 0.36)))
            right = R - round(59 * scale)
            top = T + round(80 * scale)
            bottom = B - round(118 * scale)
            self.last_meta["region"] = [left, top, right, bottom]
            _require_pull_window(win32gui, hwnd, bounds, (left, top), (right, top), (right, bottom), (left, bottom))
            def title_signature():
                # 微信 4.x 在同一 HWND 内也能切换会话，复制前后对比标题带指纹，不读取/记录聊天名。
                band = (left, T + round(18 * scale), min(right, left + round(210 * scale)), T + round(58 * scale))
                part = ImageGrab.grab(bbox=band, all_screens=True)
                return hashlib.sha256(part.convert("L").resize((96, 20)).tobytes()).digest()

            title_before = title_signature()
            image = ImageGrab.grab(bbox=(left, top, right, bottom), all_screens=True)
            points = self._start_points(left, right, top, bottom, image, scale)
            if not points:
                return None, "没有定位到可复制的文字气泡。请确认微信已打开目标聊天，或跨多个气泡复制后手动粘贴。"
            if start_offset:
                offset = start_offset % len(points)
                points = points[offset:] + points[:offset]
            clip = _PullClipboard(hwnd)
            # 不用 Esc：微信没有选区时按 Esc 会把窗口隐藏，导致后续操作跑到其他应用。
            # 不写入探针串；只接收 Ctrl+C 之后由微信写入的新序号。
            for sx, sy in points[:5]:
                # 下方起点向上拖选；若消息只在上方，反向拖到下方以覆盖多行。
                ex = left + 6 if sx > (left + right) // 2 else right - 6
                ey = top + 6 if sy - top > 90 * scale else bottom - 6
                def guard():
                    _require_pull_window(win32gui, hwnd, bounds, (sx, sy), (ex, ey))
                guard()
                clip.check_unchanged()
                if any(win32api.GetAsyncKeyState(key) & 0x8000 for key in (
                        win32con.VK_LBUTTON, win32con.VK_RBUTTON, win32con.VK_CONTROL,
                        win32con.VK_SHIFT, win32con.VK_MENU, win32con.VK_LWIN, win32con.VK_RWIN)):
                    raise _PullCancelled("鼠标或键盘正在使用，请松开后重试导入。")
                self.last_meta["attempts"] += 1
                pyautogui.moveTo(sx, sy, _pause=False)
                moved_to = (sx, sy)
                time.sleep(0.08)
                guard()
                if win32gui.GetCursorPos() != moved_to:
                    raise _PullCancelled("检测到鼠标移动，已停止导入。请稍后重试。")
                try:
                    pyautogui.mouseDown(_pause=False)
                    time.sleep(0.1)
                    for i in range(1, 13):
                        guard()
                        if win32gui.GetCursorPos() != moved_to:
                            raise _PullCancelled("检测到鼠标移动，已停止导入。请稍后重试。")
                        moved_to = (round(sx + (ex-sx)*i/12), round(sy + (ey-sy)*i/12))
                        pyautogui.moveTo(*moved_to, _pause=False)
                        time.sleep(0.025)
                finally:
                    # 即使窗口在拖动期间失焦或操作被用户中止，也不能让鼠标一直按下。
                    win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
                time.sleep(0.13)
                guard()
                clip.check_unchanged()
                pyautogui.hotkey("ctrl", "c", _pause=False)
                raw = clip.read_copy()
                guard()
                if raw and raw.strip():
                    if title_signature() != title_before:
                        raise _PullCancelled("当前微信会话在导入过程中发生了变化，已停止。请确认聊天后重试。")
                    guard()
                    self.last_meta["sourceVerified"] = client.get("kind") == "weixin4"
                    # 某些 4.x 会话只复制正文。不要盲目重试并丢掉已选中的原文。
                    return raw, None
            return None, "未选中可复制的微信消息。请打开目标聊天，确保能看到至少两条文字消息，或改用手动粘贴。"
        except _PullCancelled as e:
            return None, str(e)
        except Exception as e:
            return None, f"微信导入中止（{type(e).__name__}）。请手动粘贴带昵称和时间的聊天记录。"
        finally:
            if clip is not None:
                try:
                    self.last_meta["clipboardRestored"] = clip.restore()
                except Exception:
                    self.last_meta["clipboardRestored"] = False
            try:
                # 如用户已切换应用或主动移动鼠标，不反抢焦点或移动光标。
                still_here = win32gui.GetForegroundWindow() == hwnd
                if still_here and moved_to and win32gui.GetCursorPos() == moved_to:
                    win32api.SetCursorPos(prev_pos)
                if still_here and was_minimized:
                    win32gui.ShowWindow(hwnd, win32con.SW_SHOWMINNOACTIVE)
                if still_here and was_hidden:
                    win32gui.ShowWindow(hwnd, win32con.SW_HIDE)
                self.last_meta["windowRestored"] = bool(still_here)
                if still_here and prev_fg and prev_fg != hwnd and win32gui.IsWindow(prev_fg):
                    self.last_meta["focusRestored"] = _force_foreground(prev_fg, timeout=1.0)
                else:
                    self.last_meta["focusRestored"] = win32gui.GetForegroundWindow() == prev_fg
            except Exception:
                self.last_meta["focusRestored"] = False


def forward_to_linkhub(message):
    """
    POST 到 LinkHub webhook；返回 (ok, detail, duplicate)。

    后端的幂等键命中时会回 `{"ok":true,"duplicate":true}`。把这一点区分出来，
    调用方才不会把"后端已去重"报成"又转发了 N 条"。
    失败如实返回，不吞异常。
    """
    body = json.dumps(message, ensure_ascii=False).encode("utf-8")
    req = Request(
        LINKHUB_WEBHOOK,
        data=body,
        headers={"Content-Type": "application/json", "x-signature": SIGNATURE},
        method="POST",
    )
    try:
        with urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try:
                ack = json.loads(raw)
            except ValueError:
                ack = None
            if not isinstance(ack, dict) or ack.get("ok") is not True:
                return False, "LinkHub 未确认入库，请检查后端服务后重试。", False
            return True, raw[:200], ack.get("duplicate") is True
    except HTTPError as e:
        return False, f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:200]}", False
    except URLError as e:
        return False, f"后端不可达: {e.reason}", False
    except (TimeoutError, OSError):
        return False, "LinkHub 后端连接超时或中断，请检查本机服务。", False


def build_inbound(sender, text, conversation=None, conv_type="p2p", msg_type="text", attachments=None):
    ts = int(time.time() * 1000)
    msg = {
        "externalId": make_external_id(sender, text, ts),
        "from": sender,
        "senderId": sender,
        "conversation": conversation or sender,
        "conversationType": conv_type,
        "text": text,
        "type": msg_type,
        "at": ts,
    }
    if attachments:
        msg["attachments"] = attachments
    return msg


def save_attachments(items):
    """
    后端发来的附件 base64 落盘，返回本地路径列表。内容不写日志。

    任何一个附件解不出来都**直接抛错**（调用方在发文本之前就调用本函数）：
    宁可整条发送失败，也不静默少发一个文件——"多附件只发第一个/丢一个"是明确要修的问题。
    """
    import base64
    if not items:
        return []
    os.makedirs(OUTBOX_DIR, exist_ok=True)
    # 每次发送独立目录：文件名必须保持原样（不能给接收方看到 <时间戳>-原名），
    # 同时避免同名文件互相覆盖；发送结束由 _handle_send 清理。
    send_dir = os.path.join(OUTBOX_DIR, "send-" + uuid.uuid4().hex)
    os.makedirs(send_dir, exist_ok=True)
    paths = []
    failures = []
    for a in items or []:
        name = os.path.basename(str(a.get("name", "file"))) or "file"
        data = a.get("contentBase64") or ""
        try:
            raw = base64.b64decode(data, validate=True)
        except Exception:
            failures.append(f"{name}（base64 解码失败）")
            continue
        if not raw:
            failures.append(f"{name}（内容为空）")
            continue
        path = os.path.join(send_dir, name)
        try:
            with open(path, "wb") as f:
                f.write(raw)
        except OSError as e:
            failures.append(f"{name}（写入失败：{e}）")
            continue
        paths.append(path)
    if failures:
        shutil.rmtree(send_dir, ignore_errors=True)
        raise RuntimeError("附件落盘失败：" + "；".join(failures))
    return paths


# ---------------------------------------------------------------------------
# 收消息：UI Automation 读取微信窗口
# ---------------------------------------------------------------------------
class WechatUiaReader:
    """
    用 Windows UI Automation 读微信桌面端的消息。

    说清楚能力边界（不夸大）：
      - 微信只把「当前打开的会话」的消息暴露在可访问性树里，所以要收多个会话必须点击切换；
      - 不同微信版本的控件树不一样，这里用「控件类型 + 位置」做启发式定位，
        找不到就返回错误，由 /health 的 receive.supported=false 如实体现；
      - 图片/文件消息只能拿到占位文案（如 `[图片]`、`[文件] 方案.pptx`）；
        文件会去微信文件目录里按文件名 + 修改时间找本机落盘路径，供后端下载；
      - 自己发出的消息按气泡水平位置（靠右）排除，避免回声。
    """

    def __init__(self):
        import uiautomation as auto   # 延迟导入：mock 态不需要这个依赖
        self.auto = auto
        self.seen = {}                # conversation -> set(消息指纹)
        self.max_mtime = 2 * 3600     # 只认 2 小时内落盘的文件，避免抓到同名旧文件

    # --- 控件定位 ---
    def _main_window_any(self):
        """按窗口句柄取控件根节点，不看版本：能不能读，交给 _lists() 实际去找列表。"""
        st = detect_client()
        hwnd = st.get("hwnd")
        if not hwnd:
            return None
        try:
            return self.auto.ControlFromHandle(hwnd)
        except Exception:
            return None

    def _main_window(self):
        """
        只认 3.x 的原生主窗口。

        4.x 那个 Qt 窗口即使拿得到句柄，GetChildren() 也是空的（实测 childCount=0），
        拿它去遍历只会白跑一趟，还会把「版本不兼容」误报成「没登录」。
        """
        # 先按老办法找原生主窗口；找不到时不按版本号直接放弃，
        # 而是拿当前微信窗口的句柄，实际去找会话/消息列表，找得到就能读。
        st = detect_client()
        if st.get("kind") != "wechat3":
            return self._main_window_any()
        for kwargs in (
            {"ClassName": "WeChatMainWndForPC"},
            {"ClassName": "WeChatMainWndForPC", "searchDepth": 1},
        ):
            try:
                w = self.auto.WindowControl(**kwargs)
                if w.Exists(0.3):
                    return w
            except Exception:
                continue
        return None

    @staticmethod
    def _walk(ctrl, depth=0, max_depth=6):
        if depth > max_depth:
            return
        try:
            children = ctrl.GetChildren()
        except Exception:
            return
        for child in children:
            yield child
            yield from WechatUiaReader._walk(child, depth + 1, max_depth)

    @staticmethod
    def _rect(ctrl):
        try:
            return ctrl.BoundingRectangle
        except Exception:
            return None

    def _lists(self, window):
        """按位置区分「左侧会话列表」与「右侧消息列表」。"""
        sessions, messages = [], []
        wrect = self._rect(window)
        if wrect is None:
            return sessions, messages
        for c in self._walk(window):
            if c.ControlTypeName != "ListControl":
                continue
            r = self._rect(c)
            if r is None:
                continue
            width = r.right - r.left
            height = r.bottom - r.top
            if width < 80 or height < 80:
                continue
            if width <= 420 and r.left <= wrect.left + 420:
                sessions.append(c)
            else:
                messages.append(c)
        return sessions, messages

    @staticmethod
    def _items(ctrl):
        try:
            return [c for c in ctrl.GetChildren() if c.ControlTypeName == "ListItemControl"]
        except Exception:
            return []

    def _text_of(self, item):
        name = (item.Name or "").strip()
        if name:
            return name
        parts = []
        for c in self._walk(item, 0, 3):
            if c.ControlTypeName == "TextControl":
                t = (c.Name or "").strip()
                if t:
                    parts.append(t)
        return " ".join(parts).strip()

    def _unread_count(self, item):
        """会话项里的纯数字徽标就是未读数；识别不到就返回 0（不猜）。"""
        for c in self._walk(item, 0, 3):
            if c.ControlTypeName != "TextControl":
                continue
            t = (c.Name or "").strip()
            if t.isdigit() and 0 < int(t) <= 99:
                return int(t)
        return 0

    def _is_self(self, item, list_rect):
        """自己发的消息气泡靠右：用气泡中心相对列表中心判断。"""
        r = self._rect(item)
        if r is None or list_rect is None:
            return False
        center = (r.left + r.right) / 2
        mid = (list_rect.left + list_rect.right) / 2
        return center > mid + 20

    # --- 文件定位（入站附件） ---
    def _resolve_inbound_file(self, name):
        if not name:
            return None
        name = name.strip()
        if not name or "/" in name or "\\" in name:
            return None
        deadline = time.time() - self.max_mtime
        for root in wechat_file_roots():
            for dirpath, dirnames, filenames in os.walk(root):
                # 只往最近改过的目录里钻，避免全盘扫描拖慢轮询
                dirnames[:] = [
                    d for d in dirnames
                    if not d.startswith(".")
                    and self._dir_recent(os.path.join(dirpath, d), deadline)
                ]
                for fn in filenames:
                    if fn != name and not fn.endswith(name):
                        continue
                    p = os.path.join(dirpath, fn)
                    try:
                        if os.path.getmtime(p) >= deadline:
                            return p
                    except OSError:
                        continue
        return None

    @staticmethod
    def _dir_recent(path, deadline):
        try:
            return os.path.getmtime(path) >= deadline
        except OSError:
            return False

    # --- 主流程 ---
    def poll(self):
        """返回 (messages, error_reason)。error_reason 为 None 表示这轮正常。"""
        window = self._main_window()
        if window is None:
            # 直接用版本探测的结论：4.x 说"版本不兼容"，没开说"没找到窗口"
            return [], detect_client()["reason"]
        sessions, messages = self._lists(window)
        if not sessions or not messages:
            return [], (
                "找到了微信窗口但读不到会话列表/消息列表控件："
                f"窗口类 {CLIENT.get('class')}，可能该版本控件树结构有变，需适配 _lists()"
            )

        out = []
        candidates = self._items(sessions)
        if NO_SWITCH:
            # 只读当前会话：不点列表，取"当前打开的那个"由用户决定
            candidates = []
            current = self._current_conversation(sessions)
            if current is not None:
                candidates = [current]

        for item in candidates[:MAX_SESSIONS_PER_POLL]:
            conv = (item.Name or "").strip()
            if not conv:
                continue
            unread = self._unread_count(item)
            if not NO_SWITCH and unread == 0 and not SCAN_ALL:
                continue
            if not NO_SWITCH:
                try:
                    item.Click(simulateMove=False)
                except Exception as e:
                    RECEIVE["lastError"] = f"切换会话失败（{conv}）：{e}"
                    continue
                time.sleep(0.35)
                _, messages = self._lists(window)
                if not messages:
                    continue

            mlist = messages[0]
            list_rect = self._rect(mlist)
            all_items = self._items(mlist)
            start_index = max(0, len(all_items) - MAX_MESSAGES_PER_CONV)
            items = all_items[-MAX_MESSAGES_PER_CONV:]
            seen = self.seen.setdefault(conv, set())
            fresh = []
            for idx, mi in enumerate(items, start=start_index):
                text = self._text_of(mi)
                if not text:
                    continue
                # 位置参与指纹：同一会话两条「好的」不再共用幂等键。
                key = hashlib.sha1(f"{conv}|{idx}|{text}".encode("utf-8", "replace")).hexdigest()[:16]
                if key in seen:
                    continue
                fresh.append((key, idx, mi, text))

            # 首次打开某会话：按未读数取尾部，避免把整段历史灌进系统
            if not seen and unread > 0:
                fresh = fresh[-unread:]

            for key, idx, mi, text in fresh:
                seen.add(key)
                if self._is_self(mi, list_rect):
                    continue
                msg = self._build_message(conv, text, idx)
                if msg:
                    out.append(msg)
        return out, None

    def _current_conversation(self, sessions, allow_first=True):
        """--no-switch：取会话列表里"已选中"或在最顶上的那一个（顶部通常是当前会话）。"""
        items = self._items(sessions)
        for item in items:
            try:
                if item.GetSelectionItemPattern().IsSelected:
                    return item
            except Exception:
                continue
        return items[0] if allow_first and items else None

    def _build_message(self, conversation, text, index=None):
        """把一条气泡文案翻译成统一入站事件（含类型/发送方/附件 token）。"""
        body = text.strip()
        if not body:
            return None

        # 群聊里常见 "张三: 你好"；只在冒号前是短昵称时按发送方解析
        sender, sender_name = conversation, body
        conv_type = "p2p"
        m = re.match(r"^([^:：\n]{1,12})[:：]\s+(.+)$", body, re.S)
        if m and " " not in m.group(1):
            sender_name, body = m.group(1), m.group(2).strip()
            conv_type = "group"

        msg_type = "text"
        attachments = []
        fm = re.match(r"^\[(图片|视频|语音|动画表情|文件|链接|位置|名片|小程序|转账|红包)\]\s*(.*)$", body)
        if fm:
            kind, rest = fm.group(1), (fm.group(2) or "").strip()
            msg_type = "image" if kind in ("图片", "动画表情", "视频") else "file"
            if kind == "文件" and rest:
                path = self._resolve_inbound_file(rest)
                item = {"name": rest}
                if path:
                    try:
                        item["token"] = issue_file_token(path)
                        item["size"] = os.path.getsize(path)
                    except OSError:
                        pass
                attachments.append(item)

        msg = build_inbound(
            sender if conv_type == "p2p" else sender_name,
            body,
            conversation,
            conv_type,
            msg_type,
            attachments,
        )
        # 稳定幂等键：位置区分同文消息；重启重读同一位置仍去重（见 make_stable_id）。
        msg["externalId"] = make_stable_id(
            conversation,
            sender if conv_type == "p2p" else sender_name,
            body,
            index,
        )
        return msg



# ---------------------------------------------------------------------------
# 自适应收取（不看版本号）
#
# 思路：先看窗口「能不能读控件」，而不是看它是 3.9 还是 4.x。
#   - 能读到会话列表/消息列表控件 → 走原来的控件读取（可自动切换有未读的会话）。
#   - 读不到控件 → 看画面：截取微信窗口消息区，画面没变就什么都不做；
#     画面变了（来了新消息、切换了聊天、滚动）才复制当前聊天的可见消息。
# 复制只在「微信窗口已经在前台」时进行：用户正在微信里看消息时顺手读一次，
# 不把微信抢到前台，也不从托盘拉出来，避免打断用户正在做的事。
# 聊天名：读不到控件时从窗口顶部标题区识别文字；识别不出就记为「微信当前会话」。
# ---------------------------------------------------------------------------
# 4.x 只在用户明确点击「导入」后操作。禁止默认监听前台聊天或剪贴板。
AUTO_VISUAL = os.environ.get("WECHAT_AUTO_VISUAL", "0").strip() == "1"
VISUAL_COPY_COOLDOWN = 4.0     # 两次自动复制之间至少间隔（秒）

_OCR_PS = r"""param($Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, $t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans-CN')) }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
$out = @(foreach ($line in $res.Lines) { $line.Text })
ConvertTo-Json -InputObject $out -Compress
"""


def _powershell_exe():
    root = os.environ.get("SystemRoot", r"C:\Windows")
    return os.path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")


def ocr_image(img):
    """用 Windows 自带的文字识别读一张 PIL 图片，返回按行的文字列表。失败返回 []。

    只用于「认聊天标题」这类辅助判断；消息正文一律走复制，拿原文，不靠识别结果。
    """
    import subprocess
    import tempfile
    tmpdir = tempfile.mkdtemp(prefix="linkhub-ocr-")
    try:
        png = os.path.join(tmpdir, "img.png")
        ps1 = os.path.join(tmpdir, "ocr.ps1")
        img.save(png)
        with open(ps1, "w", encoding="utf-8-sig") as f:
            f.write(_OCR_PS)
        proc = subprocess.run(
            [_powershell_exe(), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", ps1, png],
            capture_output=True, timeout=25, creationflags=getattr(__import__("subprocess"), "CREATE_NO_WINDOW", 0),
        )
        raw = proc.stdout.decode("utf-8", "replace").strip()
        if not raw:
            return []
        data = json.loads(raw)
        if isinstance(data, str):
            return [data]
        lines = []
        for row in data if isinstance(data, list) else [data]:
            if isinstance(row, list) and row:
                lines.append(str(row[0]))
            elif isinstance(row, str):
                lines.append(row)
        return lines
    except Exception as e:
        log(f"文字识别不可用：{e}")
        return []
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def normalize_ocr_text(text):
    """Windows 识别中文时字与字之间会带空格，去掉这些空格。"""
    t = (text or "").strip()
    t = re.sub(r"(?<=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    # 群聊标题后面常带人数，如「项目群 (12)」「项目群(12)」
    t = re.sub(r"\s*[（(]\d{1,5}[)）]\s*$", "", t).strip()
    return t


class AdaptiveWatcher:
    """按「窗口能不能读控件」自动选择收取方式，不按版本号写死。"""

    def __init__(self):
        self.mode = None            # controls | visual
        self.last_sig = None
        self.last_copy_at = 0.0
        self.controls_fail = 0
        self.title_cache = {}       # 标题区画面指纹 -> 聊天名
        self.last_conv = None

    # --- 画面 ---
    @staticmethod
    def _grab(hwnd):
        import win32gui
        from PIL import ImageGrab
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        if r - l < 300 or b - t < 240:
            return None, None
        img = ImageGrab.grab(bbox=(l, t, r, b), all_screens=True).convert("RGB")
        return img, (r - l, b - t)

    @staticmethod
    def _crop_ratio(img, left, right, top, bottom):
        w, h = img.size
        return img.crop((int(w * left), int(h * top), int(w * right), int(h * bottom)))

    @staticmethod
    def _signature(img):
        small = img.convert("L").resize((96, 96))
        return hashlib.sha1(small.tobytes()).digest()

    @staticmethod
    def _diff(a, b):
        if a is None or b is None:
            return 1.0
        return sum(1 for x, y in zip(a, b) if abs(x - y) > 12) / max(1, len(a))

    def _message_sig(self, img):
        area = self._crop_ratio(img, WechatVisualReader.LEFT_RATIO, WechatVisualReader.RIGHT_RATIO,
                                WechatVisualReader.TOP_RATIO, WechatVisualReader.BOTTOM_RATIO)
        small = area.convert("L").resize((120, 120))
        return list(small.tobytes())

    # --- 控件能力探测：不看版本 ---
    def controls_readable(self):
        global _reader
        try:
            if _reader is None:
                _reader = WechatUiaReader()
            window = _reader._main_window_any()
            if window is None:
                return False
            sessions, messages = _reader._lists(window)
            return bool(sessions and messages)
        except Exception:
            return False

    def conversation_title(self, img):
        """从窗口顶部标题区识别当前聊天名。"""
        w, h = img.size
        band = self._crop_ratio(img, WechatVisualReader.LEFT_RATIO - 0.02, 0.80, 0.0, 0.11)
        key = hashlib.sha1(band.convert("L").resize((160, 24)).tobytes()).hexdigest()
        if key in self.title_cache:
            return self.title_cache[key]
        big = band.resize((band.size[0] * 3, band.size[1] * 3))
        lines = [normalize_ocr_text(x) for x in ocr_image(big)]
        lines = [x for x in lines if x and x not in ("微信", "Weixin", "WeChat")]
        title = lines[0] if lines else ""
        if len(title) > 60 or "\n" in title:
            title = ""
        title = title or "微信当前会话"
        if len(self.title_cache) > 200:
            self.title_cache.clear()
        self.title_cache[key] = title
        return title

    def poll(self):
        """返回 (messages, error_reason, mode)。"""
        import win32gui
        st = detect_client(force=True)
        hwnd = st.get("hwnd")
        if not hwnd:
            return [], st.get("reason") or "没找到微信窗口", self.mode

        if st.get("kind") == "weixin4" and not AUTO_VISUAL:
            # 必须在控件探测和截图前返回，避免新版微信暴露控件后意外自动读取。
            return [], "微信 4.x 仅按需导入，请在收件箱点「导入微信聊天」。", "manual"
        if self.controls_readable():
            self.controls_fail = 0
            self.mode = "controls"
            msgs, err = _reader.poll()
            return msgs, err, "controls"

        if not AUTO_VISUAL:
            return [], "这个微信窗口读不到控件，自动收取已关闭（WECHAT_AUTO_VISUAL=0）；可在收件箱点「导入微信聊天」", "visual"

        self.mode = "visual"
        if not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
            return [], None, "visual-hidden"
        if win32gui.GetForegroundWindow() != hwnd:
            return [], None, "visual-wait-foreground"
        try:
            img, _ = self._grab(hwnd)
        except Exception as e:
            return [], f"截取微信窗口失败：{e}", "visual"
        if img is None:
            return [], None, "visual"
        sig = self._message_sig(img)
        if self.last_sig is not None and self._diff(sig, self.last_sig) < 0.004:
            return [], None, "visual"
        # 只在用户已经把微信放在前台时读取，不抢前台
        if win32gui.GetForegroundWindow() != hwnd:
            return [], None, "visual-wait-foreground"
        if time.time() - self.last_copy_at < VISUAL_COPY_COOLDOWN:
            return [], None, "visual"
        # 调用方 watch_loop 已经拿着 _desktop_lock，这里不再重复加锁
        try:
            self.last_copy_at = time.time()
            reader = WechatVisualReader(background_only=True)
            raw, err = reader.pull_text()
            if err == "background-skip":
                return [], None, "visual-wait-foreground"
            if err:
                return [], err, "visual"
            # 聊天名：画面识别文字会漏字、认错（实测「设备保障群」被认成「设备保群」、
            # 「张三」认不出），名字错了消息会挂到别的会话，所以自动收取统一记为「微信当前会话」。
            conv = "微信当前会话"
            items, _stats = parse_clipboard(raw, conv, _SELF_NAME or None)
            if not items:
                reader2 = WechatVisualReader(background_only=True)
                raw2, err2 = reader2.pull_text(start_offset=1)
                if not err2:
                    items, _stats = parse_clipboard(raw2, conv, _SELF_NAME or None)
            # 复制完成后重新截一次，作为新的基准画面（复制会短暂高亮选中）
            try:
                img2, _ = self._grab(hwnd)
                self.last_sig = self._message_sig(img2) if img2 is not None else sig
            except Exception:
                self.last_sig = sig
            out = []
            for item in items:
                payload = build_pulled_inbound(item, conv, "p2p")
                key = payload["externalId"]
                with _lock:
                    if key in _pulled_seen:
                        continue
                    _pulled_seen.add(key)
                out.append(payload)
            self.last_conv = conv
            return out, None, "visual"
        finally:
            pass


_watcher = AdaptiveWatcher()


def read_new_messages(desktop):
    """
    收消息钩子：返回 (messages, error_reason)。

    默认实现走 WechatUiaReader（UI Automation）。如果你的微信版本控件树特殊，
    可以替换这个函数（返回同样的结构）而不必改其它链路。
    """
    if _reader is None:
        return [], "读取器未初始化"
    return _reader.poll()


def watch_loop(desktop):
    """RPA 态收消息轮询：每轮读窗口 → 去重 → 转发 webhook。"""
    global _reader
    try:
        _reader = WechatUiaReader()
        st = detect_client(force=True)
        RECEIVE["supported"] = False
        RECEIVE["reason"] = (
            "UI Automation 已加载，等待第一轮读取"
            if st.get("kind") == "wechat3"
            else st["reason"]
        )
        log("收消息轮询已启动：UI Automation 读取微信窗口（会切换会话；加 --no-switch 只读当前会话）")
        if st.get("kind") != "wechat3":
            log("⚠ 真实接收不可用：" + st["reason"])
            log("  → 发送不受影响；/health 的 receive.supported 会保持 false，后端不会报「已就绪」。")
    except Exception as e:
        RECEIVE["supported"] = False
        _reader = None
        RECEIVE["supported"] = False
        RECEIVE["reason"] = f"控件读取组件不可用：{e}；改为看画面变化收取"
        log("控件读取组件不可用，改为看画面变化 + 复制当前聊天收取：" + str(e))

    while not _stop.is_set():
        if not _desktop_lock.acquire(blocking=False):
            _stop.wait(POLL_INTERVAL)
            continue
        RECEIVE["lastPollAt"] = now_iso()
        try:
            try:
                msgs, err, how = _watcher.poll()
                RECEIVE["method"] = how
            finally:
                _desktop_lock.release()
            if err:
                # 读不到窗口就如实降级：后端会把"接收"标成未就绪，而不是继续报 ready
                RECEIVE["supported"] = False
                RECEIVE["reason"] = err
                RECEIVE["lastError"] = err
            elif how == "controls":
                RECEIVE["supported"] = True
                RECEIVE["reason"] = "自动收取中：能读到微信窗口控件，新消息会自动进入收件箱"
                RECEIVE["lastError"] = None
            elif how == "visual-hidden":
                RECEIVE["supported"] = True
                RECEIVE["reason"] = "自动收取已开启：微信窗口在托盘里，打开微信窗口并点进聊天后会自动读取"
                RECEIVE["lastError"] = None
            elif how == "visual-wait-foreground":
                RECEIVE["supported"] = True
                RECEIVE["reason"] = "自动收取已开启：微信画面有变化，等你点开微信窗口时自动读取（不会抢走你正在用的窗口）"
                RECEIVE["lastError"] = None
            else:
                RECEIVE["supported"] = True
                RECEIVE["reason"] = "自动收取中：这个微信窗口读不到控件，改为看画面变化，在你打开微信时复制当前聊天的可见消息"
                RECEIVE["lastError"] = None
            for m in msgs:
                key = m.get("externalId") or make_external_id(
                    m.get("from", ""), m.get("text", ""), m.get("at", 0)
                )
                ok, detail, _dup = forward_to_linkhub(m)
                if ok:
                    RECEIVE["forwarded"] += 1
                log(f"入站转发 {key}: {'OK' if ok else 'FAIL'} {detail[:80]}")
        except Exception as e:
            RECEIVE["lastError"] = str(e)
            log(f"轮询异常（已忽略，下一轮重试）: {e}")
        _stop.wait(POLL_INTERVAL)


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # 静默 access log，避免把消息内容打到控制台（安全约定）
        pass

    def _json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw.decode("utf-8", "replace"))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            client = dict(detect_client() if MODE == "rpa" else CLIENT)
            self._json(200, {
                "ok": True,
                "mode": MODE,
                "linkhub": LINKHUB_BASE,
                "signature": SIGNATURE,
                "queued": len(_queue),
                "sent": len(_sent_log),
                "sendReal": MODE == "rpa",
                # 后端凭这一段判断"能不能真收"，不再靠猜
                "receive": dict(RECEIVE),
                "autoReceive": {"adaptive": True, "visualEnabled": AUTO_VISUAL, "method": RECEIVE.get("method")},
                # 本机微信是什么版本、为什么能/不能读，一眼可见
                "client": client,
                # 按需拉取（4.x 的可用接收方式）：拖选复制，拿原文零误差
                "pull": {
                    "implemented": True,
                    "available": MODE == "rpa" and bool(client.get("hwnd")),
                    "mode": "clipboard-drag",
                    "clipboardText": True,
                    "importedHistory": True,
                    "importedExcerpt": True,
                    "selfName": _SELF_NAME or None,
                    "pulled": len(_pulled_seen),
                    "scope": "窗口导入只覆盖当前可见聊天，短暂切到微信；手动粘贴不操作窗口。",
                    **({} if _SELF_NAME else {
                        "warning": "未配置 --self-name：自己发的消息可能被当成入站",
                    }),
                },
                "note": "MOCK 态不会操作真实微信；RPA 态需 --mode rpa 且已登录微信桌面端。",
            })
        elif path == "/file":
            self._handle_file(parse_qs(urlparse(self.path).query))
        elif path == "/queue":
            with _lock:
                items = list(_queue)
            self._json(200, {"ok": True, "items": items})
        elif path == "/":
            self._json(200, {"ok": True, "service": "wechat-rpa-bridge", "mode": MODE})
        else:
            self._json(404, {"ok": False, "error": "not found"})

    def _handle_file(self, query):
        token = (query.get("token") or [""])[0]
        if token:
            raw = resolve_file_token(token)
            if not raw:
                self._json(404, {"ok": False, "error": "文件 token 无效或已过期（桥重启后需重新拉取该会话）"})
                return
        else:
            # 旧版后端兼容：仍允许 path，但新版消息只发 token。
            raw = (query.get("path") or [""])[0]
        real, err = resolve_servable_path(raw)
        if err:
            status = 413 if "过大" in err else 409
            self._json(status, {"ok": False, "error": err})
            return
        try:
            with open(real, "rb") as f:
                data = f.read()
        except OSError as e:
            self._json(500, {"ok": False, "error": f"读取失败：{e}"})
            return
        ctype = mimetypes.guess_type(real)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header(
            "Content-Disposition",
            "attachment; filename*=UTF-8''" + quote(os.path.basename(real)),
        )
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            data = self._read()
        except Exception as e:
            self._json(400, {"ok": False, "error": f"bad json: {e}"})
            return

        if path in ("/send", "/send/confirmed", "/send/confirm-recipient"):
            self._handle_send(data)
        elif path in ("/pull", "/pull/clipboard"):
            if not isinstance(data, dict) or path == "/pull/clipboard" and "clipboardText" not in data:
                self._json(422, {"ok": False, "error": "缺少要导入的微信消息记录。"})
                return
            self._handle_pull(data)
        elif path == "/ingest":
            self._handle_ingest(data)
        elif path == "/mock/inject":
            self._handle_mock_inject(data)
        else:
            self._json(404, {"ok": False, "error": "not found"})

    def _handle_pull(self, data):
        """串行化拉取：两次拖选并发会互相抢焦点/剪贴板，第二次必失败。"""
        if not _desktop_lock.acquire(blocking=False):
            self._json(409, {
                "ok": False,
                "error": "微信正在发送或收取消息，请等它完成后再导入。",
                "busy": True,
            })
            return
        try:
            self._handle_pull_unlocked(data)
        finally:
            _desktop_lock.release()

    def _handle_pull_unlocked(self, data):
        """
        按需拉取当前会话的可视消息。

        4.x 使用可见消息拖选复制，或解析用户手动粘贴的带昵称与时间的记录。
        返回里如实带上能力边界，界面可以直接照抄给用户看。
        """
        if MODE != "rpa":
            self._json(409, {
                "ok": False,
                "error": "桥在 mock 模式，不会操作真实微信。请用 --mode rpa 重启桥。",
                "mode": MODE,
            })
            return

        conversation = str(data.get("conversation", "") or "").strip()
        if not conversation:
            self._json(422, {"ok": False, "error": "请先填写聊天名称。"})
            return
        conv_type = "group" if str(data.get("conversationType", "") or "").strip() == "group" else "p2p"
        self_name = str(data.get("selfName", "") or "").strip() or _SELF_NAME

        pasted = "clipboardText" in data
        if pasted:
            # 只解析用户明确粘贴的文字；即使格式错误也绝不回退为自动拖选。
            raw = data["clipboardText"]
            if (not isinstance(raw, str) or not raw.strip() or len(raw) > MAX_CLIPBOARD_CODEPOINTS
                    or re.search(r"[\x00\ud800-\udfff]", raw)):
                self._json(422, {
                    "ok": False, "error": "请粘贴带昵称、时间和正文的微信消息记录，最多 32,000 个字符。",
                    "parsed": 0, "forwarded": 0, "duplicates": 0, "failed": [],
                })
                return
            meta = {"source": "paste", "attempts": 0}
        else:
            reader = WechatVisualReader()
            raw, err = reader.pull_text()
            meta = dict(reader.last_meta or {})
            if err:
                with _lock:
                    RECEIVE["lastError"] = err
                log(f"[PULL] 失败：{err}")
                self._json(502, {"ok": False, "error": err, "conversation": conversation, "meta": meta})
                return

        items, stats = parse_clipboard(raw, conversation, self_name or None)
        excerpt = False
        if (not items and not pasted and meta.get("source") == "window" and meta.get("sourceVerified") is True
                and data.get("allowImportedExcerpt") is True and isinstance(raw, str) and raw.strip()):
            if len(raw) > MAX_CLIPBOARD_CODEPOINTS or re.search(r"[\x00\ud800-\udfff]", raw):
                self._json(422, {"ok": False, "error": "选区过长或包含不支持的字符，请缩小选择范围。",
                                 "parsed": 0, "forwarded": 0, "duplicates": 0, "failed": []})
                return
            # 新版微信可能只给出若干段正文。保留成一个只读摘录，禁止猜测发言方或原时间。
            # 仅允许明确支持摘录的本机后端启用，旧后端和手工粘贴仍严格校验格式。
            excerpt = True
            meta["unstructured"] = True
            items = [{"sender": "微信原文摘录", "type": "text", "text": raw, "at": None}]
        if not items:
            # 「拖选成功但一条也没解析出来」不是成功：可能是拖选区不对、
            # 当前会话为空，或 4.x 布局变了。返回 422 让界面明确失败，不能 toast 成功。
            capture_error = ("没有识别出完整的微信聊天记录。请在微信中跨多个气泡复制，确保粘贴内容包含昵称、时间和正文。"
                             if pasted else "没有从当前选区解析出消息。请跨多个气泡复制带昵称和时间的记录，然后在 LinkHub 中粘贴。")
            with _lock:
                RECEIVE["lastError"] = capture_error
            self._json(422, {
                "ok": False,
                "error": capture_error,
                "conversation": conversation,
                "conversationVerified": False,
                "parsed": 0,
                "forwarded": 0,
                "duplicates": 0,
                "failed": [],
                "stats": stats,
                "meta": meta,
            })
            return

        forwarded, duplicates, failed = 0, 0, []
        occurrences = {}
        for item in items:
            payload = build_pulled_inbound(item, conversation, conv_type, allow_local_files=not pasted)
            # 这是历史导入，不是新收到的实时信息。服务端据此禁止自动回复、云端处理。
            payload["importedHistory"] = True
            if excerpt:
                payload["importedExcerpt"] = True
                payload["senderId"] = "wechat-imported-excerpt"
                # 只有导入时间，没有原时间；不能用当前时间作为摘录的去重键。
                payload["externalId"] = make_stable_id(conversation, payload["senderId"], item["text"])
            key = payload["externalId"]
            # 微信时间常只有分钟精度。同一批中相同的人连续发两次「好的」是两条消息。
            # 首条沿用旧 ID；相同批次重试的后续条目也始终得到同一个序号。
            seen_count = occurrences.get(key, 0)
            occurrences[key] = seen_count + 1
            if seen_count:
                key = payload["externalId"] = f"{key}-{seen_count + 1}"
            with _lock:
                if key in _pulled_seen:
                    duplicates += 1
                    continue
            ok, detail, dup = forward_to_linkhub(payload)
            if ok:
                with _lock:
                    _pulled_seen.add(key)
                if dup:
                    # 后端幂等键命中：这条本来就在库里，别报成"又转发了"
                    duplicates += 1
                    continue
                forwarded += 1
                with _lock:
                    _pulled_log.append({
                        "at": now_iso(),
                        "conversation": conversation,
                        "sender": item["sender"],
                        "chars": len(item["text"]),
                    })
            else:
                failed.append({"sender": item["sender"], "error": detail})

        with _lock:
            RECEIVE["lastPollAt"] = now_iso()
            RECEIVE["forwarded"] += forwarded
            RECEIVE["lastError"] = f"有 {len(failed)} 条消息未能入库，请重试。" if failed else None
        log(
            f"[PULL] 解析 {len(items)} 条，转发 {forwarded}，"
            f"去重 {duplicates}，失败 {len(failed)}"
        )
        self._json(200 if not failed else 207, {
            "ok": not failed,
            "conversation": conversation,
            # 会话名称由用户手填，无法自动核对。
            "conversationVerified": False,
            "parsed": len(items),
            "forwarded": forwarded,
            "duplicates": duplicates,
            "failed": failed,
            "stats": stats,
            "selfName": self_name or None,
            "importedExcerpt": excerpt,
            **({"excerptExternalId": key} if excerpt else {}),
            # 能力边界：不夸大，界面照抄即可
            "scope": ["只导入你粘贴的记录，不打开微信窗口、不读取系统剪贴板，不包含附件原件。"] if pasted else [
                "只覆盖当前打开的这个会话（4.x 无控件树，无法从外部切换会话）",
                "只覆盖可视区（滚出屏幕的历史拉不到）",
                "导入时会短暂切换前台并选中文本。",
            ],
            "meta": meta,
            **({"clipboardWarning": "剪贴板已变化或被占用，没有覆盖新的内容。"} if meta.get("clipboardRestored") is False else {}),
            **({"focusWarning": "未能把焦点切回原来的窗口，请手动点一下你正在用的窗口"} if not meta.get("focusRestored", True) else {}),
            **({"warning": "微信只提供了正文，已按一条只读原文摘录处理。发送人未知，时间为导入时间。"} if excerpt else
               ({"warning": "未配置本人昵称（--self-name / WECHAT_SELF_NAME），自己发的消息可能被当成入站"} if not self_name else {})),
        })

    def _handle_send(self, data):
        text = str(data.get("text", "") or "")
        contact = str(data.get("conversation", "") or "").strip()
        trace = str(data.get("traceId", "") or "")
        atts = data.get("attachments") or []
        message_id = "rpa-" + uuid.uuid4().hex[:16]

        if MODE == "mock":
            # 零依赖：只记一条，不碰微信、不发网络请求。
            # mode 必须回 "mock"：后端会核对，绝不会把它写成真实送达。
            with _lock:
                _sent_log.append({"at": now_iso(), "to": contact, "chars": len(text), "files": len(atts), "traceId": trace})
            log(f"[MOCK] 模拟发送 -> {contact or '(当前会话)'}：{len(text)} 字，{len(atts)} 文件（未真实发送）")
            self._json(200, {"ok": True, "messageId": message_id, "mode": "mock"})
            return

        if not contact or not (text.strip() or atts):
            self._json(400, {"ok": False, "error": "请填写微信好友备注名或群名，并输入正文或添加附件。"})
            return
        if not _desktop_lock.acquire(blocking=False):
            self._json(409, {"ok": False, "error": "微信正在发送或收取消息，请等它完成后再发送。"})
            return

        paths = []
        try:
            paths = save_attachments(atts)
            if not (text.strip() or paths):
                raise RuntimeError("没有可发送的正文或附件。")
            desktop = _get_desktop()
            target = desktop.open_chat(contact)
            if text:
                desktop.send_text(target, contact, text)
            if paths:
                desktop.send_files(target, contact, paths)
            with _lock:
                _sent_log.append({"at": now_iso(), "to": contact, "chars": len(text), "files": len(paths), "traceId": trace})
            self._json(200, {
                "ok": True,
                "messageId": message_id,
                "mode": "rpa",
                "files": len(paths),
                "verified": True,
            })
        except Exception as e:
            log(f"[RPA] 发送失败: {e}")
            self._json(500, {"ok": False, "error": str(e)})
        finally:
            # 附件只是发送中转，不留在 outbox 里堆积（也不泄露用户文件）。
            _desktop_lock.release()
            # 延迟清理：微信粘贴文件后可能异步读取，立刻删会偶发「文件不存在」。
            for p in paths:
                parent = os.path.dirname(p)
                if os.path.dirname(parent) == os.path.realpath(OUTBOX_DIR) and os.path.basename(parent).startswith("send-"):
                    timer = threading.Timer(30.0, shutil.rmtree, args=(parent,), kwargs={"ignore_errors": True})
                    timer.daemon = True
                    timer.start()

    def _handle_ingest(self, data):
        m = dict(data or {})
        if not m.get("externalId"):
            m = build_inbound(
                str(m.get("from", "微信好友")),
                str(m.get("text", "")),
                m.get("conversation"),
                m.get("conversationType", "p2p"),
                m.get("type", "text"),
                m.get("attachments"),
            )
        ok, detail, _dup = forward_to_linkhub(m)
        if ok:
            with _lock:
                _queue.append({"at": now_iso(), "externalId": m.get("externalId")})
        self._json(200 if ok else 502, {"ok": ok, "externalId": m.get("externalId"), "detail": detail})

    def _handle_mock_inject(self, data):
        if MODE != "mock":
            self._json(400, {"ok": False, "error": "仅在 --mode mock 下可用"})
            return
        m = build_inbound(
            str(data.get("from", "微信好友（模拟）")),
            str(data.get("text", "这是一条模拟入站消息")),
            data.get("conversation"),
            data.get("conversationType", "p2p"),
            data.get("type", "text"),
            data.get("attachments"),
        )
        ok, detail, _dup = forward_to_linkhub(m)
        if ok:
            with _lock:
                _queue.append({"at": now_iso(), "externalId": m["externalId"], "preview": m["text"][:40]})
        self._json(200 if ok else 502, {"ok": ok, "externalId": m["externalId"], "detail": detail})


_desktop = None


def _get_desktop():
    global _desktop
    if _desktop is None:
        _desktop = WechatDesktop()
    return _desktop


def main():
    global MODE, POLL_INTERVAL, SCAN_ALL, NO_SWITCH
    init_console_encoding()
    init_dpi_awareness()
    ap = argparse.ArgumentParser(description="微信 RPA 桥（LinkHub 的微信个人版通道）")
    ap.add_argument("--mode", choices=["mock", "rpa"], default=os.environ.get("WECHAT_BRIDGE_MODE", "mock"),
                    help="mock=零依赖自测（默认）；rpa=真实操作微信桌面端")
    ap.add_argument("--port", type=int, default=int(os.environ.get("WECHAT_BRIDGE_PORT", "8787")))
    ap.add_argument("--linkhub", default=LINKHUB_BASE, help="LinkHub 后端地址")
    ap.add_argument("--poll-interval", type=float, default=2.0, help="RPA 态收消息轮询间隔（秒）")
    ap.add_argument("--scan-all", action="store_true",
                    help="不只看有未读的会话（会频繁切换会话，默认关闭）")
    ap.add_argument("--no-switch", action="store_true",
                    help="只读当前打开的会话，不点击会话列表（不抢焦点，但只能收当前会话）")
    ap.add_argument("--self-name", default=_SELF_NAME,
                    help="你自己的微信昵称：过滤掉「自己发的消息」，避免被当成入站（也可用 WECHAT_SELF_NAME）")
    args = ap.parse_args()

    MODE = args.mode
    POLL_INTERVAL = args.poll_interval
    SCAN_ALL = args.scan_all
    NO_SWITCH = args.no_switch
    globals()["_SELF_NAME"] = (args.self_name or "").strip()
    globals()["LINKHUB_BASE"] = args.linkhub.rstrip("/")
    globals()["LINKHUB_WEBHOOK"] = args.linkhub.rstrip("/") + "/api/webhook/wechat"
    if MODE == "mock":
        RECEIVE["supported"] = False
        RECEIVE["reason"] = "桥运行在 mock 模式：不读取微信窗口，入站只能 /mock/inject"

    log(f"启动：mode={MODE} port={args.port} linkhub={LINKHUB_BASE}")
    global _watch_thread
    if MODE == "rpa":
        try:
            _get_desktop()
            st = detect_client(force=True)
            log("RPA 依赖就绪。微信客户端：" + st["reason"])
            RECEIVE["supported"] = False
            if st.get("kind") != "wechat3" and not AUTO_VISUAL:
                RECEIVE["method"] = "manual"
                RECEIVE["reason"] = "仅按需导入：在收件箱点「导入微信聊天」，不会自动读取其他会话。"
                log(RECEIVE["reason"])
            else:
                RECEIVE["reason"] = "自动收取正在启动"
                _watch_thread = threading.Thread(target=watch_loop, args=(_get_desktop(),), daemon=True)
                _watch_thread.start()
        except Exception as e:
            log("致命：" + str(e))
            sys.exit(2)

    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    log(f"监听 http://127.0.0.1:{args.port}  （Ctrl+C 停止）")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("停止中…")
        _stop.set()
        srv.shutdown()


if __name__ == "__main__":
    main()
