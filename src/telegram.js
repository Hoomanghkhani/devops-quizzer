import { AppError, fetchProvider, readBody, responseJson } from "./http.js";
import { shortCitation } from "./quiz-output.js";

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
const BOT_API = "https://api.telegram.org";

export function pdfName(value) {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "").trim();
  return [...name].slice(0, 180).join("") || undefined;
}

export async function telegram(env, method, params, timeout) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new AppError("telegram_not_configured");
  const code = `telegram_${method}`;
  const response = await fetchProvider(`${BOT_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  }, code, timeout);
  const data = await responseJson(response, code);
  if (!data.ok) throw new AppError(code, data.error_code);
  return data.result;
}

export async function downloadPdf(env, source) {
  if (source.fileSize > MAX_PDF_BYTES) throw new AppError("pdf_too_large");

  let file;
  try {
    file = await telegram(env, "getFile", { file_id: source.fileId });
  } catch (error) {
    if (error instanceof AppError && error.status === 400) {
      throw new AppError("telegram_file_unavailable", 400);
    }
    throw error;
  }
  if (Number(file?.file_size) > MAX_PDF_BYTES) throw new AppError("pdf_too_large");
  const segments = file?.file_path?.split("/");
  if (!segments?.length || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new AppError("telegram_file_unavailable");
  }
  const path = segments.map(encodeURIComponent).join("/");
  const response = await fetchProvider(
    `${BOT_API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`, {}, "telegram_download", 60_000,
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new AppError("telegram_download", response.status);
  }

  let pdf;
  try {
    pdf = await readBody(response, MAX_PDF_BYTES, "pdf_too_large");
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("telegram_download");
  }
  if (!(await pdf.slice(0, 1024).text()).includes("%PDF-")) throw new AppError("invalid_pdf");
  return pdf;
}

export function pollOptions(quiz, language, fileName) {
  const order = [0, 1, 2, 3];
  for (let index = order.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  const english = language === "en";
  const sourceLabel = english ? "Source" : "منبع";
  const source = fileName ?? (english ? "Selected PDF" : "PDF انتخاب‌شده");
  const pageLabel = english ? "Page" : "صفحه";
  return {
    type: "quiz",
    is_anonymous: true,
    allows_multiple_answers: false,
    question: quiz.question,
    description: `${sourceLabel}: ${source}`,
    options: order.map((index) => ({ text: quiz.options[index] })),
    correct_option_ids: [order.indexOf(quiz.correctOption)],
    explanation: `${quiz.explanation}\n${pageLabel} ${quiz.sourcePage} • ${shortCitation(quiz.sourceSection)}`,
  };
}
