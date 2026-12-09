import ctypes
from ctypes import wintypes
import os
import runpy
import shutil
import subprocess
import sys
import time
import traceback

# Import mọi dependency mà bot_ws.py cần để PyInstaller tự đóng gói vào BotLauncher.exe,
# giúp máy VPS không cần cài Python, không cần PATH và không cần pip install.
import json  # noqa: F401
import queue  # noqa: F401
import re  # noqa: F401
import threading  # noqa: F401
import uuid  # noqa: F401
from collections import deque  # noqa: F401
from datetime import datetime  # noqa: F401
import tkinter as tk  # noqa: F401
from tkinter import messagebox, scrolledtext, ttk  # noqa: F401
import certifi  # noqa: F401
import requests  # noqa: F401
import websocket  # noqa: F401


def _ensure_stdio():
    """Tránh lỗi NoneType.write khi chạy ở chế độ --noconsole (windowed)."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8", errors="ignore")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8", errors="ignore")


def _show_error(msg):
    try:
        ctypes.windll.user32.MessageBoxW(None, str(msg), "BotLauncher - Loi", 0x10)
    except Exception:
        pass


def _get_base_dir():
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def _find_node_exe():
    found = shutil.which("node")
    if found and os.path.isfile(found):
        return found

    candidates = [
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "nodejs", "node.exe"),
        os.path.join(os.environ.get("ProgramFiles", ""), "nodejs", "node.exe"),
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def _create_kill_on_close_job():
    """Tạo Windows Job Object gắn cờ KILL_ON_JOB_CLOSE để luôn dọn sạch node.exe khi launcher thoát."""
    if sys.platform != "win32":
        return None
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
        JobObjectExtendedLimitInformation = 9

        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        kernel32.SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        return job
    except Exception:
        return None


def _assign_pid_to_job(job, pid):
    if not job or not pid or sys.platform != "win32":
        return
    try:
        PROCESS_SET_QUOTA = 0x0100
        PROCESS_TERMINATE = 0x0001
        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = wintypes.HANDLE
        hproc = kernel32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, False, int(pid))
        if hproc:
            try:
                kernel32.AssignProcessToJobObject(job, hproc)
            finally:
                kernel32.CloseHandle(hproc)
    except Exception:
        pass


def main():
    _ensure_stdio()
    base_dir = _get_base_dir()
    os.chdir(base_dir)

    server_path = os.path.join(base_dir, "server.js")
    bot_ws_path = os.path.join(base_dir, "bot_ws.py")

    if not os.path.isfile(server_path):
        _show_error(f"Khong tim thay file server.js trong thu muc:\n{base_dir}")
        sys.exit(1)
    if not os.path.isfile(bot_ws_path):
        _show_error(f"Khong tim thay file bot_ws.py trong thu muc:\n{base_dir}")
        sys.exit(1)

    node_exe = _find_node_exe()
    if not node_exe:
        _show_error(
            "Khong tim thay Node.js (node.exe).\n"
            "Hay cai Node.js hoac kiem tra PATH."
        )
        sys.exit(1)

    job = _create_kill_on_close_job()
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    node_proc = None

    try:
        node_proc = subprocess.Popen(
            [node_exe, server_path],
            cwd=base_dir,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creationflags,
        )
        _assign_pid_to_job(job, node_proc.pid)
    except Exception as exc:
        _show_error(f"Khong khoi dong duoc 'node server.js':\n{exc}")
        sys.exit(1)

    # Cho server.js mo cong WebSocket 54322 truoc khi mo GUI
    time.sleep(0.8)

    try:
        if base_dir not in sys.path:
            sys.path.insert(0, base_dir)
        runpy.run_path(bot_ws_path, run_name="__main__")
    except SystemExit:
        pass
    except Exception:
        _show_error(f"Loi khi chay bot_ws.py:\n{traceback.format_exc()}")
        sys.exit(1)
    finally:
        if node_proc is not None and node_proc.poll() is None:
            try:
                node_proc.terminate()
                node_proc.wait(timeout=2)
            except Exception:
                try:
                    node_proc.kill()
                except Exception:
                    pass
        if job and sys.platform == "win32":
            try:
                ctypes.windll.kernel32.CloseHandle(job)
            except Exception:
                pass


if __name__ == "__main__":
    main()
