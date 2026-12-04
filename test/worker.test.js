import assert from "node:assert/strict";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const origin = "https://quiz.example";
const google = "https://generativelanguage.googleapis.com";
const chatId = -1001234567890;
const webhookSecret = "test-webhook-secret";
const adminToken = "test-admin-secret";
const modulesRoot = resolve("src");
const bundle = buildSync({
  stdin: {
    contents: `
      import worker, { QuizRoom as AppQuizRoom } from './index.js';
      export default worker;
      export class QuizRoom extends AppQuizRoom {
        constructor(ctx, env) {
          if (env.LEGACY_SQL && !ctx.storage.sql.exec('PRAGMA table_info(pdf_sources)').toArray().length) {
            ctx.storage.sql.exec('CREATE TABLE pdf_sources (id INTEGER PRIMARY KEY, file_id TEXT NOT NULL UNIQUE, file_unique_id TEXT UNIQUE, file_name TEXT, file_size INTEGER NOT NULL, upload_chat_id TEXT, message_id INTEGER NOT NULL, recent_questions TEXT NOT NULL)');
            ctx.storage.sql.exec('INSERT INTO pdf_sources VALUES (?, ?, ?, ?, 0, NULL, 0, ?), (?, ?, NULL, ?, 0, NULL, 0, ?)',
              3, 'canonical', 'same-pdf', 'canonical.pdf', '["Canonical question"]',
              7, 'legacy', 'legacy.pdf', '["Legacy question"]');
          }
          super(ctx, env);
        }
        seedLegacyState(state) { return this.ctx.storage.put('quiz', state); }
        quizState() { return this.ctx.storage.kv.get('quiz'); }
        quizIdle() { return !this.running && !this.ctx.storage.kv.get('quiz')?.pending; }
        recoverQuiz() { return this.alarm(); }
      }
    `,
    resolveDir: modulesRoot,
    sourcefile: "test-worker.js",
  },
  bundle: true,
  format: "esm",
  conditions: ["workerd"],
  external: ["cloudflare:workers"],
  write: false,
}).outputFiles[0].text;

const sourceExcerpt = "A semaphore limits how many workers hold permits at the same time.";
const persianExcerpt = "سمافور تعداد پردازش‌ها را محدود می‌کند";

function pdfStream(content, metadata = "") {
  return `<< /Length ${content.length} ${metadata} >>\nstream\n${content}\nendstream`;
}

function persianContent(text) {
  const characters = [...new Set(text)];
  const code = (character) => (characters.indexOf(character) + 32).toString(16).padStart(2, "0");
  const encoded = text.split(" ").map((word) => [...word].reverse().map(code).join("")).join(code(" "));
  const map = characters.map((character) => `<${code(character)}> <${character.codePointAt(0).toString(16).padStart(4, "0")}>`).join("\n");
  const unicodeMap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
  /CMapName /Fixture def /CMapType 2 def
  1 begincodespacerange <00> <ff> endcodespacerange
  ${characters.length} beginbfchar\n${map}\nendbfchar
  endcmap CMapName currentdict /CMap defineresource pop end end`;
  return { text: `<${encoded}>`, unicodeMap };
}

function pdfFixture(id) {
  const scanned = id === "scan-fixture";
  const persian = id === "persian-text" ? persianContent(persianExcerpt) : null;
  const text = persian?.text ?? `(${sourceExcerpt})`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>",
    pdfStream(""),
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${scanned ? "/XObject << /Scan 7 0 R >>" : "/Font << /F1 7 0 R >>"} >> /Contents 6 0 R >>`,
    pdfStream(scanned ? "q 500 0 0 500 40 220 cm /Scan Do Q" : `BT /F1 14 Tf 40 745 Td ${text} Tj ET`),
    scanned ? pdfStream(`${"aa".repeat(320 * 40)}>`, "/Type /XObject /Subtype /Image /Width 320 /Height 320 /BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /ASCIIHexDecode")
      : `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${persian ? "/ToUnicode 8 0 R" : ""} >>`,
  ];
  if (persian) objects.push(pdfStream(persian.unicodeMap));
  let pdf = `%PDF-1.4\n%${id}\n`;
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

