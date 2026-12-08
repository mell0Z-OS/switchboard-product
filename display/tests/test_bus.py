import subprocess
import unittest
from unittest import mock

from sbdisplay import bus as busmod
from sbdisplay.bus import PANELS, Bus, FakeBus, Panel
from sbdisplay.fb import Frame, PortraitFrame

# tenant-seeder/oled/oled.py at b1442cc, ssd1306_64(flip=False) and ssd1306_32, with the 0x81 operand (contrast)
# shown as the value Panel is given, and the squares on the strip's drive (precharge 0xF1, VCOMH 0x40) rather
# than oled.py's soft drive (0x22, 0x20), for equal brightness.
SQUARE_INIT = [0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8,
               0xDA, 0x12, 0x81, 0x8F, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF]
STRIP_INIT_AT_30 = [0xAE, 0xD5, 0x80, 0xA8, 0x1F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8,
                    0xDA, 0x02, 0x81, 0x30, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF]


def cmds(bus):
    """Every command byte sent, in order, whichever write it was in."""
    return [byte for e in bus.log if e[0] == "cmd" for byte in e[1]]


def cmd_writes(bus):
    """The command writes: one bytes object per bus.command() call."""
    return [e[1] for e in bus.log if e[0] == "cmd"]


def data_writes(bus):
    return [e[1] for e in bus.log if e[0] == "data"]


def glass(bus, size=1024, stride=128):
    """What the panel's RAM holds after the writes in bus.log (horizontal addressing, as init sets it)."""
    ram = bytearray(size)
    c0, c1, p0, p1 = 0, stride - 1, 0, size // stride - 1
    col, page = c0, p0
    for kind, payload in bus.log:
        if kind == "cmd" and payload[0] == 0x21:
            c0, c1, p0, p1 = payload[1], payload[2], payload[4], payload[5]
            col, page = c0, p0
        elif kind == "data":
            for byte in payload:
                ram[page * stride + col] = byte
                col += 1
                if col > c1:
                    col, page = c0, page + 1
                    if page > p1:
                        page = p0
    return ram


class JamsAfterAData(FakeBus):
    """Once armed, the selected channel jams right after a data write goes through."""
    armed = False

    def data(self, payload):
        super().data(payload)
        if self.armed:
            self.raise_on.add(self.selected)


