/**
 * Markdown 渲染与链接白名单校验。
 *
 * 预览是「把文件内容变成界面」的路径，解析器写错了不会报错、只会静默显示错，
 * 所以这里断言真实产出的元素树。
 *
 * 用法：pnpm verify:markdown
 */

import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function loadModule() {
  const dir = mkdtempSync(join(tmpdir(), "pifm-md-"));
  const entry = join(dir, "entry.ts");
  const out = join(dir, "bundle.mjs");
  const src = join(process.cwd(), "src", "lib");

  writeFileSync(
    entry,
    `export { MarkdownPreview } from ${JSON.stringify(join(src, "markdown.tsx"))};\n` +
      `export { isSafeLink } from ${JSON.stringify(join(src, "linkSafety.ts"))};\n` +
      `export { markdownImagePath, loadMarkdownImage } from ${JSON.stringify(join(src, "markdownImages.ts"))};\n` +
      `export { openExternalLink } from ${JSON.stringify(join(src, "externalLink.ts"))};\n`,
  );

  await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: out,
    logLevel: "silent",
    // react 在 Node 里能直接解析；预览返回值是纯 React 元素对象，
    // 不需要 DOM 就能检查它的形状。
    external: [],
  });

  const mod = await import(pathToFileURL(out).href);
  return { ...mod, MarkdownPreview: mod.MarkdownPreview.type };
}

/** 把 React 元素树拍平成可断言的文本/标签序列。 */
function walk(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (typeof node === "object" && node.type) {
    // Expand the pure Markdown adapters. The image and code components use effects.
    if (typeof node.type === "function" && /^(?:Markdown|Preview\w+)$/.test(node.type.name)) {
      return walk(node.type(node.props), out);
    }
    out.push({ tag: tagOf(node.type), props: node.props ?? {}, node });
    walk(node.props?.children, out);
    return out;
  }
  return out;
}

/** Fragment 的 type 是 Symbol，转成可读标签。 */
function tagOf(type) {
  if (typeof type === "string") return type;
  if (typeof type === "symbol") return String(type) === "Symbol(react.fragment)" ? "fragment" : "symbol";
  if (typeof type === "function") return type.name || "fn";
  return "unknown";
}

