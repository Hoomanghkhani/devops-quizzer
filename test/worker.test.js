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
  entryPoints: [resolve(modulesRoot, "index.js")],
  bundle: true,
  format: "esm",
  conditions: ["workerd"],
  external: ["cloudflare:workers"],
  write: false,
}).outputFiles[0].text;

const sourceExcerpt = "A semaphore limits how many workers hold permits at the same time.";

function pdfStream(content, metadata = "") {
  return `<< /Length ${content.length} ${metadata} >>\nstream\n${content}\nendstream`;
}

function pdfFixture(scanned) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>",
    pdfStream(""),
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${scanned ? "/XObject << /Scan 7 0 R >>" : "/Font << /F1 7 0 R >>"} >> /Contents 6 0 R >>`,
    pdfStream(scanned ? "q 500 0 0 500 40 220 cm /Scan Do Q" : `BT /F1 14 Tf 40 745 Td (${sourceExcerpt}) Tj ET`),
    scanned ? pdfStream(`${"aa".repeat(320 * 40)}>`, "/Type /XObject /Subtype /Image /Width 320 /Height 320 /BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /ASCIIHexDecode")
      : "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

const aiMock = `
import { WorkerEntrypoint } from 'cloudflare:workers';
export default class extends WorkerEntrypoint {
  async run(model, payload) {
    const source = ${JSON.stringify(sourceExcerpt)};
    if (model === '@cf/moondream/moondream3.1-9B-A2B') {
      if (!payload.image.startsWith('data:image/png;base64,iVBOR')) throw new Error('Expected PNG for OCR');
      const events = [source.slice(0, 25), source.slice(25)].map(answer => 'data: ' + JSON.stringify({ chunk:{answer} }) + '\\n\\n').join('');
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

function initialize(t, { bindings = {}, generate, legacy = false, telegramUpdates = [], workersAi = false } = {}) {
  const calls = { downloads: [], models: [], polls: [], warnings: [], offsets: [], deletes: 0 };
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
      TELEGRAM_BOT_TOKEN: "123:test-bot-token",
      TELEGRAM_WEBHOOK_SECRET: webhookSecret,
      QUIZ_ADMIN_TOKEN: adminToken,
      GEMINI_API_KEY: "test-gemini-key",
      ...bindings,
    },
    async outboundService(request) {
      const { origin: host, pathname } = new URL(request.url);
      if (host === "https://api.telegram.org") {
        if (pathname.endsWith("/getUpdates")) {
          const { offset } = await request.json();
          calls.offsets.push(offset);
          return Response.json({ ok: true, result: telegramUpdates.filter((update) => update.update_id >= (offset ?? 0)) });
        }
        if (pathname.endsWith("/getFile")) {
          const { file_id: fileId } = await request.json();
          calls.downloads.push(fileId);
          return Response.json({ ok: true, result: { file_path: `documents/${fileId}.pdf` } });
        }
        if (pathname.includes("/documents/")) {
          const id = pathname.split("/").at(-1).replace(/\.pdf$/, "");
          if (id === "text-fixture" || id === "scan-fixture") return new Response(pdfFixture(id === "scan-fixture"));
          return new Response(id === "broken" ? "not a PDF" : `%PDF-1.6\n${id}`);
        }
        if (pathname.endsWith("/sendPoll")) {
          calls.polls.push(await request.json());
          return Response.json({ ok: true, result: { message_id: 21 } });
        }
        if (pathname.endsWith("/sendMessage")) {
          calls.warnings.push(await request.json());
          return Response.json({ ok: true, result: { message_id: 22 } });
        }
      }
      if (host === google) {
        if (pathname === "/upload/v1beta/files") {
          if (request.headers.get("x-goog-upload-command") === "start") {
            assert.equal(request.headers.get("x-goog-api-key"), "test-gemini-key");
            return new Response(null, { headers: { "x-goog-upload-url": `${google}${pathname}?upload_id=mock` } });
          }
          uploadedPdf = (await request.text()).split("\n")[1];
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
            explanation: "Evidence in the source", sourcePage: 12, sourceSection: "Examples, paragraph 2",
          };
          return Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(quiz) }] }] });
        }
      }
      throw new Error(`Unexpected outbound call: ${request.method} ${host}`);
    },
  };
  const workers = workersAi ? [
    { ...worker, serviceBindings: { AI: "test-ai" } },
    { name: "test-ai", compatibilityDate: "2026-11-18", modules: true, script: aiMock },
  ] : [worker];
  const runtime = new Miniflare(convertV4MiniflareOptions({ cf: false, unsafeTriggerHandlers: true, workers }));
  t.after(() => runtime.dispose());
  return { runtime, calls };
}

function upload(runtime, file, messageId, options = {}) {
  const { secret = webhookSecret, sourceId = chatId, size = 1234, privateChat = false } = options;
  const post = {
    message_id: messageId,
    chat: { id: sourceId, type: privateChat ? "private" : "channel" },
    document: { file_id: file, file_name: `${file}.pdf`, file_size: size },
  };
  return runtime.dispatchFetch(`${origin}/telegram/webhook`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secret },
    body: JSON.stringify({ [privateChat ? "message" : "channel_post"]: post }),
  });
}

