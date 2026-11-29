# Harden project file tools

Status: ready-for-agent
Type: task
Blocked by: 02
Spec: ../spec.md

## Goal

Implement the agreed file-tool semantics without removing existing project browsing or search capabilities.

## Scope

- Make `read_file` read only regular UTF-8 text files.
- Support 1-based inclusive line ranges, bounded default reads, and structured errors for missing files, directories, invalid ranges, and invalid UTF-8.
- Keep directory listing under `list_directory`.
- Make `write_file` create or replace complete UTF-8 files only when the parent directory already exists.
- Require edit permission for both new files and overwrites; fail closed when no confirmer exists.
- Reject directories, non-regular files, and symlink targets for writes.
- Ensure canonical path checks reject external symlinks and lexical path traversal.
- Preserve output size limits and existing project-root behavior.

## Acceptance criteria

- Missing-file and directory reads produce structured `tool_result` errors.
- Explicit line ranges outside the file are rejected; omitted ranges remain bounded.
- Invalid UTF-8 is not silently decoded.
- Missing parent directories are not created.
- Existing-file overwrite and new-file creation both require approval.
- External and internal writable symlink targets are rejected.
- Existing search and path-boundary tests remain passing.

## Testing

Use temporary project roots and the public `executeTool` boundary. Cover normal reads, line ranges, missing files, directories, invalid UTF-8, parent directories, permissions, traversal, and symlink cases.

## Comments
