import unittest

from server import AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, timecode


class MediaTranscriberTests(unittest.TestCase):
    def test_audio_and_video_extensions_are_separated(self):
        self.assertIn(".wav", AUDIO_EXTENSIONS)
        self.assertIn(".mp3", AUDIO_EXTENSIONS)
        self.assertIn(".mp4", VIDEO_EXTENSIONS)

    def test_timecode_preserves_milliseconds(self):
        self.assertEqual(timecode(3723.456), "01:02:03.456")


if __name__ == "__main__":
    unittest.main()
