import {test,expect} from "bun:test";
import {chromium,type Browser} from "playwright-core";
import {observeChatGptAttachmentUploads} from "../src/adapters/chatgpt-web/attachment-upload";
import {ChatGptBrowserWorker} from "../src/adapters/chatgpt-web/browser-worker";
import {ChatGptWebAdapterError} from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptExternalTurnProgress } from "../src/adapters/chatgpt-web/turn-progress";
import { chatGptAttachmentNamePattern, chatGptAttachmentPreview } from "../src/chatgpt-ui/composer";

test("chatGptAttachmentNamePattern matches exact and ChatGPT-deduplicated names without colliding (#1000)", () => {
  const pattern = chatGptAttachmentNamePattern("codex-input-image-1.png");
  expect(pattern.test("codex-input-image-1.png")).toBe(true);
  expect(pattern.test("codex-input-image-1(20261124-215438).png")).toBe(true);
  expect(pattern.test("codex-input-image-1 (1).png")).toBe(true);
  expect(pattern.test("codex-input-image-10.png")).toBe(false);
  expect(pattern.test("codex-input-image-1(copy).png")).toBe(false);
  expect(pattern.test("Remove codex-input-image-1(20261124-215438).png")).toBe(false);
  expect(pattern.test("codex-input-image-1.jpg")).toBe(false);
});

test("image name matching accepts verified WebP conversions while preserving stem and MIME boundaries", () => {
  const png = chatGptAttachmentNamePattern("codex-input-image-1.png", "image/png");
  expect(png.test("codex-input-image-1.png")).toBe(true);
  expect(png.test("codex-input-image-1.webp")).toBe(true);
  expect(png.test("codex-input-image-1 (1).webp")).toBe(true);
  expect(png.test("codex-input-image-1(20261202-091435).webp")).toBe(true);
  expect(png.test("codex-input-image-10.webp")).toBe(false);
  expect(png.test("codex-input-image-1(copy).webp")).toBe(false);
  expect(png.test("codex-input-image-1.jpeg")).toBe(false);
  const jpeg = chatGptAttachmentNamePattern("photo.jpeg", "image/jpeg");
  expect(jpeg.test("photo.webp")).toBe(true);
  expect(jpeg.test("photo (2).jpeg")).toBe(true);
  expect(jpeg.test("photo.jpg")).toBe(false);
  const text = chatGptAttachmentNamePattern("report.png", "text/plain");
  expect(text.test("report.png")).toBe(true);
  expect(text.test("report.webp")).toBe(false);
  expect(chatGptAttachmentNamePattern("plain.txt").test("plain.webp")).toBe(false);
});

const executable=process.env.CHATGPT_DOM_TEST_BROWSER;
const html=`<form><div id="prompt-textarea" contenteditable="true">original message</div><input data-testid="upload-photos-input" type="file" multiple><button data-testid="send-button" type="button" onclick="window.sends++">Send</button></form>
<script>window.sends=0;document.querySelector('input').onchange=()=>{const card=document.createElement('div');card.role='group';card.setAttribute('aria-label','codex-input-image-1.png');card.textContent='photo';document.querySelector('form').append(card);window.job=fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'codex-input-image-1.png',file_id:'owned-file'})}).then(r=>r.text()).catch(()=>{});};</script>`;

async function fixture(run:(browser:Browser,base:string)=>Promise<void>,handler:(request:Request)=>Response|Promise<Response>,document=html){
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:r=>new URL(r.url).pathname==='/'?new Response(document,{headers:{'content-type':'text/html'}}):new URL(r.url).pathname==='/favicon.ico'?new Response(''):handler(r)});
 const browser=await chromium.launch({executablePath:executable,headless:true});
 try{await run(browser,`http://127.0.0.1:${server.port}`);}finally{await browser.close();server.stop(true);}
}
const prompt={text:'original message',images:[{ref:'codex-input-image-1',imageUrl:'data:image/png;base64,'+Buffer.from('test').toString('base64')}]};

