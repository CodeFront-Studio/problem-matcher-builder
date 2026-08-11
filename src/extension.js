// extension.js — VS Code extension entry point.
//
// Responsibilities kept deliberately thin:
//   1. Register the "Open Builder" command.
//   2. Create/reveal a single webview panel that hosts the builder UI.
//   3. Bridge two messages from the webview back to the editor:
//        - "copy"   : copy generated JSON to the clipboard
//        - "insert" : insert generated JSON at the cursor in the active editor
//                     (used for dropping a matcher into an open tasks.json)
//
// All the actual builder logic (regex matching, capture-group tagging, JSON
// generation) runs inside the webview in plain JS. The serializer is duplicated
// into the webview bundle rather than imported across the process boundary,
// because the webview is a separate context that can't require() Node modules.

const vscode = require("vscode");
const fs = require("fs");
const path = require("path");

/** @type {vscode.WebviewPanel | undefined} */
let currentPanel;

// vscode.window.activeTextEditor goes blank whenever a webview panel has
// focus, because webviews aren't counted as editors. Since clicking a button
// inside our webview inherently means the webview has focus at that instant,
// relying on activeTextEditor alone means "Insert into open file" would
// almost never find the file the user actually has open next to the panel.
// We track the last REAL editor that had focus instead, and fall back to it.
/** @type {vscode.TextEditor | undefined} */
let lastActiveEditor;

// Per-document last-known cursor position. A single "most recent editor"
// variable isn't enough: if the user visits tasks.json, then visits another
// file, then opens the builder, a single-slot "last active editor" forgets
// tasks.json's cursor entirely — even though VS Code itself still remembers
// it. We need "do we know a real cursor for THIS specific document," not just
// "what's the single most recent one."
/** @type {Map<vscode.TextDocument, vscode.Position>} */
const lastKnownPositionByDoc = new Map();

function activate(context) {
  const openCommand = vscode.commands.registerCommand("problemMatcherBuilder.open", () => {
    // Capture the editor that's active RIGHT NOW, before creating/revealing the
    // panel steals focus away from it. Without this, in a flow where the user
    // clicks the command while a file is focused, lastActiveEditor could still
    // be undefined because the focus-change event hasn't populated it yet.
    if (vscode.window.activeTextEditor) {
      lastActiveEditor = vscode.window.activeTextEditor;
      lastKnownPositionByDoc.set(
        vscode.window.activeTextEditor.document,
        vscode.window.activeTextEditor.selection.active
      );
    }

    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : vscode.ViewColumn.One;

    if (currentPanel) {
      currentPanel.reveal(column);
      return;
    }

    currentPanel = vscode.window.createWebviewPanel(
      "problemMatcherBuilder",
      "Problem Matcher Builder",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, "src", "webview"))],
      }
    );

    currentPanel.webview.html = getWebviewHtml(currentPanel.webview, context.extensionPath);

    currentPanel.webview.onDidReceiveMessage(
      (message) => {
        // handleMessage is async; if it rejects, the rejection would otherwise
        // be swallowed silently (the button would appear to do nothing). Catch
        // and surface it so failures are visible, not invisible. Returning the
        // promise here is harmless in production (VS Code ignores a listener's
        // return value) and lets tests properly await full completion instead
        // of racing ahead of the async work.
        return Promise.resolve(handleMessage(message)).catch((err) => {
          vscode.window.showErrorMessage(
            "Problem Matcher Builder: " + (err && err.message ? err.message : String(err))
          );
        });
      },
      undefined,
      context.subscriptions
    );

    currentPanel.onDidDispose(
      () => {
        currentPanel = undefined;
      },
      null,
      context.subscriptions
    );
  });

  context.subscriptions.push(openCommand);

  // Keep lastActiveEditor current. The event fires with `undefined` when
  // focus moves to something non-editor (like our webview) — we deliberately
  // ignore that case so lastActiveEditor keeps pointing at the last real file.
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        lastActiveEditor = editor;
        lastKnownPositionByDoc.set(editor.document, editor.selection.active);
      }
    })
  );

  // ALSO track cursor movement within the active editor. This is critical:
  // onDidChangeActiveTextEditor only fires when you SWITCH editors, not when
  // you click to move the cursor within an already-active editor. Without
  // this listener, the stored position for a document would be frozen at
  // wherever the cursor was when its tab last gained focus — so clicking into
  // the middle of tasks.json to place your cursor would NOT update it, and an
  // insert would land at the stale position (typically the top of the file)
  // while still reporting success. onDidChangeTextEditorSelection fires on
  // every cursor move/click, keeping the remembered position actually current.
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (e && e.textEditor && e.textEditor.document) {
        lastKnownPositionByDoc.set(e.textEditor.document, e.textEditor.selection.active);
      }
    })
  );
}

