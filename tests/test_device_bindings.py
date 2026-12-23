"""Synthetic sysfs only, including the actual CLI."""

import os
from pathlib import Path
import subprocess
import sys

import pytest

from localplane import device_bindings as reader


@pytest.fixture
def tree(tmp_path):
    root = tmp_path / "sys"
    for path in ("class/net", "class/block", "devices"):
        (root / path).mkdir(parents=True)
    return root


def link(path, dest):
    dest.mkdir(parents=True, exist_ok=True)
    path.symlink_to(os.path.relpath(dest, path.parent))


def node(root, path, subsystem, driver=None, **attrs):
    path.mkdir(parents=True)
    link(path / "subsystem", root / subsystem)
    if driver:
        link(path / "driver", root / subsystem / "drivers" / driver)
    for key, value in attrs.items():
        (path / key).write_text(value + "\n")
    return path


def endpoint(root, parent, kind, name, number):
    attrs = {"ifindex" if kind == "net" else "dev": number}
    path = node(root, parent / name, f"class/{kind}", **attrs)
    link(root / "class" / kind / name, path)
    return path


def usb(root):
    return node(root, root / "devices/platform/soc/usb2/2-3/2-3.1", "bus/usb", "usb",
                idVendor="0bda", idProduct="8153", speed="480", serial="private-value")


def pci(root):
    return node(root, root / "devices/pci0000:00/0000:02:00.1", "bus/pci", "nvme",
                vendor="0x1a2b", device="0x0345")


def cli(root):
    result = subprocess.run(
        [sys.executable, "-m", "localplane.device_bindings", "--sysfs", str(root)],
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")},
        check=True, capture_output=True, text=True, timeout=10,
    )
    assert not result.stderr
    return result.stdout


def test_cli_pci_functions_partition_and_virtual(tree):
    controller = pci(tree)
    nic = node(tree, controller.with_name("0000:02:00.0"), "bus/pci", "virtio-pci")
    endpoint(tree, nic / "virtio7/net", "net", "lan7", "12")
    disk = endpoint(tree, controller / "nvme/nvme0", "block", "nvme0n1", "259:0")
    endpoint(tree, disk, "block", "nvme0n1p2", "259:2")
    endpoint(tree, tree / "devices/virtual/block", "block", "dm-0", "253:0")
    text = cli(tree)
    assert "Linux sysfs | read-only scan started" in text and "alternate root" in text
    assert "bus/pci: visible\nbus/usb: not exposed" in text
    assert "net lan7  ifindex=12\n  PCI function 0000:02:00.0  driver=virtio-pci" in text
    assert "block dm-0  dev=253:0\n  unsupported (virtual" in text
    for disk_id in ("nvme0n1  dev=259:0", "nvme0n1p2  dev=259:2"):
        assert f"block {disk_id}\n  PCI function 0000:02:00.1  driver=nvme" in text
    assert text.count("vendor=0x1a2b  device=0x0345") == 2
    assert "mount" not in text


def test_cli_platform_usb_composite_and_hub(tree):
    device = usb(tree)
    hub = device.parent
    root_hub = hub.parent
    link(root_hub / "subsystem", tree / "bus/usb")
    (root_hub / "speed").write_text("20000\n")
    link(hub / "subsystem", tree / "bus/usb")
    (hub / "speed").write_text("10000\n")
    net = node(tree, device / "2-3.1:1.0", "bus/usb", "cdc_ncm")
    storage = node(tree, device / "2-3.1:1.2", "bus/usb", "uas")
    endpoint(tree, net / "net", "net", "uplink", "2")
    endpoint(tree, storage / "host4/target4:0:0/4:0:0:0/block", "block", "sda", "8:0")
    text = cli(tree)
    assert "bus/pci: not exposed" in text
    network, block = text.split("block sda  dev=8:0")
    assert "net uplink  ifindex=2\n  USB interface 2-3.1:1.0  driver=cdc_ncm" in network
    assert "USB interface 2-3.1:1.2  driver=uas" in block
    assert "uas" not in network and "cdc_ncm" not in block
    for part in (network, block):
        assert ("USB device 2-3.1  driver=usb  vendor=0bda  product=8153"
                "  upstream USB connection=480 Mb/s") in part
        assert ("USB device 2-3  driver=unknown  vendor=unknown  product=unknown"
                "  upstream USB connection=10000 Mb/s") in part
        assert "USB root hub usb2  driver=unknown  vendor=unknown  product=unknown\n" in part
        assert "20000" not in part.split("USB root hub usb2")[1]
    assert "private-value" not in text and "not Ethernet speed or throughput" in text


