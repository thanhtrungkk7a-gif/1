#!/usr/bin/env python3
"""
Collector chạy trên GL.iNet GL-X3000 (OpenWrt): đọc Autoflame DTI qua Modbus TCP và đẩy lên backend.

- Chỉ dùng thư viện chuẩn của Python 3 (OpenWrt: `opkg install python3`), không cần pip.
- Store-and-forward: mất 5G thì lưu đệm vào file, có mạng lại gửi bù theo lô (backend ghi idempotent).
- Heartbeat riêng để server phân biệt "mất DTI" (collector còn sống) với "mất 5G" (im lặng hoàn toàn).
- Mỗi router có khóa riêng. Cấu hình đọc DTI (địa chỉ, thanh ghi, chu kỳ) lấy từ máy chủ nên thay/thêm router
  chỉ cần server_url + khóa. Nhiều router cho cùng một lò: chỉ router được chọn "đang kết nối" mới gửi dữ liệu,
  các router còn lại ở chế độ dự phòng (chỉ kiểm tra DTI và gửi heartbeat).

Chạy:  python3 collector.py --config /etc/emissions/config.json
Thử 1 vòng: python3 collector.py --config config.json --once
"""
import argparse
import json
import logging
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

VERSION = "1.1.0"
log = logging.getLogger("collector")

REQUIRED_KEYS = ["o2Pct", "coPpm", "noxPpm", "so2Ppm", "flueTempC", "efficiencyPct", "loadPct", "fuelServoPct", "airServoPct"]


# ---------------------------------------------------------------------------
# Modbus TCP tối giản (function 3 / 4)
# ---------------------------------------------------------------------------
class ModbusError(Exception):
    pass


