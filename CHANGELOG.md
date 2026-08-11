# Changelog

All notable changes to the "Problem Matcher Builder" extension are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-08-05

### Added
- Initial release.
- `Problem Matcher Builder: Open Builder` command to launch the builder view.
- Paste sample CLI output and match it live against a regular expression.
- Tag capture groups (file, line, column, severity, message, etc.) directly on the highlighted output.
- Generate a correctly-escaped `problemMatcher` JSON block ready to paste into `tasks.json`.
- `DRAFT` / `RESOLVED` status indicator based on whether a `message` group has been tagged.
- Support for single-line problem patterns (e.g. `file(line,col): severity: message`).

### Known limitations
- Multi-line problem matchers are not yet supported.
- Watch/background task matchers (`beginsPattern` / `endsPattern`) are not yet supported.
