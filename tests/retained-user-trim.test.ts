import { expect, test } from "bun:test";
import { withoutStaleRetainedUserMessages } from "../src/adapters/chatgpt-web/prompt";
import { SUMMARY_PREFIX } from "../src/responses/compaction";
import type { CodexMessage } from "../src/types";

const user = (text: string, extra: object = {}): CodexMessage =>
  ({ role: "user", content: text, timestamp: 0, ...extra }) as CodexMessage;
const dev = (text: string): CodexMessage => ({ role: "developer", content: text, timestamp: 0 }) as CodexMessage;
const summary = user(`${SUMMARY_PREFIX}\n\nstate`);
const texts = (m: CodexMessage[]) => m.map(x => (typeof x.content === "string" ? x.content : "[parts]"));

test("no summary is a no-op", () => {
  const m = [user("a".repeat(100)), user("b".repeat(100))];
  expect(withoutStaleRetainedUserMessages(m, 50)).toEqual(m);
});

test("budget 0 disables the trim", () => {
  const m = [user("a".repeat(100)), user("b".repeat(100)), summary];
  expect(withoutStaleRetainedUserMessages(m, 0)).toEqual(m);
});

test("keeps newest pre-summary user messages within budget, drops older whole", () => {
  const m = [user("old1-" + "x".repeat(50)), user("old2-" + "x".repeat(50)), user("new-" + "x".repeat(50)), summary, user("after")];
  const out = texts(withoutStaleRetainedUserMessages(m, 120));
  expect(out.some(t => t.startsWith("old1-"))).toBe(false);
  expect(out.some(t => t.startsWith("old2-"))).toBe(true);
  expect(out.some(t => t.startsWith("new-"))).toBe(true);
  expect(out.filter(t => t.includes("<codex_transport_resume>")).length).toBe(1);
  expect(out.at(-1)).toBe("after");
  expect(out.findIndex(t => t.includes("<codex_transport_resume>"))).toBeLessThan(out.findIndex(t => t.startsWith("old2-")));
});

test("always keeps the newest message even when it exceeds the budget", () => {
  const m = [user("old"), user("N".repeat(500)), summary];
  const out = texts(withoutStaleRetainedUserMessages(m, 10));
  expect(out.some(t => t.startsWith("NNN"))).toBe(true);
  expect(out).not.toContain("old");
});

test("developer, skill and contextual messages are exempt", () => {
  const m = [
    dev("policy"), user("skill", { origin: "codex_skill" }), user("# AGENTS.md\nrules"),
    user("old" + "x".repeat(200)), user("new"), summary,
  ];
  const out = texts(withoutStaleRetainedUserMessages(m, 50));
  expect(out).toContain("policy");
  expect(out).toContain("skill");
  expect(out).toContain("# AGENTS.md\nrules");
  expect(out.some(t => t.startsWith("old"))).toBe(false);
  expect(out).toContain("new");
});

test("messages after the summary are never trimmed", () => {
  const big = user("z".repeat(500));
  const out = withoutStaleRetainedUserMessages([user("a"), summary, big], 10);
  expect(out.at(-1)).toBe(big);
});