class FakeBusTests(unittest.TestCase):
    def test_records_select_cmd_and_data_in_order(self):
        bus = FakeBus()
        bus.select(4)
        bus.command(0xAE, 0x8D, 0x14)
        bus.data(b"\x01\x02")
        bus.select(None)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\xae\x8d\x14"),
                                   ("data", b"\x01\x02"), ("select", None)])

    def test_one_command_call_is_one_record_holding_every_byte(self):
        bus = FakeBus()
        bus.command(0x21, 10, 10, 0x22, 0, 0)
        bus.command(0xAF)
        self.assertEqual(bus.log, [("cmd", bytes([0x21, 10, 10, 0x22, 0, 0])), ("cmd", b"\xaf")])
        self.assertIsInstance(bus.log[0][1], bytes)

    def test_a_command_with_no_bytes_is_not_a_write(self):
        bus = FakeBus(raise_on={7})
        bus.select(7)
        bus.command()  # nothing to send, so nothing to jam on either
        self.assertEqual(bus.log, [("select", 7)])

    def test_data_is_recorded_as_bytes_and_in_one_piece(self):
        bus = FakeBus()
        bus.data(bytearray(3000))
        self.assertEqual(bus.log, [("data", bytes(3000))])
        self.assertIsInstance(bus.log[0][1], bytes)

    def test_mux_present_is_the_mux_flag(self):
        self.assertTrue(FakeBus().mux_present())
        self.assertTrue(FakeBus(mux=True).mux_present())
        self.assertFalse(FakeBus(mux=False).mux_present())

    def test_a_selected_channel_in_raise_on_fails_commands_and_data(self):
        bus = FakeBus(raise_on={7})
        bus.select(4)
        bus.command(0xAE)
        bus.data(b"x")
        bus.select(7)  # selecting works; the jam shows on the first write
        with self.assertRaises(OSError) as cm:
            bus.command(0xAE)
        self.assertEqual(cm.exception.errno, 121)
        self.assertEqual(cm.exception.strerror, "Remote I/O error")
        with self.assertRaises(OSError) as cm:
            bus.data(b"x")
        self.assertEqual(cm.exception.errno, 121)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\xae"), ("data", b"x"), ("select", 7)])
        bus.select(4)
        bus.command(0xAE)  # other channels still work

    def test_raise_on_can_change_while_running(self):
        bus = FakeBus()
        bus.select(7)
        bus.command(0xAE)
        bus.raise_on.add(7)
        with self.assertRaises(OSError):
            bus.command(0xAE)
        bus.raise_on.discard(7)
        bus.command(0xAE)

    def test_raise_on_given_by_the_caller_is_not_copied(self):
        jam = set()
        bus = FakeBus(raise_on=jam)
        bus.select(7)
        jam.add(7)
        with self.assertRaises(OSError):
            bus.command(0xAE)

    def test_default_raise_on_is_not_shared_between_buses(self):
        a, b = FakeBus(), FakeBus()
        a.raise_on.add(1)
        self.assertEqual(b.raise_on, set())

    def test_nothing_selected_never_raises(self):
        bus = FakeBus(raise_on={7})
        bus.command(0xAE)
        bus.select(7)
        bus.select(None)
        bus.command(0xAE)

    def test_reset_mux_counts_and_deselects_every_channel(self):
        bus = FakeBus(raise_on={7})
        bus.select(7)
        bus.reset_mux()
        self.assertEqual(bus.resets, 1)
        bus.command(0xAE)  # the reset disconnected ch7, so the jam is gone from the main bus
        bus.reset_mux()
        self.assertEqual(bus.resets, 2)
        self.assertEqual(bus.log, [("select", 7), ("cmd", b"\xae")])

    def test_fake_reset_mux_reports_success(self):
        self.assertEqual(FakeBus().reset_mux(), 0)


