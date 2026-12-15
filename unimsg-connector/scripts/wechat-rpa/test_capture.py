"""微信 4.x 按需导入回归：只用合成记录、窗口和图像，绝不读真实桌面或剪贴板。"""
import importlib.util
import json
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SPEC = importlib.util.spec_from_file_location("bridge_capture", Path(__file__).with_name("rpa_bridge.py"))
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)
ORIGINAL_FORWARD = bridge.forward_to_linkhub


class ImportApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.Handler)
        cls.base = "http://127.0.0.1:%d" % cls.srv.server_address[1]
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.thread.join(timeout=3)

    def setUp(self):
        self.send = Mock(return_value=(True, "", False))
        self.window = Mock(side_effect=AssertionError("粘贴不能打开微信或使用系统剪贴板"))
        self.lookup = Mock(side_effect=AssertionError("不能根据粘贴文字查找文件"))
        for name, value in [("MODE", "rpa"), ("_pulled_seen", set()), ("forward_to_linkhub", self.send),
                            ("WechatVisualReader", self.window), ("locate_wechat_file", self.lookup),
                            ("detect_client", Mock(return_value={"kind": "weixin4", "hwnd": None}))]:
            ctx = patch.object(bridge, name, value)
            ctx.start()
            self.addCleanup(ctx.stop)

    def post(self, body, path="/pull/clipboard"):
        req = Request(self.base + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        try:
            resp = urlopen(req, timeout=4)
        except HTTPError as e:
            resp = e
        with resp:
            return resp.code, json.loads(resp.read())

    def test_capability_and_explicit_paste_without_window(self):
        with urlopen(self.base + "/health", timeout=4) as response:
            health = json.loads(response.read())
        self.assertTrue(health["pull"]["clipboardText"])
        self.assertTrue(health["pull"]["importedHistory"])
        self.assertFalse(health["pull"]["available"])
        body = {"conversation": "测试群", "conversationType": "group", "selfName": "自己",
                "clipboardText": "\ufeff张三\r\n\r\n2026-12-14 22:10:32\r\n\r\n第一行\r\n第二行\r\n\r\n自己 2026年12月14日 22:11\r\n收到"}
        status, result = self.post(body)
        self.assertEqual((status, result["parsed"], result["forwarded"]), (200, 2, 2))
        self.assertEqual(result["meta"]["source"], "paste")
        a, b = [c.args[0] for c in self.send.call_args_list]
        self.assertEqual(a["text"], "第一行\n第二行")
        self.assertEqual(a["at"], "2026-12-14T22:10:32")
        self.assertEqual(b["direction"], "out")
        self.assertEqual(a["conversationType"], "group")
        self.assertTrue(a["importedHistory"] and b["importedHistory"])
        status, duplicate = self.post(body, path="/pull")
        self.assertEqual((status, duplicate["duplicates"], duplicate["forwarded"]), (200, 2, 0))
        self.assertEqual(self.send.call_count, 2)
        self.window.assert_not_called()

    def test_empty_bad_and_large_paste_do_not_read_screen_or_call_platform(self):
        for data in [{}, {"clipboardText": None}, {"clipboardText": 15}, {"clipboardText": " \r\n"},
                     {"clipboardText": "一行没有时间的普通文字"}, {"clipboardText": "人\n12:10\n" + "🕙" * 32_000}]:
            with self.subTest(keys=tuple(data.keys())):
                status, result = self.post({"conversation": "测试", **data})
                self.assertEqual(status, 422)
                self.assertFalse(result["ok"])
        self.window.assert_not_called()
        self.send.assert_not_called()

    def test_pasted_file_never_resolves_disk(self):
        status, result = self.post({"conversation": "测试", "clipboardText": "甲\n今天 09：00\n[文件] 报告.pdf"})
        self.assertEqual((status, result["forwarded"]), (200, 1))
        self.assertEqual(self.send.call_args.args[0]["attachments"][0]["token"], "")
        self.lookup.assert_not_called()

    def test_same_words_twice_in_one_minute_are_not_lost(self):
        body = {"conversation": "测试", "clipboardText": "甲\n22:10\n好的\n\n甲\n22:10\n好的"}
        first, result = self.post(body)
        self.assertEqual((first, result["forwarded"]), (200, 2))
        keys = [c.args[0]["externalId"] for c in self.send.call_args_list]
        self.assertEqual(len(set(keys)), 2)
        second, repeated = self.post(body)
        self.assertEqual((second, repeated["duplicates"], repeated["forwarded"]), (200, 2, 0))

    def test_failed_webhook_can_retry(self):
        self.send.side_effect = [(False, "暂不可用", False), (True, "", False)]
        body = {"conversation": "测试", "clipboardText": "甲\n2026/12/14 09:00\n测试"}
        status, result = self.post(body)
        self.assertEqual((status, result["forwarded"], result["ok"]), (207, 0, False))
        status, result = self.post(body)
        self.assertEqual((status, result["forwarded"]), (200, 1))

    def test_real_local_webhook_transport_accepts_only_confirmed_ack(self):
        """走 POST → 桥 → 实际 loopback HTTP 服务，不连接用户账号或正式后端。"""
        from http.server import BaseHTTPRequestHandler
        deliveries = []
        replies = [b'<html>wrong backend</html>', b'{"ok":false}', b'{"ok":true,"duplicate":false}']

        class Sink(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                deliveries.append((self.path, self.headers["x-signature"], payload))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(replies.pop(0))

        with bridge.ThreadingHTTPServer(("127.0.0.1", 0), Sink) as sink:
            worker = threading.Thread(target=sink.serve_forever, daemon=True)
            worker.start()
            url = "http://127.0.0.1:%d/api/webhook/wechat" % sink.server_address[1]
            try:
                with patch.object(bridge, "LINKHUB_WEBHOOK", url), \
                     patch.object(bridge, "forward_to_linkhub", ORIGINAL_FORWARD):
                    data = {"conversation": "本机合成会话", "clipboardText": "测试甲\n2026年12月14日 22:50\n合成测试文本"}
                    for _ in range(2):
                        status, body = self.post(data)
                        self.assertEqual((status, body["ok"], body["forwarded"]), (207, False, 0))
                    status, body = self.post(data)
                    self.assertEqual((status, body["ok"], body["forwarded"]), (200, True, 1))
                    status, body = self.post(data)
                    self.assertEqual((status, body["duplicates"]), (200, 1))
            finally:
                sink.shutdown()
                worker.join(timeout=3)
        self.assertEqual(len(deliveries), 3)
        for path, signature, payload in deliveries:
            self.assertEqual(path, "/api/webhook/wechat")
            self.assertEqual(signature, "dev-rpa")
            self.assertEqual(payload["text"], "合成测试文本")
            self.assertTrue(payload["importedHistory"])
        self.window.assert_not_called()

    def test_plain_excerpt_requires_verified_window_and_capable_node(self):
        raw = "第一条没有时间\n\n另一段原文"
        reader = Mock(last_meta={"source": "window", "attempts": 1})
        reader.pull_text.return_value = (raw, None)
        body = {"conversation": "测试群", "allowImportedExcerpt": True}
        with patch.object(bridge, "WechatVisualReader", return_value=reader):
            self.assertEqual(self.post(body, "/pull")[0], 422)
            reader.last_meta["sourceVerified"] = True
            self.assertEqual(self.post({"conversation": "测试群"}, "/pull")[0], 422)
            self.assertEqual(self.post({**body, "clipboardText": raw})[0], 422)
            self.send.assert_not_called()
            code, result = self.post(body, "/pull")
            self.assertEqual((code, result["forwarded"], result["parsed"]), (200, 1, 1))
            self.assertTrue(result["importedExcerpt"] and result["meta"]["unstructured"])
            payload = self.send.call_args.args[0]
            self.assertEqual(payload["text"], raw)
            self.assertTrue(payload["importedHistory"] and payload["importedExcerpt"])
            self.assertEqual(payload["senderId"], "wechat-imported-excerpt")
            self.assertEqual(result["excerptExternalId"], payload["externalId"])
            code, repeated = self.post(body, "/pull")
            self.assertEqual((code, repeated["duplicates"]), (200, 1))
            self.assertEqual(repeated["excerptExternalId"], result["excerptExternalId"])
            self.send.assert_called_once()

    def test_manual_window_event_is_history(self):
        reader = Mock(last_meta={"attempts": 1})
        reader.pull_text.return_value = ("测试人\n22:40\n测试", None)
        with patch.object(bridge, "WechatVisualReader", return_value=reader):
            status, result = self.post({"conversation": "测试群"}, "/pull")
        self.assertEqual((status, result["forwarded"]), (200, 1))
        self.assertTrue(self.send.call_args.args[0]["importedHistory"])


class ReaderSafetyTests(unittest.TestCase):
    def test_qt_manual_default_does_not_probe_controls_or_capture(self):
        watcher = bridge.AdaptiveWatcher()
        watcher.controls_readable = Mock(side_effect=AssertionError)
        watcher._grab = Mock(side_effect=AssertionError)
        with patch.dict(sys.modules, {"win32gui": Mock()}), \
             patch.object(bridge, "detect_client", return_value={"hwnd": 1, "kind": "weixin4"}), \
             patch.object(bridge, "AUTO_VISUAL", False):
            messages, _, how = watcher.poll()
        self.assertEqual((messages, how), ([], "manual"))
        watcher.controls_readable.assert_not_called()
        watcher._grab.assert_not_called()

    def test_clipboard_sequence_empty_foreign_and_user_changes(self):
        c = bridge._PullClipboard.__new__(bridge._PullClipboard)
        c.clip = Mock()
        c.clip.GetClipboardSequenceNumber.return_value = c.sequence = 20
        c.clip.GetClipboardOwner.return_value = 30
        c.pid_of = lambda x: x
        c.pid = 30
        c.text_format = 13
        c.saved = []
        c.changed = False
        with patch.object(bridge.time, "monotonic", side_effect=[0.0, 1.0]):
            self.assertEqual(c.read_copy(), "")
        c.clip.GetClipboardData.assert_not_called()
        c.clip.GetClipboardSequenceNumber.return_value = 21
        c.clip.GetClipboardOwner.return_value = 40
        with self.assertRaises(bridge._PullCancelled):
            c.read_copy()
        c.clip.GetClipboardData.assert_not_called()
        c.clip.GetClipboardOwner.return_value = 30
        c.clip.GetClipboardData.return_value = "姓名\n22:00\n正文"
        self.assertEqual(c.read_copy(), "姓名\n22:00\n正文")
        c.clip.GetClipboardSequenceNumber.return_value = 22
        self.assertFalse(c.restore())
        c.clip.EmptyClipboard.assert_not_called()

    def test_clipboard_no_text_does_not_overwrite_images(self):
        clip = Mock()
        clip.CountClipboardFormats.return_value = 1
        clip.IsClipboardFormatAvailable.return_value = False
        with patch.dict(sys.modules, {"win32clipboard": clip, "win32con": Mock(CF_UNICODETEXT=13),
                                      "win32process": Mock(GetWindowThreadProcessId=Mock(return_value=(1, 4)))}):
            with self.assertRaises(bridge._PullCancelled):
                bridge._PullClipboard(5)
        clip.GetClipboardData.assert_not_called()
        clip.EmptyClipboard.assert_not_called()
        clip.CloseClipboard.assert_called_once()

    def test_mouse_release_and_no_hotkey_on_focus_loss(self):
        try:
            from PIL import ImageGrab
        except ImportError:
            self.skipTest("Pillow 未安装")
        gui, api, mouse, clipboard = Mock(), Mock(), Mock(), Mock()
        gui.GetForegroundWindow.return_value = 101
        gui.GetClientRect.return_value = (0, 0, 1050, 850)
        gui.ClientToScreen.side_effect = lambda _h, point: point
        gui.IsWindowVisible.return_value = True
        gui.IsIconic.return_value = False
        gui.WindowFromPoint.return_value = 101
        gui.GetCursorPos.return_value = (4, 5)
        api.GetAsyncKeyState.return_value = 0
        mouse.moveTo.side_effect = lambda x, y, **opts: setattr(gui.GetCursorPos, "return_value", (x, y))
        # 用户切到其他程序：释放按键，但不得发送 Ctrl+C、Esc 或强拉焦点。
        mouse.mouseDown.side_effect = lambda **kwargs: setattr(gui.GetForegroundWindow, "return_value", 102)
        reader = bridge.WechatVisualReader()
        reader._start_points = Mock(return_value=[(876, 610)])
        with patch.dict(sys.modules, {"win32gui": gui, "win32con": Mock(), "win32api": api, "pyautogui": mouse}), \
             patch.object(bridge, "detect_client", return_value={"hwnd": 101, "kind": "weixin4"}), \
             patch.object(bridge, "_PullClipboard", return_value=clipboard), \
             patch.object(bridge, "_force_foreground", return_value=True) as focus, \
             patch.object(ImageGrab, "grab", return_value=Mock(**{"convert.return_value.resize.return_value.tobytes.return_value": b"title"})), \
             patch.object(bridge.time, "sleep"):
            text, err = reader.pull_text()
        self.assertIsNone(text)
        self.assertIn("失去焦点", err)
        focus.assert_called_once()
        api.mouse_event.assert_called_once()
        mouse.hotkey.assert_not_called()
        mouse.press.assert_not_called()
        clipboard.read_copy.assert_not_called()
        clipboard.restore.assert_called_once()

    def test_foreground_and_overlay_checks(self):
        gui = Mock()
        gui.IsWindowVisible.return_value = True
        gui.IsIconic.return_value = False
        gui.GetClientRect.return_value = (0, 0, 1050, 850)
        gui.ClientToScreen.side_effect = lambda _h, point: point
        gui.GetForegroundWindow.return_value = 22
        with self.assertRaises(bridge._PullCancelled):
            bridge._require_pull_window(gui, 10, (0, 0, 1050, 850))
        gui.GetForegroundWindow.return_value = 10
        gui.WindowFromPoint.return_value = 15
        gui.GetAncestor.return_value = 22
        with self.assertRaises(bridge._PullCancelled):
            bridge._require_pull_window(gui, 10, (0, 0, 1050, 850), (500, 500))
        gui.GetAncestor.return_value = 10
        bridge._require_pull_window(gui, 10, (0, 0, 1050, 850), (500, 500))

    def test_repeated_text_and_lone_times_preserved(self):
        result, _ = bridge.parse_clipboard("某人\n11:59\n会议改到\n12:30\n请确认")
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["text"], "会议改到\n12:30\n请确认")

    def test_dpi_aware_bubble_detection(self):
        try:
            from PIL import Image, ImageDraw
        except ImportError:
            self.skipTest("Pillow 未安装")
        for dpi in (1, 1.25, 1.5, 2):
            for background, incoming in [("#f7f7f7", "#ffffff"), ("#191919", "#303030")]:
                image = Image.new("RGB", (round(630*dpi), round(665*dpi)), background)
                self.assertEqual(bridge._bubble_points(image, dpi), [])
                draw = ImageDraw.Draw(image)
                for bounds, fill in [([20, 120, 128, 156], incoming), ([553, 601, 615, 639], "#95ec69")]:
                    draw.rounded_rectangle([round(v*dpi) for v in bounds], radius=round(8*dpi), fill=fill)
                starts = bridge._bubble_points(image, dpi)
                self.assertEqual(len(starts), 2)
                self.assertTrue(starts[0][0] > 553*dpi and starts[0][1] >= 601*dpi)
                self.assertTrue(starts[1][0] < 128*dpi and starts[1][1] <= 156*dpi)


if __name__ == "__main__":
    unittest.main()
