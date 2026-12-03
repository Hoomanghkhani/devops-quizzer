import { DurableObject } from "cloudflare:workers";
import { makeCloudflareQuiz } from "./cloudflare-ai.js";
import { makeQuiz as makeGeminiQuiz } from "./gemini.js";
import { AppError, errorDetails, readBody, secretMatches } from "./http.js";
import { downloadPdf, pdfName, pollOptions, telegram } from "./telegram.js";

const STATE_KEY = "quiz";
const TELEGRAM_CURSOR_KEY = "telegram_cursor";
const TELEGRAM_POLL_CRON = "* * * * *";
const TELEGRAM_QUEUE_RETENTION_MS = 24 * 60 * 60 * 1000;
const QUIZ_RETRY_DELAYS_MS = [30_000, 120_000];
const RETRYABLE_STAGES = new Set([
  "gemini_upload", "gemini_file_status", "gemini_file_not_ready", "gemini_generate",
  "cloudflare_ai_generate", "cloudflare_ai_ocr", "cloudflare_ai_invalid_output", "cloudflare_ai_invalid_citation",
]);
const MAX_UPDATE_BYTES = 64 * 1024;
const CHAT_ID_PATTERN = /^-?[1-9]\d{0,15}$/;

function room(env) {
  if (!CHAT_ID_PATTERN.test(env.QUIZ_CHAT_ID) ||
      (env.PDF_UPLOAD_CHAT_ID && !/^[1-9]\d{0,15}$/.test(env.PDF_UPLOAD_CHAT_ID)) ||
      !env.TELEGRAM_BOT_TOKEN || (!env.GEMINI_API_KEY && !env.AI)) {
    throw new AppError("service_not_configured");
  }
  return env.QUIZ_ROOM.getByName(String(env.QUIZ_CHAT_ID));
}

async function makeQuiz(env, pdf, recentQuestions) {
  if (env.GEMINI_API_KEY) {
    try {
      return await makeGeminiQuiz(env, pdf, recentQuestions);
    } catch (error) {
      if (!env.AI) throw error;
      console.warn("Using Workers AI fallback", errorDetails(error));
    }
  }
  return makeCloudflareQuiz(env, pdf, recentQuestions);
}

function pdfUpload(update, env) {
  const post = env.PDF_UPLOAD_CHAT_ID ? update?.message : update?.channel_post;
  const requiredChat = env.PDF_UPLOAD_CHAT_ID || env.QUIZ_CHAT_ID;
  if ((env.PDF_UPLOAD_CHAT_ID && post?.chat?.type !== "private") ||
      String(post?.chat?.id) !== String(requiredChat) ||
      !Number.isSafeInteger(post?.message_id) || post.message_id < 1) return null;

  const doc = post.document;
  if (typeof doc?.file_id !== "string" || !doc.file_id || doc.file_id.length > 1024 ||
      (doc.mime_type !== "application/pdf" && !/\.pdf$/i.test(doc.file_name ?? ""))) return null;
  return {
    fileId: doc.file_id,
    fileName: pdfName(doc.file_name),
    fileSize: Number(doc.file_size) || 0,
    chatId: String(post.chat.id),
    messageId: post.message_id,
  };
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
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
        const quizRoom = room(env);
        const source = pdfUpload(update, env);
        if (source) await quizRoom.acceptPdf(source);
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
      await quizRoom.collectTelegramUpdates();
      return;
    }
    await quizRoom.enqueueQuiz(controller.scheduledTime);
  },
};

