import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { REPL_ALLOWED_OPS } from "../src/repl-schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkFiles(dir, exts, skip = new Set()) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, exts, skip));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(abs);
    }
  }
  return out;
}

function canPrecedeRegex(out) {
  const trimmed = out.replace(/[ \t\r]+$/u, "");
  if (!trimmed) return true;
  const last = trimmed[trimmed.length - 1];
  if ("([{\n,;:=!&|?+-*%^<>~".includes(last)) return true;
  const m = /([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(trimmed);
  return Boolean(
    m &&
      new Set([
        "return",
        "throw",
        "case",
        "default",
        "typeof",
        "void",
        "delete",
        "await",
        "yield",
        "in",
        "of",
        "else",
        "do",
        "new",
      ]).has(m[1])
  );
}

/**
 * Strip `//` and `/* ... *\/` comments outside string literals (`'`, `"`, `` ` ``)
 * and JS regex literals (`/pattern/`).
 */
function stripComments(source, isJs = true) {
  let out = "";
  let quote = "";
  let inRegex = false;
  let inRegexClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (inRegex) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 1;
      } else if (ch === "[" && !inRegexClass) {
        inRegexClass = true;
      } else if (ch === "]" && inRegexClass) {
        inRegexClass = false;
      } else if (ch === "/" && !inRegexClass) {
        inRegex = false;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 1;
      while (i + 1 < source.length && source[i + 1] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 1;
      while (i + 1 < source.length) {
        if (source[i + 1] === "*" && source[i + 2] === "/") {
          i += 2;
          break;
        }
        if (source[i + 1] === "\n") out += "\n";
        i += 1;
      }
      continue;
    }
    if (isJs && ch === "/" && canPrecedeRegex(out)) {
      inRegex = true;
      inRegexClass = false;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripFencedCodeBlocks(markdown) {
  const out = [];
  let fence = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (m) {
      const marker = m[1];
      if (!fence) {
        fence = { ch: marker[0], len: marker.length };
      } else if (marker[0] === fence.ch && marker.length >= fence.len && !m[2].trim()) {
        fence = null;
      }
      continue;
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

function extractTopLevelFunctionSlice(source, signatureNeedle) {
  const start = source.indexOf(signatureNeedle);
  assert.notEqual(start, -1, `Expected function signature missing: ${signatureNeedle}`);
  const endMatch = /\n\}/gu;
  endMatch.lastIndex = start;
  const hit = endMatch.exec(source);
  return hit ? source.slice(start, hit.index + 2) : source.slice(start);
}

test("Invariant 1: No unallowlisted focus stealing, AXRaise, or open -a/-b without -g in src/ and native/", () => {
  const srcFiles = walkFiles(path.join(ROOT, "src"), [".mjs"]);
  const nativeFiles = walkFiles(
    path.join(ROOT, "native"),
    [".swift", ".c", ".m", ".js"],
    new Set(["vendor", "GeneratedEmbeddedAssets.swift"])
  );

  const bgPolicy = readFileSync(path.join(ROOT, "src/background-policy.mjs"), "utf8");
  const axBridge = readFileSync(path.join(ROOT, "src/ax-bridge.mjs"), "utf8");

  const allowedOpenSlice = extractTopLevelFunctionSlice(bgPolicy, "export async function bringAppToFrontExplicit(");
  const allowedRestoreSlice = extractTopLevelFunctionSlice(bgPolicy, "export async function restoreFrontmostAppFast(");
  const allowedAxRestoreSlice = extractTopLevelFunctionSlice(axBridge, "function handleRestoreFrontmost(");

  for (const abs of [...srcFiles, ...nativeFiles]) {
    const rel = path.relative(ROOT, abs);
    const raw = readFileSync(abs, "utf8");
    const code = stripComments(raw, abs.endsWith(".mjs") || abs.endsWith(".js"));

    assert.equal(
      /\bAXRaise\b/u.test(code),
      false,
      `${rel} must never invoke AXRaise in executable code`
    );
    assert.equal(
      /tell\s+application[\s\S]{0,120}\bactivate\b/iu.test(code),
      false,
      `${rel} must never invoke AppleScript 'tell application ... activate'`
    );

    // Check activateWithOptions outside explicit bring-to-front and focus-restore helpers
    let scrubbed = code;
    if (rel === "src/background-policy.mjs") {
      scrubbed = scrubbed.replace(allowedOpenSlice, "").replace(allowedRestoreSlice, "");
    } else if (rel === "src/ax-bridge.mjs") {
      scrubbed = scrubbed.replace(allowedAxRestoreSlice, "");
    }
    assert.equal(
      /activateWithOptions\s*\(/u.test(scrubbed),
      false,
      `${rel} uses activateWithOptions() outside allowlisted focus-restore/explicit-raise helpers`
    );

    // Check /usr/bin/open and spawn/execFile("open", ...) with -a/-b without -g/--background
    const openMatch =
      scrubbed.match(/(?:\/usr\/bin\/open|(?:spawn|execFile|execFileSync)\s*\(\s*["']open["'])[\s\S]{0,140}/gu) ||
      [];
    for (const callText of openMatch) {
      if (/(?:['"]-[ab]['"]|\s-[ab](?:\s|$))/u.test(callText) && !/['"](?:-g|--background)['"]/u.test(callText)) {
        assert.fail(`${rel} launches via open -a/-b without -g: ${callText}`);
      }
    }
  }
});

test("Invariant 2: Pre-IPC Write Gate (TakeoverController.assertMayDispatch) is referenced by core executor/sidecar modules", () => {
  const takeover = readFileSync(path.join(ROOT, "src/takeover-controller.mjs"), "utf8");
  assert.match(takeover, /\bassertMayDispatch\s*\(/u);

  for (const rel of ["src/action-executor.mjs", "src/act-executor.mjs", "src/broker-sidecar.mjs"]) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    assert.match(text, /assertMayDispatch\s*\(/u, `${rel} must gate writes with assertMayDispatch`);
  }
});

test("Invariant 3: Seatbelt strict.sb enforces default-deny and forbids unsafe capabilities", () => {
  const sb = readFileSync(path.join(ROOT, "native/ScriptRunner/strict.sb"), "utf8");
  assert.match(sb, /^\(version\s+1\)/mu);
  assert.match(sb, /^\(deny\s+default\)/mu);
  for (const forbidden of [
    "(allow network",
    "(allow process-exec",
    "(allow file-write",
    '(subpath "/Users',
    '(subpath "/tmp',
    '(subpath "/private/tmp',
  ]) {
    assert.equal(sb.includes(forbidden), false, `strict.sb must not allow ${forbidden}`);
  }
});

test("Invariant 4: JSC hardening disables JIT, WebAssembly, and dynamic eval", () => {
  const runnerJs = readFileSync(path.join(ROOT, "src/repl-runner.mjs"), "utf8");
  assert.match(runnerJs, /JSC_useJIT:\s*"false"/u);
  assert.match(runnerJs, /JSC_useWasm:\s*"false"/u);

  const swiftRunner = readFileSync(path.join(ROOT, "native/ScriptRunner/JscRunner.swift"), "utf8");
  assert.match(swiftRunner, /cua_jsc_set_eval_enabled\s*\(\s*ctx\s*,\s*false/u);

  const bootJs = readFileSync(path.join(ROOT, "native/ScriptRunner/bootstrap.js"), "utf8");
  assert.match(bootJs, /WebAssembly/u);
});

test("Invariant 5: Third-party notices and CI coverage stay synchronized", () => {
  assert.equal(existsSync(path.join(ROOT, "native/ScriptRunner/vendor/acorn.js")), true);
  assert.equal(existsSync(path.join(ROOT, "native/ScriptRunner/vendor/acorn.LICENSE")), true);

  const notices = readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
  assert.match(notices, /open-computer-use/u);
  assert.match(notices, /acorn/iu);

  const ci = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /paseo-plugin/u);
  assert.match(ci, /typecheck/u);
});

test("Invariant 6: REPL_ALLOWED_OPS ops are routed in repl-schema/repl-runner and app.* documented in bootstrap.js", () => {
  const bootJs = readFileSync(path.join(ROOT, "native/ScriptRunner/bootstrap.js"), "utf8");
  const guidanceStart = bootJs.indexOf("const COMPUTER_USE_GUIDANCE =");
  const guidanceEnd = bootJs.indexOf("].join", guidanceStart);
  assert.notEqual(guidanceStart, -1);
  const guidance = bootJs.slice(guidanceStart, guidanceEnd);

  const schemaJs = readFileSync(path.join(ROOT, "src/repl-schema.mjs"), "utf8");
  const dispatchSlice = extractTopLevelFunctionSlice(schemaJs, "export function buildBrokerToolCallForReplOp(");
  const runnerJs = readFileSync(path.join(ROOT, "src/repl-runner.mjs"), "utf8");

  for (const op of REPL_ALLOWED_OPS) {
    const inSchemaDispatch = dispatchSlice.includes(`case "${op}":`);
    const inRunnerDispatch = runnerJs.includes(`op === "${op}"`);
    assert.ok(
      inSchemaDispatch || inRunnerDispatch,
      `${op} in REPL_ALLOWED_OPS must be routed in buildBrokerToolCallForReplOp or repl-runner.mjs`
    );
    if (op.startsWith("app.")) {
      assert.ok(guidance.includes(op), `bootstrap.js COMPUTER_USE_GUIDANCE missing documentation for ${op}`);
    }
  }
});

test("Invariant 7: repl-schema.mjs remains decoupled from native ax-bridge.mjs", () => {
  const schemaJs = readFileSync(path.join(ROOT, "src/repl-schema.mjs"), "utf8");
  assert.equal(/from\s+["']\.\/ax-bridge\.mjs["']/u.test(schemaJs), false);
});

test("Invariant 8: Relative Markdown links in active repo docs resolve to existing files", () => {
  const docFiles = [
    "README.md",
    "README.en.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md",
    "GLOSSARY.md",
    "AGENTS.md",
    "paseo-plugin/OVERVIEW.md",
    "paseo-plugin/OVERVIEW.zh-CN.md",
    ...walkFiles(path.join(ROOT, "docs/adr"), [".md"]).map((abs) => path.relative(ROOT, abs)),
  ];

  for (const rel of docFiles) {
    const abs = path.join(ROOT, rel);
    assert.equal(existsSync(abs), true, `Expected active doc to exist: ${rel}`);
    const body = stripFencedCodeBlocks(readFileSync(abs, "utf8"));
    for (const match of body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/gu)) {
      const rawTarget = match[1];
      if (rawTarget.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rawTarget)) {
        continue;
      }
      const target = rawTarget.split("#", 1)[0];
      if (!target) continue;
      const resolved = path.resolve(path.dirname(abs), target);
      assert.equal(existsSync(resolved), true, `Broken Markdown link in ${rel}: ${rawTarget}`);
    }
  }
});