const aiMock = (ocrExcerpt) => `
import { WorkerEntrypoint } from 'cloudflare:workers';
export default class extends WorkerEntrypoint {
  async run(model, payload) {
    const source = ${JSON.stringify(sourceExcerpt)};
    if (model === '@cf/moondream/moondream3.1-9B-A2B') {
      if (!payload.image.startsWith('data:image/png;base64,iVBOR')) throw new Error('Expected PNG for OCR');
      const transcription = ${JSON.stringify(ocrExcerpt)};
      const events = [transcription.slice(0, 25), transcription.slice(25)].map(answer => 'data: ' + JSON.stringify({ chunk:{answer} }) + '\\n\\n').join('');
      return new Response(events).body;
    }
    const prompt = payload.messages.at(-1).content;
    if (model !== '@cf/openai/gpt-oss-20b' || !prompt.includes('\"number\":2') || !prompt.includes(source)) {
      throw new Error('Expected numbered source on physical page 2');
    }
    const quiz = { question:'What is a semaphore used for?', options:['Limit access','Rename a process','Copy memory','Log errors'], correctAnswer:'Limit access', explanation:'It limits the number of workers holding permits. ' + 'Workers can acquire a permit before processing. '.repeat(3), sourcePage:2, sourceSection:source };
    return { choices:[{ message:{ content:JSON.stringify(quiz) } }] };
  }
};`;

function geminiResponse(quiz) {
  return Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(quiz) }] }] });
}

