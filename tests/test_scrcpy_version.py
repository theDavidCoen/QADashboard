"""Tests for automatic scrcpy client version detection."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import yaml

from server import scrcpy_stream
from server.scrcpy_stream import ScrcpyStream, _detect_scrcpy_version

REPO_ROOT = Path(__file__).resolve().parents[1]
CONFIG_PATH = REPO_ROOT / "config.yaml"

SCRCPY_52_OUTPUT = """\
scrcpy 5.2 <https://github.com/Genymobile/scrcpy>

Dependencies:
 - SDL: 3.4.18
 - libavcodec: 63.1.102
 - libavformat: 63.1.102
 - libavutil: 61.1.102
 - libusb: 1.0.27
"""

SCRCPY_501_OUTPUT = """\
scrcpy 5.0.1 <https://github.com/Genymobile/scrcpy>

Dependencies:
 - SDL: 3.2.8
 - libavcodec: 61.19.100
 - libavformat: 61.7.100
 - libavutil: 59.39.100
 - libusb: 1.0.27
"""

DETECTION_FAILED_PREFIX = "scrcpy"
DETECTION_FAILED_TOKEN = "failed"


def _completed(
    *,
    returncode: int = 0,
    stdout: str = "",
    stderr: str = "",
) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(
        args=["scrcpy", "--version"],
        returncode=returncode,
        stdout=stdout,
        stderr=stderr,
    )


class ScrcpyVersionTestCase(unittest.TestCase):
    def setUp(self) -> None:
        scrcpy_stream._warned_deprecated_server_version = False

    def tearDown(self) -> None:
        scrcpy_stream._warned_deprecated_server_version = False

    def _make_stream(self, cfg: dict | None = None) -> ScrcpyStream:
        stream = ScrcpyStream("test-serial")
        stream._cfg = dict(cfg or {})
        return stream

    def _assert_detection_runtime_error(self, exc: BaseException) -> None:
        message = str(exc)
        self.assertTrue(
            message.startswith(DETECTION_FAILED_PREFIX),
            f"RuntimeError must start with 'scrcpy' for DeviceStream UI: {message!r}",
        )
        self.assertIn(
            DETECTION_FAILED_TOKEN,
            message,
            f"RuntimeError must contain lowercase 'failed' for DeviceStream UI: {message!r}",
        )


class DetectScrcpyVersionTests(ScrcpyVersionTestCase):
    def test_parses_realistic_multiline_output_5_2(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(stdout=SCRCPY_52_OUTPUT),
        ):
            self.assertEqual(_detect_scrcpy_version(), "5.2")

    def test_parses_realistic_multiline_output_5_0_1(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(stdout=SCRCPY_501_OUTPUT),
        ):
            self.assertEqual(_detect_scrcpy_version(), "5.0.1")

    def test_parses_version_from_stdout_when_stderr_has_noise(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(
                stdout=SCRCPY_52_OUTPUT,
                stderr="Dependencies:\n - SDL: 3.4.18\n - libavcodec: 63.1.102\n",
            ),
        ):
            self.assertEqual(_detect_scrcpy_version(), "5.2")

    def test_parses_version_from_stderr_when_stdout_has_no_version(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(
                stdout="Dependencies:\n - SDL: 3.4.18\n",
                stderr="scrcpy 5.2\n",
            ),
        ):
            self.assertEqual(_detect_scrcpy_version(), "5.2")

    def test_nonzero_returncode_without_valid_output_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(returncode=1, stdout="", stderr="command failed"),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_nonzero_returncode_with_version_text_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(
                returncode=1,
                stdout="scrcpy 5.2\n",
                stderr="scrcpy 5.2\n",
            ),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_file_not_found_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            side_effect=FileNotFoundError("scrcpy"),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_timeout_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            side_effect=subprocess.TimeoutExpired(cmd=["scrcpy", "--version"], timeout=5),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_oserror_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            side_effect=OSError("permission denied"),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_unicode_decode_error_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            side_effect=UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid"),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_empty_output_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(stdout="", stderr=""),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_unparseable_output_returns_none(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(
                stdout="Dependencies:\n - SDL: 3.4.18\n - libavcodec: 63.1.102\n",
                stderr="not a version line",
            ),
        ):
            self.assertIsNone(_detect_scrcpy_version())

    def test_subprocess_run_uses_required_arguments(self) -> None:
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(stdout="scrcpy 5.2\n"),
        ) as run:
            _detect_scrcpy_version()
        run.assert_called_once_with(
            ["scrcpy", "--version"],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )


class ServerVersionPropertyTests(ScrcpyVersionTestCase):
    def test_nonzero_returncode_makes_server_version_raise(self) -> None:
        stream = self._make_stream()
        with patch(
            "server.scrcpy_stream.subprocess.run",
            return_value=_completed(returncode=1, stdout="scrcpy 5.2\n"),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                _ = stream.server_version
        self._assert_detection_runtime_error(ctx.exception)
        self.assertNotEqual(str(ctx.exception), "4.1")

    def test_detection_failures_raise_runtime_error_never_fallback(self) -> None:
        stream = self._make_stream()
        failures: list[object] = [
            FileNotFoundError("scrcpy"),
            subprocess.TimeoutExpired(cmd=["scrcpy", "--version"], timeout=5),
            OSError("permission denied"),
            UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid"),
            _completed(stdout="", stderr=""),
            _completed(stdout="no version here", stderr="still nothing"),
        ]
        for failure in failures:
            with self.subTest(failure=failure):
                kwargs: dict[str, object]
                if isinstance(failure, BaseException):
                    kwargs = {"side_effect": failure}
                else:
                    kwargs = {"return_value": failure}
                with patch("server.scrcpy_stream.subprocess.run", **kwargs):
                    with self.assertRaises(RuntimeError) as ctx:
                        version = stream.server_version
                        self.fail(f"expected RuntimeError, got {version!r}")
                self._assert_detection_runtime_error(ctx.exception)
                self.assertNotIn("4.1", str(ctx.exception))

    def test_runtime_error_message_matches_ui_heuristic(self) -> None:
        stream = self._make_stream()
        with patch(
            "server.scrcpy_stream._detect_scrcpy_version",
            return_value=None,
        ):
            with self.assertRaises(RuntimeError) as ctx:
                _ = stream.server_version
        message = str(ctx.exception)
        self.assertEqual(
            message,
            "scrcpy version detection failed: could not detect installed scrcpy "
            "version via 'scrcpy --version'. Ensure scrcpy is installed and "
            "available in PATH.",
        )
        self._assert_detection_runtime_error(ctx.exception)

    def test_legacy_config_server_version_is_ignored_and_warns_once(self) -> None:
        stream = self._make_stream({"server_version": "5.0.1"})
        with patch(
            "server.scrcpy_stream._detect_scrcpy_version",
            return_value="5.2",
        ):
            with self.assertLogs("server.scrcpy_stream", level="WARNING") as captured:
                first = stream.server_version
                second = stream.server_version
                third = stream.server_version
        self.assertEqual(first, "5.2")
        self.assertEqual(second, "5.2")
        self.assertEqual(third, "5.2")
        warning_records = [
            line
            for line in captured.output
            if "config.yaml" in line and "scrcpy --version" in line
        ]
        self.assertEqual(len(warning_records), 1, captured.output)

    def test_absent_empty_or_none_server_version_logs_no_warning(self) -> None:
        cases = [{}, {"server_version": ""}, {"server_version": "   "}, {"server_version": None}]
        for cfg in cases:
            with self.subTest(cfg=cfg):
                scrcpy_stream._warned_deprecated_server_version = False
                stream = self._make_stream(cfg)
                with patch(
                    "server.scrcpy_stream._detect_scrcpy_version",
                    return_value="5.2",
                ):
                    with self.assertNoLogs("server.scrcpy_stream", level="WARNING"):
                        self.assertEqual(stream.server_version, "5.2")

    def test_repo_config_yaml_has_no_scrcpy_server_version(self) -> None:
        loaded = yaml.safe_load(CONFIG_PATH.read_text(encoding="utf-8")) or {}
        scrcpy_cfg = loaded.get("scrcpy") or {}
        self.assertNotIn("server_version", scrcpy_cfg)


class StartBlockingLockedVersionTests(ScrcpyVersionTestCase):
    def test_detection_failure_raises_before_adb_and_jar_check(self) -> None:
        stream = self._make_stream()
        with (
            patch(
                "server.scrcpy_stream._detect_scrcpy_version",
                return_value=None,
            ),
            patch.object(stream, "_run_adb") as run_adb,
            patch("server.scrcpy_stream.Path") as path_cls,
        ):
            with self.assertRaises(RuntimeError) as ctx:
                stream._start_blocking_locked()
        self._assert_detection_runtime_error(ctx.exception)
        run_adb.assert_not_called()
        path_cls.assert_not_called()

    def test_start_reuses_first_detected_version_when_later_detection_fails(self) -> None:
        detect_calls = {"count": 0}

        def detect() -> str | None:
            detect_calls["count"] += 1
            if detect_calls["count"] == 1:
                return "5.2"
            return None

        with tempfile.NamedTemporaryFile(suffix="-scrcpy-server") as jar_file:
            jar_path = jar_file.name
            stream = self._make_stream({"server_jar": jar_path})
            captured_args: list[str] = []

            def fake_popen(cmd: list[str], **_kwargs: object) -> MagicMock:
                captured_args.append(cmd[-1])
                proc = MagicMock()
                proc.poll.return_value = 1
                proc.communicate.return_value = ("bootstrap exploded", "")
                proc.stdout = MagicMock()
                return proc

            def fake_run_adb(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
                stdout = "missing\n" if args[:1] == ("shell",) else ""
                return subprocess.CompletedProcess(
                    args=["adb", "-s", stream.serial, *args],
                    returncode=0 if args[:1] != ("reverse",) else 1,
                    stdout=stdout,
                    stderr="",
                )

            fake_sock = MagicMock()
            with (
                patch(
                    "server.scrcpy_stream._detect_scrcpy_version",
                    side_effect=detect,
                ),
                patch.object(stream, "_run_adb", side_effect=fake_run_adb),
                patch("server.scrcpy_stream.socket.socket", return_value=fake_sock),
                patch("server.scrcpy_stream.subprocess.Popen", side_effect=fake_popen),
                patch.object(stream, "_recv_exact", return_value=b"\x00"),
                patch.object(
                    stream,
                    "_read_bootstrap",
                    side_effect=RuntimeError("bootstrap exploded"),
                ),
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    stream._start_blocking_locked()

        message = str(ctx.exception)
        self.assertTrue(
            message.startswith("scrcpy start failed (client 5.2):"),
            message,
        )
        self.assertIn("5.2", message)
        self.assertEqual(detect_calls["count"], 1)
        self.assertTrue(captured_args, "expected scrcpy server_args to be built")
        self.assertIn("5.2", captured_args[0])
        self.assertNotIn("5.0.1", captured_args[0])


if __name__ == "__main__":
    unittest.main()
