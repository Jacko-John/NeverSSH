"""Exercise same-worker revision conflicts with real files and deterministic commit gates."""
import base64
import errno
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import tracemalloc
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "remote"))
import file_ops

class FileCommitTests(unittest.TestCase):
    """Keep file mutations and every staged upload inside a temporary directory."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="neverssh-file-commit-")
        self.root = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def request(self, operation, **args):
        """Build a worker request without bypassing the real dispatch boundary."""
        return {"op": operation, "cwd": str(self.root), "maxFileBytes": 1024 * 1024,
                "maxTransferBytes": 8 * 1024 * 1024, "args": args}

    def test_read_recognizes_common_image_signatures_without_filename_hints(self):
        # These short signature samples exercise classification, not pixel decoding.
        signatures = (
            ("png", "image/png", b"\x89PNG\r\n\x1a\n"),
            ("jpeg", "image/jpeg", b"\xff\xd8\xff\xe0"),
            ("gif87", "image/gif", b"GIF87a"),
            ("gif89", "image/gif", b"GIF89a"),
            ("webp", "image/webp", b"RIFF\x10\x00\x00\x00WEBP"),
        )
        for name, mime_type, signature in signatures:
            with self.subTest(format=name):
                data = signature + b"\x00signature fixture"
                target = self.root / (name + ".txt")
                target.write_bytes(data)
                result = file_ops.dispatch(self.request("read", path=target.name))
                self.assertEqual(result, {
                    "kind": "image", "mimeType": mime_type,
                    "base64": base64.b64encode(data).decode("ascii"),
                    "path": str(target.resolve()), "size": len(data), "sha256": file_ops.digest(data),
                })

    def test_image_read_keeps_canonical_revision_and_ignores_text_pagination(self):
        data = b"\x89PNG\r\n\x1a\n\x00signature fixture"
        target = self.root / "image.data"
        alias = self.root / "image-alias"
        target.write_bytes(data)
        alias.symlink_to(target)
        result = file_ops.dispatch(self.request("read", path=alias.name, startLine=999,
                                               lineCount=1, maxBytes=1))
        self.assertEqual(result["kind"], "image")
        self.assertEqual(result["path"], str(target.resolve()))
        self.assertEqual(result["sha256"], file_ops.digest(data))
        self.assertEqual(base64.b64decode(result["base64"], validate=True), data)

    def test_image_reads_apply_the_full_file_byte_limit_before_encoding(self):
        target = self.root / "image"
        data = b"GIF89a" + b"\x00" * (1024 - 6)
        target.write_bytes(data)
        request = self.request("read", path=target.name)
        request["maxFileBytes"] = 1024
        self.assertEqual(file_ops.dispatch(request)["size"], 1024)
        target.write_bytes(data + b"x")
        with self.assertRaisesRegex(ValueError, "maxFileBytes"):
            file_ops.dispatch(request)

    def test_image_extensions_do_not_change_text_paging_or_accept_other_binary_formats(self):
        target = self.root / "actually-text.png"
        data = b"first\r\nsecond\r\nthird\r\n"
        target.write_bytes(data)
        result = file_ops.dispatch(self.request("read", path=target.name, startLine=2, lineCount=1))
        self.assertEqual(result["content"], "second\r\n")
        self.assertEqual((result["startLine"], result["endLine"], result["totalLines"]), (2, 2, 3))
        self.assertEqual(result["nextLine"], 3)
        self.assertTrue(result["truncated"])
        self.assertNotIn("kind", result)
        for name, content in (("other.jpg", b"\x00not an image"),
                              ("riff.webp", b"RIFF\x10\x00\x00\x00AVI \x00"),
                              ("short.png", b"\x89PNG\x00")):
            with self.subTest(path=name), self.assertRaisesRegex(ValueError, "Binary file"):
                (self.root / name).write_bytes(content)
                file_ops.dispatch(self.request("read", path=name))

    def test_image_reads_still_require_regular_files(self):
        directory = self.root / "directory.png"
        directory.mkdir()
        fifo = self.root / "fifo.jpg"
        os.mkfifo(fifo)
        for target in (directory, fifo):
            with self.subTest(path=target.name):
                descriptor = os.open(target, os.O_RDONLY | os.O_NONBLOCK)
                with patch.object(os, "open", return_value=descriptor), self.assertRaises((ValueError, IsADirectoryError)):
                    file_ops.dispatch(self.request("read", path=target.name))
                with self.assertRaises(OSError) as closed:
                    os.fstat(descriptor)
                self.assertEqual(closed.exception.errno, errno.EBADF)

    def test_paging_a_line_dense_file_keeps_memory_proportional_to_its_bytes(self):
        size = 2 * 1024 * 1024
        (self.root / "blank-lines.txt").write_bytes(b"\n" * size)
        request = self.request("read", path="blank-lines.txt", startLine=2, lineCount=2)
        request["maxFileBytes"] = size
        tracemalloc.start()
        try:
            result = file_ops.dispatch(request)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(result["content"], "\n\n")
        self.assertEqual(result["totalLines"], size)
        self.assertEqual(result["nextLine"], 4)
        self.assertLess(peak, 4 * size)

    def test_text_pages_must_fit_in_full_and_budget_counts_encoded_line_endings(self):
        # Four CRLF lines are exactly 256 KiB in UTF-8. The empty fifth line adds one byte.
        line = "é" * 32767 + "\r\n"
        target = self.root / "pages.txt"
        target.write_bytes(("header\n" + line * 4 + "\ntail").encode("utf-8"))
        for args in ({}, {"lineCount": 6}, {"lineCount": 100}):
            with self.subTest(args=args), self.assertRaisesRegex(ValueError, r"Whole-file read exceeds 256 KiB \([^,]+, 7 lines\).*offset and limit"):
                file_ops.dispatch(self.request("read", path=target.name, startLine=2, **args))
        with self.assertRaisesRegex(ValueError, r"file is [^,]+, 7 lines.*narrower range.*rg through bash"):
            file_ops.dispatch(self.request("read", path=target.name, startLine=2, lineCount=5))

        page = file_ops.dispatch(self.request("read", path=target.name, startLine=2, lineCount=4))
        self.assertEqual(page["content"], line * 4)
        self.assertEqual((page["endLine"], page["nextLine"], page["totalLines"]), (5, 6, 7))
        self.assertTrue(page["truncated"])
        tail = file_ops.dispatch(self.request("read", path=target.name, startLine=6))
        self.assertEqual(tail["content"], "\ntail")
        self.assertFalse(tail["truncated"])

        target.write_bytes(("header\n" + line * 4).encode("utf-8"))
        exact = file_ops.dispatch(self.request("read", path=target.name, startLine=2))
        self.assertEqual(exact["content"], line * 4)
        self.assertFalse(exact["truncated"])

    def test_one_oversized_line_in_a_subset_also_returns_the_range_error(self):
        target = self.root / "long-line.txt"
        target.write_bytes(b"header\n" + b"x" * (256 * 1024) + b"\nlast\n")
        with self.assertRaisesRegex(ValueError, r"file is [^,]+, 3 lines.*narrower range.*rg through bash"):
            file_ops.dispatch(self.request("read", path=target.name, startLine=2, lineCount=1))

    def test_pdf_paths_and_pdf_headers_are_refused_as_binary(self):
        for name, data in (("report.PDF", b"plain-looking bytes"),
                           ("report.txt", b"%PDF-1.4\n1 0 obj\n"),
                           ("report", b" \r\n%PDF-1.7\n"),
                           ("misnamed.ipynb", b"%PDF-1.4\n")):
            with self.subTest(name=name):
                (self.root / name).write_bytes(data)
                with self.assertRaisesRegex(ValueError, r"Binary file \(\.pdf\).*bash"):
                    file_ops.dispatch(self.request("read", path=name))
                with self.assertRaisesRegex(ValueError, r'use transfer\(direction="upload", overwrite=true\)'):
                    file_ops.dispatch(self.request("write", path=name, base64="YQ=="))

    def test_image_signature_still_wins_over_pdf_extension(self):
        data = b"GIF89a\x00test"
        (self.root / "image.pdf").write_bytes(data)
        result = file_ops.dispatch(self.request("read", path="image.pdf"))
        self.assertEqual(result["mimeType"], "image/gif")
        self.assertEqual(base64.b64decode(result["base64"]), data)

    def test_edit_previews_show_the_difference_inside_a_large_unique_match(self):
        target = self.root / "preview.txt"
        for prefix in ("context\n" * 20, "x" * 800):
            with self.subTest(prefix=prefix[:8]):
                old = prefix + "before" + "\nsuffix" * 20
                new = prefix + "after" + "\nsuffix" * 20
                target.write_text(old)
                result = file_ops.dispatch(self.request("edit", path=target.name, oldText=old, newText=new))
                lines = result["preview"]["lines"]
                self.assertTrue(any("after" in line["text"] for line in lines))
                self.assertLessEqual(len(lines), 5)

    def test_deleting_the_whole_file_returns_an_empty_preview(self):
        target = self.root / "empty.txt"
        target.write_bytes(b"remove me")
        result = file_ops.dispatch(self.request("edit", path=target.name, oldText="remove me", newText=""))
        self.assertEqual(result["preview"], {"lines": [], "truncated": False})
        self.assertEqual(target.read_bytes(), b"")

    def test_concurrent_edit_write_and_upload_recheck_the_revision_after_admission(self):
        # Pause the first writer after its final hash check, exposing the original lost-update window.
        for operation in ("edit", "write", "commit_upload"):
            with self.subTest(operation=operation):
                target = self.root / (operation + ".txt")
                alias = self.root / (operation + "-alias.txt")
                target.write_bytes(b"left right")
                alias.symlink_to(target)
                revision = file_ops.digest(target.read_bytes())
                first = self.request("edit", path=str(target), oldText="left", newText="first", expectedSha256=revision)
                if operation == "edit":
                    second = self.request("edit", path=str(alias), oldText="right", newText="second", expectedSha256=revision)
                elif operation == "write":
                    second = self.request("write", path=str(alias), base64=base64.b64encode(b"second").decode("ascii"),
                                          expectedSha256=revision)
                else:
                    staged = self.root / (operation + ".staged")
                    staged.write_bytes(b"second")
                    second = self.request("commit_upload", path=str(alias), temporary=str(staged), overwrite=True,
                                          sha256=file_ops.digest(b"second"), expectedSha256=revision)

                entered_commit = threading.Event()
                release_commit = threading.Event()
                second_admitted = threading.Event()
                results = []
                errors = []
                original_replace = file_ops.os.replace
                original_lock = file_ops.mutation_lock

                def gated_replace(source, destination):
                    """Hold only the first mutation between validation and its actual atomic rename."""
                    if threading.current_thread().name == "first-writer":
                        entered_commit.set()
                        if not release_commit.wait(5):
                            raise TimeoutError("First writer was not released")
                    return original_replace(source, destination)

                def observed_lock(filename):
                    """Confirm that the second thread has reached admission before releasing the first."""
                    if threading.current_thread().name == "second-writer":
                        second_admitted.set()
                    return original_lock(filename)

                def invoke(request):
                    """Capture both outcomes so a background exception cannot pass the regression test."""
                    try:
                        results.append(file_ops.dispatch(request))
                    except Exception as error:
                        errors.append(error)

                first_thread = threading.Thread(target=invoke, args=(first,), name="first-writer")
                second_thread = threading.Thread(target=invoke, args=(second,), name="second-writer")
                with patch.object(file_ops.os, "replace", gated_replace), patch.object(file_ops, "mutation_lock", observed_lock):
                    try:
                        first_thread.start()
                        self.assertTrue(entered_commit.wait(5))
                        second_thread.start()
                        self.assertTrue(second_admitted.wait(5))
                    finally:
                        release_commit.set()
                        first_thread.join(5)
                        if second_thread.ident is not None:
                            second_thread.join(5)

                self.assertFalse(first_thread.is_alive())
                self.assertFalse(second_thread.is_alive())
                self.assertEqual(len(results), 1)
                self.assertEqual(len(errors), 1)
                self.assertIsInstance(errors[0], ValueError)
                self.assertIn("Content conflict", str(errors[0]))
                self.assertEqual(target.read_bytes(), b"first right")
                self.assertTrue(alias.is_symlink())
                self.assertFalse(list(self.root.glob("*.staged")))

    def test_upload_create_if_absent_preserves_a_concurrent_creation(self):
        target = self.root / "target"
        staged = self.root / "upload.staged"
        target.write_bytes(b"concurrent writer")
        staged.write_bytes(b"upload")
        request = self.request("commit_upload", path=str(target), temporary=str(staged), overwrite=False,
                               sha256=file_ops.digest(b"upload"))
        with self.assertRaises(FileExistsError):
            file_ops.dispatch(request)
        self.assertEqual(target.read_bytes(), b"concurrent writer")
        self.assertFalse(staged.exists())

    def test_upload_verifies_staged_bytes_before_replacing_the_target(self):
        target = self.root / "target"
        staged = self.root / "upload.staged"
        target.write_bytes(b"original")
        staged.write_bytes(b"incomplete")
        request = self.request("commit_upload", path=str(target), temporary=str(staged), overwrite=True,
                               sha256=file_ops.digest(b"upload"))
        with self.assertRaisesRegex(ValueError, "verification failed"):
            file_ops.dispatch(request)
        self.assertEqual(target.read_bytes(), b"original")
        self.assertFalse(staged.exists())

    def test_transfer_stat_rejects_nonregular_files_and_their_aliases(self):
        directory = self.root / "directory"
        directory.mkdir()
        fifo = self.root / "fifo"
        os.mkfifo(fifo)
        for target in (directory, fifo):
            alias = self.root / (target.name + "-alias")
            alias.symlink_to(target)
            for path in (target, alias):
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, "regular file"):
                    file_ops.dispatch(self.request("stat", path=str(path)))

    def test_transfer_stat_keeps_the_canonical_target_of_a_dangling_alias(self):
        target = self.root / "missing-parent/target"
        alias = self.root / "alias"
        alias.symlink_to(target)

        result = file_ops.dispatch(self.request("stat", path=str(alias)))

        self.assertFalse(result["exists"])
        self.assertEqual(result["path"], str(target.resolve()))

    def test_upload_preflight_returns_the_digest_and_canonical_path_of_a_regular_file(self):
        target = self.root / "target"
        target.write_bytes(b"contents")
        alias = self.root / "alias"
        alias.symlink_to(target)

        result = file_ops.dispatch(self.request("prepare_upload", path=str(alias), checkRevision=True))

        self.assertEqual(result["path"], str(target.resolve()))
        self.assertEqual(result["sha256"], file_ops.digest(b"contents"))

    def test_transfers_require_the_inspected_canonical_target(self):
        first = self.root / "first"
        second = self.root / "second"
        first.write_bytes(b"first")
        second.write_bytes(b"second")
        for operation in ("stat", "prepare_upload"):
            with self.subTest(operation=operation), self.assertRaisesRegex(ValueError, "target changed after inspection"):
                file_ops.dispatch(self.request(operation, path=str(second), expectedPath=str(first)))
        temporary = self.root / "upload.staged"
        temporary.write_bytes(b"replacement")
        with self.assertRaisesRegex(ValueError, "target changed after inspection"):
            file_ops.dispatch(self.request("commit_upload", path=str(second), expectedPath=str(first),
                                           temporary=str(temporary), overwrite=True,
                                           sha256=file_ops.digest(b"replacement")))
        self.assertEqual(first.read_bytes(), b"first")
        self.assertEqual(second.read_bytes(), b"second")
        self.assertFalse(temporary.exists())

    def test_content_and_digest_observe_actual_bytes_when_descriptor_size_is_stale(self):
        data = b"ab" * (128 * 1024)
        target = self.root / "growing.txt"
        target.write_bytes(data)
        # Some regular files expose zero size even though reads return data.
        info = SimpleNamespace(st_mode=target.stat().st_mode, st_size=0)
        with patch.object(file_ops.os, "fstat", return_value=info):
            self.assertEqual(file_ops.load_bytes(target, len(data))[0], data)
            self.assertEqual(file_ops.file_digest(target, len(data)), (len(data), file_ops.digest(data)))
            for reader in (file_ops.load_bytes, file_ops.file_digest):
                with self.subTest(reader=reader), self.assertRaisesRegex(ValueError, "grew beyond maxFileBytes"):
                    reader(target, len(data) - 1)

    def test_hashing_a_transfer_keeps_only_a_bounded_part_of_the_file_in_memory(self):
        size = 4 * 1024 * 1024
        target = self.root / "large.bin"
        target.write_bytes(b"z" * size)
        request = self.request("prepare_upload", path=target.name, checkRevision=True)
        request["maxTransferBytes"] = size
        tracemalloc.start()
        try:
            result = file_ops.dispatch(request)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertEqual(result["sha256"], file_ops.digest(target.read_bytes()))
        self.assertLess(peak, size // 2)

    def test_upload_commit_and_revision_check_apply_the_transfer_limit(self):
        target = self.root / "large-target"
        staged = self.root / "upload.staged"
        original = b"a" * (2 * 1024 * 1024)
        updated = b"b" * len(original)
        target.write_bytes(original)
        staged.write_bytes(updated)
        request = self.request("commit_upload", path=str(target), temporary=str(staged),
                               sha256=file_ops.digest(updated), expectedSha256=file_ops.digest(original))
        request["maxTransferBytes"] = len(updated)
        result = file_ops.dispatch(request)
        self.assertEqual(result["bytesWritten"], len(updated))
        self.assertEqual(result["sha256"], file_ops.digest(updated))
        self.assertEqual(target.read_bytes(), updated)
        self.assertFalse(staged.exists())

        staged.write_bytes(updated + b"x")
        request["args"]["sha256"] = file_ops.digest(updated + b"x")
        request["args"]["expectedSha256"] = file_ops.digest(updated)
        with self.assertRaisesRegex(ValueError, "maxTransferBytes"):
            file_ops.dispatch(request)
        self.assertFalse(staged.exists())
        self.assertEqual(target.read_bytes(), updated)

        # The same target still exceeds the independent content-reading budget.
        with self.assertRaisesRegex(ValueError, "maxFileBytes"):
            file_ops.dispatch(self.request("read", path=str(target)))

        preflight = self.request("prepare_upload", path=str(target), checkRevision=True)
        preflight["maxTransferBytes"] = len(updated) - 1
        with self.assertRaisesRegex(ValueError, "maxTransferBytes"):
            file_ops.dispatch(preflight)

    def test_cancelling_transfer_verification_preserves_the_destination(self):
        target = self.root / "target"
        staged = self.root / "upload.staged"
        target.write_bytes(b"original")
        data = b"z" * (2 * file_ops.FILE_BLOCK_BYTES)
        staged.write_bytes(data)
        request = self.request("commit_upload", path=str(target), temporary=str(staged),
                               sha256=file_ops.digest(data), overwrite=True)
        cancelled = threading.Event()
        request["_cancel_event"] = cancelled
        chunks = file_ops.bounded_chunks

        def cancel_after_first_chunk(*args, **kwargs):
            for chunk in chunks(*args, **kwargs):
                yield chunk
                cancelled.set()

        with patch.object(file_ops, "bounded_chunks", cancel_after_first_chunk):
            with self.assertRaisesRegex(ValueError, "Transfer cancelled"):
                file_ops.dispatch(request)
        self.assertFalse(staged.exists())
        self.assertEqual(target.read_bytes(), b"original")

    def test_upload_cannot_replace_a_nonregular_destination(self):
        target = self.root / "target"
        os.mkfifo(target)
        staged = self.root / "upload.staged"
        staged.write_bytes(b"upload")

        with self.assertRaisesRegex(ValueError, "regular file"):
            file_ops.dispatch(self.request("commit_upload", path=str(target), temporary=str(staged),
                                           overwrite=True, sha256=file_ops.digest(b"upload")))

        self.assertTrue(stat.S_ISFIFO(target.lstat().st_mode))
        self.assertFalse(staged.exists())

    def test_upload_rejects_symlinked_staging_files_without_moving_their_targets(self):
        source = self.root / "source"
        source.write_bytes(b"upload")
        for overwrite in (False, True):
            with self.subTest(overwrite=overwrite):
                target = self.root / ("target-%s" % overwrite)
                if overwrite:
                    target.write_bytes(b"original")
                staged = self.root / ("upload-%s.staged" % overwrite)
                staged.symlink_to(source)

                with self.assertRaisesRegex(ValueError, "regular file"):
                    file_ops.dispatch(self.request("commit_upload", path=str(target), temporary=str(staged),
                                                   overwrite=overwrite, sha256=file_ops.digest(b"upload")))

                self.assertFalse(os.path.lexists(staged))
                self.assertEqual(source.read_bytes(), b"upload")
                if overwrite:
                    self.assertEqual(target.read_bytes(), b"original")
                else:
                    self.assertFalse(os.path.lexists(target))

    def test_upload_cleans_a_broken_staging_symlink_after_rejecting_it(self):
        target = self.root / "target"
        staged = self.root / "upload.staged"
        staged.symlink_to(self.root / "absent")

        with self.assertRaisesRegex(ValueError, "regular file"):
            file_ops.dispatch(self.request("commit_upload", path=str(target), temporary=str(staged),
                                           overwrite=True, sha256=file_ops.digest(b"upload")))

        self.assertFalse(os.path.lexists(staged))
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
