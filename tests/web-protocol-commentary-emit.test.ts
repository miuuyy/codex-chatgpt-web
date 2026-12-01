import { describe, expect, test } from "bun:test";
import { emitWebProtocolResponse } from "../src/adapters/web/protocol/emit-response";
import { parseStrictWebResponse } from "../src/adapters/web/protocol";
import type { AdapterEvent } from "../src/types";

describe("Web protocol commentary → Codex phase=commentary", () => {
  test("phát text_delta phase=commentary trước tool call", () => {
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
      type: "text_delta",
      text: "Mình sẽ xem trạng thái git trước.",
      phase: "commentary",
    });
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
  });
});
