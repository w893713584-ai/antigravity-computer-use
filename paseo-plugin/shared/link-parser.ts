export type CuaMessageSegment =
  | { type: "markdown"; text: string }
  | { type: "cua_link"; label: string; scope: string | null };

const CANONICAL_LABELS = new Set(["Computer Use 实时小窗", "Computer Use 小窗"]);
export const VALID_SCOPE_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const LINK_RE = /\[([^\]\r\n]+)\]\((http:\/\/127\.0\.0\.1:\d{1,5}\/[^\s)\r\n]*)\)/gu;
const CANONICAL_LIVE_VIEW_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/\?([^\s#\\]+)$/u;

export function buildPreviewScope(agentId?: string): string | null {
  const clean = String(agentId || "").trim();
  if (!clean) return null;
  const scoped = `paseo:${clean}`;
  return VALID_SCOPE_RE.test(scoped) ? scoped : null;
}

/**
 * Replaces fenced code blocks and inline code spans with equal-length spaces so
 * Markdown link matching ignores code examples while keeping exact string offsets.
 */
function maskMarkdownCode(text: string): string {
  const chars = Array.from({ length: text.length }, (_, idx) => text[idx]);
  let fence: { char: "`" | "~"; len: number } | null = null;
  let lineStart = 0;

  while (lineStart < text.length) {
    const lfIdx = text.indexOf("\n", lineStart);
    const lineEnd = lfIdx === -1 ? text.length : lfIdx + 1;
    const rawLine = text.slice(lineStart, lfIdx === -1 ? text.length : lfIdx);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (!fence) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        const marker = open[1];
        const info = open[2];
        if (marker[0] === "~" || !info.includes("`")) {
          fence = { char: marker[0] as "`" | "~", len: marker.length };
          for (let i = lineStart; i < lineStart + line.length; i += 1) {
            chars[i] = " ";
          }
        }
      }
    } else {
      for (let i = lineStart; i < lineStart + line.length; i += 1) {
        chars[i] = " ";
      }
      const trimmed = line.trim();
      if (
        trimmed.length >= fence.len &&
        [...trimmed].every((ch) => ch === fence!.char) &&
        /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)
      ) {
        fence = null;
      }
    }

    lineStart = lineEnd;
  }

  // Mask inline code spans (`...`, ``...``, etc.) outside already-masked lines.
  const lineMasked = chars.join("");
  let i = 0;
  while (i < lineMasked.length) {
    if (lineMasked[i] !== "`") {
      i += 1;
      continue;
    }
    let tickLen = 0;
    while (i + tickLen < lineMasked.length && lineMasked[i + tickLen] === "`") {
      tickLen += 1;
    }
    const openerEnd = i + tickLen;
    let searchFrom = openerEnd;
    let closeStart = -1;
    while (searchFrom < lineMasked.length) {
      const nextTick = lineMasked.indexOf("`", searchFrom);
      if (nextTick === -1) break;
      let runLen = 0;
      while (nextTick + runLen < lineMasked.length && lineMasked[nextTick + runLen] === "`") {
        runLen += 1;
      }
      if (runLen === tickLen) {
        const between = lineMasked.slice(openerEnd, nextTick);
        if (!/\r?\n[ \t]*\r?\n/.test(between)) {
          closeStart = nextTick;
        }
        break;
      }
      searchFrom = nextTick + runLen;
    }
    if (closeStart !== -1) {
      const spanEnd = closeStart + tickLen;
      for (let k = i; k < spanEnd; k += 1) {
        if (chars[k] !== "\n" && chars[k] !== "\r") {
          chars[k] = " ";
        }
      }
      i = spanEnd;
    } else {
      i = openerEnd;
    }
  }

  return chars.join("");
}

export type ParsedLiveViewUrl =
  | { valid: true; origin: string; scope: string | null }
  | { valid: false };

export function parseLiveViewUrl(rawUrl: string): ParsedLiveViewUrl {
  try {
    if (typeof rawUrl !== "string" || !CANONICAL_LIVE_VIEW_URL_RE.test(rawUrl)) {
      return { valid: false };
    }
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
      return { valid: false };
    }
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { valid: false };
    }
    if (parsed.pathname !== "/" || parsed.username || parsed.password || parsed.hash) {
      return { valid: false };
    }

    const tokens = parsed.searchParams.getAll("token");
    if (tokens.length !== 1 || !tokens[0].trim()) {
      return { valid: false };
    }

    const scopes = parsed.searchParams.getAll("scope");
    if (scopes.length > 1) {
      return { valid: false };
    }

    for (const key of parsed.searchParams.keys()) {
      if (key !== "token" && key !== "scope") {
        return { valid: false };
      }
    }

    const rawScope = scopes.length === 1 ? scopes[0] : "";
    if (!rawScope || rawScope === "default") {
      return { valid: true, origin: parsed.origin, scope: null };
    }
    if (!VALID_SCOPE_RE.test(rawScope)) {
      return { valid: false };
    }
    return { valid: true, origin: parsed.origin, scope: rawScope };
  } catch {
    return { valid: false };
  }
}

export type ParsedScopedLiveViewUrl =
  | { valid: true; origin: string; scope: string }
  | { valid: false };

export function parseScopedLiveViewUrl(
  rawUrl: string,
  expectedScope?: string | null,
): ParsedScopedLiveViewUrl {
  const cleanExpected = typeof expectedScope === "string" ? expectedScope : "";
  if (!cleanExpected || cleanExpected === "default" || !VALID_SCOPE_RE.test(cleanExpected)) {
    return { valid: false };
  }
  const parsed = parseLiveViewUrl(rawUrl);
  if (!parsed.valid || parsed.scope !== cleanExpected) {
    return { valid: false };
  }
  return { valid: true, origin: parsed.origin, scope: cleanExpected };
}

export function parseCuaPreviewMessage(text: string): CuaMessageSegment[] | null {
  if (!text || !text.includes("127.0.0.1")) return null;

  const masked = maskMarkdownCode(text);
  const segments: CuaMessageSegment[] = [];
  let cursor = 0;
  let linkCount = 0;

  LINK_RE.lastIndex = 0;
  for (const match of masked.matchAll(LINK_RE)) {
    const idx = match.index ?? 0;
    if (idx > 0 && masked[idx - 1] === "!") continue;

    const label = match[1].trim();
    if (!CANONICAL_LABELS.has(label)) continue;

    const validated = parseLiveViewUrl(match[2]);
    if (!validated.valid) continue;

    if (idx > cursor) {
      segments.push({ type: "markdown", text: text.slice(cursor, idx) });
    }
    segments.push({
      type: "cua_link",
      label,
      scope: validated.scope,
    });
    cursor = idx + match[0].length;
    linkCount += 1;
  }

  if (linkCount === 0) return null;

  if (cursor < text.length) {
    segments.push({ type: "markdown", text: text.slice(cursor) });
  }

  return segments;
}
