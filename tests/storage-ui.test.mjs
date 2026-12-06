import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBinaryBytes, mapStorageErrorText } from "../apps/web/dist/storage-ui.js";

test("Storage UI helpers format binary units and unknown values without fabricating 0 B", () => {
  assert.equal(formatBinaryBytes(null), "未知");
  assert.equal(formatBinaryBytes(undefined), "未知");
  assert.equal(formatBinaryBytes(NaN), "未知");
  assert.equal(formatBinaryBytes(-1), "未知");
  assert.equal(formatBinaryBytes(0), "0 B");
  assert.equal(formatBinaryBytes(512), "512 B");
  assert.equal(formatBinaryBytes(2048), "2.0 KiB");
  assert.equal(formatBinaryBytes(256 * 1024 ** 2), "256.0 MiB");
  assert.equal(formatBinaryBytes(20 * 1024 ** 3), "20.0 GiB");
  assert.equal(formatBinaryBytes(2 * 1024 ** 4), "2.00 TiB");
});

test("Storage UI maps stable error codes to distinct user-understandable Chinese messages", () => {
  const codes = [
    "STORAGE_UNAVAILABLE",
    "INVALID_STORAGE_PATH",
    "STORAGE_ACCESS_DENIED",
    "FILE_NOT_FOUND",
    "DIRECTORY_NOT_FOUND",
    "TARGET_ALREADY_EXISTS",
    "DIRECTORY_NOT_EMPTY",
    "PROTECTED_DIRECTORY",
    "UNSAFE_FILE_TYPE",
    "STORAGE_QUOTA_EXCEEDED",
    "DISK_SPACE_INSUFFICIENT",
    "FILE_TOO_LARGE",
    "UPLOAD_INTERRUPTED",
    "STORAGE_SCAN_FAILED",
    "STORAGE_PERMISSION_DENIED",
  ];
  const messages = new Set(codes.map((c) => mapStorageErrorText(c)));
  assert.equal(messages.size, codes.length, "Every Storage error code should have a distinct message");
});
