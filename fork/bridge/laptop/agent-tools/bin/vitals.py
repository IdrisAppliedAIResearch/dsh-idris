"""vitals: how the laptop is doing right now. It only reads.

    vitals                 measured over 3 seconds
    vitals 60              watched for 60 seconds, with averages and peaks
    vitals 10 --top 20     more programs
"""
import argparse
import re
import subprocess
import time
import winreg

import psutil

HIDDEN = subprocess.CREATE_NO_WINDOW
CORES = psutil.cpu_count()
LENOVO = {"CPU fan": 0x04030001, "GPU fan": 0x04030002, "CPU": 0x05040000}
MODES = {1: "Quiet", 2: "Balanced", 3: "Performance", 255: "Custom"}
OVERLAYS = {"961cc777-2547-4f9d-8174-7d86181b8a7a": "best efficiency", "ded574b5-45a0-4f42-8737-46345c09c238": "best performance"}
# Bits of NVIDIA's event reasons that mean the card is held back by heat or power.
HELD_BACK = {0x4: "power limit", 0x8: "hardware slowdown", 0x20: "heat", 0x40: "heat (hardware)", 0x80: "power brake"}
COUNTERS = {"clock": r"\Processor Information(_Total)\% Processor Performance", "watts": r"\Energy Meter(RAPL_Package0_PKG)\Power"}


class Readings:
    """Everything that needs a connection kept open between samples."""

    def __init__(self):
        import win32com.client
        import win32pdh
        self.pdh, self.query, self.counters = win32pdh, win32pdh.OpenQuery(), {}
        for name, path in COUNTERS.items():
            try:
                self.counters[name] = win32pdh.AddEnglishCounter(self.query, path)
            except win32pdh.error:
                pass
        self.collect()
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as key:
            self.cpu = winreg.QueryValueEx(key, "ProcessorNameString")[0].strip()
            self.base = winreg.QueryValueEx(key, "~MHz")[0]
        try:
            maker = win32com.client.GetObject(r"winmgmts:root\WMI")
            self.lenovo = next(iter(maker.InstancesOf("LENOVO_OTHER_METHOD")))
            self.mode = MODES.get(next(iter(maker.InstancesOf("LENOVO_GAMEZONE_DATA"))).ExecMethod_("GetSmartFanMode").Properties_("Data").Value)
        except Exception:      # another maker, or not started as administrator
            self.lenovo = self.mode = None

    def collect(self):
        try:
            self.pdh.CollectQueryData(self.query)
        except self.pdh.error:
            pass

    def counter(self, name):
        try:
            return self.pdh.GetFormattedCounterValue(self.counters[name], self.pdh.PDH_FMT_DOUBLE)[1]
        except (KeyError, self.pdh.error):
            return None

    def maker(self, number):
        if not self.lenovo:
            return None
        try:
            question = self.lenovo.Methods_("GetFeatureValue").InParameters.SpawnInstance_()
            question.Properties_("IDs").Value = number
            return self.lenovo.ExecMethod_("GetFeatureValue", question).Properties_("Value").Value or None
        except Exception:
            return None