async function manual(runtime, token = adminToken) {
  return runtime.dispatchFetch(`${origin}/test`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (predicate()) return;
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

test("replaces the PDF, handles Gemini quota fallback, and preserves the shuffled answer", async (t) => {
  const { runtime, calls } = initialize(t, {
    generate(payload) {
      if (payload.model === "gemini-4-hydrogen") return Response.json({}, { status: 429 });
    },
  });
  assert.equal((await upload(runtime, "linux", 10)).status, 200);
  await waitFor(() => calls.polls.length === 1);
  assert.equal((await upload(runtime, "geometry", 11)).status, 200);
  await waitFor(() => calls.polls.length === 2);
  await upload(runtime, "linux", 10);
  await upload(runtime, "geometry", 11);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 3);

  assert.deepEqual(calls.downloads, ["linux", "geometry", "geometry"]);
  assert.deepEqual(calls.models.slice(0, 2), ["gemini-4-hydrogen", "gemini-3.8-flash"]);
  const quiz = calls.polls.at(-1);
  assert.equal(quiz.chat_id, String(chatId));
  assert.equal(quiz.type, "quiz");
  assert.equal(quiz.question, "Question from geometry?");
  assert.equal(quiz.options.length, 4);
  assert.equal(quiz.correct_option_ids.length, 1);
  assert.equal(quiz.options[quiz.correct_option_ids[0]].text, "Second");
  assert.equal(calls.polls[0].description, "منبع: linux.pdf");
  assert.equal(quiz.description, "منبع: geometry.pdf");
  assert.equal(quiz.explanation, "Evidence in the source\nصفحه 12 • Examples, paragraph 2");
  assert.equal(calls.deletes, 3);
});

test("rejects corrupted and oversized replacements and keeps a usable PDF", async (t) => {
  const { runtime, calls } = initialize(t, { bindings: { PDF_UPLOAD_CHAT_ID: "123" } });
  const privateChat = { privateChat: true, sourceId: 123 };
  await upload(runtime, "source", 1, privateChat);
  await waitFor(() => calls.polls.length === 1);
  await upload(runtime, "broken", 2, privateChat);
  await waitFor(() => calls.warnings.length === 1);
  await upload(runtime, "oversized", 3, { ...privateChat, size: 21 * 1024 * 1024 });
  await waitFor(() => calls.warnings.length === 2);
  assert.equal((await manual(runtime)).status, 202);
  await waitFor(() => calls.polls.length === 2);
  assert.deepEqual(calls.downloads, ["source", "broken", "source"]);
  assert.ok(calls.warnings.every(({ chat_id: id }) => id === "123"));
  assert.ok(calls.polls.every(({ chat_id: id }) => id === String(chatId)));
});

test("does not publish an in-flight PDF superseded by a new upload", async (t) => {
  const release = Promise.withResolvers();
  const { runtime, calls } = initialize(t, {
    async generate(_payload, pdf) {
      if (pdf === "older") await release.promise;
    },
  });
  try {
    await upload(runtime, "older", 1);
    await waitFor(() => calls.models.length === 1);
    await upload(runtime, "newer", 2);
  } finally {
    release.resolve();
  }
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["older", "newer"]);
  assert.equal(calls.polls[0].question, "Question from newer?");
});

test("migrates the last matching legacy PDF on a scheduled run", async (t) => {
  const { runtime, calls } = initialize(t, { legacy: true });
  const store = await runtime.getKVNamespace("PDF_STORE");
  await store.put("pdf_pool", JSON.stringify([
    { file_id: "old", chat_id: chatId },
    { file_id: "latest", file_name: "legacy-source.pdf", chat_id: chatId },
    { file_id: "foreign", chat_id: 42 },
  ]));
  const scheduledUrl = `${origin}/cdn-cgi/local/scheduled?cron=0%20*%2F5%20*%20*%20*`;
  assert.equal((await runtime.dispatchFetch(scheduledUrl)).status, 200);
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["latest"]);
  assert.equal(calls.polls[0].description, "منبع: legacy-source.pdf");
});

test("polling acknowledges queued updates and makes only the latest authorized PDF active", async (t) => {
  const telegramUpdates = [
    { update_id: 65, channel_post: { message_id: 11, chat: { id: chatId }, document: { file_id: "old", file_name: "old.pdf" } } },
    { update_id: 66, channel_post: { message_id: 12, chat: { id: chatId }, document: { file_id: "fresh", file_name: "fresh.pdf" } } },
    { update_id: 67, channel_post: { message_id: 13, chat: { id: 42 }, document: { file_id: "foreign", file_name: "foreign.pdf" } } },
  ];
  const { runtime, calls } = initialize(t, { telegramUpdates });
  const cron = encodeURIComponent("* * * * *");
  const url = `${origin}/cdn-cgi/local/scheduled?cron=${cron}`;

  assert.equal((await runtime.dispatchFetch(url)).status, 200);
  await waitFor(() => calls.polls.length === 1);
  assert.equal((await runtime.dispatchFetch(url)).status, 200);
  assert.deepEqual(calls.offsets, [undefined, 68]);
  assert.deepEqual(calls.downloads, ["fresh"]);
  assert.equal(calls.polls[0].description, "منبع: fresh.pdf");
});

test("keeps a PDF queued after a Gemini outage and accepts a newer replacement", async (t) => {
  const { runtime, calls } = initialize(t, {
    generate(_payload, pdf) {
      if (pdf === "waiting") return Response.json({}, { status: 503 });
    },
  });
  await upload(runtime, "waiting", 1);
  await waitFor(() => calls.deletes === 1);
  assert.deepEqual(await (await manual(runtime)).json(), { status: "busy" });
  assert.deepEqual(calls.warnings, []);

  await upload(runtime, "replacement", 2);
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.downloads, ["waiting", "replacement"]);
});

test("falls back to Workers AI and cites the physical PDF page after Gemini fails", async (t) => {
  const { runtime, calls } = initialize(t, { workersAi: true, generate: () => Response.json({}, { status: 503 }) });
  await upload(runtime, "text-fixture", 1);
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
  await waitFor(() => calls.polls.length === 1);
  assert.deepEqual(calls.models, []);
  assert.match(calls.polls[0].explanation, /صفحه 2 • A semaphore limits/);
});
