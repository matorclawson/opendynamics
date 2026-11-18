"""Synthetic owned-directory byte storage; no customer or OCR fixtures."""
from dataclasses import replace
import os
import hashlib
import stat
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from zeoerp.media import BlobStore, ControllerNamespace, StorageError, StorageOutcomeUnknown, detect_media


class OriginalStorageScenarios(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.a = self.root / "company-a"
        self.b = self.root / "company-b"
        self.a.mkdir()
        self.b.mkdir()
        self.afd = os.open(self.a, os.O_RDONLY | os.O_DIRECTORY)
        self.bfd = os.open(self.b, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.afd)
        self.addCleanup(os.close, self.bfd)
        self.ns = self.namespace("a", self.afd)
        self.store = BlobStore(self.ns)

    def namespace(self, company, fd):
        st = os.fstat(fd)
        return ControllerNamespace(company, fd, st.st_dev, st.st_ino, 1024)

    def test_same_bytes_reuse_only_one_blob_without_leaving_a_partial(self):
        raw = b"independently authored synthetic original\n"
        first = self.store.put(raw)
        second = self.store.put(raw)
        self.assertEqual(first, second)
        self.assertEqual(self.store.read(first), raw)
        self.assertEqual({p.name for p in self.a.iterdir()}, {first.object_name})
        self.assertEqual((self.a / first.object_name).stat().st_mode & 0o777, 0o600)

    def test_existing_corrupt_original_is_not_overwritten(self):
        raw = b"synthetic original"
        ref = self.store.put(raw)
        (self.a / ref.object_name).write_bytes(b"corrupt original!!")
        before = (self.a / ref.object_name).read_bytes()
        with self.assertRaises(StorageError):
            self.store.read(ref)
        with self.assertRaises(StorageError):
            self.store.put(raw)
        self.assertEqual((self.a / ref.object_name).read_bytes(), before)

    def test_same_hash_in_other_company_does_not_authorize_cross_company_read(self):
        raw = b"same synthetic bytes"
        first = self.store.put(raw)
        foreign = BlobStore(self.namespace("b", self.bfd))
        second = foreign.put(raw)
        self.assertEqual(first.sha256, second.sha256)
        with self.assertRaises(StorageError):
            foreign.read(first)
        with self.assertRaises(StorageError):
            self.store.read(second)

    def test_symlink_object_is_refused_without_reading_or_replacing_its_target(self):
        raw = b"synthetic original"
        ref = self.store.put(raw)
        (self.a / ref.object_name).unlink()
        target = self.root / "outside-namespace"
        target.write_bytes(raw)
        (self.a / ref.object_name).symlink_to(target)
        with self.assertRaises(StorageError):
            self.store.read(ref)
        with self.assertRaises(StorageError):
            self.store.put(raw)
        self.assertTrue((self.a / ref.object_name).is_symlink())
        self.assertEqual(target.read_bytes(), raw)

    def test_failure_before_publication_exposes_no_complete_original(self):
        with patch("zeoerp.media.os.link", side_effect=OSError("synthetic interruption")):
            with self.assertRaises(StorageOutcomeUnknown):
                self.store.put(b"new synthetic original")
        self.assertEqual(list(self.a.iterdir()), [])

    def test_interruption_after_link_reconciles_without_replacing_original(self):
        real_sync = os.fsync
        count = 0
        def interrupt(fd):
            nonlocal count
            count += 1
            if count == 2:
                raise OSError("synthetic publication directory sync interruption")
            return real_sync(fd)
        raw = b"synthetic original for recovery"
        with patch("zeoerp.media.os.fsync", side_effect=interrupt):
            with self.assertRaises(StorageOutcomeUnknown):
                self.store.put(raw)
        objects = list(self.a.iterdir())
        self.assertEqual(len(objects), 1)
        inode = objects[0].stat().st_ino
        ref = self.store.put(raw)
        self.assertEqual((self.a / ref.object_name).stat().st_ino, inode)
        self.assertEqual(self.store.read(ref), raw)

    def test_wrong_directory_identity_and_oversized_input_refuse(self):
        with self.assertRaises(StorageError):
            BlobStore(replace(self.ns, expected_inode=self.ns.expected_inode + 1))
        for raw in (b"", b"x" * 1025, "not bytes"):
            with self.subTest(kind=type(raw).__name__), self.assertRaises(StorageError):
                self.store.put(raw)
        self.assertEqual(list(self.a.iterdir()), [])

    def test_header_detection_is_distinct_from_document_review_or_validity(self):
        self.assertEqual(detect_media(b"%PDF-1.4\nsynthetic"), "application/pdf")
        self.assertEqual(detect_media(b"\xff\xd8\xffsynthetic"), "image/jpeg")
        self.assertEqual(detect_media(b"\x89PNG\r\n\x1a\nsynthetic"), "image/png")
        unsupported = b"\x00\x00\x00\x18ftypheic synthetic"
        self.assertIsNone(detect_media(unsupported))
        ref = self.store.put(unsupported)
        self.assertEqual(self.store.read(ref), unsupported)


    def test_fifo_direct_read_and_existing_put_refuse_with_bounded_child(self):
        raw = b"synthetic FIFO refusal control"
        digest = hashlib.sha256(raw).hexdigest()
        fifo = self.a / ("sha256-v1-"+digest)
        os.mkfifo(fifo, 0o600)
        sentinel = self.root / "unrelated-sentinel"
        sentinel.write_bytes(b"unchanged sentinel")
        # A regression must fail this case within2s, never leave the suite
        # blocked in open(). Every timeout kills/reaps only this exact child.
        worker = r"""
import hashlib,os,sys
from zeoerp.media import BlobRef,BlobStore,ControllerNamespace,StorageError
raw=b"synthetic FIFO refusal control"
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY)
try:
 st=os.fstat(fd)
 store=BlobStore(ControllerNamespace("a",fd,st.st_dev,st.st_ino,1024))
 try:
  if sys.argv[2]=="read": store.read(BlobRef("a",hashlib.sha256(raw).hexdigest(),len(raw)))
  else: store.put(raw)
 except StorageError: pass
 else: raise AssertionError("FIFO accepted")
finally: os.close(fd)
"""
        for operation in ("read", "put"):
            with self.subTest(operation=operation):
                result = subprocess.run([sys.executable, "-S", "-B", "-c", worker, str(self.a), operation],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=2, check=False)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                self.assertTrue(stat.S_ISFIFO(fifo.lstat().st_mode))
                self.assertEqual(sentinel.read_bytes(), b"unchanged sentinel")
        regular = self.store.put(b"regular positive control after FIFO refusal")
        self.assertEqual(self.store.read(regular), b"regular positive control after FIFO refusal")


if __name__ == "__main__":
    unittest.main()
