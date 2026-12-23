"""Private synthetic proc and sysfs inputs only, including subprocess coverage."""

import os
from contextlib import ExitStack
from pathlib import Path
import subprocess
import sys

import pytest

from localplane import mount_topology as topology


def link(path, dest):
    dest.mkdir(parents=True, exist_ok=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(os.path.relpath(dest, path.parent))


def node(root, path, subsystem, **attrs):
    link(path / "subsystem", root / subsystem)
    for key, value in attrs.items():
        (path / key).write_text(f"{value}\n")
    return path


def block(root, path, dev, **attrs):
    node(root, path, "class/block", dev=dev, **attrs)
    link(root / "dev/block" / dev, path)
    link(root / "class/block" / path.name, path)
    if "partition" not in attrs:
        (path / "slaves").mkdir()
    return path


@pytest.fixture
def inputs(tmp_path):
    table = tmp_path / "mountinfo"
    table.write_text(
        "23 1 259:2 / /srv\\040data rw shared:6 - ext4 /dev/alias-a rw,private-value\n"
        "54 1 259:2 /sub /srv2 ro - ext4 /dev/alias-b ro\n"
        "55 1 8:0 / /srv3 rw - xfs /dev/alias-a rw\n"
    )
    (tmp_path / "ns").mkdir()
    (tmp_path / "ns/mnt").symlink_to("mnt:[4026531840]")
    root = tmp_path / "sys"
    root.mkdir()
    return table, root


def nvme(root):
    pci = node(root, root / "devices/pci0000:00/0000:04:00.0", "bus/pci",
               vendor="0xabcd", device="0x9876")
    link(pci / "driver", root / "bus/pci/drivers/nvme")
    controller = node(root, pci / "nvme/nvme0", "class/nvme")
    hwmon = node(root, controller / "hwmon6", "class/hwmon", name="nvme",
                 temp1_input=91000, temp3_label="Composite", temp3_input=38750)
    link(hwmon / "device", controller)
    disk = block(root, controller / "nvme0n1", "259:0", size=200000, diskseq=91)
    return block(root, disk / "nvme0n1p2", "259:2", size=100000, partition=2)


def usb(root):
    port = node(root, root / "devices/platform/soc/usb2/2-3", "bus/usb",
                idVendor="0bda", idProduct="8153", speed="480")
    interface = node(root, port / "2-3:1.0", "bus/usb")
    link(interface / "driver", root / "bus/usb/drivers/uas")
    return block(root, interface / "host4/target4:0:0/4:0:0:0/block/sda", "8:0", size=2048)


def read(inputs, mid=23, dev="259:2"):
    table, root = inputs
    return topology.report(mid, dev, mountinfo=table, sysfs=root)


def cli(*args):
    return subprocess.run(
        [sys.executable, "-m", "localplane.mount_topology", "23", "259:2", *args],
        env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")},
        capture_output=True, text=True, timeout=10,
    )


def test_cli_partition_and_aliased_mount_rows(inputs):
    table, root = inputs
    nvme(root)
    usb(root)
    result = cli("--mountinfo", table, "--sysfs", root)
    assert result.returncode == 0 and not result.stderr
    text = result.stdout
    assert "alternate inputs; capture time unverified" in text
    assert "mnt:[4026531840] mount=23 dev=259:2 ext4 point='/srv data' root='/'" in text
    assert "partition 2 nvme0n1p2 dev=259:2 size=51200000 B" in text
    assert "parent → block nvme0n1 dev=259:0 size=102400000 B diskseq=91" in text
    assert "NVMe controller Composite=38.75 °C" in text
    assert "PCI function 0000:04:00.0  driver=nvme" in text
    for hidden in ("private-value", "alias", "USB", "91 °C", "healthy"):
        assert hidden not in text
    assert "point='/srv2' root='/sub'" in read(inputs, 54)
    other = read(inputs, 55, "8:0")
    assert "USB interface 2-3:1.0  driver=uas" in other
    assert "USB device 2-3" in other and "nvme" not in other


def test_partial_alternate_inputs_never_fall_back(inputs):
    table, root = inputs
    for flag, path in (("--mountinfo", table), ("--sysfs", root)):
        result = cli(flag, path)
        assert result.returncode == 2 and "both alternate inputs" in result.stderr


@pytest.mark.parametrize("change", ["wrong-id", "wrong-dev", "duplicate", "truncated", "oversize",
                                    "bad-ns", "missing-ns", "unsafe-table"])
def test_unverified_selection(inputs, change):
    table, root = inputs
    nvme(root)
    if change == "duplicate":
        table.write_bytes(table.read_bytes() * 2)
    if change == "truncated":
        table.write_bytes(table.read_bytes()[:-1])
    if change == "oversize":
        table.write_bytes(b"x" * (topology.METADATA_BYTES + 1))
    if change in {"bad-ns", "missing-ns"}:
        ns = table.parent / "ns/mnt"
        ns.unlink()
        if change == "bad-ns":
            ns.symlink_to("other:[42]")
    if change == "unsafe-table":
        table.rename(table.with_name("elsewhere"))
        table.symlink_to("elsewhere")
    text = read(inputs, 27 if change == "wrong-id" else 23, "8:0" if change == "wrong-dev" else "259:2")
    assert "Topology unknown" in text and "nvme" not in text


def test_unsupported_multi_device_filesystem(inputs):
    table, root = inputs
    nvme(root)
    table.write_text(table.read_text().replace("ext4", "btrfs"))
    text = read(inputs)
    assert "unsupported filesystem" in text and "nvme" not in text


def test_missing_sysfs_index_preserves_mount(inputs):
    text = read(inputs)
    assert "mount=23 dev=259:2" in text and "conflicting block evidence" in text


@pytest.mark.parametrize("symlink", [False, True])
def test_missing_or_unsafe_root_preserves_mount(inputs, symlink):
    table, root = inputs
    nvme(root)
    root.rename(root.with_name("elsewhere"))
    if symlink:
        root.symlink_to("elsewhere")
    text = read(inputs)
    assert "mount=23 dev=259:2" in text and "sysfs unavailable" in text and "nvme" not in text
    table.unlink()
    assert "Topology unknown" in read(inputs)


def test_procfs_thread_selection_uses_visible_ids(tmp_path, monkeypatch):
    monkeypatch.setattr(os, "getpid", lambda: 1)
    (tmp_path / "1").mkdir()
    thread = tmp_path / "854/task/870"
    thread.mkdir(parents=True)
    link(tmp_path / "thread-self", thread)
    with ExitStack() as stack:
        assert os.path.samestat(os.fstat(topology._thread(stack, tmp_path)), thread.stat())
        (tmp_path / "thread-self").unlink()
        (tmp_path / "thread-self").symlink_to("../854/task/870")
        with pytest.raises(ValueError):
            topology._thread(stack, tmp_path)


def test_live_selection_rules_on_synthetic_table_only(inputs):
    data = inputs[0].read_bytes()
    assert topology._select(data, 23, "259:2")[1] is None
    data += b"25 1 0:23 / /sys ro - sysfs sysfs ro\n"
    assert topology._select(data, 23, "259:2")[1] == "0:23"
    data += b"26 25 0:25 / /sys/devices ro - tmpfs tmpfs ro\n"
    selected, sys_device = topology._select(data, 23, "259:2")
    assert selected.path == "/srv data" and sys_device is None


def test_mapper_raid_multiple_members_and_bad_link(inputs):
    table, root = inputs
    table.write_text("79 1 253:0 / /data rw - xfs /dev/mapper/store rw\n")
    dm = block(root, root / "devices/virtual/block/dm-0", "253:0", size=1024)
    md = block(root, root / "devices/virtual/block/md0", "9:0", size=1024)
    (md / "md").mkdir()
    (md / "md/degraded").write_text("1\n")
    (md / "md/raid_disks").write_text("3\n")
    link(dm / "slaves/md0", md)
    link(md / "slaves/sda", usb(root))
    link(md / "slaves/nvme0n1p2", nvme(root))
    (md / "slaves/sdb").symlink_to("../../../../../../devices/sdb")
    text = read(inputs, 79, "253:0")
    assert "block dm-0" in text and "leg → block md0" in text
    assert "md/degraded=1 md/raid_disks=3" in text
    assert "leg → block sda" in text and "leg → partition 2 nvme0n1p2" in text
    assert "USB device" in text and "PCI function" in text
    assert "leg → unknown" in text and "health unknown" in text
    assert "healthy" not in text
    (md / "md/degraded").write_text("0\n")
    link(md / "slaves/dm-0", dm)
    text = read(inputs, 79, "253:0")
    assert "shared or cyclic" in text and "md/degraded=0" in text and "health unknown" in text


def test_limits_and_shared_leg(inputs):
    table, root = inputs
    table.write_text("23 1 9:0 / /data rw - ext4 ignored rw\n")
    md = block(root, root / "devices/virtual/block/md0", "9:0")
    disk = usb(root)
    for n in range(18):
        dm = block(root, md.with_name(f"dm-{n}"), f"253:{n}")
        link(md / "slaves" / dm.name, dm)
        link(dm / "slaves/sda", disk)
    text = read(inputs, 23, "9:0")
    assert "additional legs beyond limit" in text and "traversal limit" in text
    assert "shared or cyclic" in text and text.count("block sda") == 1


@pytest.mark.parametrize("change", ["mount", "namespace", "root", "diskseq", "unplug",
                                    "same-name", "controller", "dev-index"])
def test_revalidation_withdraws_stale_bindings(inputs, monkeypatch, change):
    table, root = inputs
    part = nvme(root)
    original = topology._scope
    calls = 0

    def scope(*args):
        nonlocal calls
        calls += 1
        if change == "mount" and calls == 3:
            table.write_text(table.read_text().replace("alias-a", "alias-c"))
        if calls == 2:
            if change == "namespace":
                ns = table.parent / "ns/mnt"
                ns.unlink()
                ns.symlink_to("mnt:[42]")
            if change == "root":
                root.rename(root.with_name("old"))
                root.mkdir()
            if change == "diskseq":
                (part.parent / "diskseq").write_text("92\n")
            if change == "unplug":
                part.rename(part.with_name("gone"))
            if change in {"same-name", "controller"}:
                target = part if change == "same-name" else part.parents[2]
                target.rename(target.with_name("old"))
                target.mkdir()
                for child in target.with_name("old").iterdir():
                    child.rename(target / child.name)
            if change == "dev-index":
                link_path = root / "dev/block/259:2"
                link_path.rename(link_path.with_name("old"))
                link(link_path, part)
        return original(*args)

    monkeypatch.setattr(topology, "_scope", scope)
    text = read(inputs)
    assert "Topology unknown" in text and "nvme" not in text and "PCI function" not in text


@pytest.mark.parametrize("target, valid", [("..", True), ("../../nvme0", True),
                                           ("../../nvme1", False), ("../" * 10 + "nvme0", False)])
def test_controller_backlink(inputs, target, valid):
    controller = nvme(inputs[1]).parents[1]
    controller.with_name("nvme1").mkdir()
    device = controller / "hwmon6/device"
    device.unlink()
    device.symlink_to(target)
    text = read(inputs)
    assert "PCI function" in text and ("Composite=38.75 °C" in text) == valid


@pytest.mark.parametrize("change", ["missing", "unreadable", "fault", "disabled", "bad-label", "duplicate",
                                    "no-device", "symlink", "invalid", "wrong-parent"])
def test_no_guessed_sensor_or_size(inputs, change):
    table, root = inputs
    disk = nvme(root).parent
    sensor = disk.parent / "hwmon6"
    (disk / "size").write_text("18446744073709551616\n")
    attr = sensor / "temp3_input"
    if change in {"missing", "unreadable", "symlink"}:
        attr.unlink()
        if change == "unreadable":
            attr.mkdir()
        if change == "symlink":
            outside = table.parent / "outside"
            outside.write_text("45000")
            attr.symlink_to(outside)
    if change == "fault":
        (sensor / "temp3_fault").write_text("1")
    if change == "disabled":
        (sensor / "temp3_enable").write_text("0")
    if change == "bad-label":
        (sensor / "temp3_label").write_text("CPU")
    if change == "duplicate":
        (sensor / "temp1_label").write_text("Composite")
    if change == "no-device":
        (sensor / "device").unlink()
    if change == "invalid":
        attr.write_text("-273150")
    if change == "wrong-parent":
        sensor.rename(root / "hwmon6")
    text = read(inputs)
    assert "block nvme0n1 dev=259:0 size=unknown" in text
    assert "temperature=unknown" in text and "°C" not in text and "PCI function" in text
    if change == "fault":
        assert "NVMe Composite sensor fault=1" in text
    elif change == "disabled":
        assert "NVMe Composite sensor disabled" in text
    else:
        assert "no verified reading" in text


def test_changing_sensor_fault_does_not_hide_block_evidence(inputs, monkeypatch):
    sensor = nvme(inputs[1]).parents[1] / "hwmon6"
    original = topology._temperature

    def observe(*args):
        sample = original(*args)
        (sensor / "temp3_fault").write_text("1")
        return sample

    monkeypatch.setattr(topology, "_temperature", observe)
    text = read(inputs)
    assert "temperature=unknown (changing sensor evidence)" in text and "PCI function" in text
    assert "°C" not in text and "fault=1" not in text


@pytest.mark.parametrize("change", ["index", "class", "parent", "mismatch", "symlink", "escape",
                                    "missing-partition"])
def test_block_join_requires_matching_kernel_evidence(inputs, change):
    table, root = inputs
    part = nvme(root)
    if change == "index":
        (root / "dev/block/259:2").unlink()
    if change == "class":
        (root / "class/block/nvme0n1p2").unlink()
    if change == "parent":
        (part.parent / "dev").write_text("259:1")
    if change == "mismatch":
        (part / "dev").write_text("259:7")
    if change == "missing-partition":
        (part / "partition").unlink()
    if change == "symlink":
        part.rename(table.parent / "elsewhere")
        part.symlink_to(table.parent / "elsewhere")
    if change == "escape":
        index = root / "dev/block/259:2"
        index.unlink()
        index.symlink_to("../../../devices/disk")
    text = read(inputs)
    assert "unknown" in text and "PCI function" not in text and "Composite" not in text
    assert ("partition 2" in text) == (change == "parent")


def test_expired_sample(inputs, monkeypatch):
    nvme(inputs[1])
    ticks = iter([1.0, 1.1, 1.2, 1.3, 1.4, 3601.5])

    def clock(clock_id):
        assert clock_id == topology.CLOCK_BOOTTIME
        return next(ticks)

    monkeypatch.setattr(topology, "clock_gettime", clock)
    assert "Topology unknown" in read(inputs)
