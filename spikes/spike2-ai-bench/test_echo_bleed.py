#!/usr/bin/env python3
"""Unit tests for Spike 2 Echo Bleed deduplication (>= 5 words, >= 70% overlap)
and strict Stage 1 Gemini segment ID validation.
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from pipeline import (
    SPEAKER_MIC,
    SPEAKER_SYS,
    SegmentMeta,
    TranscribedSegment,
    merge_and_deduplicate,
    validate_transcription_response,
)


class TestEchoBleedDeduplication(unittest.TestCase):
    def test_four_word_mic_overlapping_100_percent_is_kept(self) -> None:
        sys_segs = [
            (
                SegmentMeta(id="sys_001", start_ms=10_000, end_ms=16_000),
                "Vâng đúng rồi ạ, hôm nay họp backend",
            )
        ]
        mic_segs = [
            (
                SegmentMeta(id="mic_001", start_ms=10_200, end_ms=12_500),
                "Vâng đúng rồi ạ",  # 4 words, 100% token overlap -> MUST KEEP
            )
        ]

        merged = merge_and_deduplicate(mic_segs, sys_segs)
        self.assertEqual(len(merged), 2)
        self.assertTrue(any(u.id == "mic_001" and u.speaker == SPEAKER_MIC for u in merged))

    def test_five_word_mic_overlapping_80_percent_is_removed(self) -> None:
        sys_segs = [
            (
                SegmentMeta(id="sys_001", start_ms=10_000, end_ms=16_000),
                "Chúng ta sẽ deploy API lên production ngay hôm nay",
            )
        ]
        mic_segs = [
            (
                SegmentMeta(id="mic_001", start_ms=10_300, end_ms=15_000),
                # 5 words, 4/5 = 80% >= 70% -> MUST REMOVE
                "Chúng ta sẽ deploy dịch",
            )
        ]

        merged = merge_and_deduplicate(mic_segs, sys_segs)
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0].id, "sys_001")
        self.assertEqual(merged[0].speaker, SPEAKER_SYS)

    def test_five_word_mic_overlapping_60_percent_is_kept(self) -> None:
        sys_segs = [
            (
                SegmentMeta(id="sys_001", start_ms=10_000, end_ms=16_000),
                "Chúng ta sẽ deploy API lên production",
            )
        ]
        mic_segs = [
            (
                SegmentMeta(id="mic_001", start_ms=10_200, end_ms=15_000),
                # 5 words, 3/5 = 60% < 70% -> MUST KEEP
                "Chúng ta kiểm tra deploy",
            )
        ]

        merged = merge_and_deduplicate(mic_segs, sys_segs)
        self.assertEqual(len(merged), 2)
        self.assertTrue(any(u.id == "mic_001" and u.speaker == SPEAKER_MIC for u in merged))

    def test_non_overlapping_five_word_mic_is_kept(self) -> None:
        sys_segs = [
            (
                SegmentMeta(id="sys_001", start_ms=1_000, end_ms=5_000),
                "Hôm nay kiểm tra kiến trúc hệ thống",
            )
        ]
        mic_segs = [
            (
                SegmentMeta(id="mic_001", start_ms=10_000, end_ms=14_000),
                "Hôm nay kiểm tra kiến trúc hệ thống",
            )
        ]

        merged = merge_and_deduplicate(mic_segs, sys_segs)
        self.assertEqual(len(merged), 2)
        self.assertEqual([u.id for u in merged], ["sys_001", "mic_001"])


class TestStage1IdValidator(unittest.TestCase):
    def test_valid_response_reordered_to_match_expected(self) -> None:
        expected = [
            SegmentMeta(id="mic_001", start_ms=0, end_ms=12_000),
            SegmentMeta(id="mic_002", start_ms=15_000, end_ms=28_000),
        ]
        got = [
            {"id": "mic_002", "text": "Second utterance"},
            {"id": "mic_001", "text": "First utterance"},
        ]
        validated = validate_transcription_response(expected, got)
        self.assertEqual(
            validated,
            [
                TranscribedSegment(id="mic_001", text="First utterance"),
                TranscribedSegment(id="mic_002", text="Second utterance"),
            ],
        )

    def test_missing_id_raises(self) -> None:
        expected = [
            SegmentMeta(id="sys_001", start_ms=0, end_ms=10_000),
            SegmentMeta(id="sys_002", start_ms=11_000, end_ms=21_000),
        ]
        got = [{"id": "sys_001", "text": "Only one"}]
        with self.assertRaisesRegex(ValueError, "Missing"):
            validate_transcription_response(expected, got)

    def test_duplicate_id_raises(self) -> None:
        expected = [
            SegmentMeta(id="sys_001", start_ms=0, end_ms=10_000),
            SegmentMeta(id="sys_002", start_ms=11_000, end_ms=21_000),
        ]
        got = [
            {"id": "sys_001", "text": "A"},
            {"id": "sys_001", "text": "A dup"},
            {"id": "sys_002", "text": "B"},
        ]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            validate_transcription_response(expected, got)

    def test_unknown_extra_id_raises(self) -> None:
        expected = [SegmentMeta(id="mic_001", start_ms=0, end_ms=10_000)]
        got = [
            {"id": "mic_001", "text": "Known"},
            {"id": "mic_999", "text": "Hallucinated"},
        ]
        with self.assertRaisesRegex(ValueError, "Unexpected"):
            validate_transcription_response(expected, got)


if __name__ == "__main__":
    unittest.main()