class ModbusTcp:
    def __init__(self, host, port, unit_id, timeout):
        self.host, self.port, self.unit, self.timeout = host, port, unit_id, timeout
        self.sock = None
        self.tid = 0

    def close(self):
        if self.sock:
            try:
                self.sock.close()
            finally:
                self.sock = None

    def _connect(self):
        if self.sock is None:
            self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
            self.sock.settimeout(self.timeout)

    def _recv_exact(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ModbusError("kết nối bị đóng")
            buf += chunk
        return buf

    def read_registers(self, function, address, count):
        """Trả về list các thanh ghi 16-bit không dấu."""
        try:
            self._connect()
            self.tid = (self.tid + 1) & 0xFFFF
            pdu = struct.pack(">BHH", function, address, count)
            self.sock.sendall(struct.pack(">HHHB", self.tid, 0, len(pdu) + 1, self.unit) + pdu)
            _tid, _proto, length, _unit = struct.unpack(">HHHB", self._recv_exact(7))
            body = self._recv_exact(length - 1)
            if body[0] & 0x80:
                raise ModbusError("Modbus exception code %d" % body[1])
            if body[0] != function or body[1] != count * 2:
                raise ModbusError("phản hồi Modbus không khớp")
            return list(struct.unpack(">%dH" % count, body[2:2 + count * 2]))
        except (OSError, struct.error) as exc:
            self.close()
            raise ModbusError(str(exc))
        except ModbusError:
            self.close()
            raise


def decode(regs, dtype, word_order):
    """Giải mã giá trị từ thanh ghi theo kiểu dữ liệu."""
    if dtype in ("u16", "s16"):
        v = regs[0]
        return v - 65536 if dtype == "s16" and v >= 32768 else v
    if word_order == "little":
        regs = list(reversed(regs))
    raw = struct.pack(">HH", regs[0], regs[1])
    if dtype == "u32":
        return struct.unpack(">I", raw)[0]
    if dtype == "s32":
        return struct.unpack(">i", raw)[0]
    if dtype == "f32":
        return struct.unpack(">f", raw)[0]
    raise ValueError("dtype không hỗ trợ: %s" % dtype)


def read_sample(modbus, cfg):
    """Đọc toàn bộ kênh theo bản đồ thanh ghi trong config. Ném ModbusError nếu lỗi."""
    mcfg = cfg["modbus"]
    fn = int(mcfg.get("function", 3))
    values = {}
    if not mcfg.get("registers"):
        # Cố ý không có bản đồ mặc định: đọc nhầm thanh ghi cho ra số "trông hợp lý nhưng sai"
        raise ValueError("chưa có bản đồ thanh ghi Modbus: đặt trong Thiết bị & hiệu chuẩn (Sửa router) hoặc mục modbus.registers của config.json")
    for ch in mcfg["registers"]:
        dtype = ch.get("type", "u16")
        count = 2 if dtype in ("u32", "s32", "f32") else 1
        regs = modbus.read_registers(fn, int(ch["address"]), count)
        v = decode(regs, dtype, ch.get("word_order", "big"))
        values[ch["key"]] = v * float(ch.get("scale", 1)) + float(ch.get("offset", 0))

    missing = [k for k in REQUIRED_KEYS if k not in values]
    if missing:
        raise ValueError("config thiếu kênh bắt buộc: %s" % ", ".join(missing))

    # boilerId có thể bỏ trống: với khóa riêng, máy chủ dùng lò đã gán cho router
    point = {"ts": now_iso()}
    if cfg.get("boiler_id"):
        point["boilerId"] = cfg["boiler_id"]
    for k in REQUIRED_KEYS:
        point[k] = round(float(values[k]), 3)
    # Kẹp về miền hợp lệ của server để một giá trị nhiễu không làm hỏng cả lô
    point["o2Pct"] = min(max(point["o2Pct"], 0), 21)
    for k in ("efficiencyPct", "loadPct", "fuelServoPct", "airServoPct"):
        point[k] = min(max(point[k], 0), 100)
    for k in ("coPpm", "noxPpm", "so2Ppm", "flueTempC"):
        point[k] = max(point[k], 0)
    if "errorCode" in values:
        point["errorCode"] = "%02d" % int(values["errorCode"])
    if "lockout" in values:
        point["lockout"] = bool(int(values["lockout"]))
    return point


# ---------------------------------------------------------------------------
# Hàng đợi đệm + gửi HTTP
# ---------------------------------------------------------------------------
def now_iso():
    dt = datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (dt.microsecond // 1000)


class Buffer:
    def __init__(self, path, max_points):
        self.path, self.max = path, max_points
        self.items = []
        if path and os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        try:
                            self.items.append(json.loads(line))
                        except ValueError:
                            pass
            if self.items:
                log.info("nạp %d điểm đệm từ %s", len(self.items), path)

    def add(self, point):
        self.items.append(point)
        if len(self.items) > self.max:
            del self.items[: len(self.items) - self.max]  # bỏ điểm cũ nhất khi đầy

    def save(self):
        if not self.path:
            return
        if not self.items:
            if os.path.exists(self.path):
                os.remove(self.path)
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            for it in self.items:
                f.write(json.dumps(it, separators=(",", ":")) + "\n")
        os.replace(tmp, self.path)  # ghi nguyên tử, tránh hỏng file khi mất điện


def request(cfg, method, path, payload=None):
    """Trả về (status, body_dict). status=0 nếu lỗi mạng."""
    req = urllib.request.Request(
        cfg["server_url"].rstrip("/") + path,
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["ingest_key"]},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=float(cfg.get("http_timeout_sec", 15))) as resp:
            raw, status = resp.read().decode("utf-8", "replace"), resp.status
    except urllib.error.HTTPError as exc:
        raw, status = exc.read().decode("utf-8", "replace"), exc.code
    except (urllib.error.URLError, OSError) as exc:
        return 0, {"error": str(exc)}
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, {"error": raw[:200]}


class State:
    """Trạng thái chạy: cấu hình hiệu lực, router có đang kết nối không."""

    def __init__(self, cfg):
        self.base = cfg
        self.active = True  # coi là đang kết nối cho tới khi máy chủ báo khác
        self.config_version = None
        self.remote = {}

    def effective(self):
        cfg = dict(self.base)
        modbus = dict(self.base.get("modbus") or {})
        r = self.remote
        if r.get("modbus"):
            modbus.update(r["modbus"])
        if r.get("registers"):
            modbus["registers"] = r["registers"]
        cfg["modbus"] = modbus
        if r.get("intervalSec"):
            cfg["interval_sec"] = r["intervalSec"]
        return cfg

    def refresh_remote(self):
        if not self.base.get("remote_config", True):
            return
        status, body = request(self.base, "GET", "/api/collector/config")
        if status == 200:
            self.remote = body
            self.config_version = body.get("configVersion")
            self.active = bool(body.get("active", True))
            log.info("đã nạp cấu hình từ máy chủ (phiên bản %s, %s)", self.config_version, "đang kết nối" if self.active else "dự phòng")
        elif status == 400:
            self.base["remote_config"] = False  # đang dùng khóa chung: không có cấu hình từ xa
            log.info("khóa chung không hỗ trợ cấu hình từ xa, dùng config.json cục bộ")
        else:
            log.warning("không lấy được cấu hình từ máy chủ (HTTP %s): %s", status, body.get("error", ""))


def flush(state, buf):
    """Gửi đệm theo lô. Trả về True nếu đã gửi hết hoặc đệm rỗng."""
    cfg = state.base
    batch_size = int(cfg.get("batch_size", 200))
    while buf.items:
        batch = buf.items[:batch_size]
        status, body = request(cfg, "POST", "/api/ingest", {"points": batch})
        if 200 <= status < 300:
            del buf.items[: len(batch)]
            buf.save()
            continue
        if status == 409:
            # Máy chủ báo router này đang ở chế độ dự phòng: bỏ dữ liệu, ngừng gửi
            state.active = False
            log.warning("router đang ở chế độ dự phòng, bỏ %d điểm", len(buf.items))
            buf.items.clear()
            buf.save()
            return True
        if status in (400, 404, 413, 422):
            # Lô bị từ chối vĩnh viễn (dữ liệu hỏng): bỏ đi để không kẹt hàng đợi mãi
            log.error("server từ chối lô %d điểm (HTTP %s): %s -> bỏ lô", len(batch), status, body.get("error", ""))
            del buf.items[: len(batch)]
            buf.save()
            continue
        log.warning("gửi thất bại (HTTP %s): %s", status, body.get("error", ""))  # 0/401/403/429/5xx: giữ lại
        buf.save()
        return False
    return True


def read_rssi(cfg):
    cmd = cfg.get("rssi_command")
    if not cmd:
        return None
    try:
        out = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=5).stdout.strip()
        return float(out.split()[0])
    except Exception:
        return None


