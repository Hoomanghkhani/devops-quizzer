import { DurableObject } from "cloudflare:workers";
import { makeCloudflareQuiz } from "./cloudflare-ai.js";
import { makeQuiz as makeGeminiQuiz } from "./gemini.js";
import { AppError, errorDetails, readBody, secretMatches } from "./http.js";
import { PdfLibrary } from "./pdf-library.js";
import { openPdf } from "./pdf-source.js";
import { adminChat, adminCommands, privateCommand, runPrivateCommand, uploadReceipt } from "./telegram-admin.js";
import { downloadPdf, pdfName, pollOptions, telegram } from "./telegram.js";

const STATE_KEY = "quiz";
const TELEGRAM_CURSOR_KEY = "telegram_cursor";
const TELEGRAM_POLL_WINDOW_KEY = "telegram_poll_window";
const TELEGRAM_MENU_KEY = "telegram_menu";
const TELEGRAM_POLL_CRON = "* * * * *";
const TELEGRAM_POLL_WINDOW_MS = 55_000;
const TELEGRAM_POLL_REQUEST_MS = 15_000;
const MAX_TELEGRAM_POLLS_PER_WINDOW = 12;
const TELEGRAM_QUEUE_RETENTION_MS = 24 * 60 * 60 * 1000;
const QUIZ_RETRY_DELAYS_MS = [30_000, 120_000];
const QUARANTINE_MS = 24 * 60 * 60 * 1000;
const SCHEDULED_FAILURE_ALERT_THRESHOLD = 3;
const RETRYABLE_STAGES = new Set([
  "telegram_getFile", "telegram_download",
  "gemini_upload", "gemini_file_status", "gemini_file_not_ready", "gemini_generate", "gemini_invalid_citation",
  "cloudflare_ai_generate", "cloudflare_ai_ocr", "cloudflare_ai_invalid_output", "cloudflare_ai_invalid_citation",
]);
const INVALID_SOURCE_CODES = new Set(["pdf_too_large", "invalid_pdf", "telegram_file_unavailable"]);
const UNREADABLE_SOURCE_CODES = new Set(["pdf_unreadable", "unusable_pdf"]);
const MAX_UPDATE_BYTES = 64 * 1024;
const CHAT_ID_PATTERN = /^-?[1-9]\d{0,15}$/;
const PRIVATE_CHAT_ID_PATTERN = /^[1-9]\d{0,15}$/;

function room(env) {
  if (!CHAT_ID_PATTERN.test(env.QUIZ_CHAT_ID) ||
      (env.PDF_UPLOAD_CHAT_ID && !PRIVATE_CHAT_ID_PATTERN.test(env.PDF_UPLOAD_CHAT_ID)) ||
      (env.QUIZ_ADMIN_CHAT_ID && !PRIVATE_CHAT_ID_PATTERN.test(env.QUIZ_ADMIN_CHAT_ID)) ||
      !env.TELEGRAM_BOT_TOKEN || (!env.GEMINI_API_KEY && !env.AI)) {
    throw new AppError("service_not_configured");
  }
  return env.QUIZ_ROOM.getByName(String(env.QUIZ_CHAT_ID));
}

async function makeQuiz(env, pdf, recentQuestions) {
  const document = await openPdf(pdf);
  try {
    if (env.GEMINI_API_KEY) {
      try {
        return await makeGeminiQuiz(env, pdf, document, recentQuestions);
      } catch (error) {
        if (!env.AI) throw error;
        console.warn("Using Workers AI fallback", errorDetails(error));
      }
    }
    return await makeCloudflareQuiz(env, document, recentQuestions);
  } finally {
    await document.loadingTask.destroy().catch(() => {});
  }
}

