"""RPA 桥的离线单测：不碰真实微信、不发网络请求。

覆盖容易回归的边界：
  - 附件落盘必须保留原文件名（不能给用户看到 <时间戳>-原名）；
  - 拉取不到任何消息时不能返回 200 假成功；
  - 发送前聚焦失败必须中止（不能把按键打到别的窗口）；
  - 纯附件发送也必须先聚焦微信。
"""

import importlib.util
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("rpa_bridge", HERE / "rpa_bridge.py")
bridge = importlib.util.module_from_spec(SPEC)
sys.modules["rpa_bridge"] = bridge
assert SPEC.loader is not None
SPEC.loader.exec_module(bridge)


class FakeHandler:
    def __init__(self):
        self.status = None
        self.body = None

    def _json(self, status, obj):
        self.status = status
        self.body = obj


class FocusFailingDesktop:
    def focus_wechat(self):
        return False


class FakeReader:
    def __init__(self, raw):
        self.raw = raw
        self.last_meta = {"focusForced": True, "focusRestored": True}

    def pull_text(self, start_offset=0):
        return self.raw, None


class TestAttachments(unittest.TestCase):
    def test_save_attachments_preserves_original_filename(self):
        old = bridge.OUTBOX_DIR
        tmp = tempfile.mkdtemp(prefix="linkhub-rpa-test-")
        bridge.OUTBOX_DIR = tmp
        try:
            paths = bridge.save_attachments([
                {"name": "方案 终版.pdf", "contentBase64": "YWJj"},
            ])
            self.assertEqual(len(paths), 1)
            self.assertEqual(os.path.basename(paths[0]), "方案 终版.pdf")
            self.assertTrue(os.path.isfile(paths[0]))
            self.assertEqual(Path(paths[0]).read_bytes(), b"abc")
        finally:
            bridge.OUTBOX_DIR = old
            shutil.rmtree(tmp, ignore_errors=True)


class TestStableId(unittest.TestCase):
    def test_same_text_at_different_message_indexes_gets_distinct_ids(self):
        a = bridge.make_stable_id("项目群", "张三", "好的", 3)
        b = bridge.make_stable_id("项目群", "张三", "好的", 4)
        self.assertNotEqual(a, b, "同一会话里两条『好的』不能共用幂等键")
        self.assertEqual(a, bridge.make_stable_id("项目群", "张三", "好的", 3))


class TestFileToken(unittest.TestCase):
    def test_build_pulled_inbound_uses_opaque_token_not_absolute_path(self):
        tmp = tempfile.mkdtemp(prefix="linkhub-token-test-")
        path = os.path.join(tmp, "方案.pdf")
        with open(path, "wb") as f:
            f.write(b"pdf")
        old_locate = bridge.locate_wechat_file
        bridge.locate_wechat_file = lambda name: path
        try:
            msg = bridge.build_pulled_inbound(
                {
                    "sender": "李四",
                    "text": "[文件] 方案.pdf",
                    "type": "file",
                    "fileName": "方案.pdf",
                    "at": bridge.datetime.now(),
                },
                "项目群",
            )
            att = msg["attachments"][0]
            self.assertTrue(att["token"].startswith("wxfile_"))
            self.assertNotIn(path, str(att), "消息里不能出现本机绝对路径")
            self.assertNotIn("path", att)
            self.assertEqual(bridge.resolve_file_token(att["token"]), path)
        finally:
            bridge.locate_wechat_file = old_locate
            shutil.rmtree(tmp, ignore_errors=True)

    def test_expired_token_is_none(self):
        self.assertIsNone(bridge.resolve_file_token("wxfile_expired"))


class TestPull(unittest.TestCase):
    def test_pull_with_zero_messages_is_an_error_not_success(self):
        old_mode, old_reader = bridge.MODE, bridge.WechatVisualReader
        bridge.MODE = "rpa"
        bridge.WechatVisualReader = lambda: FakeReader("")
        h = FakeHandler()
        try:
            bridge.Handler._handle_pull_unlocked(h, {"conversation": "项目群"})
        finally:
            bridge.MODE, bridge.WechatVisualReader = old_mode, old_reader
        self.assertEqual(h.status, 422, h.body)
        self.assertFalse(h.body["ok"])
        self.assertIn("没有", h.body["error"])

    def test_pull_passes_group_conversation_type(self):
        old_mode, old_reader = bridge.MODE, bridge.WechatVisualReader
        old_forward = bridge.forward_to_linkhub
        bridge.MODE = "rpa"
        bridge.WechatVisualReader = lambda: FakeReader(
            "张三\n2026年11月19日 12:03\n明天交周报\n"
        )
        seen = []

        def fake_forward(payload):
            seen.append(payload)
            return True, "", False

        bridge.forward_to_linkhub = fake_forward
        h = FakeHandler()
        try:
            bridge.Handler._handle_pull_unlocked(
                h, {"conversation": "项目群", "conversationType": "group"}
            )
        finally:
            bridge.MODE, bridge.WechatVisualReader = old_mode, old_reader
            bridge.forward_to_linkhub = old_forward
        self.assertEqual(h.status, 200, h.body)
        self.assertEqual(seen[0]["conversationType"], "group")


