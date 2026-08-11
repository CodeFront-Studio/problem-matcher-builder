// app.js — runs inside the webview. Live regex matching, capture-group
// painting, click-to-assign role tagging, and JSON generation.
//
// The serializer is inlined here (not imported) because the webview is an
// isolated browser context with no Node require(). It must stay behaviorally
// identical to ../serializer.js — the same JSON.stringify escaping guarantee.

(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  // ---- Inlined serializer (mirror of src/serializer.js) --------------------

  const ROLES = ["file", "line", "column", "endLine", "endColumn", "severity", "code", "message"];

  function buildProblemMatcher(opts) {
    const { regex, groups = {}, owner = "external", fileLocation = "relative", defaultSeverity } = opts;
    if (!regex || typeof regex !== "string") throw new Error("A regex pattern string is required.");
    if (groups.message == null) throw new Error("A 'message' capture group is required for a valid problem matcher.");

    const pattern = { regexp: regex };
    for (const role of ROLES) {
      const idx = groups[role];
      if (idx != null && Number.isInteger(idx) && idx > 0) pattern[role] = idx;
    }
    const matcher = { owner, fileLocation, pattern };
    if (defaultSeverity && groups.severity == null) matcher.severity = defaultSeverity;
    return matcher;
  }

  function serializeMatcher(matcher, indent = 2) {
    return JSON.stringify(matcher, null, indent);
  }

  // ---- State ---------------------------------------------------------------

  const state = {
    sample: "",
    regexSource: "",
    groupCount: 0,       // number of capture groups in the current regex
    groupRoles: {},      // { 1: "file", 2: "line", ... } — group index -> role
    groupSamples: {},    // { 1: "src/app.ts", ... } — first captured text, for display
  };

  // Persist/restore across hidden panel (retainContextWhenHidden covers DOM,
  // but getState survives a full reload too).
  const saved = vscode.getState();
  if (saved) Object.assign(state, saved);

  function persist() {
    vscode.setState({
      sample: state.sample,
      regexSource: state.regexSource,
      groupCount: state.groupCount,
      groupRoles: state.groupRoles,
      groupSamples: state.groupSamples,
    });
  }

  // ---- Elements ------------------------------------------------------------

  const el = {
    sample: document.getElementById("sampleInput"),
    regex: document.getElementById("regexInput"),
    regexError: document.getElementById("regexError"),
    preview: document.getElementById("matchPreview"),
    groupList: document.getElementById("groupList"),
    owner: document.getElementById("ownerInput"),
    fileLocation: document.getElementById("fileLocationInput"),
    severity: document.getElementById("severityInput"),
    output: document.getElementById("output"),
    outputCode: document.getElementById("outputCode"),
    outputEmpty: document.getElementById("outputEmpty"),
    copyBtn: document.getElementById("copyBtn"),
    insertBtn: document.getElementById("insertBtn"),
    caseStatus: document.getElementById("caseStatus"),
  };

  // Restore field values from persisted state
  el.sample.value = state.sample || "";
  el.regex.value = state.regexSource || "";

  // ---- HTML escaping -------------------------------------------------------

  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---- Regex compilation ---------------------------------------------------

  // Count capture groups by compiling and inspecting. We wrap the source so an
  // empty/partial regex doesn't throw uselessly; real syntax errors surface to
  // the user with the engine's own message (which is the diagnostic VS Code
  // itself never gives you).
  function compileRegex(source) {
    if (!source) return { re: null, groupCount: 0, error: null };
    let re;
    try {
      re = new RegExp(source);
    } catch (e) {
      return { re: null, groupCount: 0, error: e.message };
    }
    // Count groups via a matched-empty trick: add "|" alternative that matches
    // nothing-ish then read .length. Simpler and robust: run against "" with a
    // global-cloned regex is unreliable, so count unescaped "(" that aren't
    // "(?" — approximate but we refine using an actual match below.
    const groupCount = countCaptureGroups(source);
    return { re, groupCount, error: null };
  }

  // Count capturing groups, ignoring non-capturing (?:...), lookarounds
  // (?=...)(?!...)(?<=...)(?<!...), and named-group prefixes (still capturing).
  // Escaped \( is skipped. Character classes [ ... ] are skipped wholesale.
  function countCaptureGroups(src) {
    let count = 0;
    let inClass = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "\\") { i++; continue; }         // skip escaped char
      if (inClass) { if (c === "]") inClass = false; continue; }
      if (c === "[") { inClass = true; continue; }
      if (c === "(") {
        if (src[i + 1] === "?") {
          // (?: non-capturing, (?= (?! (?<= (?<! lookarounds — all non-capturing.
          // (?<name> IS capturing.
          if (src[i + 2] === "<" && src[i + 3] !== "=" && src[i + 3] !== "!") {
            count++; // named capture group
          }
          // else: non-capturing / lookaround — do not count
        } else {
          count++;
        }
      }
    }
    return count;
  }

  // ---- Live update ---------------------------------------------------------

  function update() {
    state.sample = el.sample.value;
    state.regexSource = el.regex.value;

    const { re, groupCount, error } = compileRegex(state.regexSource);

    // Surface regex errors — the diagnostic VS Code withholds.
    if (error) {
      el.regexError.hidden = false;
      el.regexError.textContent = error;
    } else {
      el.regexError.hidden = true;
      el.regexError.textContent = "";
    }

    // If group count changed, prune role assignments that no longer exist.
    if (groupCount !== state.groupCount) {
      state.groupCount = groupCount;
      for (const key of Object.keys(state.groupRoles)) {
        if (Number(key) > groupCount) delete state.groupRoles[key];
      }
    }

    renderPreview(re);
    renderGroups();
    renderOutput();
    persist();
  }

  // ---- Preview: paint capture groups onto each sample line -----------------

  function renderPreview(re) {
    el.preview.innerHTML = "";
    const lines = (state.sample || "").split("\n");

    // reset captured samples; we re-collect from the first matching line per group
    state.groupSamples = {};

    if (!state.regexSource) {
      el.preview.innerHTML = '<span class="group-empty">Enter a pattern to see matches.</span>';
      return;
    }

    for (const rawLine of lines) {
      const lineEl = document.createElement("span");
      lineEl.className = "preview-line";

      if (rawLine === "") { lineEl.innerHTML = "&nbsp;"; el.preview.appendChild(lineEl); continue; }

      // Fresh regex per line (no global flag so index positions are absolute).
      let m = null;
      if (re) {
        try { m = rawLine.match(re); } catch (_) { m = null; }
      }

      if (!m) {
        lineEl.classList.add("no-match");
        lineEl.textContent = rawLine;
        el.preview.appendChild(lineEl);
        continue;
      }

      // Build painted spans using group index positions. .match without /g gives
      // us m.index for the whole match; for per-group positions we re-find each
      // captured substring within the line, in order, to avoid overlap issues.
      lineEl.appendChild(paintLine(rawLine, m));
      el.preview.appendChild(lineEl);
    }
  }

  // Paint a single line: walk the full match, wrapping each captured group in a
  // clickable span. Uses a cursor over the match to place groups left-to-right.
  function paintLine(line, m) {
    const frag = document.createDocumentFragment();

    // Determine each group's [start,end] within the line by sequential search
    // starting from the previous group's end. Captured groups appear in order
    // within the overall match for the vast majority of real matcher patterns.
    let cursor = m.index || 0;
    const segments = []; // { start, end, group }

    for (let g = 1; g < m.length; g++) {
      const captured = m[g];
      if (captured == null || captured === "") continue;
      const at = line.indexOf(captured, cursor);
      if (at === -1) continue;
      segments.push({ start: at, end: at + captured.length, group: g });
      cursor = at + captured.length;
      // Record a sample of what this group captured (first occurrence wins).
      if (state.groupSamples[g] == null) state.groupSamples[g] = captured;
    }

    // Emit text with highlighted segments in order.
    let pos = 0;
    for (const seg of segments) {
      if (seg.start > pos) {
        frag.appendChild(document.createTextNode(line.slice(pos, seg.start)));
      }
      const span = document.createElement("span");
      const gClass = "g" + (((seg.group - 1) % 8) + 1);
      span.className = "cap " + gClass + (state.groupRoles[seg.group] ? " assigned" : "");
      span.textContent = line.slice(seg.start, seg.end);
      span.title = "Group $" + seg.group + (state.groupRoles[seg.group] ? " → " + state.groupRoles[seg.group] : " — click to assign");
      span.dataset.group = String(seg.group);
      span.addEventListener("click", () => cycleRole(seg.group));
      frag.appendChild(span);
      pos = seg.end;
    }
    if (pos < line.length) frag.appendChild(document.createTextNode(line.slice(pos)));
    return frag;
  }

  // Clicking a highlight cycles it through the role list (quick assign without
  // reaching for the dropdown). Order puts the common ones first.
  const CYCLE = ["message", "file", "line", "column", "severity", "code", "endLine", "endColumn", null];
  function cycleRole(group) {
    const current = state.groupRoles[group] || null;
    let idx = CYCLE.indexOf(current);
    idx = (idx + 1) % CYCLE.length;
    const next = CYCLE[idx];
    assignRole(group, next);
  }

  function assignRole(group, role) {
    // A role is exclusive: if another group already holds it, clear that one.
    if (role) {
      for (const key of Object.keys(state.groupRoles)) {
        if (state.groupRoles[key] === role && Number(key) !== group) {
          delete state.groupRoles[key];
        }
      }
      state.groupRoles[group] = role;
    } else {
      delete state.groupRoles[group];
    }
    update();
  }

  // ---- Group mapping rows --------------------------------------------------

  function renderGroups() {
    el.groupList.innerHTML = "";

    if (!state.groupCount) {
      el.groupList.innerHTML =
        '<div class="group-empty">No capture groups yet. Add <code>( )</code> around parts of your pattern.</div>';
      return;
    }

    for (let g = 1; g <= state.groupCount; g++) {
      const row = document.createElement("div");
      row.className = "group-row";

      const badge = document.createElement("span");
      badge.className = "group-badge g" + (((g - 1) % 8) + 1);
      badge.textContent = "$" + g;
      row.appendChild(badge);

      const sample = document.createElement("span");
      sample.className = "group-sample";
      const capText = state.groupSamples[g];
      sample.textContent = capText != null ? capText : "(no match yet)";
      if (capText == null) sample.style.opacity = "0.5";
      row.appendChild(sample);

      const select = document.createElement("select");
      select.className = "group-role";
      const roleOptions = ["(unassigned)", ...ROLES];
      for (const r of roleOptions) {
        const opt = document.createElement("option");
        opt.value = r === "(unassigned)" ? "" : r;
        opt.textContent = r;
        if ((state.groupRoles[g] || "") === opt.value) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener("change", () => assignRole(g, select.value || null));
      row.appendChild(select);

      el.groupList.appendChild(row);
    }
  }

  // ---- Output --------------------------------------------------------------

  function renderOutput() {
    const groups = {};
    for (const [k, v] of Object.entries(state.groupRoles)) groups[v] = Number(k);

    const canBuild = state.regexSource && groups.message != null;

    if (!canBuild) {
      el.output.hidden = true;
      el.outputEmpty.hidden = false;
      el.outputCode.textContent = "";
      setStatus("draft");
      el.copyBtn.disabled = true;
      el.insertBtn.disabled = true;
      return;
    }

    let json;
    try {
      const matcher = buildProblemMatcher({
        regex: state.regexSource,
        groups,
        owner: el.owner.value.trim() || "external",
        fileLocation: el.fileLocation.value,
        defaultSeverity: el.severity.value || undefined,
      });
      json = serializeMatcher(matcher);
    } catch (e) {
      el.output.hidden = true;
      el.outputEmpty.hidden = false;
      el.outputEmpty.textContent = e.message;
      setStatus("error");
      el.copyBtn.disabled = true;
      el.insertBtn.disabled = true;
      return;
    }

    el.output.hidden = false;
    el.outputEmpty.hidden = true;
    el.output.classList.add("resolved");
    el.outputCode.innerHTML = highlightJson(json);
    el.outputCode.dataset.raw = json;
    setStatus("resolved");
    el.copyBtn.disabled = false;
    el.insertBtn.disabled = false;
  }

  function setStatus(status) {
    el.caseStatus.dataset.status = status;
    el.caseStatus.textContent =
      status === "resolved" ? "RESOLVED" : status === "error" ? "ERROR" : "DRAFT";
  }

  // Minimal JSON syntax highlighting for the preview (cosmetic only; the copied
  // text is always the raw JSON, never this HTML).
  function highlightJson(json) {
    return escapeHtml(json).replace(
      /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+\-]?\d+)?)/g,
      (match) => {
        let cls = "tok-num";
        if (/^"/.test(match)) {
          cls = /:$/.test(match) ? "tok-key" : "tok-str";
        } else if (/true|false|null/.test(match)) {
          cls = "tok-num";
        }
        return '<span class="' + cls + '">' + match + "</span>";
      }
    );
  }

  // ---- Actions -------------------------------------------------------------

  el.copyBtn.addEventListener("click", () => {
    const raw = el.outputCode.dataset.raw;
    if (raw) vscode.postMessage({ type: "copy", text: raw });
  });

  el.insertBtn.addEventListener("click", () => {
    const raw = el.outputCode.dataset.raw;
    if (raw) vscode.postMessage({ type: "insert", text: raw });
  });

  // ---- Wire up -------------------------------------------------------------

  el.sample.addEventListener("input", update);
  el.regex.addEventListener("input", update);
  el.owner.addEventListener("input", renderOutput);
  el.fileLocation.addEventListener("change", renderOutput);
  el.severity.addEventListener("change", renderOutput);

  // Restore role assignments visually on first load
  update();
})();