function pdfUpload(update, env) {
  const post = env.PDF_UPLOAD_CHAT_ID ? update?.message : update?.channel_post ?? update?.message;
  const requiredChat = env.PDF_UPLOAD_CHAT_ID || env.QUIZ_CHAT_ID;
  if ((env.PDF_UPLOAD_CHAT_ID && post?.chat?.type !== "private") ||
      (!env.PDF_UPLOAD_CHAT_ID && !["channel", "group", "supergroup"].includes(post?.chat?.type)) ||
      String(post?.chat?.id) !== String(requiredChat) ||
      !Number.isSafeInteger(post?.message_id) || post.message_id < 1) return null;

  const doc = post.document;
  if (typeof doc?.file_id !== "string" || !doc.file_id || doc.file_id.length > 1024 ||
      (doc.mime_type !== "application/pdf" && !/\.pdf$/i.test(doc.file_name ?? ""))) return null;
  return {
    fileId: doc.file_id,
    fileUniqueId: typeof doc.file_unique_id === "string" && doc.file_unique_id.length > 0 && doc.file_unique_id.length <= 1024
      ? doc.file_unique_id : undefined,
    fileName: pdfName(doc.file_name),
    fileSize: Number.isSafeInteger(doc.file_size) && doc.file_size > 0 ? doc.file_size : 0,
    chatId: String(post.chat.id),
    messageId: post.message_id,
  };
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function recordOutcome(state, reason, status, details) {
  state.lastResult = { reason, status, at: Date.now(), ...details };
  if (reason !== "scheduled") return 0;
  if (status === "published") {
    state.scheduledFailures = 0;
    delete state.scheduledFailureAlerted;
  }
  if (status !== "failed" && status !== "delivery_unknown") return 0;
  state.scheduledFailures = (state.scheduledFailures ?? 0) + 1;
  return !state.scheduledFailureAlerted && state.scheduledFailures >= SCHEDULED_FAILURE_ALERT_THRESHOLD
    ? state.scheduledFailures : 0;
}

async function pollTelegram(env, quizRoom, scheduledTime) {
  const deadline = scheduledTime + TELEGRAM_POLL_WINDOW_MS;
  if (deadline - Date.now() < 3_000) return;
  const claim = await quizRoom.claimTelegramPoll(scheduledTime);
  if (!claim) return;

  let { offset } = claim;
  const allowedUpdates = env.PDF_UPLOAD_CHAT_ID ? ["message"] : ["channel_post", "message"];
  // Keep the long wait in the stateless Worker. The Durable Object holds the cursor and catalog.
  for (let poll = 0; poll < MAX_TELEGRAM_POLLS_PER_WINDOW; poll++) {
    const requestTime = Math.min(TELEGRAM_POLL_REQUEST_MS, deadline - Date.now());
    const timeout = Math.floor((requestTime - 2_000) / 1_000);
    if (timeout < 1) break;
    const updates = await telegram(env, "getUpdates", { offset, timeout, allowed_updates: allowedUpdates }, requestTime);
    if (!Array.isArray(updates)) throw new AppError("telegram_getUpdates");
    if (updates.length) offset = await quizRoom.storePolledTelegramUpdates(updates) ?? offset;
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (request.method === "GET" && pathname === "/") return json({ status: "ok" });

      if (request.method === "POST" && pathname === "/telegram/webhook") {
        const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (!(await secretMatches(env.TELEGRAM_WEBHOOK_SECRET, secret))) {
          return json({ status: "unauthorized" }, 401);
        }
        let update;
        try {
          const body = await readBody(request, MAX_UPDATE_BYTES, "update_too_large");
          update = JSON.parse(await body.text());
        } catch (error) {
          return error instanceof AppError ? json({ status: "too_large" }, 413) : json({ status: "invalid_json" }, 400);
        }
        await room(env).handleTelegramUpdates([update]);
        return json({ status: "ok" });
      }

      if (request.method === "POST" && pathname === "/test") {
        if (!env.QUIZ_ADMIN_TOKEN) return json({ status: "not_found" }, 404);
        const authorization = request.headers.get("Authorization");
        if (!(await secretMatches(`Bearer ${env.QUIZ_ADMIN_TOKEN}`, authorization))) {
          return json({ status: "unauthorized" }, 401);
        }
        const status = await room(env).enqueueQuiz();
        return json({ status }, status === "queued" ? 202 : 409);
      }

      return json({ status: "not_found" }, 404);
    } catch (error) {
      console.error("Request failed", errorDetails(error));
      return json({ status: "unavailable" }, 503);
    }
  },

  async scheduled(controller, env) {
    const quizRoom = room(env);
    if (controller.cron === TELEGRAM_POLL_CRON) {
      await Promise.all([quizRoom.syncTelegramCommands(), pollTelegram(env, quizRoom, controller.scheduledTime)]);
      return;
    }
    await quizRoom.enqueueQuiz(controller.scheduledTime);
  },
};