class TestClipboard(unittest.TestCase):
    def test_send_text_restores_user_clipboard(self):
        class Clip:
            def __init__(self):
                self.value = "原来的剪贴板"
                self.copies = []

            def paste(self):
                return self.value

            def copy(self, value):
                self.value = value
                self.copies.append(value)

        class Gui:
            def hotkey(self, *args):
                pass

            def press(self, *args):
                pass

        desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
        desktop.require_foreground = Mock()
        desktop.pyautogui = Gui()
        desktop.pyperclip = Clip()
        desktop.send_text((1, "weixin4"), "张三", "要发出去的消息")
        self.assertEqual(desktop.pyperclip.value, "原来的剪贴板")
        self.assertEqual(desktop.pyperclip.copies[-1], "原来的剪贴板")


class TestSendFocus(unittest.TestCase):
    def test_send_text_aborts_when_focus_changes_after_paste(self):
        desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
        desktop.require_foreground = Mock(side_effect=[None, None, None, RuntimeError("微信窗口已切换")])
        desktop._human_pause = Mock()
        desktop.pyautogui = Mock()
        desktop.pyperclip = Mock()
        with self.assertRaisesRegex(RuntimeError, "窗口已切换"):
            desktop.send_text((1, "weixin4"), "张三", "hello")
        desktop.pyautogui.hotkey.assert_called_once_with("ctrl", "v")
        desktop.pyautogui.press.assert_not_called()

    def test_send_files_aborts_when_focus_fails(self):
        desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
        desktop.require_foreground = Mock(side_effect=RuntimeError("微信窗口已切换"))
        desktop.pyautogui = Mock()
        with self.assertRaisesRegex(RuntimeError, "窗口已切换"):
            desktop.send_files((1, "weixin4"), "张三", [__file__])
        desktop.pyautogui.hotkey.assert_not_called()

    def test_handle_send_file_only_focuses_before_paste(self):
        desktop = Mock()
        target = desktop.open_chat.return_value = (1, "weixin4")
        paths = ["a.pdf"]
        h = FakeHandler()
        with (
            patch.object(bridge, "MODE", "rpa"),
            patch.object(bridge, "_get_desktop", return_value=desktop),
            patch.object(bridge, "save_attachments", return_value=paths),
        ):
            bridge.Handler._handle_send(
                h, {"conversation": "张三", "attachments": [{"name": "a.pdf", "contentBase64": "YQ=="}]}
            )
        self.assertEqual([action[0] for action in desktop.mock_calls], ["open_chat", "send_files"])
        desktop.send_files.assert_called_once_with(target, "张三", paths)
        self.assertEqual(h.status, 200, h.body)
        self.assertTrue(h.body["verified"])

    def test_cancellation_after_search_leaves_message_out_of_clipboard(self):
        for kind in ("wechat3", "weixin4"):
            with self.subTest(kind=kind):
                desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
                desktop.focus_wechat = Mock(return_value=(1, kind))
                desktop.current_chat_name = Mock(return_value="张三")
                desktop.require_foreground = Mock()
                desktop._human_pause = Mock()
                desktop.pyautogui = Mock()
                desktop.pyperclip = Mock()
                desktop.pyperclip.paste.return_value = "原剪贴板"

                def cancel_after_search(contact):
                    self.assertEqual(contact, "张三")
                    desktop.pyautogui.press.assert_called_once_with("enter")
                    self.assertEqual([call.args[0] for call in desktop.pyperclip.copy.call_args_list], ["张三", "原剪贴板"])
                    raise RuntimeError("未确认微信收件人")

                h = FakeHandler()
                with (
                    patch.object(bridge, "MODE", "rpa"),
                    patch.object(bridge, "_get_desktop", return_value=desktop),
                    patch.object(bridge, "confirm_wechat_recipient", side_effect=cancel_after_search) as confirm,
                ):
                    bridge.Handler._handle_send(h, {"text": "hi", "conversation": "张三"})
                confirm.assert_called_once_with("张三")
                self.assertEqual(h.status, 500, h.body)
                self.assertEqual(h.body["error"], "未确认微信收件人")
                desktop.pyautogui.press.assert_called_once_with("enter")

    def test_wechat3_rechecks_recipient_after_confirmation(self):
        desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
        desktop.focus_wechat = Mock(return_value=(1, "wechat3"))
        desktop.current_chat_name = Mock(side_effect=["张三", "李四"])
        desktop.require_foreground = Mock()
        desktop._human_pause = Mock()
        desktop.pyautogui = Mock()
        desktop.pyperclip = Mock()
        with (
            patch.object(bridge, "confirm_wechat_recipient") as confirm,
            patch.object(bridge, "_force_foreground", return_value=True),
        ):
            with self.assertRaisesRegex(RuntimeError, "无法核对当前聊天"):
                desktop.open_chat("张三")
        confirm.assert_called_once_with("张三")

    def test_wechat3_rejects_similar_chat_names(self):
        desktop = bridge.WechatDesktop.__new__(bridge.WechatDesktop)
        desktop.require_foreground = Mock()
        desktop.current_chat_name = Mock(return_value="张三 项目群")
        with self.assertRaisesRegex(RuntimeError, "无法核对当前聊天"):
            desktop.require_chat((1, "wechat3"), "张三")


if __name__ == "__main__":
    unittest.main()
