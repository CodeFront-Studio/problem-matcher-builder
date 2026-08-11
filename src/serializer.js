// serializer.js — builds a VS Code problemMatcher object from a regex pattern
// and a mapping of capture groups to roles, then emits correctly-escaped JSON.
//
// THE ENTIRE POINT OF THIS FILE: VS Code's tasks.json is JSON, and a regex
// written into JSON must have every backslash escaped once. A human hand-typing
// `\s+` into a regex tester and pasting it into JSON produces `"\s+"`, which
// JSON parses as `s+` (the \s is eaten) — the pattern silently breaks. Every
// blog post on this topic teaches the manual fix. Here it is automatic: we hold
// the regex as a normal JS string and let JSON.stringify do the escaping, which
// is correct by construction.

/**
 * The roles a capture group can be assigned to, matching VS Code's
 * ProblemPattern schema. `message` is required for a valid matcher; the rest
 * are optional but file+line is the common minimum.
 */
const ROLES = ["file", "line", "column", "endLine", "endColumn", "severity", "code", "message"];

/**
 * Build a problemMatcher object.
 *
 * @param {object} opts
 * @param {string} opts.regex            The regex source (a normal string, NOT pre-escaped for JSON)
 * @param {object} opts.groups          Map of role -> 1-based capture group index, e.g. { file: 1, line: 2, message: 3 }
 * @param {string} [opts.owner]         The matcher owner id (e.g. "eslint"). Defaults to "external".
 * @param {string} [opts.fileLocation]  "absolute" | "relative" | "autoDetect". Defaults to "relative".
 * @param {string} [opts.defaultSeverity] "error" | "warning" | "info". Optional; used when no severity group.
 * @param {string} [opts.matcherName]   Optional human name; goes in a leading comment, not the JSON.
 * @returns {object} problemMatcher object ready to be JSON.stringify'd
 */
function buildProblemMatcher(opts) {
  const {
    regex,
    groups = {},
    owner = "external",
    fileLocation = "relative",
    defaultSeverity,
  } = opts;

  if (!regex || typeof regex !== "string") {
    throw new Error("A regex pattern string is required.");
  }
  if (groups.message == null) {
    throw new Error("A 'message' capture group is required for a valid problem matcher.");
  }

  // Build the single pattern object. Only include role keys that were assigned,
  // so we don't emit `"file": undefined` or a zero index.
  const pattern = { regexp: regex };
  for (const role of ROLES) {
    const idx = groups[role];
    if (idx != null && Number.isInteger(idx) && idx > 0) {
      pattern[role] = idx;
    }
  }

  const matcher = {
    owner,
    fileLocation,
    pattern,
  };

  // A default severity is only meaningful when the pattern doesn't capture one.
  if (defaultSeverity && groups.severity == null) {
    matcher.severity = defaultSeverity;
  }

  return matcher;
}

/**
 * Serialize a matcher to a pretty-printed JSON string, correctly escaped.
 * This is where the double-backslash problem is solved: JSON.stringify escapes
 * the regex string exactly once, which is what VS Code needs.
 *
 * @param {object} matcher   from buildProblemMatcher
 * @param {number} [indent]  spaces of indentation (default 2)
 * @returns {string}
 */
function serializeMatcher(matcher, indent = 2) {
  return JSON.stringify(matcher, null, indent);
}

/**
 * Convenience: build + serialize in one call.
 */
function buildAndSerialize(opts, indent = 2) {
  return serializeMatcher(buildProblemMatcher(opts), indent);
}

module.exports = {
  ROLES,
  buildProblemMatcher,
  serializeMatcher,
  buildAndSerialize,
};