test.skipIf(!executable)("the composer can verify a named image thumbnail without a preview button (#996)", async () => {
  const fileName = "codex-input-image-1.png";
  const thumbnail = `<div class="composer-attachment-surface"><span class="composer-attachment-surface"><img alt="${fileName}" width="20" height="20"></span></div>`;
  const document = `<form><div id="prompt-textarea" contenteditable="true">Prompt</div>
    <input type="file" multiple><button type="submit">Send</button>
    <div data-composer-attachments><img alt="${fileName}">${thumbnail.replace(fileName, "other.png")}
      <div class="composer-attachment-surface"><span class="composer-attachment-surface"><span role="progressbar"></span></span></div></div>
    <div data-composer-attachments inert>${thumbnail}</div>
    <div hidden class="composer-attachment-surface" role="button" aria-label="${fileName}"></div></form>
    <div data-composer-attachments>${thumbnail}</div>`;
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    const preview = chatGptAttachmentPreview(page.locator("form"), { name: fileName, mimeType: "image/png" });
    expect(await preview.count()).toBe(0);
    await page.locator("input").evaluate(input => {
      input.addEventListener("change", () => void fetch("/backend-api/files/process_upload_stream", {
        method: "POST", body: JSON.stringify({ file_name: "codex-input-image-1.png" }),
      }));
    });
    await page.locator("form [data-composer-attachments]:not([inert])").evaluate((row, markup) => {
      row.insertAdjacentHTML("beforeend", markup);
    }, thumbnail);
    expect(await preview.count()).toBe(1);
    expect(await chatGptAttachmentPreview(page.locator("form"), { name: fileName, mimeType: "text/plain" }).count()).toBe(0);
    const worker = Object.create(ChatGptBrowserWorker.prototype);
    await worker.attachFiles(page, prompt, AbortSignal.timeout(5_000));
  }, () => new Response('{"event":"file.processing.completed"}\n', {
    headers: { "content-type": "application/x-ndjson" },
  }), document);
}, 15_000);

test.skipIf(!executable)("the composer verifies an image preview renamed with a ChatGPT timestamp suffix (#1000)", async () => {
  const renamed = "codex-input-image-1(20261124-215438).png";
  const tile = `<div class="composer-attachment-surface" role="button" aria-label="${renamed}" tabindex="0" type="button" aria-haspopup="dialog" aria-expanded="false" data-state="closed"><span class="composer-attachment-surface"><img alt="${renamed}" width="20" height="20"></span><button type="button" aria-label="Remove ${renamed}">x</button></div>`;
  const otherTile = tile.replaceAll(renamed, "codex-input-image-10.png");
  const document = `<form><div id="prompt-textarea" contenteditable="true">Prompt</div>
    <input type="file" multiple><button type="submit">Send</button>
    <div data-composer-attachments data-visible-attachments>${otherTile}</div>
    <div data-composer-attachments inert>${tile}</div></form>`;
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    const preview = chatGptAttachmentPreview(page.locator("form"), { name: "codex-input-image-1.png", mimeType: "image/png" });
    expect(await preview.count()).toBe(0);
    await page.locator("input").evaluate((input, fileName) => {
      input.addEventListener("change", () => void fetch("/backend-api/files/process_upload_stream", {
        method: "POST", body: JSON.stringify({ file_name: fileName }),
      }));
    }, renamed);
    await page.locator("form [data-composer-attachments]:not([inert])").evaluate((row, markup) => {
      row.insertAdjacentHTML("beforeend", markup);
    }, tile);
    expect(await preview.count()).toBe(1);
    const worker = Object.create(ChatGptBrowserWorker.prototype);
    await worker.attachFiles(page, prompt, AbortSignal.timeout(5_000));
  }, () => new Response('{"event":"file.processing.completed"}\n', {
    headers: { "content-type": "application/x-ndjson" },
  }), document);
}, 15_000);