def test_mixed_ancestry_and_optional_failures(tree, monkeypatch):
    controller = pci(tree)
    dev = node(tree, controller / "usb1/1-2", "bus/usb", idVendor="bad", idProduct="0123",
               speed="5000\nsecret", serial="unread", manufacturer="unread")
    fn = node(tree, dev / "1-2:1.4", "bus/usb", "r8152")
    endpoint(tree, fn / "net", "net", "en1", "42")
    (controller / "vendor").unlink()
    (controller / "vendor").mkdir()
    original = os.open

    def checked_open(name, *args, **kwargs):
        assert name not in ("serial", "manufacturer", "uevent", "descriptors", "address")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(os, "open", checked_open)
    text = reader.report(tree)
    assert "USB interface 1-2:1.4  driver=r8152" in text
    assert "vendor=unknown  product=0123  upstream USB connection=unknown" in text
    assert "PCI function 0000:02:00.1  driver=nvme  vendor=unknown  device=0x0345" in text
    assert "secret" not in text


def test_no_bus_or_non_pci_parent(tree):
    assert "net: no entries observed" in reader.report(tree)
    platform = node(tree, tree / "devices/platform/0000:03:00.1", "bus/platform")
    endpoint(tree, platform / "net", "net", "soc0", "1")
    endpoint(tree, tree / "devices/unknown/net", "net", "lan2", "2")
    text = reader.report(tree)
    assert "unsupported (other bus" in text and "unknown (no verified" in text
    assert "PCI function" not in text


@pytest.mark.parametrize("kind,number", [
    ("net", "0"), ("net", "3\n4"), ("net", "9" * 100), ("net", "2147483648"),
    ("block", "08:1"), ("block", "8:-2"), ("block", "4096:1"), ("block", "8:1048576"),
])
def test_no_join_on_malformed_identity(tree, kind, number):
    endpoint(tree, pci(tree) / kind, kind, "test0", number)
    text = reader.report(tree)
    assert "no binding" in text and "PCI function" not in text


def test_duplicate_number_is_ambiguous_within_class(tree):
    parent = pci(tree)
    for name in ("a", "b"):
        endpoint(tree, parent / "net", "net", name, "7")
    endpoint(tree, parent / "block", "block", "sdb", "8:16")
    text = reader.report(tree)
    assert text.count("ambiguous") == 2
    assert text.count("PCI function") == 1 and "block sdb  dev=8:16" in text


def test_class_and_root_failures(tree):
    endpoint(tree, pci(tree) / "block", "block", "vdb", "8:1")
    (tree / "class/net").rmdir()
    assert "class missing" in reader.report(tree)
    (tree / "class/net").symlink_to("../block")
    text = reader.report(tree)
    assert "net: unknown (class unreadable)" in text and "block vdb  dev=8:1" in text
    alias = tree.parent / "alias"
    alias.symlink_to(tree)
    assert "root unavailable" in reader.report(alias)
    assert "root unavailable" in reader.report(tree / "missing")