function initialize(t, { bindings = {}, generate, sendPoll, sendMessage, legacy = false, telegramUpdates = [], workersAi = false, ocrExcerpt = sourceExcerpt, beforeDownload } = {}) {
  const calls = { downloads: [], models: [], polls: [], messages: [], warnings: [], offsets: [], pollTimeouts: [], menus: [], deletes: 0 };
  let uploadedPdf;

  const worker = {
    name: "quizzer-test",
    modulesRoot,
    modules: [{ type: "ESModule", path: resolve(modulesRoot, "index.js"), contents: bundle }],
    compatibilityDate: "2026-11-18",
    durableObjects: { QUIZ_ROOM: { className: "QuizRoom", useSQLite: true } },
    kvNamespaces: legacy ? ["PDF_STORE"] : [],
    bindings: {
      QUIZ_CHAT_ID: String(chatId),
      TELEGRAM_BOT_TOKEN: "9999:test-bot-token",
      TELEGRAM_WEBHOOK_SECRET: webhookSecret,
      QUIZ_ADMIN_TOKEN: adminToken,
      GEMINI_API_KEY: "test-gemini-key",
      ...bindings,
    },
    async outboundService(request) {
      const { origin: host, pathname } = new URL(request.url);
      if (host === "https://api.telegram.org") {
        if (pathname.endsWith("/getUpdates")) {
          const { offset, timeout } = await request.json();
          calls.offsets.push(offset);
          calls.pollTimeouts.push(timeout);
          return Response.json({ ok: true, result: telegramUpdates.filter((update) => update.update_id >= (offset ?? 0)) });
        }
        if (pathname.endsWith("/setMyCommands")) {
          calls.menus.push(await request.json());
          return Response.json({ ok: true, result: true });
        }
        if (pathname.endsWith("/getFile")) {
          const { file_id: fileId } = await request.json();
          calls.downloads.push(fileId);
          await beforeDownload?.(fileId);
          return Response.json({ ok: true, result: { file_path: `documents/${fileId}.pdf` } });
        }
        if (pathname.includes("/documents/")) {
          const id = pathname.split("/").at(-1).replace(/\.pdf$/, "");
          return new Response(id === "broken" ? "not a PDF" : pdfFixture(id));
        }
        if (pathname.endsWith("/sendPoll")) {
          calls.polls.push(await request.json());
          const specialResponse = await sendPoll?.(calls.polls.length);
          if (specialResponse) return specialResponse;
          return Response.json({ ok: true, result: { message_id: 21 } });
        }
        if (pathname.endsWith("/sendMessage")) {
          const message = await request.json();
          calls.messages.push(message);
          if (!message.reply_parameters) calls.warnings.push(message);
          const specialResponse = await sendMessage?.(message, calls.warnings.length);
          if (specialResponse) return specialResponse;
          return Response.json({ ok: true, result: { message_id: 22 } });
        }
      }
      if (host === google) {
        if (pathname === "/upload/v1beta/files") {
          if (request.headers.get("x-goog-upload-command") === "start") {
            assert.equal(request.headers.get("x-goog-api-key"), "test-gemini-key");
            return new Response(null, { headers: { "x-goog-upload-url": `${google}${pathname}?upload_id=mock` } });
          }
          uploadedPdf = (await request.text()).split("\n")[1].slice(1);
          return Response.json({ file: { name: "files/mock", state: "ACTIVE" } });
        }
        if (pathname === "/v1beta/files/mock" && request.method === "DELETE") {
          calls.deletes++;
          return new Response(null, { status: 204 });
        }
        if (pathname === "/v1beta/interactions") {
          assert.equal(request.headers.get("api-revision"), "2026-05-20");
          const payload = await request.json();
          assert.equal(payload.store, false);
          assert.equal(payload.input[0].uri, `${google}/v1beta/files/mock`);
          calls.models.push(payload.model);
          const specialResponse = await generate?.(payload, uploadedPdf);
          if (specialResponse) return specialResponse;
          const quiz = {
            status: "ok", question: `Question from ${uploadedPdf}?`,
            options: ["First", "Second", "Third", "Fourth"], correctOption: 1,
            explanation: "Evidence in the source", sourcePage: 2, sourceSection: "A semaphore limits how many workers hold permits",
          };
          return geminiResponse(quiz);
        }
      }
      throw new Error(`Unexpected outbound call: ${request.method} ${host}`);
    },
  };
  const workers = workersAi ? [
    { ...worker, serviceBindings: { AI: "test-ai" } },
    { name: "test-ai", compatibilityDate: "2026-11-18", modules: true, script: aiMock(ocrExcerpt) },
  ] : [worker];
  const runtime = new Miniflare(convertV4MiniflareOptions({ cf: false, unsafeTriggerHandlers: true, workers }));
  t.after(() => runtime.dispose());
  return { runtime, calls };
}

function upload(runtime, file, messageId, options = {}) {
  const { secret = webhookSecret, sourceId = chatId, size = 1234, privateChat = false, uniqueId = file } = options;
  const post = {
    message_id: messageId,
    chat: { id: sourceId, type: privateChat ? "private" : "channel" },
    document: { file_id: file, file_unique_id: uniqueId, file_name: `${file}.pdf`, file_size: size },
  };
  return runtime.dispatchFetch(`${origin}/telegram/webhook`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secret },
    body: JSON.stringify({ [privateChat ? "message" : "channel_post"]: post }),
  });
}

function command(runtime, text, messageId, id = 123) {
  return runtime.dispatchFetch(`${origin}/telegram/webhook`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": webhookSecret },
    body: JSON.stringify({ message: { message_id: messageId, chat: { id, type: "private" }, text } }),
  });
}