def graphics():
    fields = "name,utilization.gpu,temperature.gpu,power.draw,memory.used,memory.total,clocks.sm,clocks_event_reasons.active"
    try:
        text = subprocess.run(["nvidia-smi", f"--query-gpu={fields}", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=8, creationflags=HIDDEN).stdout
        name, *numbers, reasons = [part.strip() for part in text.splitlines()[0].split(",")]
        return name, [float(number) if re.match(r"^[\d.]+$", number) else None for number in numbers], int(reasons, 16)
    except (OSError, IndexError, ValueError, subprocess.TimeoutExpired):
        return None


def span(values, unit, digits=0):
    values = [value for value in values if value is not None]
    if not values:
        return None
    average = f"{sum(values) / len(values):.{digits}f}{unit}"
    return average if len(values) < 3 else f"{average} (peak {max(values):.{digits}f}{unit})"


def line(title, *parts):
    print(f"{title:<9}" + ", ".join(part for part in parts if part))


def main():
    parser = argparse.ArgumentParser(prog="vitals", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("seconds", nargs="?", type=float, default=3)
    parser.add_argument("--top", type=int, default=8, help="how many programs to list")
    options = parser.parse_args()
    seconds = min(max(options.seconds, 1), 600)

    readings = Readings()
    programs = {process: process.cpu_times() for process in psutil.process_iter() if process.pid and _allowed(process.cpu_times)}
    disk, network, began = psutil.disk_io_counters(), psutil.net_io_counters(pernic=True), time.perf_counter()
    psutil.cpu_percent(percpu=True)
    seen = {name: [] for name in ("cpu", "busiest", "clock", "watts", *LENOVO, "gpu", "gpu heat", "gpu watts", "gpu clock")}
    held, card, step = 0, None, max(1.0, seconds / 60)
    while True:
        time.sleep(max(0.05, min(step, seconds - (time.perf_counter() - began))))
        threads = psutil.cpu_percent(percpu=True)
        readings.collect()
        performance, milliwatts = readings.counter("clock"), readings.counter("watts")
        seen["cpu"].append(sum(threads) / len(threads))
        seen["busiest"].append(max(threads))
        seen["clock"].append(performance and performance / 100 * readings.base / 1000)
        seen["watts"].append(milliwatts and milliwatts / 1000)
        for name, number in LENOVO.items():
            seen[name].append(readings.maker(number))
        card = graphics() or card
        if card:
            for name, value in zip(("gpu", "gpu heat", "gpu watts"), card[1]):
                seen[name].append(value)
            seen["gpu clock"].append(card[1][5] and card[1][5] / 1000)
            held |= card[2]
        if time.perf_counter() - began >= seconds - 0.05:
            break
    took = time.perf_counter() - began

    up = int(time.time() - psutil.boot_time())
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')}, measured over {took:.0f} s, running since {up // 86400} d {up % 86400 // 3600} h {up % 3600 // 60} min\n")
    battery = psutil.sensors_battery()
    line("Power", battery and f"{'plugged in' if battery.power_plugged else 'on battery'}, battery {battery.percent:.0f}%", readings.mode and f"laptop mode {readings.mode} (Fn+Q)", _plan(battery))
    line("Fans", *[f"{name} {value} rpm" for name, value in (("CPU", span(seen["CPU fan"], "")), ("GPU", span(seen["GPU fan"], ""))) if value] or ["no reading"])
    line("CPU", f"{readings.cpu}: {span(seen['cpu'], '%', 1)} of {CORES} threads", f"busiest thread {max(seen['busiest']):.0f}%", span(seen["clock"], " GHz", 1), span(seen["CPU"], " C"), span(seen["watts"], " W"))
    if card:
        used, total = card[1][3:5]
        reasons = [text for bit, text in HELD_BACK.items() if held & bit]
        line("GPU", f"{card[0]}: {span(seen['gpu'], '%')}", span(seen["gpu heat"], " C"), span(seen["gpu watts"], " W"), span(seen["gpu clock"], " GHz", 1), f"memory {used / 1024:.1f} of {total / 1024:.1f} GB", reasons and "held back by " + " and ".join(reasons))
    memory, swap = psutil.virtual_memory(), psutil.swap_memory()
    line("Memory", f"{memory.used / 2**30:.1f} of {memory.total / 2**30:.1f} GB ({memory.percent:.0f}%)", f"page file {swap.used / 2**30:.1f} of {swap.total / 2**30:.1f} GB")
    for part in psutil.disk_partitions():
        if part.fstype and "cdrom" not in part.opts and _allowed(lambda: psutil.disk_usage(part.mountpoint)):
            usage = psutil.disk_usage(part.mountpoint)
            line("Disk", f"{part.device} {usage.free / 2**30:.0f} GB free of {usage.total / 2**30:.0f} GB")
    now = psutil.disk_io_counters()
    line("", f"reading {(now.read_bytes - disk.read_bytes) / took / 2**20:.1f} MB/s, writing {(now.write_bytes - disk.write_bytes) / took / 2**20:.1f} MB/s")
    cards = psutil.net_if_stats()
    for name, after in psutil.net_io_counters(pernic=True).items():
        before, card_now = network.get(name), cards.get(name)
        if before and card_now and card_now.isup and "Loopback" not in name:
            line("Network", f"{name} connected" + (f" at {card_now.speed} Mbit/s" if name.lower().startswith(("wi-fi", "wlan", "ethernet")) else ""),
                 f"in {(after.bytes_recv - before.bytes_recv) / took / 2**20:.2f} MB/s", f"out {(after.bytes_sent - before.bytes_sent) / took / 2**20:.2f} MB/s")

    rows = []
    for process, before in programs.items():
        try:
            after = process.cpu_times()
            share = (after.user + after.system - before.user - before.system) / took / CORES * 100
            name = process.name()
            note = "  <- the local AI model" if name == "llama-server.exe" else "  <- this measurement" if process.pid == psutil.Process().pid else ""
            rows.append((share, process.memory_info().rss / 2**30, process.pid, name, note))
        except psutil.Error:
            continue
    print("\nBusiest programs (share of the whole CPU, memory, process id)")
    for share, size, number, name, note in sorted(rows, reverse=True)[:options.top]:
        print(f"  {share:5.1f}%  {size:5.1f} GB  {number:>6}  {name}{note}")
    print("Largest in memory: " + ", ".join(f"{name} {size:.1f} GB" for _, size, _, name, _ in sorted(rows, key=lambda row: -row[1])[:5]))


def _allowed(action):
    try:
        action()
        return True
    except (psutil.Error, OSError):
        return False


def _plan(battery):
    text = subprocess.run(["powercfg", "/getactivescheme"], capture_output=True, text=True, creationflags=HIDDEN).stdout
    plan = re.search(r"\((.+)\)", text)
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes") as key:
            overlay = OVERLAYS.get(winreg.QueryValueEx(key, "ActiveOverlayAcPowerScheme" if not battery or battery.power_plugged else "ActiveOverlayDcPowerScheme")[0])
    except OSError:
        overlay = None
    return plan and f"Windows plan {plan.group(1)}" + (f", {overlay}" if overlay else "")


if __name__ == "__main__":
    main()