def test_reject_escape_intermediate_alias_and_wrong_class(tree):
    outside = tree.parent / "outside"
    outside.mkdir()
    (tree / "devices/alias").symlink_to(outside)
    for name, target in (
        ("bad1", "../../../outside/bad1"), ("bad2", "../../devices/alias/bad2"),
        ("bad3", "../../devices/../outside/bad3"), ("bad4", str(outside / "bad4")),
        ("bad5", "../../devices/virtual/net/other"), ("bad6", "bad6"),
    ):
        (tree / "class/net" / name).symlink_to(target)
    dev = endpoint(tree, pci(tree) / "net", "net", "bad7", "2")
    (dev / "subsystem").unlink()
    link(dev / "subsystem", tree / "class/block")
    text = reader.report(tree)
    assert text.count("resample") == 7 and "PCI function" not in text


def test_no_attribute_driver_or_subsystem_aliases(tree):
    dev = usb(tree)
    endpoint(tree, dev / "net", "net", "wan", "8")
    outside = tree.parent / "outside"
    outside.write_text("10000\n")
    (dev / "speed").unlink()
    (dev / "speed").symlink_to(outside)
    (dev / "driver").unlink()
    (dev / "driver").symlink_to(outside)
    text = reader.report(tree)
    assert "driver=unknown" in text and "USB connection=unknown" in text
    (dev / "subsystem").unlink()
    (dev / "subsystem").symlink_to(outside)
    text = reader.report(tree)
    assert "ifindex=8" in text and "incomplete parent" in text and "USB device" not in text


@pytest.mark.parametrize("change", ["unplug", "same-port", "same-name", "ifindex", "device-number"])
def test_changed_during_sample_then_recover(tree, monkeypatch, change):
    dev = usb(tree)
    kind, number = ("block", "8:1") if change == "device-number" else ("net", "9")
    leaf = endpoint(tree, dev / kind, kind, "slot", number)
    endpoint(tree, pci(tree) / "net", "net", "independent", "7")
    original = reader._snapshot
    changed = False

    def replace(stack, root, cls, name):
        nonlocal changed
        result = original(stack, root, cls, name)
        if name == "slot" and not changed:
            changed = True
            if change == "unplug":
                (tree / "class/net/slot").unlink()
            elif change == "same-port":
                dev.rename(dev.with_name("old"))
                node(tree, usb(tree) / "net/slot", "class/net", ifindex="9")
            elif change == "same-name":
                leaf.rename(leaf.with_name("old"))
                node(tree, leaf, "class/net", ifindex="9")
            elif change == "ifindex":
                (leaf / "ifindex").write_text("12\n")
            else:
                (leaf / "dev").write_text("8:2\n")
        return result

    monkeypatch.setattr(reader, "_snapshot", replace)
    text = reader.report(tree)
    assert "slot: unknown (changed" in text and "USB device" not in text
    assert "independent  ifindex=7" in text and "PCI function" in text
    next_text = reader.report(tree)
    if change == "unplug":
        assert "slot" not in next_text
    else:
        assert "USB device 2-3.1" in next_text
        if change == "ifindex":
            assert "ifindex=12" in next_text
        if change == "device-number":
            assert "dev=8:2" in next_text


def test_bounded_scan_and_no_control_characters(tree, monkeypatch):
    monkeypatch.setattr(reader, "_LIMIT", 2)
    for i in range(3):
        (tree / f"class/net/bad\n{i}").symlink_to("missing")
    text = reader.report(tree)
    assert "partial (first 2" in text and text.count("unrecognized name") == 2
    assert "bad\n" not in text


def test_unreadable_class_and_missing_block_number(tree, monkeypatch):
    parent = pci(tree)
    endpoint(tree, parent / "net", "net", "nic0", "7")
    disk = endpoint(tree, parent / "block", "block", "nvme1n1", "259:8")
    (disk / "dev").unlink()
    original = os.open

    def deny_net(name, flags, **kwargs):
        if name == "net":
            raise PermissionError
        return original(name, flags, **kwargs)

    monkeypatch.setattr(os, "open", deny_net)
    text = reader.report(tree)
    assert "net: unknown (class unreadable)" in text
    assert "block nvme1n1: dev=unknown (missing;" in text and "PCI function" not in text


