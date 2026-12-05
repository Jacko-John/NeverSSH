/** Embed remote sources locally and bind their manifest to the server and protocol versions. */
import { createHash } from "node:crypto";
import archiveSource from "./archive.py" with { type: "text" };
import buildCacheSource from "./build_cache.py" with { type: "text" };
import fileOpsSource from "./file_ops.py" with { type: "text" };
import helperPoolSource from "./helper_pool.py" with { type: "text" };
import helperSource from "./helper.py" with { type: "text" };
import readFormatsSource from "./read_formats.py" with { type: "text" };
import workerSource from "./worker.py" with { type: "text" };
import workspaceSource from "./workspace.py" with { type: "text" };

export const SERVER_VERSION = "0.10.0";
export const PROTOCOL_VERSION = 4;
export const MIN_PYTHON = "3.8";
export const ARCHIVE_FORMAT = 1;

/** Sources are immutable and content-addressed; any change creates a new remote build. */
export const BUILD_SOURCES = {
  "archive.py": archiveSource,
  "build_cache.py": buildCacheSource,
  "file_ops.py": fileOpsSource,
  "helper_pool.py": helperPoolSource,
  "helper.py": helperSource,
  "read_formats.py": readFormatsSource,
  "worker.py": workerSource,
  "workspace.py": workspaceSource,
};

export const SOURCE_HASHES = Object.fromEntries(
  Object.entries(BUILD_SOURCES).map(([name, source]) => [name, createHash("sha256").update(source).digest("hex")]),
);

export const BUILD_ID = createHash("sha256").update(JSON.stringify({
  protocol: PROTOCOL_VERSION, minPython: MIN_PYTHON, archiveFormat: ARCHIVE_FORMAT, sources: SOURCE_HASHES,
})).digest("hex");

export const BUILD_MANIFEST = {
  format: 1,
  build_id: BUILD_ID,
  protocol: PROTOCOL_VERSION,
  min_python: MIN_PYTHON,
  archive_format: ARCHIVE_FORMAT,
  server_version: SERVER_VERSION,
  sources: SOURCE_HASHES,
};
