import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPreviewScope,
  parseCuaPreviewMessage,
  parseLiveViewUrl,
  parseScopedLiveViewUrl,
} from "../shared/link-parser.ts";

const SECRET_TOKEN = "tok_super_secret_12345";

test("extracts canonical link with valid scope and redacts token/url", () => {
  const input = `已启动操作，点击 [Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:agent-123) 查看。`;
  const segments = parseCuaPreviewMessage(input);

  assert.deepEqual(segments, [
    { type: "markdown", text: "已启动操作，点击 " },
    { type: "cua_link", label: "Computer Use 实时小窗", scope: "paseo:agent-123" },
    { type: "markdown", text: " 查看。" },
  ]);

  const serialized = JSON.stringify(segments);
  assert.equal(serialized.includes(SECRET_TOKEN), false);
  assert.equal(serialized.includes("127.0.0.1"), false);
});

test("supports alternate canonical label and null/default scope", () => {
  const noScope = parseCuaPreviewMessage(
    `[Computer Use 小窗](http://127.0.0.1:8080/?token=${SECRET_TOKEN})`,
  );
  assert.deepEqual(noScope, [
    { type: "cua_link", label: "Computer Use 小窗", scope: null },
  ]);

  const defaultScope = parseCuaPreviewMessage(
    `[Computer Use 实时小窗](http://127.0.0.1:8080/?token=${SECRET_TOKEN}&scope=default)`,
  );
  assert.deepEqual(defaultScope, [
    { type: "cua_link", label: "Computer Use 实时小窗", scope: null },
  ]);
});

test("handles multiple links and preserves surrounding markdown", () => {
  const input = [
    "### 状态",
    "",
    "- 第一步：[Computer Use 实时小窗](http://127.0.0.1:50001/?token=tok1&scope=paseo:a1)",
    "- 第二步：**完成** [Computer Use 小窗](http://127.0.0.1:50001/?token=tok2)",
  ].join("\n");

  const segments = parseCuaPreviewMessage(input);
  assert.deepEqual(segments, [
    { type: "markdown", text: "### 状态\n\n- 第一步：" },
    { type: "cua_link", label: "Computer Use 实时小窗", scope: "paseo:a1" },
    { type: "markdown", text: "\n- 第二步：**完成** " },
    { type: "cua_link", label: "Computer Use 小窗", scope: null },
  ]);
});

test("ignores links inside fenced and inline code blocks", () => {
  const input = [
    "示例行内代码：`[Computer Use 实时小窗](http://127.0.0.1:54321/?token=inline_tok)`",
    "",
    "```markdown",
    "[Computer Use 实时小窗](http://127.0.0.1:54321/?token=fenced_tok)",
    "```",
    "",
    "~~~",
    "[Computer Use 小窗](http://127.0.0.1:54321/?token=tilde_tok)",
    "~~~",
  ].join("\n");

  assert.equal(parseCuaPreviewMessage(input), null);

  const mixed = `${input}\n\n真实入口：[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:a2)`;
  const segments = parseCuaPreviewMessage(mixed);
  assert.equal(segments?.length, 2);
  assert.deepEqual(segments?.[1], {
    type: "cua_link",
    label: "Computer Use 实时小窗",
    scope: "paseo:a2",
  });
  assert.equal(segments?.[0]?.type, "markdown");
  assert.equal(segments?.[0]?.text.includes("fenced_tok"), true);
});

