"""Immutable original-byte storage through a controller-bound directory FD.

No request paths, authentication, document approval, OCR or economic deduplication.
The directory capability must come from the independently admitted company map.
Same-UID filesystem enforcement is NOT asserted by these helpers.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import os
import re
import stat
import uuid

from .documents import require_id


class StorageError(RuntimeError):
    """Original storage refused or bytes failed integrity checks."""


class StorageOutcomeUnknown(StorageError):
    """Publication/durability did not conclude; reconcile, never overwrite."""


@dataclass(frozen=True)
class BlobRef:
    company_id: str
    sha256: str
    byte_count: int
    version: str = "sha256-v1"

    def __post_init__(self) -> None:
        require_id(self.company_id)
        if type(self.sha256) is not str or not re.fullmatch(r"[0-9a-f]{64}", self.sha256):
            raise StorageError("blob digest must be lowercase SHA256")
        if (type(self.byte_count) is not int or self.byte_count < 1 or
                type(self.version) is not str or self.version != "sha256-v1"):
            raise StorageError("explicit nonempty original/version required")

    @property
    def object_name(self) -> str:
        return "sha256-v1-" + self.sha256


@dataclass(frozen=True)
class ControllerNamespace:
    """Admitted server binding data, not authentication or a caller-selected path."""
    company_id: str
    directory_fd: int
    expected_device: int
    expected_inode: int
    maximum_bytes: int

    def __post_init__(self) -> None:
        require_id(self.company_id)
        for value in (self.directory_fd, self.expected_device, self.expected_inode):
            if type(value) is not int or value < 0:
                raise StorageError("controller directory identity must be explicit")
        if type(self.maximum_bytes) is not int or not 1 <= self.maximum_bytes <= 64 * 1024**2:
            raise StorageError("controller original-byte limit must be explicit and bounded")


class BlobStore:
    def __init__(self, namespace: ControllerNamespace):
        if not isinstance(namespace, ControllerNamespace):
            raise StorageError("controller namespace required")
        self._namespace = namespace
        self._check_directory()

    @property
    def company_id(self) -> str:
        """Server namespace binding, not caller authority or disclosure proof."""
        self._check_directory()
        return self._namespace.company_id

    def _check_directory(self) -> None:
        n = self._namespace
        try:
            info = os.fstat(n.directory_fd)
        except OSError as error:
            raise StorageError("company directory capability is unavailable") from error
        if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) != (n.expected_device, n.expected_inode):
            raise StorageError("company directory capability identity changed")

    def read(self, ref: BlobRef) -> bytes:
        """Integrity read after external authorization, not authorization by hash."""
        self._check_directory()
        n = self._namespace
        if not isinstance(ref, BlobRef) or ref.company_id != n.company_id:
            raise StorageError("blob does not belong to the bound company")
        if ref.byte_count > n.maximum_bytes:
            raise StorageError("original exceeds the admitted byte limit")
        try:
            fd = os.open(ref.object_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=n.directory_fd)
        except OSError as error:
            raise StorageError("original unavailable or unsafe") from error
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size != ref.byte_count:
                raise StorageError("original type or byte count changed")
            with os.fdopen(fd, "rb", closefd=False) as f:
                raw = f.read(n.maximum_bytes + 1)
            if len(raw) != ref.byte_count or hashlib.sha256(raw).hexdigest() != ref.sha256:
                raise StorageError("original stored bytes are corrupt")
            return raw
        finally:
            os.close(fd)

    def put(self, raw: bytes) -> BlobRef:
        """Publish immutable bytes without replacing an existing object.

        Identical-byte resubmission reuses only this blob. Submission history,
        retry authority, business idempotency and duplicate decisions are separate.
        An uncertain publication requires fresh admitted authority and reconciliation.
        """
        self._check_directory()
        n = self._namespace
        if type(raw) is not bytes or not 1 <= len(raw) <= n.maximum_bytes:
            raise StorageError("original must be bounded nonempty bytes")
        ref = BlobRef(n.company_id, hashlib.sha256(raw).hexdigest(), len(raw))
        try:
            os.stat(ref.object_name, dir_fd=n.directory_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            self.read(ref)
            try:
                os.fsync(n.directory_fd)
            except OSError as error:
                raise StorageOutcomeUnknown("existing original durability is unconfirmed") from error
            return ref
        name = ".pending-" + uuid.uuid4().hex
        fd = None
        identity = None
        try:
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=n.directory_fd)
            info = os.fstat(fd)
            identity = (info.st_dev, info.st_ino)
            with os.fdopen(fd, "wb", closefd=False) as f:
                f.write(raw)
                f.flush()
                os.fsync(fd)
            os.close(fd)
            fd = None
            self._check_directory()
            try:
                os.link(name, ref.object_name, src_dir_fd=n.directory_fd,
                        dst_dir_fd=n.directory_fd, follow_symlinks=False)
            except FileExistsError:
                # Another admitted operation may have published these exact bytes.
                self.read(ref)
            os.fsync(n.directory_fd)
        except StorageError:
            raise
        except (OSError, NotImplementedError) as error:
            raise StorageOutcomeUnknown("original publication did not conclude; reconcile exact digest") from error
        finally:
            if fd is not None:
                os.close(fd)
            if identity is not None:
                self._check_directory()
                published_info: os.stat_result | None
                try:
                    published_info = os.stat(name, dir_fd=n.directory_fd, follow_symlinks=False)
                except FileNotFoundError:
                    published_info = None
                if published_info is not None:
                    if (published_info.st_dev, published_info.st_ino) != identity:
                        raise StorageOutcomeUnknown("owned temporary original identity changed; retained")
                    try:
                        os.unlink(name, dir_fd=n.directory_fd)
                        os.fsync(n.directory_fd)
                    except OSError as error:
                        raise StorageOutcomeUnknown("temporary cleanup durability is unconfirmed") from error
        return ref


def detect_media(raw: bytes) -> str | None:
    """Header identification only, not document validity, OCR or approval.

    Unknown/HEIF input remains preservable original evidence; the workflow must
    expose unsupported format instead of silently treating it as an expense.
    """
    if type(raw) is not bytes:
        raise StorageError("media identification requires original bytes")
    if raw.startswith(b"%PDF-"):
        return "application/pdf"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    return None