const tagNames = (tree) => walk(tree).filter((item) => typeof item === "object").map((item) => item.tag);
const text = (tree) => walk(tree).filter((item) => typeof item === "string").join("");

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && detail ? `  → ${detail}` : ""}`);
};

const main = async () => {
  const mod = await loadModule();
  const noop = () => {};

  const imageTree = mod.MarkdownPreview({
    text: "![figure](./images/fig-02.png)", base: "dark", onLink: noop,
    filePath: "notes/guide.md", workspacePath: "/synthetic/project",
  });
  const image = walk(imageTree).find(item => typeof item === "object" && item.tag === "MarkdownImage");
  check(Boolean(image), "Markdown image uses the inline preview component");
  check(image?.props.filePath === "notes/guide.md", "Image retains its Markdown document path");
  check(image?.props.workspacePath === "/synthetic/project", "Image retains its selected root");
  for (const [source, expected] of [
    ["./images/fig-02.png", "notes/images/fig-02.png"],
    ["../fig%2002.png#anchor", "fig 02.png"],
    ["../图.png", "图.png"],
    ["../../outside.png", null], ["%2e%2e/%2e%2e/outside.png", null],
    ["https://example.com/image.png", null], ["//server/image.png", null],
    ["file:///tmp/image.png", null], ["C:\\image.png", null],
    ["data:image/png;base64,AA", null], ["javascript:alert(1)", null],
    ["%ZZ.png", null], ["image%00.png", null],
  ]) check(mod.markdownImagePath(source, "notes/guide.md") === expected, `image path: ${source}`);
  check(mod.markdownImagePath("fig.png", "/outside/guide.md") === null, "External documents cannot grant sibling reads");
  const previousWindow = globalThis.window;
  let reads = 0;
  let response = { ok: true, kind: "image", dataUri: "data:image/png;base64,AA==" };
  globalThis.window = { pluginBridge: { invoke: async (channel, payload) => {
    reads++;
    check(channel === "fm.read", "Images reuse the existing file read channel");
    check(JSON.stringify(payload) === JSON.stringify({ path: "notes/fig.png", workspacePath: "/synthetic/project" }), "Image reads retain the document root and never set external");
    return response;
  } } };
  try {
    check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === response.dataUri, "Image bytes reach the inline renderer");
    for (const refused of [
      { ok: false, code: "PERMISSION_DENIED" }, { ok: true, kind: "tooLarge" },
      { ok: true, kind: "text", text: "private" },
      { ok: true, kind: "image", dataUri: "https://example.com/leak" },
    ]) {
      response = refused;
      check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === null, "Unavailable or invalid images retain a placeholder");
    }
    const before = reads;
    await mod.loadMarkdownImage("../../outside.png", "notes/guide.md", "/synthetic/project");
    check(reads === before, "Escaping paths never reach the bridge");
    globalThis.window.pluginBridge.invoke = async () => { throw new Error("disconnected"); };
    check(await mod.loadMarkdownImage("fig.png", "notes/guide.md", "/synthetic/project") === null, "Disconnected bridge retains a placeholder");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }

  const fixture = mkdtempSync(join(tmpdir(), "pifm-markdown-images-"));
  const root = join(fixture, "project");
  const previousPi = globalThis.pi;
  const plugin = createRequire(import.meta.url)("../main.js");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  mkdirSync(join(root, "notes"), { recursive: true });
  mkdirSync(join(root, ".ssh"));
  const bareUrl = "https://example.com/x?y=1&z=2";
  writeFileSync(join(root, "notes/guide.md"), `![figure](../fig%2002.png)\n\nSee ${bareUrl}.`);
  writeFileSync(join(root, "fig 02.png"), png);
  writeFileSync(join(root, ".ssh/secret.png"), png);
  writeFileSync(join(fixture, "outside.png"), png);
  const escapeImage = process.platform === "win32" ? "escape/outside.png" : "escape.png";
  if (process.platform === "win32") symlinkSync(fixture, join(root, "escape"), "junction");
  else symlinkSync(join(fixture, "outside.png"), join(root, escapeImage));
  writeFileSync(join(root, "large.png"), "");
  truncateSync(join(root, "large.png"), 64 * 1024 * 1024);
  const opened = [];
  globalThis.pi = {
    workspace: { get: async () => ({ path: root, name: "Synthetic images" }) },
    plugin: { getDataPath: async () => join(fixture, "data"), getSettings: async () => ({}) },
    fs: {},
    shell: { openExternal: async (url) => { opened.push(url); } },
  };
  globalThis.window = { pluginBridge: { invoke: (channel, payload) => plugin.onPanelInvoke(channel, payload) } };
  try {
    const document = await plugin.onPanelInvoke("fm.read", { path: "notes/guide.md", workspacePath: root });
    check(document.ok && document.kind === "text", "User journey reads a real Markdown document");
    let linkRequest;
    const tree = mod.MarkdownPreview({
      text: document.text, base: "dark", filePath: document.path, workspacePath: root,
      onLink: (url) => { linkRequest = mod.openExternalLink(url); },
    });
    const rendered = walk(tree).find(item => typeof item === "object" && item.tag === "MarkdownImage");
    check(await mod.loadMarkdownImage(rendered.props.source, rendered.props.filePath, rendered.props.workspacePath) === `data:image/png;base64,${png.toString("base64")}`, "Document-relative preview reads actual PNG bytes through the plugin");
    const bareLink = walk(tree).find((item) => item.tag === "a");
    bareLink?.props.onClick?.({ preventDefault: noop });
    await linkRequest;
    check(opened.at(-1) === bareUrl, "Clicking a bare URL in a real Markdown file sends its exact URL to the host");
    for (const source of ["../missing.png", "../.ssh/secret.png", `../${escapeImage}`, "../large.png"]) {
      check(await mod.loadMarkdownImage(source, document.path, root) === null, `Real file reader preserves denial/fallback: ${source}`);
    }

    // issue #2：预览里的链接由主进程交给宿主 shell.openExternal（协议在两侧各校验一次）。
    const linkOk = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com/x?y=1" });
    check(linkOk.ok === true && opened.at(-1) === "https://example.com/x?y=1", "https:// 链接交给宿主打开", JSON.stringify(linkOk));
    check((await plugin.onPanelInvoke("fm.link.open", { url: "mailto:a@b.c" })).ok === true, "mailto 链接交给宿主打开");
    const before = opened.length;
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "  ", ""]) {
      const refused = await plugin.onPanelInvoke("fm.link.open", { url });
      check(refused.ok === false && refused.code === "INVALID_ARGUMENT", `危险或空的链接被拒：${JSON.stringify(url)}`, JSON.stringify(refused));
    }
    check(opened.length === before, "被拒绝的链接不会到达宿主");
    const noApi = globalThis.pi.shell;
    delete globalThis.pi.shell;
    const unsupported = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com" });
    check(unsupported.ok === false && unsupported.code === "UNSUPPORTED", "宿主没有 shell API 时明确降级", JSON.stringify(unsupported));
    globalThis.pi.shell = noApi;
    globalThis.pi.shell.openExternal = async () => { throw Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }); };
    const denied = await plugin.onPanelInvoke("fm.link.open", { url: "https://example.com" });
    check(denied.ok === false && denied.code === "PERMISSION_DENIED", "宿主的拒绝原样回给视图", JSON.stringify(denied));
  } finally {
    if (previousPi === undefined) delete globalThis.pi;
    else globalThis.pi = previousPi;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    rmSync(fixture, { recursive: true, force: true });
  }

  console.log("--- 链接白名单 ---");
  const safeLinks = ["https://example.com", "http://a.b/c", "mailto:a@b.c"];
  const unsafeLinks = [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>",
    "vbscript:msgbox",
    "file:///etc/passwd",
    "/relative/path",
    "relative.md",
    "",
  ];
  for (const link of safeLinks) check(mod.isSafeLink(link), `safe: ${link}`);
  for (const link of unsafeLinks) check(!mod.isSafeLink(link), `refused: ${link}`);

  console.log("\n--- 视图侧：通过桥把链接交给插件主进程（issue #2） ---");
  const bridgeWindow = globalThis.window;
  const sent = [];
  globalThis.window = { pluginBridge: { invoke: async (channel, payload) => {
    sent.push({ channel, payload });
    if (payload?.url === "mailto:closed@x.y") return { ok: false, code: "PERMISSION_DENIED", message: "denied" };
    return { ok: true };
  } } };
  try {
    await mod.openExternalLink("https://example.com/a?b=1");
    check(sent.at(-1)?.channel === "fm.link.open", "视图只走 fm.link.open 通道");
    check(sent.at(-1)?.payload?.url === "https://example.com/a?b=1", "URL 原样交给主进程");
    let refused = false;
    await mod.openExternalLink("mailto:closed@x.y").catch(() => { refused = true; });
    check(refused, "宿主拒绝时抛错，调用方降级成提示");
    globalThis.window.pluginBridge.invoke = async () => { throw new Error("disconnected"); };
    let disconnected = false;
    await mod.openExternalLink("https://example.com").catch(() => { disconnected = true; });
    check(disconnected, "桥不可用时抛错，不会静默");
  } finally {
    if (bridgeWindow === undefined) delete globalThis.window;
    else globalThis.window = bridgeWindow;
  }

  console.log("\n--- 块级元素 ---");
  // CodeBlock is the existing effectful syntax-highlighting component.
  const cases = [
    ["# 标题", ["fragment", "h1"]],
    ["## 二级", ["fragment", "h2"]],
    ["###### 六级", ["fragment", "h6"]],
    ["####### 七级不是标题", ["fragment", "p"]],
    ["普通段落", ["fragment", "p"]],
    ["---", ["fragment", "hr"]],
    ["> 引用", ["fragment", "blockquote", "p"]],
    ["- a\n- b", ["fragment", "ul", "li", "li"]],
    ["1. a\n2. b", ["fragment", "ol", "li", "li"]],
    ["```ts\nconst a = 1;\n```", ["fragment", "CodeBlock"]],
    // CommonMark 的 0–3 空格缩进口径（issue #7）：标题与围栏都允许缩进。
    [" ## 一空格缩进的标题", ["fragment", "h2"]],
    ["   ### 三空格缩进的标题", ["fragment", "h3"]],
    ["    #### 四空格是缩进代码块，不是标题", ["fragment", "CodeBlock"]],
    [" ```text\na/<hero>\n ```", ["fragment", "CodeBlock"]],
    ["  ```js title\nconst a = 1;\n  ```", ["fragment", "CodeBlock"]],
    ["~~~~\ncode\n~~~~", ["fragment", "CodeBlock"]],
    ["```\n```js\n         ```", ["fragment", "CodeBlock"]],
    [
      "| a | b |\n| --- | --- |\n| 1 | 2 |",
      ["fragment", "div", "table", "thead", "tr", "th", "th", "tbody", "tr", "td", "td"],
    ],
  ];

  for (const [source, expected] of cases) {
    const tags = tagNames(mod.MarkdownPreview({ text: source, base: "dark", onLink: noop }));
    const ok = JSON.stringify(tags) === JSON.stringify(expected);
    check(ok, `“${source.split("\n")[0]}” → ${expected.join(">")}`, `got ${tags.join(">")}`);
  }

  console.log("\n--- 围栏的 info 串与收尾规则 ---");
  const languageOf = (source) => {
    const block = walk(mod.MarkdownPreview({ text: source, base: "dark", onLink: noop }))
      .find((item) => typeof item === "object" && item.tag === "CodeBlock");
    return block?.props.language;
  };
  check(languageOf("```ts\nx\n```") === "ts", "info 串只有一个词");
  check(languageOf("```js title\nx\n```") === "js", "info 串带空格时语言取第一段");
  check(languageOf("  ```ts twoslash\nx\n  ```") === "ts", "缩进围栏的 info 串照常见语言");
  check(languageOf("```\nx\n```") === "", "没有 info 串时语言为空");
  check(
    JSON.stringify(tagNames(mod.MarkdownPreview({ text: "```\n```js\n```", base: "dark", onLink: noop }))) ===
      JSON.stringify(["fragment", "CodeBlock"]),
    "代码块里的非收尾围栏行不会提前结束代码块",
  );
  check(
    // CodeBlock 的正文在组件内部渲染，未渲染的树里只剩 props.code。
    String(walk(mod.MarkdownPreview({ text: "```text\na/<hero>\n```", base: "dark", onLink: noop }))
      .find((item) => typeof item === "object" && item.tag === "CodeBlock")?.props.code ?? "").includes("<hero>"),
    "占位符以纯文本出现在代码块里",
  );

  console.log("\n--- 行内元素 ---");
  const inline = [
    ["**粗**", "strong", "粗"],
    ["*斜*", "em", "斜"],
    ["~~删~~", "del", "删"],
    ["`code`", "code", "code"],
    ["a **b** c", "strong", "b"],
  ];
  for (const [source, tag, inner] of inline) {
    const tree = mod.MarkdownPreview({ text: source, base: "dark", onLink: noop });
    const tags = tagNames(tree);
    const body = text(tree);
    check(tags.includes(tag) && body.includes(inner), `${source} → <${tag}>${inner}</${tag}>`);
  }

  console.log("\n--- Nested inline elements ---");
  const nestedInline = [
    ["[**粗链接**](https://example.com)", "strong"],
    ["**粗 `代码` 粗**", "strong"],
    ["*斜 [链](https://a.b) 斜*", "em"],
    ["**a *b* c**", "strong"],
  ];
  for (const [source, tag] of nestedInline) {
    const tags = tagNames(mod.MarkdownPreview({ text: source, base: "dark", onLink: noop }));
    check(tags.includes(tag), `Nested: ${source}`, tags.join(">"));
  }

  console.log("\n--- 任务列表 ---");
  const taskTree = mod.MarkdownPreview({
    text: "- [x] 完成\n- [ ] 未完成",
    base: "dark",
    onLink: noop,
  });
  const boxes = walk(taskTree).filter((item) => typeof item === "object" && item.tag === "input");
  check(boxes.length === 2, "两个复选框", `got ${boxes.length}`);
  check(boxes[0]?.props.checked === true, "第一项已勾选");
  check(boxes[1]?.props.checked === false, "第二项未勾选");
  check(boxes.every(({ props }) => props.disabled === true), "Preview task checkboxes are read-only");

  console.log("\n--- 嵌套列表 ---");
  const nested = mod.MarkdownPreview({
    text: "- a\n  - a1\n  - a2\n- b",
    base: "dark",
    onLink: noop,
  });
  const nestedTags = tagNames(nested);
  check(
    nestedTags.filter((tag) => tag === "ul").length === 2,
    "缩进产生第二层 ul",
    nestedTags.join(">"),
  );

  console.log("\n--- 链接渲染不导航 ---");
  let clicked = "";
  const linkTree = mod.MarkdownPreview({
    text: "[点我](https://example.com)",
    base: "dark",
    onLink: (url) => {
      clicked = url;
    },
  });
  const anchors = walk(linkTree).filter((item) => typeof item === "object" && item.tag === "a");
  check(anchors.length === 1, "渲染出一个链接");
  check(anchors[0]?.props.href === undefined, "不带 href（不会导航）");
  anchors[0]?.props.onClick?.({ preventDefault: noop });
  check(clicked === "https://example.com", "点击回调拿到 URL", clicked);
  for (const [source, expected] of [
    ["[Docs](https://example.com/docs(v1))", "https://example.com/docs(v1)"],
    ["[Docs][doc]\n\n[doc]: https://example.com/docs", "https://example.com/docs"],
  ]) {
    clicked = "";
    const tree = mod.MarkdownPreview({ text: source, base: "dark", onLink: (url) => { clicked = url; } });
    const link = walk(tree).find((item) => item.tag === "a");
    link?.props.onKeyDown?.({ key: "Enter", preventDefault: noop });
    check(clicked === expected, `CommonMark link opens by keyboard: ${expected}`, clicked);
  }
  const codeUrls = mod.MarkdownPreview({
    text: "`https://example.com/inline`\n\n```\nhttps://example.com/code\n```", base: "dark", onLink: noop,
  });
  check(!tagNames(codeUrls).includes("a"), "URLs in inline and fenced code remain code");

  console.log("\n--- 危险链接被标记，且仍不导航 ---");
  const evil = mod.MarkdownPreview({
    text: "[x](javascript:alert(1))",
    base: "dark",
    onLink: (url) => {
      clicked = `EVIL:${url}`;
    },
  });
  const evilAnchor = walk(evil).find((item) => typeof item === "object" && item.tag === "a");
  check(
    typeof evilAnchor?.props.className === "string" && evilAnchor.props.className.includes("unsafe"),
    "危险协议带 unsafe 类",
  );
  check(evilAnchor?.props.href === undefined, "危险链接同样没有 href");

  console.log("\n--- 无原始 HTML 注入面 ---");
  const xss = mod.MarkdownPreview({
    text: '<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>',
    base: "dark",
    onLink: noop,
  });
  const xssTags = tagNames(xss);
  check(!xssTags.includes("img"), "原始 <img> 不会被解析成元素（被转义为文本）");
  check(!xssTags.includes("script"), "原始 <script> 不会被解析成元素");
  check(text(xss).includes("<script>"), "它们以纯文本形式原样显示");
  const usesDangerousHtml = walk(xss).some(
    (item) => typeof item === "object" && "dangerouslySetInnerHTML" in (item.props ?? {}),
  );
  check(!usesDangerousHtml, "任何节点都没有 dangerouslySetInnerHTML");

  console.log("\n--- 表格对齐 ---");
  const aligned = mod.MarkdownPreview({
    text: "| l | c | r |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |",
    base: "dark",
    onLink: noop,
  });
  const cells = walk(aligned).filter((item) => typeof item === "object" && item.tag === "td");
  check(cells[0]?.props.style?.textAlign === "left", "左对齐");
  check(cells[1]?.props.style?.textAlign === "center", "居中");
  check(cells[2]?.props.style?.textAlign === "right", "右对齐");

  console.log(`\n${failures === 0 ? "MARKDOWN VERIFY PASSED" : `${failures} FAILURE(S)`}`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error("VERIFY HARNESS ERROR:", error);
  process.exit(1);
});