test.skipIf(!executable)('saved-chat uploads use the active composer while the hidden home composer remains mounted',async()=>{
 let uploads=0;
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  await page.evaluate(()=>{
   const hidden=document.createElement('form');hidden.hidden=true;hidden.dataset.chatgptComposer='';hidden.dataset.composerPlacement='home';
   hidden.innerHTML='<div contenteditable="true" id="prompt-textarea">hidden draft</div><input data-testid="upload-photos-input" type="file" multiple>';
   document.body.append(hidden);
  });
  const worker=Object.create(ChatGptBrowserWorker.prototype) as any;
  await worker.attachFiles(page,prompt,AbortSignal.timeout(3000));
  expect(uploads).toBe(1);
  expect(await page.locator('form[hidden] input').evaluate((input:any)=>input.files.length)).toBe(0);
  expect(await page.locator('form:not([hidden]) input').evaluate((input:any)=>input.files.length)).toBe(1);
  expect(await page.evaluate(()=> (window as any).sends)).toBe(0);
 },()=>{uploads++;return new Response(JSON.stringify({event:'file.processing.completed'})+'\n',{headers:{'content-type':'application/x-ndjson'}});});
},10000);

for (const phase of ['creation','processing']) test.skipIf(!executable)(`an owned ${phase} upload limit stops attachment preparation without sending or retrying`,async()=>{
 let requests=0;
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  const worker=Object.create(ChatGptBrowserWorker.prototype) as any;
  const error=await worker.attachFiles(page,prompt,AbortSignal.timeout(3000)).then(()=>undefined,(e:unknown)=>e);
  expect(error).toBeInstanceOf(ChatGptWebAdapterError);
  expect(error.code).toBe('upload_quota_exceeded');expect(error.status).toBe(429);expect(error.retryable).toBe(false);
  expect(requests).toBe(1);expect(await page.evaluate(()=> (window as any).sends)).toBe(0);
  expect(await page.locator('#prompt-textarea').textContent()).toBe('original message');
 },()=>{requests++;return new Response('{}',{status:429,headers:{'content-type':'application/json'}});},
 phase==='creation'?html.replace('/backend-api/files/process_upload_stream','/backend-api/files'):html);
},10000);

test.skipIf(!executable)('file creation alone cannot complete an upload and unrelated creation failures are ignored',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  const observer=await observeChatGptAttachmentUploads(page,[{ name: 'wanted.png', mimeType: 'image/png' }]);
  try{
   let ready=false;void observer.wait().then(()=>{ready=true;},()=>{});
   await page.evaluate(async()=>{
    for(const file_name of ['other.png','wanted.png'])await fetch('/backend-api/files',{method:'POST',body:JSON.stringify({file_name})});
   });
   await Bun.sleep(50);observer.throwIfFailed();expect(ready).toBe(false);
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'wanted.png'})});});
   await observer.wait(AbortSignal.timeout(3000));expect(ready).toBe(true);
  }finally{await observer.dispose();}
 },async r=>{
  const b=await r.json() as any;
  if(new URL(r.url).pathname==='/backend-api/files')return new Response('{}',{status:b.file_name==='other.png'?429:200});
  return new Response(JSON.stringify({event:'file.processing.completed'})+'\n',{headers:{'content-type':'application/x-ndjson'}});
 });
},10000);

test.skipIf(!executable)('an enabled send button cannot bypass delayed processing or an HTTP 503',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  const worker=Object.create(ChatGptBrowserWorker.prototype) as any;
  let error:any;try{await worker.attachFiles(page,prompt,AbortSignal.timeout(5000));}catch(e){error=e;}
  expect(error).toBeInstanceOf(ChatGptWebAdapterError);expect(error.code).toBe('chatgpt_attachment_upload_failed');expect(error.message).toContain('HTTP 503');
  expect(error.retryable).toBe(false);expect(await page.evaluate(()=> (window as any).sends)).toBe(0);
  expect(await page.locator('#prompt-textarea').textContent()).toBe('original message');expect(await page.getByRole('group').count()).toBe(1);
 },async()=>{await Bun.sleep(250);return new Response('unavailable',{status:503});});
},10000);