async function handleMessage(message) {
  switch (message.type) {
    case "copy": {
      await vscode.env.clipboard.writeText(message.text);
      vscode.window.showInformationMessage("Problem matcher copied to clipboard.");
      break;
    }
    case "insert": {
      const target = resolveTargetEditor();
      if (!target) {
        // Nothing to insert into in this window at all.
        await vscode.env.clipboard.writeText(message.text);
        vscode.window.showWarningMessage(
          "Couldn't find a file to insert into in this window — copied to clipboard instead. " +
            "Open your tasks.json in the same window as the builder, or just paste."
        );
        return;
      }
      if (target.needsCursor) {
        // We found tasks.json but have no real cursor position for it (see
        // resolveTargetEditor). Guessing one risks corrupting the file, so we
        // don't — clipboard fallback with a specific, actionable message.
        await vscode.env.clipboard.writeText(message.text);
        vscode.window.showWarningMessage(
          "Found tasks.json but don't know where to place it yet — click into that file once " +
            "to set your cursor, then Insert again. Copied to clipboard for now."
        );
        return;
      }
      // Edit via WorkspaceEdit against the document URI, NOT via editor.edit().
      // editor.edit() throws "TextEditor#edit not possible on closed editors"
      // when the target isn't the active editor in its group — exactly the case
      // when tasks.json sits in a different tab group than the focused builder
      // panel. A WorkspaceEdit is document-level and works regardless.
      const wsEdit = new vscode.WorkspaceEdit();
      wsEdit.insert(target.document.uri, target.position, message.text);
      const applied = await vscode.workspace.applyEdit(wsEdit);
      if (!applied) {
        await vscode.env.clipboard.writeText(message.text);
        vscode.window.showWarningMessage(
          "Couldn't write into the file — copied to clipboard instead. Paste it where you need it."
        );
        return;
      }
      // Reveal the file so the inserted JSON is visible (it may be in a
      // different tab group than the builder panel, or a restored tab that was
      // never brought to the foreground).
      await vscode.window.showTextDocument(target.document, { preserveFocus: false });

      // Auto-format so the inserted JSON reflows into the surrounding
      // structure instead of sitting on one cramped line (e.g. "problemMatcher":
      // [{ ... }] all on one line until the user manually presses Shift+Alt+F).
      // Wrapped defensively: the insert itself already succeeded, so a
      // formatting hiccup (no formatter registered, etc.) should never turn a
      // working insert into a visible error — it's a cosmetic nicety, not a
      // requirement.
      try {
        await vscode.commands.executeCommand("editor.action.formatDocument");
      } catch (_err) {
        // Non-fatal: formatting is a nicety, not a requirement for correctness.
      }

      vscode.window.showInformationMessage("Problem matcher inserted at cursor.");
      break;
    }
    default:
      break;
  }
}

function resolveTargetEditor() {
  // Returns { document, position } or undefined. Edits go through WorkspaceEdit
  // against the document URI, so we no longer need a live editor handle (which
  // goes stale when its tab isn't the active one in its group).
  //
  // 1. Prefer an open tasks.json. Search ALL open documents via
  //    workspace.textDocuments — NOT visibleTextEditors. A tab restored from a
  //    previous session but not yet clicked this session is genuinely open and
  //    present in textDocuments, but absent from visibleTextEditors until it's
  //    activated. The earlier visible-only search missed exactly that case,
  //    producing a spurious "no file to insert into" until the user clicked the
  //    tab. This is the restored-session gap found in testing.
  const docs = vscode.workspace.textDocuments || [];
  const tasksDoc = docs.find((d) => {
    const name = d && d.fileName ? d.fileName : "";
    return /(^|[\\/])tasks\.json$/i.test(name);
  });
  if (tasksDoc) {
    const knownPosition = knownCursorFor(tasksDoc);
    if (knownPosition) {
      return { document: tasksDoc, position: knownPosition };
    }
    // We found tasks.json, but have no real record of where your cursor is in
    // it (it was never focused this session — e.g. a tab restored from a
    // previous session that hasn't been clicked yet). Guessing a position
    // (like "top of the file") is NOT safe for structured JSON: inserting
    // before the opening brace produces two sibling top-level objects and
    // corrupts the file. This exact thing happened in testing. So we
    // deliberately refuse to guess, and let the caller fall back to clipboard
    // with guidance instead.
    return { document: tasksDoc, position: null, needsCursor: true };
  }

  // 2. Whatever editor is focused right now.
  if (vscode.window.activeTextEditor) {
    const e = vscode.window.activeTextEditor;
    return { document: e.document, position: e.selection.active };
  }

  // 3. The last real editor that had focus, if its document is still open.
  if (lastActiveEditor && docs.includes(lastActiveEditor.document)) {
    return {
      document: lastActiveEditor.document,
      position: lastActiveEditor.selection.active,
    };
  }

  return undefined;
}

// A cursor position counts as "known" only if we actually observed it: the
// document is currently focused, or we recorded a real cursor for it earlier
// this session (even if something else has been focused since). Anything
// else would be a guess.
function knownCursorFor(document) {
  const active = vscode.window.activeTextEditor;
  if (active && active.document === document) {
    return active.selection.active;
  }
  if (lastKnownPositionByDoc.has(document)) {
    return lastKnownPositionByDoc.get(document);
  }
  return null;
}

function getWebviewHtml(webview, extensionPath) {
  const webviewDir = path.join(extensionPath, "src", "webview");
  const htmlPath = path.join(webviewDir, "index.html");
  let html = fs.readFileSync(htmlPath, "utf8");

  // Rewrite the relative asset references to webview-safe URIs.
  const styleUri = webview.asWebviewUri(vscode.Uri.file(path.join(webviewDir, "style.css")));
  const scriptUri = webview.asWebviewUri(vscode.Uri.file(path.join(webviewDir, "app.js")));
  const nonce = makeNonce();

  html = html
    .replace("{{styleUri}}", String(styleUri))
    .replace("{{scriptUri}}", String(scriptUri))
    .replace(/{{nonce}}/g, nonce)
    .replace("{{cspSource}}", webview.cspSource);

  return html;
}

function makeNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function deactivate() {}

module.exports = { activate, deactivate };