class PanelTests(unittest.TestCase):
    def test_panels_and_channels(self):
        self.assertEqual(PANELS, {"strip": 0, "a": 4, "b": 7})
        for name, ch in PANELS.items():
            self.assertEqual(Panel(FakeBus(), name).channel, ch)

    def test_name_picks_the_frame(self):
        self.assertIsInstance(Panel(FakeBus(), "strip").frame, PortraitFrame)
        for name in ("a", "b"):
            f = Panel(FakeBus(), name).frame
            self.assertIs(type(f), Frame)
            self.assertEqual((f.w, f.h), (128, 64))

    def test_unknown_name_is_refused(self):
        with self.assertRaises(ValueError):
            Panel(FakeBus(), "c")

    def test_a_new_panel_is_down_and_defaults_to_the_squares_level(self):
        p = Panel(FakeBus(), "a")
        self.assertFalse(p.up)
        self.assertEqual(p.contrast, 0x8F)
        self.assertEqual(p.name, "a")
        self.assertEqual(Panel(FakeBus(), "b", contrast=0x20).contrast, 0x20)

    def test_init_selects_the_channel_then_sends_the_init_bytes(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        self.assertEqual(bus.log[0], ("select", 4))
        self.assertEqual(cmds(bus), SQUARE_INIT)
        self.assertEqual(cmd_writes(bus), [bytes(SQUARE_INIT)])  # the whole sequence in one transaction
        self.assertEqual(data_writes(bus), [])
        c = cmds(bus)
        i = c.index(0x8D)
        self.assertEqual(c[i:i + 2], [0x8D, 0x14])  # charge pump: the squares need it
        self.assertTrue(p.up)

    def test_b_is_initialised_like_a_on_its_own_channel(self):
        bus = FakeBus()
        Panel(bus, "b").init()
        self.assertEqual(bus.log[0], ("select", 7))
        self.assertEqual(cmds(bus), SQUARE_INIT)

    def test_strip_init_is_the_32_row_sequence_on_ch0(self):
        bus = FakeBus()
        Panel(bus, "strip", contrast=0x30).init()
        self.assertEqual(bus.log[0], ("select", 0))
        self.assertEqual(cmds(bus), STRIP_INIT_AT_30)

    def test_init_uses_the_panels_precharge(self):
        for name, channel, init, contrast in (("a", 4, SQUARE_INIT, 0x8F), ("b", 7, SQUARE_INIT, 0x8F),
                                              ("strip", 0, STRIP_INIT_AT_30, 0x30)):
            with self.subTest(panel=name):
                bus = FakeBus()
                Panel(bus, name, contrast=contrast, precharge=0xA2).init()
                self.assertEqual(bus.log[0], ("select", channel))
                c = cmds(bus)
                i = c.index(0xD9)
                self.assertEqual(c[i:i + 2], [0xD9, 0xA2])
                expected = list(init)
                expected[expected.index(0xD9) + 1] = 0xA2
                self.assertEqual(c, expected, "nothing else in the sequence moved")

    def test_a_panel_defaults_to_the_precharge_the_strip_and_b_use(self):
        self.assertEqual(Panel(FakeBus(), "b").precharge, 0xF1)
        self.assertEqual(Panel(FakeBus(), "a", precharge=0xA2).precharge, 0xA2)

    def test_init_uses_the_panels_contrast(self):
        bus = FakeBus()
        Panel(bus, "a", contrast=0x10).init()
        c = cmds(bus)
        i = c.index(0x81)
        self.assertEqual(c[i:i + 2], [0x81, 0x10])
        self.assertEqual(len(c), len(SQUARE_INIT))

    def test_init_marks_the_whole_frame_dirty_so_the_first_flush_writes_everything(self):
        bus = FakeBus()
        sq = Panel(bus, "a")
        sq.init()
        self.assertEqual(sq.frame.dirty_pages(), list(range(8)))
        bus.log.clear()
        sq.flush()
        self.assertEqual([len(d) for d in data_writes(bus)], [128] * 8)
        self.assertEqual(sq.frame.dirty_pages(), [])
        st = Panel(bus, "strip")
        st.init()
        self.assertEqual(st.frame.dirty_pages(), [0, 1, 2, 3])

    def test_init_clears_up_first_and_sets_it_only_on_success(self):
        bus = FakeBus(raise_on={7})
        p = Panel(bus, "b")
        with self.assertRaises(OSError):
            p.init()
        self.assertFalse(p.up)
        bus.raise_on.clear()
        p.init()
        self.assertTrue(p.up)
        bus.raise_on.add(7)
        with self.assertRaises(OSError):
            p.init()
        self.assertFalse(p.up)

    def test_flush_after_one_pixel_sends_one_address_write_and_one_byte(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        p.flush()
        bus.log.clear()
        p.frame.px(10, 3)
        p.flush()
        self.assertEqual(bus.log, [
            ("select", 4),
            ("cmd", bytes([0x21, 10, 10, 0x22, 0, 0])),
            ("data", b"\x08"),
        ])
        self.assertEqual(p.frame.dirty_spans(), [])

    def test_flush_sends_the_columns_from_the_first_to_the_last_change_in_a_page(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        p.flush()
        bus.log.clear()
        p.frame.px(10, 11)  # page 1, bit 3
        p.frame.px(14, 12)  # page 1, bit 4
        p.flush()
        self.assertEqual(cmd_writes(bus), [bytes([0x21, 10, 14, 0x22, 1, 1])])
        self.assertEqual(data_writes(bus), [b"\x08\x00\x00\x00\x10"])

    def test_flush_sends_a_whole_page_when_it_changed_end_to_end(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        p.flush()
        bus.log.clear()
        p.frame.px(0, 10)
        p.frame.px(127, 10)
        p.flush()
        self.assertEqual(cmd_writes(bus), [bytes([0x21, 0, 127, 0x22, 1, 1])])
        self.assertEqual([len(d) for d in data_writes(bus)], [128])

    def test_a_second_flush_sends_nothing_at_all(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        p.flush()
        p.frame.px(3, 10)
        p.flush()
        bus.log.clear()
        p.flush()
        self.assertEqual(bus.log, [])

    def test_flush_writes_each_dirty_page_in_order_and_no_others(self):
        bus = FakeBus()
        p = Panel(bus, "b")
        p.init()
        p.flush()
        bus.log.clear()
        p.frame.px(0, 60)   # page 7
        p.frame.px(127, 1)  # page 0
        p.flush()
        self.assertEqual(bus.log.count(("select", 7)), 1)
        self.assertEqual(cmd_writes(bus), [bytes([0x21, 127, 127, 0x22, 0, 0]),
                                           bytes([0x21, 0, 0, 0x22, 7, 7])])
        self.assertEqual(data_writes(bus), [b"\x02", b"\x10"])

    def test_strip_flush_addresses_four_pages_of_128_columns(self):
        bus = FakeBus()
        p = Panel(bus, "strip")
        p.init()
        bus.log.clear()
        p.frame.px(0, 0)  # portrait origin: byte 127 of page 0
        p.flush()
        self.assertEqual(bus.log[0], ("select", 0))
        self.assertEqual([len(d) for d in data_writes(bus)], [128] * 4)
        self.assertEqual(cmds(bus)[:6], [0x21, 0, 127, 0x22, 0, 0])
        self.assertEqual(cmds(bus)[-6:], [0x21, 0, 127, 0x22, 3, 3])
        self.assertEqual(data_writes(bus)[0], bytes(127) + b"\x01")

    def test_strip_spans_are_in_stored_landscape_columns(self):
        bus = FakeBus()
        p = Panel(bus, "strip")
        p.init()
        p.flush()
        bus.log.clear()
        p.frame.px(0, 0)    # stored column 127, page 0
        p.frame.px(31, 127)  # stored column 0, page 3
        p.flush()
        self.assertEqual(cmd_writes(bus), [bytes([0x21, 127, 127, 0x22, 0, 0]),
                                           bytes([0x21, 0, 0, 0x22, 3, 3])])
        self.assertEqual(data_writes(bus), [b"\x01", b"\x80"])

    def test_a_failed_flush_leaves_the_pages_dirty_for_the_retry(self):
        bus = FakeBus()
        p = Panel(bus, "b")
        p.init()
        p.flush()
        p.frame.px(0, 0)
        p.frame.px(0, 40)
        bus.raise_on.add(7)
        with self.assertRaises(OSError):
            p.flush()
        self.assertEqual(p.frame.dirty_pages(), list(range(8)))
        bus.raise_on.clear()
        bus.log.clear()
        p.flush()
        self.assertEqual([len(d) for d in data_writes(bus)], [128] * 8)
        self.assertEqual(p.frame.dirty_pages(), [])

    def test_a_flush_that_fails_part_way_is_sent_again_in_full_even_if_the_pixel_is_put_back(self):
        bus = JamsAfterAData()
        p = Panel(bus, "b")
        p.init()
        p.flush()
        p.frame.px(0, 0)    # page 0: sent before the jam
        p.frame.px(0, 40)   # page 5: its address write fails
        bus.armed = True
        with self.assertRaises(OSError):
            p.flush()
        self.assertEqual(glass(bus)[0], 0x01)   # page 0 on the glass now has the pixel
        bus.armed = False
        bus.raise_on.clear()
        p.frame.px(0, 0, False)  # the frame goes back to what the last good flush left
        p.flush()
        self.assertEqual(bytes(glass(bus)), bytes(p.frame.buf))
        self.assertEqual(p.frame.dirty_pages(), [])

    def test_set_contrast_twice_sends_one_0x81(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.set_contrast(0x40)
        p.set_contrast(0x40)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\x81\x40")])
        self.assertEqual(p.contrast, 0x40)

    def test_contrast_sent_by_init_counts_as_set(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        p.init()
        bus.log.clear()
        p.set_contrast(0x8F)
        self.assertEqual(bus.log, [])
        p.set_contrast(0x20)
        p.set_contrast(0x20)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\x81\x20")])
        self.assertEqual(p.contrast, 0x20)
        bus.log.clear()
        p.set_contrast(0x8F)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\x81\x8f")])

    def test_set_contrast_rejects_values_outside_a_byte(self):
        bus = FakeBus()
        p = Panel(bus, "a")
        for v in (-1, 256):
            with self.assertRaises(ValueError):
                p.set_contrast(v)
        self.assertEqual(bus.log, [])

    def test_a_failed_set_contrast_is_not_remembered(self):
        bus = FakeBus(raise_on={4})
        p = Panel(bus, "a")
        with self.assertRaises(OSError):
            p.set_contrast(0x10)
        self.assertEqual(p.contrast, 0x8F)
        bus.raise_on.clear()
        bus.log.clear()
        p.set_contrast(0x10)
        self.assertEqual(bus.log, [("select", 4), ("cmd", b"\x81\x10")])
        self.assertEqual(p.contrast, 0x10)

    def test_power(self):
        bus = FakeBus()
        p = Panel(bus, "b")
        p.power(False)
        p.power(True)
        self.assertEqual(bus.log, [("select", 7), ("cmd", b"\xae"), ("select", 7), ("cmd", b"\xaf")])

    def test_every_method_selects_its_own_channel_first(self):
        bus = FakeBus()
        a, b, s = Panel(bus, "a"), Panel(bus, "b"), Panel(bus, "strip")
        for p in (a, b, s):
            p.init()
        for p in (a, b, s):  # panels interleave on one bus; none may rely on the last select
            for act in (p.flush, lambda: p.set_contrast(0x11), lambda: p.power(False), p.init):
                bus.log.clear()
                if act == p.flush:
                    p.frame.px(0, 0)
                act()
                self.assertEqual(bus.log[0], ("select", p.channel))
                self.assertEqual(bus.log.count(("select", p.channel)), 1)
                self.assertEqual([e for e in bus.log if e[0] == "select"], [("select", p.channel)])


class FakeIO:
    """Stands in for os/fcntl/subprocess/time inside sbdisplay.bus and records the traffic."""

    def __init__(self):
        self.events = []
        self.os = mock.MagicMock(name="os")
        self.os.open.return_value = 42
        self.os.write.side_effect = self._write
        self.os.read.side_effect = lambda fd, n: b"\x00"
        self.fcntl = mock.MagicMock(name="fcntl")
        self.fcntl.ioctl.side_effect = lambda fd, req, arg: self.events.append(("addr", arg, req))
        self.subprocess = mock.MagicMock(name="subprocess")
        self.subprocess.SubprocessError = subprocess.SubprocessError     # real classes: bus.py catches them
        self.subprocess.TimeoutExpired = subprocess.TimeoutExpired
        self.time = mock.MagicMock(name="time")

    def _write(self, fd, buf):
        self.events.append(("write", bytes(buf)))
        return len(buf)

    def writes(self):
        return [e[1] for e in self.events if e[0] == "write"]

    def __enter__(self):
        self.patches = [mock.patch.object(busmod, n, getattr(self, n))
                        for n in ("os", "fcntl", "subprocess", "time")]
        for p in self.patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self.patches:
            p.stop()


class BusTests(unittest.TestCase):
    def test_opens_the_device_read_write(self):
        with FakeIO() as io:
            Bus("/dev/i2c-9")
            io.os.open.assert_called_once_with("/dev/i2c-9", io.os.O_RDWR)

    def test_default_path_is_i2c_1(self):
        with FakeIO() as io:
            Bus()
            self.assertEqual(io.os.open.call_args.args[0], "/dev/i2c-1")

    def test_a_missing_device_is_an_oserror_from_the_constructor(self):
        with FakeIO() as io:
            io.os.open.side_effect = FileNotFoundError(2, "No such file or directory")
            with self.assertRaises(OSError):
                Bus()

    def test_select_addresses_the_mux_and_writes_one_bit(self):
        for ch, byte in ((0, 0x01), (4, 0x10), (7, 0x80), (None, 0x00)):
            with FakeIO() as io:
                bus = Bus()
                bus.select(ch)
                self.assertEqual(io.events, [("addr", 0x70, 0x0703), ("write", bytes([byte]))])

    def test_select_refuses_a_channel_the_mux_does_not_have(self):
        with FakeIO() as io:
            bus = Bus()
            for ch in (-1, 8):
                with self.assertRaises(ValueError):
                    bus.select(ch)
            self.assertEqual(io.events, [])

    def test_command_is_one_write_of_00_then_every_byte(self):
        with FakeIO() as io:
            Bus().command(0xAE, 0xAF)
            self.assertEqual(io.events, [("addr", 0x3C, 0x0703), ("write", b"\x00\xAE\xAF")])

    def test_a_single_command_byte_is_one_write_too(self):
        with FakeIO() as io:
            Bus().command(0xAE)
            self.assertEqual(io.writes(), [b"\x00\xae"])

    def test_a_whole_init_sequence_is_one_write(self):
        with FakeIO() as io:
            Bus().command(*SQUARE_INIT)
            self.assertEqual(io.writes(), [b"\x00" + bytes(SQUARE_INIT)])

    def test_a_command_with_no_bytes_writes_nothing(self):
        with FakeIO() as io:
            Bus().command()
            self.assertEqual(io.events, [])

    def test_a_command_byte_outside_a_byte_is_refused_before_anything_is_written(self):
        with FakeIO() as io:
            with self.assertRaises(ValueError):
                Bus().command(0xAE, 256)
            self.assertEqual(io.writes(), [])

    def test_data_of_one_page_is_one_write_prefixed_0x40(self):
        with FakeIO() as io:
            payload = bytes(range(128))
            Bus().data(payload)
            self.assertEqual(io.events, [("addr", 0x3C, 0x0703), ("write", b"\x40" + payload)])

    def test_data_goes_out_in_chunks_of_up_to_1024_bytes_each_prefixed_0x40(self):
        payload = bytes(i % 251 for i in range(2600))
        with FakeIO() as io:
            Bus().data(payload)
            writes = io.writes()
        self.assertEqual([len(w) for w in writes], [1025, 1025, 553])
        self.assertTrue(all(w[0] == 0x40 for w in writes))
        self.assertEqual(b"".join(w[1:] for w in writes), payload)

    def test_data_of_exactly_1024_bytes_is_one_write(self):
        with FakeIO() as io:
            Bus().data(bytes(1024))
            self.assertEqual([len(w) for w in io.writes()], [1025])

    def test_data_accepts_bytearray_and_empty_data_writes_nothing(self):
        with FakeIO() as io:
            bus = Bus()
            bus.data(bytearray(b"\x01\x02"))
            self.assertEqual(io.writes(), [b"\x40\x01\x02"])
            io.events.clear()
            bus.data(b"")
            self.assertEqual(io.events, [])

    def test_a_short_write_is_an_error(self):
        with FakeIO() as io:
            io.os.write.side_effect = lambda fd, buf: len(buf) - 1
            with self.assertRaises(OSError):
                Bus().command(0xAE)

    def test_write_errors_propagate(self):
        with FakeIO() as io:
            io.os.write.side_effect = OSError(121, "Remote I/O error")
            with self.assertRaises(OSError) as cm:
                Bus().data(bytes(128))
            self.assertEqual(cm.exception.errno, 121)

    def test_reset_mux_pulses_gpio17_low_then_high(self):
        with FakeIO() as io:
            Bus().reset_mux()
            self.assertEqual(io.subprocess.run.call_args_list, [
                mock.call(["pinctrl", "set", "17", "op", "dl"], check=False, timeout=2),
                mock.call(["pinctrl", "set", "17", "op", "dh"], check=False, timeout=2),
            ])
            self.assertEqual(io.time.sleep.call_args_list, [mock.call(0.01), mock.call(0.01)])

    def test_reset_mux_without_pinctrl_still_returns(self):
        with FakeIO() as io:
            io.subprocess.run.side_effect = FileNotFoundError(2, "No such file or directory", "pinctrl")
            with self.assertLogs("sbdisplay.bus", level="WARNING"):
                self.assertEqual(Bus().reset_mux(), -1)    # -1: pinctrl could not be run at all

    def test_reset_mux_gives_pinctrl_two_seconds_and_a_hang_is_a_non_zero_status_not_a_crash(self):
        cmd = ["pinctrl", "set", "17", "op", "dl"]
        with FakeIO() as io:
            io.subprocess.run.side_effect = [subprocess.TimeoutExpired(cmd, 2), mock.Mock(returncode=0)]
            with self.assertLogs("sbdisplay.bus", level="WARNING"):
                self.assertEqual(Bus().reset_mux(), -1)
            self.assertEqual(io.subprocess.run.call_count, 2)          # the high step is still tried
            self.assertTrue(all(c.kwargs["timeout"] == 2 for c in io.subprocess.run.call_args_list))
        with FakeIO() as io:                                           # both hang
            io.subprocess.run.side_effect = subprocess.TimeoutExpired(cmd, 2)
            with self.assertLogs("sbdisplay.bus", level="WARNING"):
                self.assertEqual(Bus().reset_mux(), -1)
        with FakeIO() as io:                                           # any other subprocess error
            io.subprocess.run.side_effect = subprocess.SubprocessError("odd")
            with self.assertLogs("sbdisplay.bus", level="WARNING"):
                self.assertEqual(Bus().reset_mux(), -1)

    def test_reset_mux_returns_zero_when_pinctrl_did_both_steps(self):
        with FakeIO() as io:
            io.subprocess.run.return_value = mock.Mock(returncode=0)
            self.assertEqual(Bus().reset_mux(), 0)

    def test_reset_mux_returns_the_first_non_zero_exit_and_still_does_both_steps(self):
        with FakeIO() as io:      # a line left low would hold the mux in reset, so the high step is always tried
            io.subprocess.run.side_effect = [mock.Mock(returncode=1), mock.Mock(returncode=2)]
            self.assertEqual(Bus().reset_mux(), 1)
            self.assertEqual(io.subprocess.run.call_count, 2)
        with FakeIO() as io:
            io.subprocess.run.side_effect = [mock.Mock(returncode=0), mock.Mock(returncode=4)]
            self.assertEqual(Bus().reset_mux(), 4)

    def test_mux_present_reads_the_mux_control_register(self):
        with FakeIO() as io:
            self.assertTrue(Bus().mux_present())
            self.assertEqual(io.events, [("addr", 0x70, 0x0703)])
            io.os.read.assert_called_once_with(42, 1)

    def test_mux_present_is_false_when_the_mux_does_not_answer(self):
        with FakeIO() as io:
            io.os.read.side_effect = OSError(121, "Remote I/O error")
            self.assertFalse(Bus().mux_present())
        with FakeIO() as io:
            io.fcntl.ioctl.side_effect = OSError(16, "Device or resource busy")
            self.assertFalse(Bus().mux_present())

    def test_close_closes_the_device_once(self):
        with FakeIO() as io:
            bus = Bus()
            bus.close()
            bus.close()
            io.os.close.assert_called_once_with(42)


if __name__ == "__main__":
    unittest.main()