test.skipIf(!executable)('processing completion is required and accepted before the upload stream closes',async()=>{
 let completed=false;
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);const worker=Object.create(ChatGptBrowserWorker.prototype) as any;
  let returned=false;const attachment=worker.attachFiles(page,prompt,AbortSignal.timeout(5000)).then(()=>{returned=true;});
  await Bun.sleep(150);expect(returned).toBe(false);await attachment;expect(completed).toBe(true);
  expect(await page.evaluate(()=> (window as any).sends)).toBe(0);
  await page.getByTestId('send-button').click();expect(await page.evaluate(()=> (window as any).sends)).toBe(1);
 },()=>new Response(new ReadableStream({async start(controller){
  controller.enqueue(new TextEncoder().encode('{"event":"file.processing.file_ready","file_id":"owned-file"}\n'));
  await Bun.sleep(350);completed=true;controller.enqueue(new TextEncoder().encode('{"event":"file.processing.completed","file_id":"owned-file"}\n'));
  // Deliberately keep the response open: success must not wait for loadingfinished.
 }}),{headers:{'content-type':'application/x-ndjson'}}));
},10000);

test.skipIf(!executable)('HTTP 200 processing errors fail and unrelated uploads cannot complete this turn',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);const observer=await observeChatGptAttachmentUploads(page,[{ name: 'wanted.png', mimeType: 'image/png' }]);
  try{
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'other.png'})});});
   let returned=false;void observer.wait().then(()=>{returned=true;},()=>{});await Bun.sleep(80);expect(returned).toBe(false);
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'wanted.png'})});});
   await expect(observer.wait()).rejects.toThrow('file.processing.error');
  }finally{await observer.dispose();}
 },async request=>{const body=await request.json() as any;return new Response(JSON.stringify({event:body.file_name==='wanted.png'?'file.processing.error':'file.processing.completed'})+'\n',{headers:{'content-type':'application/x-ndjson'}});});
},10000);

test.skipIf(!executable)('unfinished processing is cancelled without leaking the browser observation',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);const observer=await observeChatGptAttachmentUploads(page,[{ name: 'wanted.png', mimeType: 'image/png' }]);
  const pending = observer.wait().then(() => "completed", (error: Error) => error.message);
  try{await expect(observer.wait(AbortSignal.timeout(80))).rejects.toThrow();}finally{await observer.dispose();}
  expect(await pending).toBe("Upload observation ended");
  expect(await page.evaluate(()=>document.title)).toBe('');
 },()=>new Response(''));
},10000);


test.skipIf(!executable)('all owned files must complete, including a final event without a newline',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  const observer=await observeChatGptAttachmentUploads(page,[{ name: 'first.png', mimeType: 'image/png' }, { name: 'second.png', mimeType: 'image/png' }]);
  try{
   let returned=false;void observer.wait().then(()=>{returned=true;},()=>{});
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'first.png'})});});
   await Bun.sleep(80);expect(returned).toBe(false);
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'second.png'})});});
   await observer.wait(AbortSignal.timeout(3000));expect(returned).toBe(true);
  }finally{await observer.dispose();}
 },()=>new Response(JSON.stringify({event:'file.processing.completed'}),{headers:{'content-type':'application/x-ndjson'}}));
},10000);