const failureMessages = {
  pdf_too_large: ["سقف دانلود تلگرام ۲۰ مگابایت است. لطفاً PDF را کوچک‌تر کنید.", "Telegram can download up to 20 MB. Please send a smaller PDF."],
  invalid_pdf: ["این فایل PDF معتبر نیست. لطفاً نسخه سالم را بفرستید.", "This file does not look like a PDF. Please send a valid copy."],
  unusable_pdf: ["سند برای ساخت سؤال قابل‌خواندن نیست یا محتوای کافی ندارد. نسخه بدون رمز و خوانا را بفرستید.", "The PDF is unreadable or has insufficient content. Please send a readable, unlocked copy."],
  pdf_unreadable: ["متن کافی از این سند استخراج نشد. لطفاً PDF خوانا یا نسخه‌ای با لایهٔ متن قابل جست‌وجو بفرستید.", "The PDF yielded too little readable text. Please send a readable PDF or one with a searchable text layer."],
  telegram_file_unavailable: ["تلگرام نتوانست فایل را تحویل دهد. لطفاً PDF را دوباره بفرستید.", "Telegram could not return the file. Please upload the PDF again."],
  telegram_sendPoll: ["ارسال آزمون به تلگرام تأیید نشد. دسترسی ربات و پیام‌های کانال را بررسی کنید.", "Telegram did not confirm delivery. Check the bot's permissions and channel messages."],
};

export class QuizRoom extends DurableObject {
  running = false;
  syncingMenu = false;
  sendingAlert = false;

  constructor(ctx, env) {
    super(ctx, env);
    this.library = ctx.storage.transactionSync(() => new PdfLibrary(ctx.storage.sql));
  }