async function manual(runtime, token = adminToken) {
  return runtime.dispatchFetch(`${origin}/test`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}

async function quizRoom(runtime) {
  return (await runtime.getDurableObjectNamespace("QUIZ_ROOM")).getByName(String(chatId));
}

function scheduled(runtime, cron, time = Date.now()) {
  const query = new URLSearchParams({ cron, time: String(time) });
  return runtime.dispatchFetch(`${origin}/cdn-cgi/local/scheduled?${query}`);
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for the Durable Object alarm");
}

test("webhook and manual job require auth and ignore other chats", async (t) => {
  const { runtime, calls } = initialize(t);
  assert.deepEqual(await (await runtime.dispatchFetch(origin)).json(), { status: "ok" });
  assert.equal((await upload(runtime, "forbidden", 1, { secret: "wrong" })).status, 401);
  assert.equal((await upload(runtime, "foreign-chat", 2, { sourceId: 123 })).status, 200);
  assert.equal((await runtime.dispatchFetch(`${origin}/test`)).status, 404);
  assert.equal((await manual(runtime, "wrong")).status, 401);
  assert.deepEqual(await (await manual(runtime)).json(), { status: "no_pdf" });
  assert.deepEqual(calls.downloads, []);
});

test("keeps distinct PDFs, updates duplicate file references, and publishes one quiz per scheduled hour", async (t) => {
  const { runtime, calls } = initialize(t, {
    generate(payload) {
      if (payload.model === "gemini-4-hydrogen") return Response.json({}, { status: 429 });
    },
  });
  assert.equal((await upload(runtime, "geometry", 11)).status, 200);
  await upload(runtime, "linux", 10);
  await upload(runtime, "geometry-new-ref", 12, { uniqueId: "geometry" });
  const room = await quizRoom(runtime);
  assert.equal(await room.catalogSize(), 2);
  assert.deepEqual(calls.downloads, []);

  const hour = Date.UTC(2026, 11, 4, 0, 30);
  assert.equal(await room.enqueueQuiz(hour), "queued");
  await waitFor(() => calls.polls.length === 1);
  assert.equal(await room.enqueueQuiz(hour), "already_queued");
  assert.equal(await room.enqueueQuiz(hour + 60 * 60 * 1000), "queued");
  await waitFor(() => calls.polls.length === 2);

  assert.equal(calls.downloads.length, 2);
  assert.ok(calls.downloads.every((file) => ["linux", "geometry-new-ref"].includes(file)));
  assert.deepEqual(calls.models.slice(0, 2), ["gemini-4-hydrogen", "gemini-3.8-flash"]);
  const quiz = calls.polls.at(-1);
  assert.equal(quiz.chat_id, String(chatId));
  assert.equal(quiz.type, "quiz");
  assert.equal(quiz.question, `Question from ${calls.downloads.at(-1)}?`);
  assert.equal(quiz.options.length, 4);
  assert.equal(quiz.correct_option_ids.length, 1);
  assert.equal(quiz.options[quiz.correct_option_ids[0]].text, "Second");
  assert.equal(quiz.description, `منبع: ${calls.downloads.at(-1)}.pdf`);
  assert.equal(quiz.explanation, "Evidence in the source\nصفحه 2 • A semaphore limits how many workers hold permits");
  assert.notEqual(calls.downloads[0], calls.downloads[1]);
  assert.equal(calls.deletes, 2);
});

test("tries another catalog PDF when the selected one is corrupt", async (t) => {
  const release = Promise.withResolvers();
  const { runtime, calls } = initialize(t, {
    bindings: { PDF_UPLOAD_CHAT_ID: "123" },
    async beforeDownload(file) {
      if (file === "broken") await release.promise;
    },
  });
  const privateChat = { privateChat: true, sourceId: 123 };
  try {
    await upload(runtime, "broken", 1, privateChat);
    assert.equal((await manual(runtime)).status, 202);
    await waitFor(() => calls.downloads.length === 1);
    await upload(runtime, "source", 2, privateChat);
    await upload(runtime, "oversized", 3, { ...privateChat, size: 21 * 1024 * 1024 });
  } finally {
    release.resolve();
  }
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["broken", "source"]);
  assert.equal(calls.polls[0].chat_id, String(chatId));
  assert.deepEqual(calls.warnings, []);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 2);
  assert.deepEqual(calls.downloads, ["broken", "source", "source"]);
});

