import assert from "node:assert/strict";
import { test } from "node:test";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { detectAll } from "tinyld/light";
import { CHINESE, ENGLISH, englishTerminal, hasNonEnglishText, withAgentLanguage } from "../ui/public/language.js";
import { displayText, setLanguageDetector, translate } from "../ui/public/i18n.js";

setLanguageDetector(detectAll);

test("the shipped documentation contains no non-Latin text", () => {
  const root = new URL("../", import.meta.url);
  const files = globSync([
    "{README,ACCOUNTS,AGENTS,APPLY,CLAUDE,SCREEN,SEARCH}.md",
    "{docs,examples,skills}/**/*.md",
  ], { cwd: fileURLToPath(root) });
  assert.ok(files.includes("README.md"));
  for (const file of files) {
    const content = readFileSync(new URL(file.replaceAll("\\", "/"), root), "utf8");
    assert.ok(!hasNonEnglishText(content), `Translate non-English text in ${file}`);
  }
});

test("English covers the static interface and never uses Chinese text for its labels", () => {
  const html = readFileSync(new URL("../ui/public/index.html", import.meta.url), "utf8");
  const fields = [...html.matchAll(/>([^<>]+)</g), ...html.matchAll(/(?:title|placeholder|aria-label)="([^"]+)"/g)];
  for (const [, value] of fields) {
    if (!hasNonEnglishText(value)) continue;
    const translated = displayText(value.trim(), ENGLISH, null);
    assert.ok(translated && !hasNonEnglishText(translated), value.trim());
  }
  assert.equal(translate(ENGLISH, "职位按小时计酬且为合同工（contract），按二筛规则直接标记为不可投递：Hourly, 1099 contract."),
    "Cannot apply: the posting describes hourly contract work. Hourly, 1099 contract.");
  assert.equal(translate(ENGLISH, "已连接 {0} · {1}", "fixture@example.invalid", "只读（未授权发送）"),
    "Connected: fixture@example.invalid · Read-only (sending not authorized)");
  assert.equal(displayText("中文原文", CHINESE), "中文原文");
  assert.equal(displayText("Select Mock Software Engineer · Fictional Labs", ENGLISH),
    "Select Mock Software Engineer · Fictional Labs");
});

test("English terminal output preserves ASCII, masks non-English prose and localizes known notices", () => {
  const input = "Please wait while I review the application.\r\n\x1b[96m[二筛已完成，两轮结果已保存。]\x1b[0m\n"
    + "我需要确认。\r\nJe vais lire les documents pour analyser ce poste.\r\n"
    + "{\"message\":\"\\u8bf7\\u7b49\"}\r\n";
  const output = englishTerminal(input, detectAll, text => displayText(text, ENGLISH));
  assert.match(output, /Please wait while I review/);
  assert.match(output, /Reference screening finished/);
  assert.equal((output.match(/Non-English output hidden/g) ?? []).length, 3);
  assert.doesNotMatch(output, /[\p{Script=Han}]|Je vais|\\u8bf7/u);
  assert.match(withAgentLanguage("Run the usual workflow.", ENGLISH), /English \(en-US\).*all replies/);
  assert.match(withAgentLanguage(undefined, CHINESE), /Simplified Chinese/);
});