  async handleTelegramUpdates(updates) {
    const actions = updates.map((update) => ({ source: pdfUpload(update, this.env), command: privateCommand(update, this.env) }))
      .filter(({ source, command }) => source || command);
    if (!actions.length) return 0;
    await this.#migrateLibrary();
    const storage = this.ctx.storage;
    const english = this.env.QUIZ_LANGUAGE === "en";
    const messages = [];
    const added = storage.transactionSync(() => {
      let added = 0;
      const state = storage.kv.get(STATE_KEY);
      for (const { source, command } of actions) {
        if (source) {
          const saved = this.library.save(source);
          if (!saved) continue;
          if (saved.added) added++;
          messages.push([source.chatId, uploadReceipt(source, saved, english), source.messageId]);
        } else {
          const key = `${command.chatId}:${command.messageId}`;
          if (state.recentAdminMessages?.includes(key)) continue;
          const text = runPrivateCommand(command, this.library, state, english);
          state.recentAdminMessages = [...(state.recentAdminMessages ?? []), key].slice(-128);
          storage.kv.put(STATE_KEY, state);
          messages.push([command.chatId, text, command.messageId]);
        }
      }
      return added;
    });
    // The catalog and command changes are durable before attempting their Telegram replies.
    if (messages.length) this.ctx.waitUntil(this.#sendReplies(messages));
    if (actions.some(({ command }) => command?.isAdmin)) this.ctx.waitUntil(this.syncTelegramCommands());
    return added;
  }

  async catalogSize() {
    await this.#migrateLibrary();
    return this.library.count();
  }

  claimTelegramPoll(scheduledTime) {
    const { kv } = this.ctx.storage;
    if (scheduledTime <= (kv.get(TELEGRAM_POLL_WINDOW_KEY) ?? 0)) return null;
    kv.put(TELEGRAM_POLL_WINDOW_KEY, scheduledTime);
    const cursor = kv.get(TELEGRAM_CURSOR_KEY);
    // Telegram can choose a fresh update ID after a week without updates.
    const offset = cursor && Date.now() - cursor.updatedAt < TELEGRAM_QUEUE_RETENTION_MS ? cursor.offset : undefined;
    return { offset };
  }

  async storePolledTelegramUpdates(updates) {
    const storage = this.ctx.storage;
    const valid = updates.filter((update) => Number.isSafeInteger(update?.update_id) && update.update_id >= 0);
    if (!valid.length) return;
    const added = await this.handleTelegramUpdates(valid);
    const now = Date.now();
    const cursor = storage.kv.get(TELEGRAM_CURSOR_KEY);
    const previousOffset = cursor && now - cursor.updatedAt < TELEGRAM_QUEUE_RETENTION_MS ? cursor.offset : 0;
    const offset = Math.max(previousOffset, ...valid.map((update) => update.update_id + 1));
    // Save the updates and cursor before a later request acknowledges this batch to Telegram.
    storage.kv.put(TELEGRAM_CURSOR_KEY, { offset, updatedAt: now });
    console.info("Telegram updates polled", { received: updates.length, added });
    return offset;
  }

  async syncTelegramCommands() {
    const chat = adminChat(this.env);
    if (!chat || this.syncingMenu) return;
    const { kv } = this.ctx.storage;
    const commands = adminCommands(this.env.QUIZ_LANGUAGE === "en");
    const scope = { type: "chat", chat_id: Number(chat) };
    const botId = this.env.TELEGRAM_BOT_TOKEN.split(":", 1)[0];
    const signature = JSON.stringify({ botId, scope, commands });
    if (kv.get(TELEGRAM_MENU_KEY) === signature) return;
    this.syncingMenu = true;
    try {
      if (await telegram(this.env, "setMyCommands", { scope, commands }) !== true) {
        throw new AppError("telegram_setMyCommands");
      }
      kv.put(TELEGRAM_MENU_KEY, signature);
      console.info("Telegram admin menu registered", { commands: commands.length });
    } catch (error) {
      console.warn("Telegram admin menu could not be registered", errorDetails(error));
    } finally {
      this.syncingMenu = false;
    }
  }

  async enqueueQuiz(scheduledTime) {
    const storage = this.ctx.storage;
    await this.#migrateLibrary();
    const state = storage.kv.get(STATE_KEY) ?? {};
    if (scheduledTime && scheduledTime <= (state.lastCronTime ?? 0)) return "already_queued";
    if (state.pending || this.running) return "busy";
    const reason = scheduledTime ? "scheduled" : "manual";
    if (scheduledTime) state.lastCronTime = scheduledTime;
    const source = this.library.pick();
    if (!source) {
      const unavailable = reason === "scheduled" && this.library.hasQuarantined();
      const code = unavailable ? "no_usable_pdf" : undefined;
      const alertCount = recordOutcome(state, reason, unavailable ? "failed" : "no_pdf", { code });
      storage.kv.put(STATE_KEY, state);
      if (alertCount) this.ctx.waitUntil(this.#sendFailureAlert(code, alertCount));
      return "no_pdf";
    }
    state.pending = { id: crypto.randomUUID(), source, reason, skipped: [] };
    await Promise.all([storage.put(STATE_KEY, state), storage.setAlarm(Date.now())]);
    return "queued";
  }

  async #migrateLibrary() {
    const storage = this.ctx.storage;
    if (storage.kv.get(STATE_KEY)?.libraryMigrated) return;
    let archive;
    let archiveRead = true;
    try {
      archive = await this.env.PDF_STORE?.get("pdf_pool", "json");
    } catch (error) {
      archiveRead = false;
      console.warn("Legacy PDF library read failed", errorDetails(error));
    }

    storage.transactionSync(() => {
      const state = storage.kv.get(STATE_KEY) ?? {};
      if (state.libraryMigrated) return;
      if (Array.isArray(archive)) {
        for (const file of archive) {
          if (typeof file?.file_id === "string" && file.file_id && String(file.chat_id) === String(this.env.QUIZ_CHAT_ID)) {
            this.library.save({ fileId: file.file_id, fileName: pdfName(file.file_name) });
          }
        }
      }
      if (state.active?.fileId) this.library.save(state.active, state.recentQuestions ?? []);
      if (state.pending?.source?.fileId && !state.pending.source.id) {
        this.library.save(state.pending.source);
        delete state.pending;
      }
      state.libraryMigrated = archiveRead;
      storage.kv.put(STATE_KEY, state);
    });
  }

  async alarm() {
    if (this.running) return;
    this.running = true;
    try {
      await this.#migrateLibrary();
      let job = this.ctx.storage.kv.get(STATE_KEY)?.pending;
      while (job) job = await this.#runQuiz(job);
    } finally {
      this.running = false;
    }
  }

  async #runQuiz(job) {
    if (job.publishing) {
      await this.#reportFailure(job, new AppError("telegram_sendPoll"), "delivery_unknown");
      return;
    }
    if (!this.library.available(job.source.id)) return this.#skipDisabledSource(job);

    let result;
    try {
      const pdf = await downloadPdf(this.env, job.source);
      result = await makeQuiz(this.env, pdf, job.source.recentQuestions);
    } catch (error) {
      const { code, status } = errorDetails(error);
      const retryDelay = QUIZ_RETRY_DELAYS_MS[job.retryCount ?? 0];
      if (retryDelay && RETRYABLE_STAGES.has(code) && (status === 0 || status === 429 || status >= 500)) {
        const storage = this.ctx.storage;
        const latest = storage.kv.get(STATE_KEY);
        if (latest?.pending?.id !== job.id) return;
        const retryCount = (job.retryCount ?? 0) + 1;
        const retryAt = Date.now() + retryDelay;
        latest.pending = { ...job, retryCount, retryAt };
        await Promise.all([storage.put(STATE_KEY, latest), storage.setAlarm(retryAt)]);
        console.warn("Quiz retry scheduled", { reason: job.reason, code, status, retryCount });
        return;
      }
      if (INVALID_SOURCE_CODES.has(code) || UNREADABLE_SOURCE_CODES.has(code)) {
        const nextJob = this.#tryAnotherPdf(job, code);
        if (nextJob) return nextJob;
      }
      await this.#reportFailure(job, error);
      return;
    }

    if (!this.library.available(job.source.id)) return this.#skipDisabledSource(job);

    // Record the attempt before sending so a restarted alarm cannot publish the same quiz twice.
    const storage = this.ctx.storage;
    const state = storage.kv.get(STATE_KEY);
    if (state?.pending?.id !== job.id) return;
    const publication = { ...job, publishing: true, model: result.model };
    state.pending = publication;
    storage.kv.put(STATE_KEY, state);

    let messageId;
    try {
      const message = await telegram(this.env, "sendPoll", {
        chat_id: this.env.QUIZ_CHAT_ID,
        ...pollOptions(result.quiz, this.env.QUIZ_LANGUAGE, job.source.fileName),
      });
      messageId = message?.message_id;
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new AppError("telegram_sendPoll");
    } catch (error) {
      const { status } = errorDetails(error);
      const rejected = status >= 400 && status < 500 && status !== 408;
      await this.#reportFailure(publication, error, rejected ? "failed" : "delivery_unknown");
      return;
    }
    this.#finishJob(publication, "published", { question: result.quiz.question, messageId });
    console.info("Quiz published", { reason: job.reason, model: result.model });
  }