test("adds new uploads to the library without interrupting an hourly quiz", async (t) => {
  const release = Promise.withResolvers();
  const { runtime, calls } = initialize(t, {
    async generate(_payload, pdf) {
      if (pdf === "older") await release.promise;
    },
  });
  try {
    await upload(runtime, "older", 1);
    assert.equal((await manual(runtime)).status, 202);
    await waitFor(() => calls.models.length === 1);
    await upload(runtime, "newer", 2);
    assert.equal(await (await quizRoom(runtime)).catalogSize(), 2);
  } finally {
    release.resolve();
  }
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["older"]);
  assert.equal(calls.polls[0].question, "Question from older?");
});

test("migrates the previous active PDF, pending upload, and matching legacy library", async (t) => {
  const { runtime, calls } = initialize(t, { legacy: true });
  const store = await runtime.getKVNamespace("PDF_STORE");
  await store.put("pdf_pool", JSON.stringify([
    { file_id: "old", file_name: "old.pdf", chat_id: chatId },
    { file_id: "latest", file_name: "legacy-source.pdf", chat_id: chatId },
    { file_id: "foreign", chat_id: 42 },
  ]));
  const room = await quizRoom(runtime);
  await room.seedLegacyState({
    active: { fileId: "active", fileName: "active.pdf" },
    recentQuestions: ["Previous question"],
    pending: { id: "old-job", reason: "upload", source: { fileId: "pending", fileName: "pending.pdf" } },
  });
  assert.equal(await room.catalogSize(), 4);
  assert.deepEqual(calls.downloads, []);
  assert.equal((await scheduled(runtime, "30 * * * *")).status, 200);
  await waitFor(() => calls.polls.length === 1);
  assert.equal(await room.catalogSize(), 4);
  assert.ok(["old", "latest", "active", "pending"].includes(calls.downloads[0]));
  assert.ok(["منبع: old.pdf", "منبع: legacy-source.pdf", "منبع: active.pdf", "منبع: pending.pdf"].includes(calls.polls[0].description));
});

test("long polling saves all authorized PDFs, advances the cursor, and claims each minute only once", async (t) => {
  const telegramUpdates = [
    { update_id: 65, message: { message_id: 11, chat: { id: chatId, type: "supergroup" }, document: { file_id: "one", file_name: "one.pdf" } } },
    { update_id: 66, message: { message_id: 12, chat: { id: chatId, type: "supergroup" }, document: { file_id: "two", file_name: "two.pdf" } } },
    { update_id: 67, message: { message_id: 13, chat: { id: 42, type: "supergroup" }, document: { file_id: "foreign", file_name: "foreign.pdf" } } },
    { update_id: 68, message: { message_id: 14, chat: { id: chatId, type: "supergroup" }, document: { file_id: "three", file_name: "three.pdf" } } },
    { update_id: 69, message: { message_id: 15, chat: { id: 123, type: "private" }, text: "/pdf_disable 2" } },
  ];
  const { runtime, calls } = initialize(t, { telegramUpdates, bindings: { QUIZ_ADMIN_CHAT_ID: "123" } });
  const window = Date.now();
  assert.equal((await scheduled(runtime, "* * * * *", window)).status, 200);
  assert.ok(calls.offsets.length > 1);
  assert.equal(calls.offsets[0], undefined);
  assert.ok(calls.offsets.slice(1).every((offset) => offset === 70));
  assert.ok(calls.pollTimeouts.every((timeout) => timeout > 0 && timeout < 15));
  const polls = calls.offsets.length;
  assert.equal((await scheduled(runtime, "* * * * *", window)).status, 200);
  assert.equal(calls.offsets.length, polls);
  assert.equal(calls.menus.length, 1);
  assert.deepEqual(calls.menus[0].scope, { type: "chat", chat_id: 123 });
  assert.deepEqual(calls.menus[0].commands.map(({ command }) => command), ["start", "pdfs", "quiz_status", "pdf_disable", "pdf_enable"]);
  assert.deepEqual(calls.downloads, []);
  assert.equal(await (await quizRoom(runtime)).catalogSize(), 3);
  assert.equal((await scheduled(runtime, "30 * * * *")).status, 200);
  await waitFor(() => calls.polls.length === 1);
  assert.equal(calls.downloads.length, 1);
  assert.ok(["one", "three"].includes(calls.downloads[0]));
  assert.equal(calls.polls[0].description, `منبع: ${calls.downloads[0]}.pdf`);
  await waitFor(() => calls.messages.length === 4);
  assert.match(calls.messages.find((message) => message.chat_id === "123").text, /غیرفعال شد/);
});

