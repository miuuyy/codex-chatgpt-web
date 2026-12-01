import { describe, expect, test } from "bun:test";
import { emitWebProtocolResponse } from "../src/adapters/web/protocol/emit-response";
import { parseStrictWebResponse } from "../src/adapters/web/protocol";
import { bridgeToResponsesSSE, buildResponseJSON } from "../src/bridge";
import type { AdapterEvent } from "../src/types";

async function* eventsFromArray(events: AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  for (const event of events) {
    yield event;
  }
}

describe("Web protocol commentary → Codex reasoning summary", () => {
  test("phát thinking_delta với forceVisibleSummary=true trước tool call", () => {
    const parsed = parseStrictWebResponse(`<webResponse>
<commentary>Mình sẽ xem trạng thái git trước.</commentary>
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
</webResponse>`);
    expect(parsed.kind).toBe("tool_calls");
    if (parsed.kind !== "tool_calls") return;

    const events: AdapterEvent[] = [];
    emitWebProtocolResponse({
      result: parsed,
      clientTools: [
        { name: "exec_command", description: "Run command", parameters: {} },
      ],
      emit: event => events.push(event),
      createCallId: () => "call_test",
    });

    expect(events[0]).toEqual({
      type: "thinking_delta",
      thinking: "Mình sẽ xem trạng thái git trước.",
      forceVisibleSummary: true,
    });
    expect(events.some(event => event.type === "text_delta")).toBe(false);
    expect(events[1]?.type).toBe("tool_call_start");
    expect(events[events.length - 1]?.type).toBe("done");
  });

  test("không phát commentary khi tool call không có lời dẫn", () => {
    const parsed = parseStrictWebResponse(`<webResponse>
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
</webResponse>`);
    expect(parsed.kind).toBe("tool_calls");
    if (parsed.kind !== "tool_calls") return;

    const events: AdapterEvent[] = [];
    emitWebProtocolResponse({
      result: parsed,
      clientTools: [
        { name: "exec_command", description: "Run command", parameters: {} },
      ],
      emit: event => events.push(event),
      createCallId: () => "call_test",
    });

    expect(events.some(event => event.type === "text_delta")).toBe(false);
    expect(events.some(event => event.type === "thinking_delta")).toBe(false);
  });

  test("bridge SSE & JSON giữ visible reasoning summary cho forceVisibleSummary dù hideThinkingSummary=true", async () => {
    const events: AdapterEvent[] = [
      {
        type: "thinking_delta",
        thinking: "Đang kiểm tra trạng thái Git.",
        forceVisibleSummary: true,
      },
      { type: "tool_call_start", id: "call_1", name: "exec_command" },
      { type: "tool_call_delta", arguments: '{"cmd":"git status"}' },
      { type: "tool_call_end" },
      { type: "done", stopReason: "tool_use", endTurn: false },
    ];

    const stream = bridgeToResponsesSSE(
      eventsFromArray(events),
      "chatgpt/gpt-6.2",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { hideThinkingSummary: true },
    );
    const sseText = await new Response(stream).text();
    expect(sseText).toContain("response.reasoning_summary_text.delta");
    expect(sseText).toContain("Đang kiểm tra trạng thái Git.");

    const json = buildResponseJSON(events, "chatgpt/gpt-6.2", {
      hideThinkingSummary: true,
    }) as {
      output: Array<{ type: string; summary?: Array<{ type: string; text: string }> }>;
    };
    const reasoningItem = json.output.find(item => item.type === "reasoning");
    expect(reasoningItem?.summary).toEqual([
      { type: "summary_text", text: "Đang kiểm tra trạng thái Git." },
    ]);

    // Đảm bảo thinking_delta thông thường (không forceVisibleSummary) vẫn bị ẩn khi hideThinkingSummary=true
    const hiddenOnly = buildResponseJSON(
      [
        { type: "thinking_delta", thinking: "Suy luận ẩn mặc định" },
        { type: "text_delta", text: "Trả lời cuối" },
        { type: "done", stopReason: "stop", endTurn: true },
      ],
      "chatgpt/gpt-6.2",
      { hideThinkingSummary: true },
    ) as { output: Array<{ type: string }> };
    expect(hiddenOnly.output.some(item => item.type === "reasoning")).toBe(false);
  });
});