test.skipIf(!executable)('file-ready without terminal completion fails when the response ends',async()=>{
 await fixture(async(browser,base)=>{
  const page=await browser.newPage();await page.goto(base);
  const observer=await observeChatGptAttachmentUploads(page,[{ name: 'wanted.png', mimeType: 'image/png' }]);
  try{
   await page.evaluate(async()=>{await fetch('/backend-api/files/process_upload_stream',{method:'POST',body:JSON.stringify({file_name:'wanted.png'})});});
   await expect(observer.wait(AbortSignal.timeout(3000))).rejects.toThrow('without a completion event');
  }finally{await observer.dispose();}
 },()=>new Response(JSON.stringify({event:'file.processing.file_ready'})+'\n',{headers:{'content-type':'application/x-ndjson'}}));
},10000);

test.skipIf(!executable)("five WebP-renamed image previews confirm all uploads before a single Send (#1000)", async () => {
  const images = Array.from({ length: 5 }, (_, i) => ({
    ...prompt.images[0]!, ref: `codex-input-image-${i + 1}`,
  }));
  const received: string[] = [];
  let submissions = 0;
  const progress = new ChatGptExternalTurnProgress();
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    await page.locator("input").evaluate(input => {
      input.addEventListener("change", () => {
        for (const file of (input as HTMLInputElement).files!) {
          const name = file.name.replace(".png", "(20261202-091435).webp");
          const tile = document.createElement("button");
          tile.className = "composer-attachment-surface";
          tile.setAttribute("aria-label", name);
          tile.textContent = name;
          document.querySelector("[data-composer-attachments]")!.append(tile);
          void fetch("/backend-api/files/process_upload_stream", { method: "POST", body: JSON.stringify({ file_name: name }) });
        }
      });
    });
    const worker = Object.create(ChatGptBrowserWorker.prototype);
    const baseline = await worker.captureSubmissionBaseline(page, "Draft");
    await worker.attachFiles(page, { ...prompt, images }, AbortSignal.timeout(5_000));
    expect(submissions).toBe(0);
    expect(await worker.sendAttachedPrompt(page, baseline, undefined, AbortSignal.timeout(5_000), progress)).toBe("mcp_tool_call");
    expect(submissions).toBe(1);
    expect(received.sort()).toEqual(images.map(image => image.ref + "(20261202-091435).webp"));
  }, async request => {
    if (new URL(request.url).pathname === "/submit") {
      submissions++;
      progress.recordToolBatch(1);
      return new Response("accepted");
    }
    const { file_name } = await request.json() as { file_name: string };
    received.push(file_name);
    return new Response('{"event":"file.processing.completed"}\n', { headers: { "content-type": "application/x-ndjson" } });
  }, '<form><div id="prompt-textarea" contenteditable="true">Draft</div><input type="file" multiple><div data-composer-attachments></div><button type="submit">Send</button></form>'
    + '<script>document.querySelector("form").onsubmit = e => { e.preventDefault(); fetch("/submit", { method: "POST" }); };</script>');
}, 15_000);

test.skipIf(!executable)("mixed PNG, JPEG, and ordinary-file uploads require their independent processing completions", async () => {
  const expected = [
    { name: "first.png", mimeType: "image/png" },
    { name: "second.jpeg", mimeType: "image/jpeg" },
    { name: "notes.txt", mimeType: "text/plain" },
  ];
  const requests: string[] = [];
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    const observer = await observeChatGptAttachmentUploads(page, expected);
    try {
      let resolved = false;
      void observer.wait().then(() => { resolved = true; }).catch(() => {});
      const waitForCount = async (count: number) => {
        const deadline = Date.now() + 3000;
        while (observer.completedCount < count && Date.now() < deadline) await Bun.sleep(20);
        expect(observer.completedCount).toBe(count);
      };
      const send = async (file_name: string, file_id: string) => page.evaluate(async params => {
        await fetch("/backend-api/files/process_upload_stream", { method: "POST", body: JSON.stringify(params) });
      }, { file_name, file_id });
      await send("first (1).webp", "file-first");
      await send("notes.webp", "unrelated-file");
      await waitForCount(1);
      expect(resolved).toBe(false);
      await send("notes.txt", "file-notes");
      await waitForCount(2);
      expect(resolved).toBe(false);
      await send("second(20261202-091435).webp", "file-second");
      await observer.wait(AbortSignal.timeout(3000));
      expect(observer.completedCount).toBe(3);
      expect(resolved).toBe(true);
      expect(requests).toEqual(["first (1).webp", "notes.webp", "notes.txt", "second(20261202-091435).webp"]);
    } finally { await observer.dispose(); }
  }, async request => {
    const { file_name, file_id } = await request.json() as { file_name: string; file_id: string };
    requests.push(file_name);
    return new Response(`${JSON.stringify({ event: "file.processing.completed", file_id })}\n`, {
      headers: { "content-type": "application/x-ndjson" },
    });
  });
}, 15_000);