  #skipDisabledSource(job) {
    const nextJob = this.#tryAnotherPdf(job);
    if (!nextJob) this.#finishJob(job, "no_pdf", { code: "pdf_disabled" });
    return nextJob;
  }

  #tryAnotherPdf(job, code) {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const state = storage.kv.get(STATE_KEY);
      if (state?.pending?.id !== job.id) return;
      if (code) this.library.quarantine(job.source, code, UNREADABLE_SOURCE_CODES.has(code) ? Date.now() + QUARANTINE_MS : null);
      const skipped = [...job.skipped, job.source.id];
      const source = this.library.pick(skipped);
      if (!source) return;
      state.pending = { id: job.id, source, reason: job.reason, skipped };
      storage.kv.put(STATE_KEY, state);
      console.warn("Trying another PDF", { reason: job.reason, code: code ?? "pdf_disabled" });
      return state.pending;
    });
  }

  #finishJob(job, status, { question, ...details } = {}) {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const state = storage.kv.get(STATE_KEY);
      if (state?.pending?.id !== job.id) return;
      delete state.pending;
      const alertCount = recordOutcome(state, job.reason, status, { fileName: job.source.fileName, model: job.model, ...details });
      if (status === "published") this.library.remember(job.source, question, state.lastResult.at);
      storage.kv.put(STATE_KEY, state);
      return { alertCount };
    });
  }

  async #reportFailure(job, error, status = "failed") {
    const details = errorDetails(error);
    const result = this.#finishJob(job, status, { code: details.code, httpStatus: details.status });
    if (!result) return;
    console.warn("Quiz failed", { reason: job.reason, outcome: status, ...details });
    if (job.reason === "scheduled") {
      if (result.alertCount) await this.#sendFailureAlert(details.code, result.alertCount);
      return;
    }
    const localized = failureMessages[details.code] ?? [
      "ساخت آزمون انجام نشد. تنظیمات و گزارش Worker را بررسی کنید.",
      "The quiz could not be generated. Check the Worker configuration and logs.",
    ];
    await this.#sendMessage(adminChat(this.env) || this.env.QUIZ_CHAT_ID, localized[this.env.QUIZ_LANGUAGE === "en" ? 1 : 0]);
  }

  async #sendFailureAlert(code, count) {
    const chat = adminChat(this.env);
    if (!chat || this.sendingAlert) return;
    const text = this.env.QUIZ_LANGUAGE === "en" ?
      `${count} scheduled quizzes in a row failed. Latest code: ${code}. See /quiz_status.` :
      `${count} نوبت زمان‌بندی‌شدهٔ آزمون پشت سر هم ناموفق بود. آخرین خطا ${code}. وضعیت را با /quiz_status ببینید.`;
    this.sendingAlert = true;
    try {
      if (await this.#sendMessage(chat, text)) {
        const storage = this.ctx.storage;
        const state = storage.kv.get(STATE_KEY);
        if (state.scheduledFailures >= count) {
          state.scheduledFailureAlerted = true;
          storage.kv.put(STATE_KEY, state);
        }
      }
    } finally {
      this.sendingAlert = false;
    }
  }

  async #sendReplies(messages) {
    for (const [chat, text, messageId] of messages) await this.#sendMessage(chat, text, messageId);
  }

  async #sendMessage(chat, text, messageId) {
    try {
      await telegram(this.env, "sendMessage", {
        chat_id: chat,
        text,
        ...(messageId && {
          disable_notification: true,
          reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
        }),
      });
      return true;
    } catch (notificationError) {
      console.warn("Telegram message could not be sent", errorDetails(notificationError));
      return false;
    }
  }
}