test("keeps the hourly quiz queued after a Gemini outage while storing later uploads", async (t) => {
  const { runtime, calls } = initialize(t, {
    generate(_payload, pdf) {
      if (pdf === "waiting") return Response.json({}, { status: 503 });
    },
  });
  await upload(runtime, "waiting", 1);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.deletes === 1);
  assert.deepEqual(await (await manual(runtime)).json(), { status: "busy" });
  assert.deepEqual(calls.warnings, []);

  await upload(runtime, "replacement", 2);
  assert.equal(await (await quizRoom(runtime)).catalogSize(), 2);
  assert.equal((await manual(runtime)).status, 409);
  assert.deepEqual(calls.downloads, ["waiting"]);
  assert.deepEqual(calls.polls, []);
});

test("falls back to Workers AI and cites the physical PDF page after Gemini fails", async (t) => {
  const { runtime, calls } = initialize(t, { workersAi: true, generate: () => Response.json({}, { status: 503 }) });
  await upload(runtime, "text-fixture", 1);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.equal(calls.models.length, 3);
  assert.equal(calls.polls[0].description, "منبع: text-fixture.pdf");
  assert.match(calls.polls[0].explanation, /صفحه 2 • A semaphore limits/);
  assert.equal(calls.polls[0].options[calls.polls[0].correct_option_ids[0]].text, "Limit access");
  assert.ok(calls.polls[0].explanation.length <= 200);
});

test("uses Workers AI OCR for an image-only PDF while retaining its page index", async (t) => {
  const { runtime, calls } = initialize(t, { workersAi: true, bindings: { GEMINI_API_KEY: "" } });
  await upload(runtime, "scan-fixture", 1);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.models, []);
  assert.match(calls.polls[0].explanation, /صفحه 2 • A semaphore limits/);
});

const persianQuiz = {
  status: "ok", question: "سمافور چه کاری انجام می‌دهد؟",
  options: ["تعداد پردازش‌ها را محدود می‌کند", "خطاها را ثبت می‌کند", "حافظه را پاک می‌کند", "داده‌ها را کپی می‌کند"],
  correctOption: 0, explanation: "سمافور تعداد پردازش‌ها را محدود می‌کند.",
  sourcePage: 2, sourceSection: persianExcerpt,
};

test("Gemini verifies Persian evidence on the cited physical page before publishing", async (t) => {
  const { runtime, calls } = initialize(t, {
    generate({ model }) {
      const wrongPage = model === "gemini-4-hydrogen";
      const inventedPassage = model === "gemini-3.8-flash";
      return geminiResponse({
        ...persianQuiz,
        sourcePage: wrongPage ? 1 : 2,
        sourceSection: inventedPassage ? "سمافور تمام پردازش‌ها را متوقف می‌کند" : persianExcerpt,
      });
    },
  });
  await upload(runtime, "persian-text", 1);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.equal(calls.models.length, 3);
  const poll = calls.polls[0];
  assert.ok(poll.explanation.endsWith(`صفحه 2 • ${persianExcerpt}`));
  assert.equal(poll.options[poll.correct_option_ids[0]].text, "تعداد پردازش‌ها را محدود می‌کند");
});