const failureMessages = {
  pdf_too_large: ["سقف دانلود تلگرام ۲۰ مگابایت است. لطفاً PDF را کوچک‌تر کنید.", "Telegram can download up to 20 MB. Please send a smaller PDF."],
  invalid_pdf: ["این فایل PDF معتبر نیست. لطفاً نسخه سالم را بفرستید.", "This file does not look like a PDF. Please send a valid copy."],
  unusable_pdf: ["سند برای ساخت سؤال قابل‌خواندن نیست یا محتوای کافی ندارد. نسخه بدون رمز و خوانا را بفرستید.", "The PDF is unreadable or has insufficient content. Please send a readable, unlocked copy."],
  cloudflare_pdf_unreadable: ["متن کافی از این سند استخراج نشد. لطفاً PDF خوانا یا نسخه‌ای با لایهٔ متن قابل جست‌وجو بفرستید.", "The PDF yielded too little readable text. Please send a readable PDF or one with a searchable text layer."],
  telegram_file_unavailable: ["تلگرام نتوانست فایل را تحویل دهد. لطفاً PDF را دوباره بفرستید.", "Telegram could not return the file. Please upload the PDF again."],
  telegram_sendPoll: ["ارسال آزمون به تلگرام تأیید نشد. دسترسی ربات و پیام‌های کانال را بررسی کنید.", "Telegram did not confirm delivery. Check the bot's permissions and channel messages."],
};

export class QuizRoom extends DurableObject {
  running = false;
  pollingTelegram = false;

  async acceptPdf(source) {
    const storage = this.ctx.storage;
    const state = await storage.get(STATE_KEY) ?? {};
    const last = state.lastUpload;
    if (last?.chatId === source.chatId && last.messageId >= source.messageId) return false;

    state.lastUpload = { chatId: source.chatId, messageId: source.messageId };
    state.pending = { id: crypto.randomUUID(), source, reason: "upload" };
    // Consecutive storage writes are committed together by the SQLite-backed object.
    await Promise.all([storage.put(STATE_KEY, state), storage.setAlarm(Date.now())]);
    return true;
  }

