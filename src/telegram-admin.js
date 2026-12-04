const COMMANDS = {
  "/pdfs": ["فهرست فایل‌های PDF", "List PDFs"],
  "/quiz_status": ["وضعیت آخرین آزمون", "Show the latest quiz status"],
  "/pdf_disable": ["غیرفعال کردن PDF با شمارهٔ فایل", "Disable a PDF by ID"],
  "/pdf_enable": ["فعال کردن PDF با شمارهٔ فایل", "Enable a PDF by ID"],
};
const PDF_ID = /^[1-9]\d{0,14}$/u;
const PAGE_SIZE = 8;

export function adminChat(env) {
  return [env.QUIZ_ADMIN_CHAT_ID, env.PDF_UPLOAD_CHAT_ID]
    .find((id) => id && !env.TELEGRAM_BOT_TOKEN?.startsWith(`${id}:`));
}

export function adminCommands(english) {
  const menu = { "/start": ["نمایش شناسهٔ تلگرام", "Show your Telegram ID"], ...COMMANDS };
  return Object.entries(menu).map(([name, labels]) => ({ command: name.slice(1), description: labels[Number(english)] }));
}

export function privateCommand(update, env) {
  const message = update?.message;
  if (message?.chat?.type !== "private" || !Number.isSafeInteger(message.chat.id) || message.chat.id < 1 ||
      !Number.isSafeInteger(message.message_id) || message.message_id < 1 || typeof message.text !== "string") return;
  const [name, ...args] = message.text.trim().split(/\s+/u);
  const chatId = String(message.chat.id);
  const isAdmin = chatId === String(adminChat(env));
  if (name === "/start" || (isAdmin && Object.hasOwn(COMMANDS, name))) {
    return { name, args, chatId, messageId: message.message_id, isAdmin };
  }
}

export function uploadReceipt(source, saved, english) {
  const name = source.fileName ?? "PDF";
  if (saved.added) return english ? `Added ${name} to the library (#${saved.id}).` : `${name} به کتابخانه اضافه شد (#${saved.id}).`;
  return english ? `Updated the file reference for ${name} (#${saved.id}).` : `ارجاع فایل ${name} به‌روز شد (#${saved.id}).`;
}

function listPdfs(library, after, english) {
  const rows = library.list(after, PAGE_SIZE + 1);
  if (!rows.length) return english ? "No PDFs on this page." : "در این صفحه PDFی وجود ندارد.";
  const lines = rows.slice(0, PAGE_SIZE).map((row) => {
    let status;
    if (!row.disabled_reason || (row.disabled_until !== null && row.disabled_until <= Date.now())) {
      status = english ? "active" : "فعال";
    } else if (row.disabled_reason === "manual") {
      status = english ? "disabled" : "غیرفعال";
    } else {
      status = english ? `paused (${row.disabled_reason})` : `متوقف (${row.disabled_reason})`;
    }
    return `#${row.id} ${row.file_name ?? "PDF"} — ${status}`;
  });
  if (rows.length > PAGE_SIZE) lines.push(english ? `Next page → /pdfs ${rows[PAGE_SIZE - 1].id}` : `صفحهٔ بعد ← /pdfs ${rows[PAGE_SIZE - 1].id}`);
  return lines.join("\n");
}

const runLabels = {
  published: ["منتشر شد", "Published"],
  failed: ["ناموفق", "Failed"],
  delivery_unknown: ["وضعیت ارسال نامشخص", "Delivery unconfirmed"],
  no_pdf: ["PDF فعال پیدا نشد", "No active PDF"],
};

function quizStatus(state, english) {
  const lines = [];
  if (state.pending) {
    const pending = state.pending;
    const status = pending.publishing ? ["در حال ارسال", "Publishing"] :
      pending.retryAt > Date.now() ? ["در انتظار تلاش دوباره", "Waiting to retry"] : ["در صف یا در حال ساخت", "Queued or generating"];
    lines.push(`${status[Number(english)]} • ${pending.source.fileName ?? "PDF"}`);
  }
  if (state.lastResult) {
    const result = state.lastResult;
    const label = runLabels[result.status][Number(english)];
    const reason = result.reason === "manual" ? ["دستی", "manual"] : ["زمان‌بندی‌شده", "scheduled"];
    lines.push([label, reason[Number(english)], new Date(result.at).toISOString(), result.fileName, result.model,
      result.messageId && `#${result.messageId}`, result.code, result.httpStatus && `HTTP ${result.httpStatus}`].filter(Boolean).join(" • "));
  }
  if (!lines.length) return english ? "No quiz runs yet." : "هنوز آزمونی اجرا نشده است.";
  if (state.scheduledFailures > 0) lines.push(english ? `Consecutive scheduled failures ${state.scheduledFailures}` : `خطاهای پیاپی آزمون زمان‌بندی‌شده ${state.scheduledFailures}`);
  return lines.join("\n");
}

export function runPrivateCommand(command, library, state, english) {
  const { name, args, chatId, isAdmin } = command;
  if (name === "/start") {
    const text = english ? `Your Telegram ID is ${chatId}.` : `شناسهٔ عددی حساب تلگرام شما ${chatId} است.`;
    if (!isAdmin) return text;
    return english ? `${text}\nUse /pdfs for the library and /quiz_status for the latest run.` :
      `${text}\nبا /pdfs کتابخانه و با /quiz_status وضعیت آخرین آزمون را ببینید.`;
  }
  const [id] = args;
  if (name === "/quiz_status" && !args.length) return quizStatus(state, english);
  if (name === "/pdfs" && (!args.length || (args.length === 1 && PDF_ID.test(id)))) {
    return listPdfs(library, Number(id ?? 0), english);
  }
  if (name === "/pdf_disable" || name === "/pdf_enable") {
    if (args.length !== 1 || !PDF_ID.test(id)) {
      return english ? `Find the PDF ID with /pdfs, then send ${name} 2 to act on PDF #2.` :
        `شمارهٔ فایل را با /pdfs پیدا کن. مثلاً برای فایل شمارهٔ ۲ بفرست ${name} 2`;
    }
    const disabled = name === "/pdf_disable";
    const row = library.setDisabled(Number(id), disabled);
    if (!row) return english ? `PDF #${id} was not found.` : `PDF شمارهٔ ${id} پیدا نشد.`;
    const label = `#${id} ${row.file_name ?? "PDF"}`;
    if (disabled) return english ? `Disabled ${label}.` : `${label} غیرفعال شد.`;
    return english ? `Enabled ${label}.` : `${label} فعال شد.`;
  }
  return english ? "Use /pdfs, /pdf_disable ID, /pdf_enable ID or /quiz_status." :
    "از /pdfs، /pdf_disable ID، /pdf_enable ID یا /quiz_status استفاده کنید.";
}