test("Gemini accepts a scanned page when OCR confirms its Persian passage", async (t) => {
  const { runtime, calls } = initialize(t, {
    workersAi: true, ocrExcerpt: persianExcerpt, generate: () => geminiResponse(persianQuiz),
  });
  await upload(runtime, "scan-fixture", 1);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.models, ["gemini-4-hydrogen"]);
  assert.ok(calls.polls[0].explanation.endsWith(`صفحه 2 • ${persianExcerpt}`));
});

test("upload receipts and catalog controls work only once per authorized Telegram message", async (t) => {
  const { runtime, calls } = initialize(t, { bindings: { QUIZ_ADMIN_CHAT_ID: "123" } });
  await upload(runtime, "source", 1);
  await upload(runtime, "source", 1);
  await waitFor(() => calls.messages.length === 1);
  assert.match(calls.messages[0].text, /source\.pdf.*#1/);
  assert.equal(calls.messages[0].chat_id, String(chatId));

  await command(runtime, "/pdf_disable 1", 7, 42);
  await command(runtime, "/pdfs", 7);
  await waitFor(() => calls.messages.length === 2);
  assert.match(calls.messages[1].text, /#1 source\.pdf.*فعال/);
  assert.equal(calls.messages[1].chat_id, "123");
  await command(runtime, "/pdf_disable", 10);
  await waitFor(() => calls.messages.length === 3);
  assert.match(calls.messages[2].text, /\/pdf_disable 2/);

  await command(runtime, "/pdf_disable 1", 8);
  await waitFor(() => calls.messages.length === 4);
  assert.deepEqual(await (await manual(runtime)).json(), { status: "no_pdf" });
  await upload(runtime, "new-ref", 2, { uniqueId: "source" });
  assert.deepEqual(await (await manual(runtime)).json(), { status: "no_pdf" });
  await command(runtime, "/pdf_enable 1", 9);
  await command(runtime, "/pdf_disable 1", 8);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["new-ref"]);
  assert.equal(calls.messages.filter((message) => message.reply_parameters?.message_id === 8).length, 1);
});

test("start shows each private sender their own ID and a bot ID cannot get admin access", async (t) => {
  const { runtime, calls } = initialize(t, {
    bindings: { TELEGRAM_BOT_TOKEN: "8608424477:bot-token", QUIZ_ADMIN_CHAT_ID: "8608424477", PDF_UPLOAD_CHAT_ID: "123" },
  });
  await command(runtime, "/start", 1, 42);
  await command(runtime, "/pdfs", 2, 42);
  await command(runtime, "/pdfs", 1, 8608424477);
  await command(runtime, "/start", 1);
  await waitFor(() => calls.messages.length === 2);
  const outsider = calls.messages.find((message) => message.chat_id === "42");
  assert.match(outsider.text, /42/);
  assert.doesNotMatch(outsider.text, /\/pdfs/);
  const admin = calls.messages.find((message) => message.chat_id === "123");
  assert.match(admin.text, /123/);
  assert.match(admin.text, /\/pdfs.*\/quiz_status/);
});

test("upgrades the previous SQLite library and keeps catalog IDs, history, and manual disables when merging", async (t) => {
  const prompts = [];
  const { runtime, calls } = initialize(t, {
    bindings: { LEGACY_SQL: "1", QUIZ_ADMIN_CHAT_ID: "123" },
    generate(payload) { prompts.push(payload.input.at(-1).text); },
  });
  await command(runtime, "/pdf_disable 7", 10);
  await upload(runtime, "legacy", 1, { uniqueId: "same-pdf" });
  assert.equal(await (await quizRoom(runtime)).catalogSize(), 1);
  assert.deepEqual(await (await manual(runtime)).json(), { status: "no_pdf" });
  await command(runtime, "/pdf_enable 3", 11);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 1);
  assert.ok(prompts[0].endsWith('["Canonical question","Legacy question"]'));
  await upload(runtime, "new", 2);
  await waitFor(() => calls.messages.some((message) => message.text.includes("new.pdf") && message.text.includes("#8")));
});

