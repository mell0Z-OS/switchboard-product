import unittest

from sbdisplay.fb import Frame, PortraitFrame


class FrameTests(unittest.TestCase):
    def test_px_sets_the_byte_in_page_order(self):
        f = Frame(128, 64)
        f.px(3, 10)
        # y=10 is page 1, bit 2; x=3 is column 3 of that page
        self.assertEqual(f.buf[128 + 3], 0x04)
        self.assertEqual(sum(1 for b in f.buf if b), 1)

    def test_buffer_is_one_bit_per_pixel(self):
        self.assertEqual(len(Frame(128, 64).buf), 1024)
        self.assertEqual(len(Frame(128, 32).buf), 512)

    def test_px_off_clears_the_bit(self):
        f = Frame(128, 64)
        f.px(3, 10)
        f.px(3, 11)
        f.px(3, 10, False)
        self.assertEqual(f.buf[128 + 3], 0x08)
        self.assertFalse(f.get(3, 10))
        self.assertTrue(f.get(3, 11))

    def test_get(self):
        f = Frame(128, 64)
        self.assertFalse(f.get(0, 0))
        f.px(127, 63)
        self.assertTrue(f.get(127, 63))
        self.assertEqual(f.buf[7 * 128 + 127], 0x80)

    def test_out_of_range_is_ignored(self):
        f = Frame(128, 64)
        for x, y in [(-1, 0), (0, -1), (128, 0), (0, 64), (128, 64), (1000, 1000), (-1000, -1000)]:
            f.px(x, y)
            f.px(x, y, False)
            self.assertFalse(f.get(x, y))
        self.assertFalse(any(f.buf))
        self.assertEqual(f.dirty_pages(), [])

    def test_a_new_frame_is_clean(self):
        self.assertEqual(Frame(128, 64).dirty_pages(), [])

    def test_dirty_pages_after_one_px_then_clean(self):
        f = Frame(128, 64)
        f.px(3, 10)
        self.assertEqual(f.dirty_pages(), [1])
        f.mark_clean()
        self.assertEqual(f.dirty_pages(), [])

    def test_dirty_pages_are_sorted_and_unique(self):
        f = Frame(128, 64)
        f.px(0, 63)
        f.px(1, 63)
        f.px(0, 0)
        f.px(5, 9)
        self.assertEqual(f.dirty_pages(), [0, 1, 7])

    def test_only_a_real_change_makes_a_page_dirty(self):
        f = Frame(128, 64)
        f.px(3, 10)
        f.mark_clean()
        f.px(3, 10)  # already on
        f.px(4, 10, False)  # already off
        self.assertEqual(f.dirty_pages(), [])
        f.px(3, 10, False)
        self.assertEqual(f.dirty_pages(), [1])

    def test_clear_dirties_only_pages_that_had_pixels(self):
        f = Frame(128, 64)
        f.px(0, 0)
        f.px(0, 24)
        f.mark_clean()
        f.clear()
        self.assertFalse(any(f.buf))
        self.assertEqual(f.dirty_pages(), [0, 3])
        f.mark_clean()
        f.clear()
        self.assertEqual(f.dirty_pages(), [])

    def test_mark_all_dirty(self):
        f = Frame(128, 64)
        f.mark_all_dirty()
        self.assertEqual(f.dirty_pages(), list(range(8)))
        f.mark_clean()
        self.assertEqual(f.dirty_pages(), [])

    def test_dirty_spans_run_from_the_first_to_the_last_changed_column_of_a_page(self):
        f = Frame(128, 64)
        f.px(10, 3)
        f.px(40, 5)
        self.assertEqual(f.dirty_spans(), [(0, 10, 40)])
        f.mark_clean()
        self.assertEqual(f.dirty_spans(), [])

    def test_a_new_frame_has_no_spans(self):
        self.assertEqual(Frame(128, 64).dirty_spans(), [])

    def test_dirty_spans_are_one_per_changed_page_in_page_order(self):
        f = Frame(128, 64)
        f.px(5, 63)
        f.px(100, 56)
        f.px(7, 0)
        f.px(3, 9)
        self.assertEqual(f.dirty_spans(), [(0, 7, 7), (1, 3, 3), (7, 5, 100)])
        self.assertEqual(f.dirty_pages(), [0, 1, 7])

    def test_setting_a_pixel_that_is_already_on_is_not_dirty(self):
        f = Frame(128, 64)
        f.px(10, 3)
        f.mark_clean()
        f.px(10, 3)
        f.px(11, 3, False)
        self.assertEqual(f.dirty_spans(), [])

    def test_a_pixel_put_back_as_the_panel_has_it_is_not_dirty(self):
        f = Frame(128, 64)
        f.px(10, 3)
        f.mark_clean()
        f.px(10, 3, False)
        f.px(60, 3)
        f.px(60, 3, False)
        self.assertEqual(f.dirty_spans(), [(0, 10, 10)])
        f.px(10, 3)
        self.assertEqual(f.dirty_spans(), [])

    def test_a_page_changed_end_to_end_is_the_full_width_span(self):
        f = Frame(128, 64)
        f.px(0, 20)
        f.px(127, 20)
        self.assertEqual(f.dirty_spans(), [(2, 0, 127)])

    def test_clear_dirties_the_span_of_what_was_on(self):
        f = Frame(128, 64)
        f.px(4, 0)
        f.px(9, 1)
        f.px(70, 24)
        f.mark_clean()
        f.clear()
        self.assertEqual(f.dirty_spans(), [(0, 4, 9), (3, 70, 70)])

    def test_mark_all_dirty_makes_every_page_a_full_width_span_even_if_unchanged(self):
        f = Frame(128, 64)
        f.mark_all_dirty()
        self.assertEqual(f.dirty_spans(), [(p, 0, 127) for p in range(8)])
        f.px(3, 10)
        self.assertEqual(f.dirty_spans(), [(p, 0, 127) for p in range(8)])
        f.mark_clean()
        self.assertEqual(f.dirty_spans(), [])

    def test_copy_from_copies_pixels_and_dirties_only_changed_pages(self):
        src, dst = Frame(128, 64), Frame(128, 64)
        src.px(10, 2)    # page 0
        src.px(20, 30)   # page 3
        dst.px(10, 2)    # page 0 already matches
        dst.px(50, 50)   # page 6 will be wiped
        dst.mark_clean()
        dst.copy_from(src)
        self.assertEqual(bytes(dst.buf), bytes(src.buf))
        self.assertEqual(dst.dirty_pages(), [3, 6])
        self.assertEqual(dst.dirty_spans(), [(3, 20, 20), (6, 50, 50)])

    def test_copy_from_keeps_earlier_dirty_pages(self):
        src, dst = Frame(128, 64), Frame(128, 64)
        dst.px(0, 0)     # changed since the last mark_clean, and src agrees
        src.px(0, 0)
        src.px(0, 30)    # page 3 is new
        dst.copy_from(src)
        self.assertEqual(dst.dirty_pages(), [0, 3])

    def test_copy_from_does_not_alias_the_source(self):
        src, dst = Frame(128, 64), Frame(128, 64)
        dst.copy_from(src)
        src.px(1, 1)
        self.assertFalse(dst.get(1, 1))

    def test_copy_from_rejects_a_frame_of_another_size(self):
        with self.assertRaises(ValueError):
            Frame(128, 64).copy_from(Frame(128, 32))
        with self.assertRaises(ValueError):
            Frame(128, 32).copy_from(PortraitFrame())

    def test_height_must_be_whole_pages(self):
        with self.assertRaises(ValueError):
            Frame(128, 12)