  async collectTelegramUpdates() {
    if (this.pollingTelegram) return { received: 0, queued: false };
    this.pollingTelegram = true;
    const storage = this.ctx.storage;
    try {
      const cursor = await storage.get(TELEGRAM_CURSOR_KEY);
      // Telegram can choose a fresh update ID after a week without updates.
      const offset = cursor && Date.now() - cursor.updatedAt < TELEGRAM_QUEUE_RETENTION_MS
        ? cursor.offset : undefined;
      const updates = await telegram(this.env, "getUpdates", {
        offset,
        allowed_updates: [this.env.PDF_UPLOAD_CHAT_ID ? "message" : "channel_post"],
      });
      if (!Array.isArray(updates)) throw new AppError("telegram_getUpdates");
      let nextOffset = 0;
      let latest;
      for (const update of updates) {
        if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) continue;
        nextOffset = Math.max(nextOffset, update.update_id + 1);
        const source = pdfUpload(update, this.env);
        if (source && (!latest || source.messageId > latest.messageId)) latest = source;
      }

      // Persist the upload before acknowledging it in a later getUpdates call.
      const queued = latest ? await this.acceptPdf(latest) : false;
      if (nextOffset) await storage.put(TELEGRAM_CURSOR_KEY, { offset: nextOffset, updatedAt: Date.now() });
      if (updates.length) console.info("Telegram updates polled", { received: updates.length, queued });
      return { received: updates.length, queued };
    } finally {
      this.pollingTelegram = false;
    }
  }

  async enqueueQuiz(scheduledTime) {
    const storage = this.ctx.storage;
    let state = await storage.get(STATE_KEY) ?? {};
    let legacySource;
    if (!state.active && !state.pending && !this.running && this.env.PDF_STORE) {
      legacySource = await this.#legacySource();
      state = await storage.get(STATE_KEY) ?? {};
    }
    if (scheduledTime && scheduledTime <= (state.lastCronTime ?? 0)) return "already_queued";
    if (state.pending || this.running) return "busy";
    const source = state.active ?? legacySource;
    if (!source) return "no_pdf";

    const reason = scheduledTime ? "scheduled" : "manual";
    if (scheduledTime) state.lastCronTime = scheduledTime;
    state.pending = { id: crypto.randomUUID(), source, reason };
    await Promise.all([storage.put(STATE_KEY, state), storage.setAlarm(Date.now())]);
    return "queued";
  }

  async #legacySource() {
    const pool = await this.env.PDF_STORE.get("pdf_pool", "json");
    if (!Array.isArray(pool)) return undefined;
    const latest = pool.findLast((file) =>
      typeof file?.file_id === "string" && file.file_id && String(file.chat_id) === String(this.env.QUIZ_CHAT_ID),
    );
    return latest && { fileId: latest.file_id, fileName: pdfName(latest.file_name) };
  }

  async alarm() {
    if (this.running) return;
    this.running = true;
    const storage = this.ctx.storage;
    let job;
    try {
      const state = await storage.get(STATE_KEY);
      job = state?.pending;
      if (job) await this.#runQuiz(job, state);
    } finally {
      this.running = false;
      const current = (await storage.get(STATE_KEY))?.pending;
      if (job && current && current.id !== job.id) await storage.setAlarm(Date.now());
    }
  }

  async #runQuiz(job, state) {
    let result;
    try {
      const pdf = await downloadPdf(this.env, job.source);
      const recent = state.active?.fileId === job.source.fileId ? state.recentQuestions : [];
      result = await makeQuiz(this.env, pdf, recent);
    } catch (error) {
      const { code, status } = errorDetails(error);
      const retryDelay = QUIZ_RETRY_DELAYS_MS[job.retryCount ?? 0];
      if (retryDelay && RETRYABLE_STAGES.has(code) && (status === 0 || status === 429 || status >= 500)) {
        const storage = this.ctx.storage;
        const latest = await storage.get(STATE_KEY);
        if (latest?.pending?.id !== job.id) return;
        const retryCount = (job.retryCount ?? 0) + 1;
        latest.pending = { ...job, retryCount };
        await Promise.all([storage.put(STATE_KEY, latest), storage.setAlarm(Date.now() + retryDelay)]);
        console.warn("Quiz retry scheduled", { reason: job.reason, code, status, retryCount });
        return;
      }
      if (await this.#finishJob(job)) await this.#reportFailure(job, error);
      return;
    }

    // Claim publication in storage before calling Telegram, which has no idempotency key.
    // A replacement upload can cancel this result until that claim is committed.
    if (!(await this.#finishJob(job, result.quiz.question))) return;
    const chatId = this.env.QUIZ_CHAT_ID;
    try {
      await telegram(this.env, "sendPoll", {
        chat_id: chatId,
        ...pollOptions(result.quiz, this.env.QUIZ_LANGUAGE, job.source.fileName),
      });
      console.info("Quiz published", { reason: job.reason, model: result.model });
    } catch (error) {
      await this.#reportFailure(job, error);
    }
  }

  async #finishJob(job, question) {
    const storage = this.ctx.storage;
    const state = await storage.get(STATE_KEY);
    if (state?.pending?.id !== job.id) return false;
    delete state.pending;
    if (question) {
      const recent = state.active?.fileId === job.source.fileId ? state.recentQuestions ?? [] : [];
      state.active = { fileId: job.source.fileId, fileName: job.source.fileName };
      state.recentQuestions = [question, ...recent.filter((item) => item !== question)].slice(0, 6);
    }
    await storage.put(STATE_KEY, state);
    return true;
  }

  async #reportFailure(job, error) {
    const details = errorDetails(error);
    console.warn("Quiz failed", { reason: job.reason, ...details });
    if (job.reason === "scheduled") return;
    const localized = failureMessages[details.code] ?? [
      "ساخت آزمون انجام نشد. تنظیمات و گزارش Worker را بررسی کنید.",
      "The quiz could not be generated. Check the Worker configuration and logs.",
    ];
    try {
      await telegram(this.env, "sendMessage", {
        chat_id: job.source.chatId ?? this.env.PDF_UPLOAD_CHAT_ID ?? this.env.QUIZ_CHAT_ID,
        text: localized[this.env.QUIZ_LANGUAGE === "en" ? 1 : 0],
      });
    } catch (notificationError) {
      console.warn("Failure notification could not be sent", errorDetails(notificationError));
    }
  }
}