test("only confirmed Telegram publications enter the recent question history", async (t) => {
  const prompts = [];
  const { runtime, calls } = initialize(t, {
    bindings: { QUIZ_ADMIN_CHAT_ID: "123" },
    generate(payload) { prompts.push(payload.input.at(-1).text); },
    sendPoll(attempt) { if (attempt === 1) return Response.json({ ok: false }, { status: 503 }); },
  });
  await upload(runtime, "source", 1);
  const room = await quizRoom(runtime);
  assert.equal(await room.enqueueQuiz(), "queued");
  await waitFor(async () => (await room.quizState()).lastResult?.status === "delivery_unknown");
  await waitFor(() => room.quizIdle());
  await command(runtime, "/quiz_status", 10);
  await waitFor(() => calls.messages.some((message) => message.text.includes("وضعیت ارسال نامشخص")));
  assert.equal(await room.enqueueQuiz(), "queued");
  await waitFor(async () => (await room.quizState()).lastResult?.status === "published");
  await waitFor(() => room.quizIdle());
  assert.equal((await room.quizState()).lastResult.messageId, 21);
  assert.ok(prompts[1].endsWith("[]"));
  assert.equal(await room.enqueueQuiz(), "queued");
  await waitFor(() => prompts.length === 3);
  assert.ok(prompts[2].endsWith('["Question from source?"]'));
});

test("recovers an interrupted sendPoll as unconfirmed without reposting it", async (t) => {
  const { runtime, calls } = initialize(t);
  await upload(runtime, "source", 1);
  const room = await quizRoom(runtime);
  await room.seedLegacyState({ libraryMigrated: true, pending: {
    id: "interrupted", reason: "scheduled", publishing: true, model: "gemini-4-hydrogen",
    source: { id: 1, fileName: "source.pdf" },
  } });
  await room.recoverQuiz();
  const state = await room.quizState();
  assert.equal(state.pending, undefined);
  assert.equal(state.lastResult.status, "delivery_unknown");
  assert.equal(state.scheduledFailures, 1);
  assert.deepEqual(calls.downloads, []);
  assert.deepEqual(calls.polls, []);
});

test("retries a rejected failure alert, sends one confirmed alert, and resets on quiz success", async (t) => {
  const { runtime, calls } = initialize(t, {
    bindings: { QUIZ_ADMIN_CHAT_ID: "123", QUIZ_LANGUAGE: "en" },
    sendPoll(attempt) { if (attempt <= 5) return Response.json({ ok: false }, { status: 403 }); },
    sendMessage(message, attempt) {
      if (!message.reply_parameters && attempt === 1) return Response.json({ ok: false }, { status: 429 });
    },
  });
  await upload(runtime, "source", 1);
  const room = await quizRoom(runtime);
  const firstHour = Date.UTC(2026, 11, 4);
  for (let count = 1; count <= 5; count++) {
    assert.equal(await room.enqueueQuiz(firstHour + count * 3_600_000), "queued");
    await waitFor(async () => (await room.quizState()).scheduledFailures === count);
    await waitFor(() => room.quizIdle());
  }
  assert.equal(calls.warnings.length, 2);
  assert.equal(calls.warnings[0].chat_id, "123");
  assert.match(calls.warnings[0].text, /3 scheduled quizzes/);
  assert.equal(calls.warnings[1].chat_id, "123");
  assert.match(calls.warnings[1].text, /4 scheduled quizzes/);
  assert.equal((await room.quizState()).scheduledFailureAlerted, true);
  assert.equal((await room.quizState()).lastResult.status, "failed");
  assert.equal(await room.enqueueQuiz(firstHour + 6 * 3_600_000), "queued");
  await waitFor(async () => (await room.quizState()).lastResult?.status === "published");
  assert.equal((await room.quizState()).scheduledFailures, 0);
  assert.equal((await room.quizState()).scheduledFailureAlerted, undefined);
  assert.equal(calls.warnings.length, 2);
});
