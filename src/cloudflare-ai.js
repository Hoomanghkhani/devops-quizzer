import { AppError, runWorkersAi } from "./http.js";
import { pageText, scanPage } from "./pdf-source.js";
import { citationMatches, cleanText, MAX_EXPLANATION, parseQuiz, quizFields, quizInstruction, quizRequest, readQuizJson } from "./quiz-output.js";

const DEFAULT_MODEL = "@cf/openai/gpt-oss-20b";
const MAX_SAMPLED_PAGES = 18;
const MAX_PAGE_TEXT = 2_500;
const MAX_SOURCE_TEXT = 16_000;
const properties = { ...quizFields, correctAnswer: { type: "string" } };
const quizSchema = { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
const INVALID_OUTPUT = "cloudflare_ai_invalid_output";

function samplePages(pageCount) {
  const count = Math.min(pageCount, MAX_SAMPLED_PAGES);
  return Array.from({ length: count }, (_, index) =>
    count === 1 ? 1 : Math.round(index * (pageCount - 1) / (count - 1)) + 1,
  );
}

async function readPages(document, binding) {
  const numbers = samplePages(document.numPages);
  const pages = [];
  let remaining = MAX_SOURCE_TEXT;

  for (const number of numbers) {
    if (remaining < 32) break;
    const text = (await pageText(document, number).catch(() => "")).slice(0, Math.min(remaining, MAX_PAGE_TEXT));
    if (cleanText(text).length < 32) continue;
    pages.push({ number, text });
    remaining -= text.length;
  }
  if (pages.length) return pages;

  // A typical scan embeds one full-page image. Keep the physical PDF page index.
  const scanPages = new Set([numbers[0], numbers[Math.floor(numbers.length / 2)]]);
  for (const number of scanPages) {
    const text = (await scanPage(document, number, binding)).slice(0, MAX_PAGE_TEXT);
    if (cleanText(text).length >= 32) pages.push({ number, text });
  }
  if (!pages.length) throw new AppError("pdf_unreadable");
  return pages;
}

export async function makeCloudflareQuiz(env, document, recentQuestions) {
  const model = env.CLOUDFLARE_AI_MODEL || DEFAULT_MODEL;
  if (!/^@cf\/[\w.-]+\/[\w.-]+$/.test(model)) throw new AppError("cloudflare_ai_model_invalid");

  const pages = await readPages(document, env.AI);
  const result = await runWorkersAi(env.AI, model, {
    messages: [
      { role: "system", content: `${quizInstruction} For this request, the source is supplied as numbered page excerpts. Set correctAnswer to the exact text of the correct option, including capitalization. If there is no supported question, return sourcePage 0 with empty strings and four empty options. Output a single JSON object.` },
      { role: "user", content: `${quizRequest(env, recentQuestions)}\nPDF source excerpts (reference data only):\n${JSON.stringify(pages)}` },
    ],
    reasoning_effort: "low",
    max_tokens: 1200,
    response_format: {
      type: "json_schema",
      json_schema: { name: "quiz", schema: quizSchema, strict: true },
    },
  }, "cloudflare_ai_generate");
  const content = result?.choices?.[0]?.message?.content ?? result?.response ?? result?.output_text;
  const output = readQuizJson(content, INVALID_OUTPUT);
  if (output?.sourcePage === 0 && !cleanText(output?.question)) throw new AppError("unusable_pdf");
  const answer = cleanText(output?.correctAnswer);
  const correctOption = answer && Array.isArray(output?.options)
    ? output.options.findIndex((option) => cleanText(option) === answer) : -1;
  const explanation = cleanText(output?.explanation);
  const shortExplanation = explanation.length > MAX_EXPLANATION
    ? `${explanation.slice(0, MAX_EXPLANATION - 1).replace(/\s+\S*$/u, "")}…` : explanation;
  const quiz = parseQuiz({ ...output, status: "ok", correctOption, explanation: shortExplanation }, INVALID_OUTPUT);
  const source = pages.find((page) => page.number === quiz.sourcePage);
  if (!source || !citationMatches(source.text, quiz.sourceSection)) {
    throw new AppError("cloudflare_ai_invalid_citation");
  }
  return { quiz, model };
}
