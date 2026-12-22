import unittest

from server import IMAGE_EXTENSIONS, lines_from_result


class OCRParserTests(unittest.TestCase):
    def test_supported_image_types_include_common_formats(self):
        self.assertTrue({".png", ".jpg", ".jpeg", ".tif", ".webp"}.issubset(IMAGE_EXTENSIONS))

    def test_recognized_lines_keep_text_confidence_and_location(self):
        lines = lines_from_result([
            ([[1, 2], [3, 2], [3, 5], [1, 5]], "测试文字", 0.97),
            ([[0, 0]], "", 0.1),
        ])

        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["text"], "测试文字")
        self.assertEqual(lines[0]["confidence"], 0.97)
        self.assertIsNotNone(lines[0]["polygon"])


if __name__ == "__main__":
    unittest.main()