def test_unplug_while_reading_last_pass(tree, monkeypatch):
    device = usb(tree)
    endpoint(tree, device / "net", "net", "uplink", "2")
    original = reader._hardware
    calls = 0

    def disconnect(*args):
        nonlocal calls
        result = original(*args)
        calls += 1
        if calls == 2:
            device.rename(device.with_name("removed"))
        return result

    monkeypatch.setattr(reader, "_hardware", disconnect)
    text = reader.report(tree)
    assert calls == 2 and "uplink: unknown" in text and "USB device" not in text


@pytest.mark.parametrize("attr,kind,number", [("ifindex", "net", "7"), ("dev", "block", "8:0")])
def test_denied_endpoint_keeps_readable_neighbor(tree, monkeypatch, attr, kind, number):
    parent = pci(tree)
    leaf = endpoint(tree, parent / kind, kind, "restricted", number)
    neighbor = "9" if kind == "net" else "8:1"
    endpoint(tree, parent / kind, kind, "other", neighbor)
    denied = leaf.stat()
    original = os.open

    def deny_number(name, flags, *, dir_fd=None):
        if name == attr and os.path.samestat(denied, os.fstat(dir_fd)):
            raise PermissionError("private reason")
        return original(name, flags, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", deny_number)
    text = reader.report(tree)
    assert f"restricted: {attr}=unknown (unreadable; no binding)" in text
    assert f"other  {attr}={neighbor}\n  PCI function" in text
    assert text.count("PCI function") == 1 and "private reason" not in text


def test_optional_speed_lost_on_second_read(tree, monkeypatch):
    device = node(tree, pci(tree) / "usb4/4-5", "bus/usb", idVendor="abcd", speed="5000")
    endpoint(tree, device / "net", "net", "uplink", "3")
    original = reader._snapshot

    def lose_speed(*args):
        sample = original(*args)
        (device / "speed").unlink(missing_ok=True)
        return sample

    monkeypatch.setattr(reader, "_snapshot", lose_speed)
    text = reader.report(tree)
    assert "uplink  ifindex=3\n  USB device 4-5" in text
    assert "vendor=abcd" in text and "upstream USB connection=unknown" in text
    assert "PCI function 0000:02:00.1" in text and "5000 Mb/s" not in text


@pytest.mark.parametrize("deny_pass", [1, 2])
def test_ancestor_subsystem_denied_not_unsupported(tree, monkeypatch, deny_pass):
    platform = node(tree, tree / "devices/platform/controller", "bus/platform")
    adapter = node(tree, platform / "1-1", "bus/usb")
    endpoint(tree, adapter / "net", "net", "wan", "8")
    original = os.readlink
    count = 0

    def readlink(name, *, dir_fd=None):
        nonlocal count
        if name == "subsystem" and os.path.samestat(adapter.stat(), os.fstat(dir_fd)):
            count += 1
            if count >= deny_pass:
                raise PermissionError
        return original(name, dir_fd=dir_fd)

    monkeypatch.setattr(os, "readlink", readlink)
    text = reader.report(tree)
    assert "wan  ifindex=8\n  unknown" in text and "parent evidence" in text
    assert "unsupported" not in text and "USB device" not in text


def test_identity_attribute_symlink_not_opened(tree, monkeypatch):
    leaf = endpoint(tree, pci(tree) / "net", "net", "eth0", "7")
    outside = tree.parent / "number"
    outside.write_text("42\n")
    (leaf / "ifindex").unlink()
    (leaf / "ifindex").symlink_to(outside)
    original = os.open

    def guard(name, flags, **kwargs):
        assert name != "ifindex"
        return original(name, flags, **kwargs)

    monkeypatch.setattr(os, "open", guard)
    text = reader.report(tree)
    assert "eth0: ifindex=unknown (invalid;" in text and "PCI function" not in text