def send_heartbeat(state, dti_ok):
    cfg = state.base
    payload = {"dtiConnected": bool(dti_ok), "collectorVersion": VERSION}
    if cfg.get("boiler_id"):
        payload["boilerId"] = cfg["boiler_id"]
    rssi = read_rssi(cfg)
    if rssi is not None and -140 <= rssi <= 0:
        payload["rssiDbm"] = rssi
    status, body = request(cfg, "POST", "/api/heartbeat", payload)
    if not 200 <= status < 300:
        log.warning("heartbeat thất bại (HTTP %s): %s", status, body.get("error", ""))
        return
    was_active = state.active
    state.active = bool(body.get("active", True))
    if state.active != was_active:
        log.info("router chuyển sang chế độ %s", "ĐANG KẾT NỐI" if state.active else "DỰ PHÒNG")
    if state.base.get("remote_config", True) and body.get("configVersion") not in (None, 0, state.config_version):
        state.refresh_remote()


# ---------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--once", action="store_true", help="chạy đúng 1 vòng rồi thoát (để thử)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)

    with open(args.config, encoding="utf-8") as f:
        cfg = json.load(f)
    for key in ("server_url", "ingest_key"):
        if key not in cfg:
            sys.exit("config thiếu trường: " + key)
    if "modbus" not in cfg and not cfg.get("remote_config", True):
        sys.exit("config thiếu mục modbus (hoặc bật remote_config để lấy từ máy chủ)")

    state = State(cfg)
    state.refresh_remote()
    # Lúc router vừa khởi động 5G có thể chưa lên: chờ có cấu hình thay vì thoát
    while not (state.effective().get("modbus") or {}).get("host"):
        if args.once:
            sys.exit("chưa có địa chỉ DTI: đặt trong config.json hoặc trong Thiết bị & hiệu chuẩn trên máy chủ")
        log.warning("chưa có địa chỉ DTI, thử lại sau 15 giây (đặt trong Thiết bị & hiệu chuẩn trên máy chủ)")
        time.sleep(15)
        state.refresh_remote()

    buf = Buffer(cfg.get("buffer_path"), int(cfg.get("max_buffer_points", 20000)))
    hb_interval = float(cfg.get("heartbeat_sec", 60))
    modbus, modbus_key = None, None
    dti_ok, last_hb, last_state, last_version = None, 0.0, None, state.config_version
    next_run = time.monotonic()
    log.info("collector %s bắt đầu", VERSION)

    while True:
        ecfg = state.effective()
        m = ecfg["modbus"]
        interval = float(ecfg.get("interval_sec", 20))
        key = (m["host"], int(m.get("port", 502)), int(m.get("unit_id", 1)))
        if modbus is None or key != modbus_key or state.config_version != last_version:
            if modbus:
                modbus.close()
            modbus = ModbusTcp(m["host"], key[1], key[2], float(m.get("timeout_sec", 3)))
            modbus_key, last_version = key, state.config_version
            log.info("đọc DTI tại %s:%s (unit %s), chu kỳ %ss", key[0], key[1], key[2], interval)

        # Router dự phòng chỉ kiểm tra DTI mỗi chu kỳ heartbeat, không đọc/gửi dữ liệu
        standby_idle = (not state.active) and (time.monotonic() - last_hb < hb_interval) and last_state is not None
        if not standby_idle:
            try:
                point = read_sample(modbus, ecfg)
                dti_ok = True
                if state.active:
                    if time.time() < 1_700_000_000:
                        log.warning("đồng hồ router chưa đồng bộ NTP, bỏ qua mẫu này")
                    else:
                        buf.add(point)
            except (ModbusError, ValueError) as exc:
                dti_ok = False
                log.warning("không đọc được DTI (%s:%s): %s", m["host"], m.get("port", 502), exc)

        if state.active and buf.items:
            if not flush(state, buf):
                buf.save()

        # Heartbeat định kỳ, và gửi ngay khi trạng thái DTI đổi
        if time.monotonic() - last_hb >= hb_interval or (dti_ok is not None and dti_ok != last_state):
            send_heartbeat(state, dti_ok if dti_ok is not None else False)
            last_hb, last_state = time.monotonic(), dti_ok

        if args.once:
            return 0 if dti_ok else 1
        next_run += interval
        time.sleep(max(0.0, next_run - time.monotonic()))
        if next_run < time.monotonic() - interval:  # bị trễ lâu (treo/ngủ): đặt lại nhịp
            next_run = time.monotonic()


if __name__ == "__main__":
    sys.exit(main())
