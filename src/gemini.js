import { AppError, errorDetails, fetchProvider, responseJson } from "./http.js";
import { pageText, scanPage } from "./pdf-source.js";
import { citationMatches, parseQuiz, quizFields, quizInstruction, quizRequest } from "./quiz-output.js";

const GOOGLE_API = "https://generativelanguage.googleapis.com";
const DEFAULT_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"];
const properties = {
  ...quizFields,
  status: { type: "string", enum: ["ok", "unusable"] },
  correctOption: { type: "integer", minimum: 0, maximum: 3 },
};
const quizSchema = { type: "object", properties, required: Object.keys(properties) };
const systemInstruction = `${quizInstruction} Set status to "ok" and correctOption to the zero-based index of the correct answer (0 for the first option). If the PDF is unreadable, locked or lacks enough evidence, return status "unusable", empty strings for question, explanation and sourceSection, four empty option strings, correctOption 0 and sourcePage 0.`;

function modelsFor(env) {
  if (!env.GEMINI_MODELS) return DEFAULT_MODELS;
  const models = [...new Set(env.GEMINI_MODELS.split(",").map((model) => model.trim()))];
  if (models.length > 4 || models.some((model) => !/^gemini-[a-z0-9.-]+$/.test(model))) {
    throw new AppError("gemini_models_invalid");
  }
  return models;
}

function parseGeminiQuiz(data) {
  const step = data?.steps?.findLast((item) => item.type === "model_output");
  if (data?.status !== "completed" || !Array.isArray(step?.content)) {
    throw new AppError("gemini_invalid_output");
  }
  const text = step.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  return parseQuiz(text, "gemini_invalid_output");
}

async function uploadPdf(pdf, headers) {
  const code = "gemini_upload";
  const start = await fetchProvider(`${GOOGLE_API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(pdf.size),
      "x-goog-upload-header-content-type": "application/pdf",
    },
    body: JSON.stringify({ file: { display_name: "quiz-source.pdf" } }),
  }, code);
  const uploadUrl = URL.parse(start.headers.get("x-goog-upload-url") ?? "");
  await start.body?.cancel().catch(() => {});
  if (!start.ok || uploadUrl?.origin !== GOOGLE_API || uploadUrl.pathname !== "/upload/v1beta/files" ||
      uploadUrl.username || uploadUrl.password) {
    throw new AppError(code, start.status);
  }

  const finish = await fetchProvider(uploadUrl, {
    method: "POST",
    headers: {
      "content-type": "application/pdf",
      "x-goog-upload-offset": "0",
      "x-goog-upload-command": "upload, finalize",
    },
    body: pdf,
  }, code, 60_000);
  const { file } = await responseJson(finish, code);
  if (typeof file?.name !== "string" || !/^files\/[a-zA-Z0-9_-]+$/.test(file.name)) {
    throw new AppError(code);
  }
  return file;
}

async function readyPdf(file, uri, headers) {
  for (let attempt = 0; file.state === "PROCESSING" && attempt < 10; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const response = await fetchProvider(uri, { headers }, "gemini_file_status");
    file = await responseJson(response, "gemini_file_status");
  }
  if (file.state === "FAILED") throw new AppError("unusable_pdf");
  if (file.state !== "ACTIVE") throw new AppError("gemini_file_not_ready");
}

export async function makeQuiz(env, pdf, document, recentQuestions) {
  if (!env.GEMINI_API_KEY) throw new AppError("gemini_not_configured");
  const models = modelsFor(env);
  const headers = { "x-goog-api-key": env.GEMINI_API_KEY };
  const file = await uploadPdf(pdf, headers);
  const uri = `${GOOGLE_API}/v1beta/${file.name}`;

  try {
    await readyPdf(file, uri, headers);
    const input = [
      { type: "document", uri, mime_type: "application/pdf" },
      { type: "text", text: quizRequest(env, recentQuestions) },
    ];
    const textPages = new Map();
    const scannedPages = new Map();
    let lastError;
    let unusable = false;
    for (const model of models) {
      try {
        const response = await fetchProvider(`${GOOGLE_API}/v1beta/interactions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json", "api-revision": "2026-05-20" },
          body: JSON.stringify({
            model,
            store: false,
            system_instruction: systemInstruction,
            input,
            response_format: { type: "text", mime_type: "application/json", schema: quizSchema },
          }),
        }, "gemini_generate", 120_000);
        const quiz = parseGeminiQuiz(await responseJson(response, "gemini_generate"));
        if (!quiz) {
          unusable = true;
          continue;
        }

        const { sourcePage, sourceSection } = quiz;
        if (sourcePage > document.numPages) throw new AppError("gemini_invalid_citation");
        if (!textPages.has(sourcePage)) textPages.set(sourcePage, await pageText(document, sourcePage).catch(() => ""));
        if (citationMatches(textPages.get(sourcePage), sourceSection)) return { quiz, model };

        if (env.AI) {
          if (!scannedPages.has(sourcePage)) scannedPages.set(sourcePage, scanPage(document, sourcePage, env.AI));
          if (citationMatches(await scannedPages.get(sourcePage), sourceSection)) return { quiz, model };
        }
        throw new AppError("gemini_invalid_citation");
      } catch (error) {
        lastError = error instanceof AppError ? error : new AppError("gemini_invalid_output");
        console.warn("Gemini attempt failed", { model, ...errorDetails(lastError) });
        if (lastError.status === 401) throw lastError;
      }
    }
    if (unusable) throw new AppError("unusable_pdf");
    throw lastError ?? new AppError("gemini_generate");
  } finally {
    try {
      const deleted = await fetchProvider(uri, { method: "DELETE", headers }, "gemini_file_delete");
      await deleted.body?.cancel().catch(() => {});
      if (!deleted.ok) throw new AppError("gemini_file_delete", deleted.status);
    } catch (error) {
      console.warn("Gemini file cleanup failed", errorDetails(error));
    }
  }
}
