# 145: Báo oan `MISSING_RESPONSE_ENVELOPE` khi `<webResponse>` bọc trong fence ` ```xml ` hoặc nhãn ngôn ngữ khác (`rp_af11c181`)

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Phạm vi:** `src/adapters/web/protocol/strict-response-parser.ts`, `tests/m365-strict-response-protocol.test.ts`

## ⚡ TL;DR
- **Triệu chứng:** Phản hồi hợp lệ dạng ```` ```xml\n<webResponse>\nOK\n</webResponse>\n``` ```` (case `rp_af11c181-6a29-46bb-860e-8ce600607ace` trên AI Studio & Gemini) bị bắt lỗi `MISSING_RESPONSE_ENVELOPE`, ép retry oan.
- **Nguyên nhân gốc rễ:** Bước 3 trong `unwrapTransportFence()` chỉ bóc prefix ```` `markdown ```` (cứng tên `markdown`), bỏ sót nhãn fence khác như `xml`, `plaintext`... nên `framed.startsWith("<webResponse>")` trả về `false`.
- **Cách sửa:** Mở rộng regex bước 3 thành `/^`{1,4}(?:[\w+-]*[ \t]*\r?\n|[ \t]+)(<webResponse>[\s\S]*)$/` để nhận mọi nhãn ngôn ngữ fence hợp lệ nhưng vẫn chặn lời dẫn nhiều từ trên dòng fence mở.

## Kiểm chứng
- `bun test tests/m365-strict-response-protocol.test.ts tests/response-parse-diagnostics.test.ts tests/web-protocol-commentary-emit.test.ts` + `bun run typecheck` + `bun run build`: PASS.