test.skipIf(!executable)("overlapping WebP names prefer the exact attachment and complete independently", async () => {
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    const observer = await observeChatGptAttachmentUploads(page, [
      { name: "photo.png", mimeType: "image/png" },
      { name: "photo.webp", mimeType: "image/webp" },
    ]);
    let resolved = false;
    void observer.wait().then(() => { resolved = true; }).catch(() => {});
    try {
      await page.evaluate(() => {
        void fetch("/backend-api/files/process_upload_stream", {
          method: "POST",
          body: JSON.stringify({ file_name: "photo.webp", file_id: "original-webp" }),
        });
      });
      await Bun.sleep(30);
      await page.evaluate(async () => {
        await fetch("/backend-api/files/process_upload_stream", {
          method: "POST",
          body: JSON.stringify({ file_name: "photo (1).webp", file_id: "converted-png" }),
        });
      });
      const deadline = Date.now() + 3000;
      while (observer.completedCount < 1 && Date.now() < deadline) await Bun.sleep(20);
      expect(observer.completedCount).toBe(1);
      expect(resolved).toBe(false);
      await observer.wait(AbortSignal.timeout(3000));
      expect(observer.completedCount).toBe(2);
    } finally {
      await observer.dispose();
    }
  }, async request => {
    const { file_id } = await request.json() as { file_id: string };
    if (file_id === "original-webp") await Bun.sleep(200);
    return new Response(`${JSON.stringify({ event: "file.processing.completed", file_id })}\n`, {
      headers: { "content-type": "application/x-ndjson" },
    });
  });
}, 10_000);

test.skipIf(!executable)("duplicate attachment names retain separate completion identities", async () => {
  await fixture(async (browser, base) => {
    const page = await browser.newPage();
    await page.goto(base);
    const observer = await observeChatGptAttachmentUploads(page, [
      { name: "duplicate.png", mimeType: "image/png" },
      { name: "duplicate.png", mimeType: "image/png" },
    ]);
    let resolved = false;
    void observer.wait().then(() => { resolved = true; }).catch(() => {});
    try {
      await page.evaluate(() => {
        void fetch("/backend-api/files/process_upload_stream", {
          method: "POST",
          body: JSON.stringify({ file_name: "duplicate.png", file_id: "second-upload" }),
        });
      });
      await Bun.sleep(30);
      await page.evaluate(async () => {
        await fetch("/backend-api/files/process_upload_stream", {
          method: "POST",
          body: JSON.stringify({ file_name: "duplicate.png", file_id: "first-upload" }),
        });
      });
      const deadline = Date.now() + 3000;
      while (observer.completedCount < 1 && Date.now() < deadline) await Bun.sleep(20);
      expect(observer.completedCount).toBe(1);
      expect(resolved).toBe(false);
      await observer.wait(AbortSignal.timeout(3000));
      expect(observer.completedCount).toBe(2);
    } finally {
      await observer.dispose();
    }
  }, async request => {
    const { file_id } = await request.json() as { file_id: string };
    if (file_id === "second-upload") await Bun.sleep(200);
    return new Response(`${JSON.stringify({ event: "file.processing.completed", file_id })}\n`, {
      headers: { "content-type": "application/x-ndjson" },
    });
  });
}, 10_000);