class PortraitFrameTests(unittest.TestCase):
    def test_logical_size_is_32_by_128_stored_as_128_by_32(self):
        f = PortraitFrame()
        self.assertEqual((f.w, f.h), (32, 128))
        self.assertEqual(len(f.buf), 128 * 32 // 8)

    def test_origin_lands_on_bit_0_of_byte_127(self):
        f = PortraitFrame()
        f.px(0, 0)  # X = 127 - 0, Y = 0
        self.assertEqual(f.buf[127], 0x01)
        self.assertEqual(sum(1 for b in f.buf if b), 1)

    def test_mapping_is_x_equals_127_minus_y_and_y_equals_x(self):
        f = PortraitFrame()
        f.px(5, 20)  # X = 107, Y = 5: page 0, bit 5
        self.assertEqual(f.buf[107], 0x20)
        g = PortraitFrame()
        g.px(31, 127)  # X = 0, Y = 31: page 3, bit 7
        self.assertEqual(g.buf[3 * 128 + 0], 0x80)

    def test_get_reads_back_the_logical_pixel(self):
        f = PortraitFrame()
        f.px(7, 99)
        self.assertTrue(f.get(7, 99))
        self.assertFalse(f.get(99 % 32, 7))
        f.px(7, 99, False)
        self.assertFalse(f.get(7, 99))

    def test_every_logical_pixel_is_a_distinct_stored_bit(self):
        f = PortraitFrame()
        for y in range(128):
            for x in range(32):
                f.px(x, y)
        self.assertEqual(bytes(f.buf), b"\xff" * 512)

    def test_out_of_range_is_ignored(self):
        f = PortraitFrame()
        for x, y in [(-1, 0), (0, -1), (32, 0), (0, 128), (127, 0), (0, 127 + 128)]:
            f.px(x, y)
            self.assertFalse(f.get(x, y))
        self.assertFalse(any(f.buf))
        self.assertEqual(f.dirty_pages(), [])

    def test_dirty_pages_follow_the_stored_pages(self):
        f = PortraitFrame()
        f.px(8, 0)  # Y = 8: stored page 1
        self.assertEqual(f.dirty_pages(), [1])
        f.px(31, 60)  # Y = 31: stored page 3
        self.assertEqual(f.dirty_pages(), [1, 3])

    def test_dirty_spans_are_in_stored_landscape_columns(self):
        f = PortraitFrame()
        f.px(0, 0)     # X = 127, Y = 0: page 0, column 127
        f.px(31, 127)  # X = 0, Y = 31: page 3, column 0
        f.px(5, 20)    # X = 107, Y = 5: page 0, column 107
        self.assertEqual(f.dirty_spans(), [(0, 107, 127), (3, 0, 0)])

    def test_mark_all_dirty_covers_the_four_stored_pages(self):
        f = PortraitFrame()
        f.mark_all_dirty()
        self.assertEqual(f.dirty_pages(), [0, 1, 2, 3])
        self.assertEqual(f.dirty_spans(), [(p, 0, 127) for p in range(4)])

    def test_copy_from_another_portrait_frame(self):
        src, dst = PortraitFrame(), PortraitFrame()
        src.px(3, 3)
        dst.copy_from(src)
        self.assertTrue(dst.get(3, 3))
        self.assertEqual(dst.dirty_pages(), [0])


if __name__ == "__main__":
    unittest.main()