test("rejects malformed, incomplete, non-loopback, non-canonical, or tampered links", () => {
  const rejected = [
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}`, // incomplete streaming
    `![Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN})`, // image syntax
    `[Open Dev Server](http://127.0.0.1:3000/?token=${SECRET_TOKEN})`, // non-canonical label
    `[Computer Use 实时小窗](https://127.0.0.1:54321/?token=${SECRET_TOKEN})`, // https
    `[Computer Use 实时小窗](http://evil.example:54321/?token=${SECRET_TOKEN})`, // remote host
    `[Computer Use 实时小窗](http://127.0.0.1:54321/api/state?token=${SECRET_TOKEN})`, // non-root path
    `[Computer Use 实时小窗](http://127.0.0.1:0/?token=${SECRET_TOKEN})`, // port 0
    `[Computer Use 实时小窗](http://127.0.0.1:65536/?token=${SECRET_TOKEN})`, // port > 65535
    `[Computer Use 实时小窗](http://user@127.0.0.1:54321/?token=${SECRET_TOKEN})`, // userinfo
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}#frag)`, // fragment
    `[Computer Use 实时小窗](http://127.0.0.1:54321/)`, // missing token
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=)`, // empty token
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}&extra=1)`, // extra query
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=bad/scope)`, // invalid scope
    `[Computer Use 实时小窗](http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:a&scope=paseo:b)`, // duplicate scope
  ];

  for (const sample of rejected) {
    assert.equal(parseCuaPreviewMessage(sample), null, `Expected rejection for: ${sample}`);
  }
});

test("buildPreviewScope and parseScopedLiveViewUrl enforce strict per-agent scope matching", () => {
  assert.equal(buildPreviewScope("agent-123"), "paseo:agent-123");
  assert.equal(buildPreviewScope(""), null);
  assert.equal(buildPreviewScope(undefined), null);
  assert.equal(buildPreviewScope("bad/agent"), null);
  assert.equal(buildPreviewScope("has space"), null);

  const validUrl = `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo%3Aagent-123`;
  assert.deepEqual(parseLiveViewUrl(validUrl), {
    valid: true,
    origin: "http://127.0.0.1:54321",
    scope: "paseo:agent-123",
  });
  assert.deepEqual(parseScopedLiveViewUrl(validUrl, "paseo:agent-123"), {
    valid: true,
    origin: "http://127.0.0.1:54321",
    scope: "paseo:agent-123",
  });
  assert.equal(parseScopedLiveViewUrl(validUrl, "paseo:agent-other").valid, false);
  assert.equal(parseScopedLiveViewUrl(validUrl, null).valid, false);
  assert.equal(parseScopedLiveViewUrl(validUrl, "").valid, false);
  assert.equal(parseScopedLiveViewUrl(validUrl, "default").valid, false);

  // Historical links without scope or scope=default work for timeline panel open, NEVER as iframe URLs
  const historical = `http://127.0.0.1:54321/?token=${SECRET_TOKEN}`;
  const defaultScoped = `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=default`;
  assert.equal(parseScopedLiveViewUrl(historical, "paseo:agent-123").valid, false);
  assert.equal(parseScopedLiveViewUrl(defaultScoped, "paseo:agent-123").valid, false);
  assert.equal(
    parseScopedLiveViewUrl(
      `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&token=dup&scope=paseo:agent-123`,
      "paseo:agent-123",
    ).valid,
    false,
  );
  assert.equal(
    parseScopedLiveViewUrl(
      `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=%20paseo%3Aagent-123`,
      "paseo:agent-123",
    ).valid,
    false,
  );
  const rawNonCanonicalUrls = [
    `http://127.1:54321/?token=${SECRET_TOKEN}&scope=paseo:agent-123`,
    `http://127.0.0.1:54321/./?token=${SECRET_TOKEN}&scope=paseo:agent-123`,
    `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:agent-123#`,
    `http://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:agent-123#frag`,
    `http://127.0.0.1:054321/?token=${SECRET_TOKEN}&scope=paseo:agent-123`,
    `HTTP://127.0.0.1:54321/?token=${SECRET_TOKEN}&scope=paseo:agent-123`,
    `http://127.0.0.1:54321/?token=${SECRET_TOKEN}\\x`,
  ];
  for (const rawBadUrl of rawNonCanonicalUrls) {
    assert.equal(parseLiveViewUrl(rawBadUrl).valid, false, `Expected parseLiveViewUrl invalid for ${rawBadUrl}`);
    assert.equal(
      parseScopedLiveViewUrl(rawBadUrl, "paseo:agent-123").valid,
      false,
      `Expected scoped check false for ${rawBadUrl}`,
    );
  }
});
