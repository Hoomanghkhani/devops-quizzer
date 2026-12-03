# DevOps Quizzer

Turn a PDF into a native Telegram quiz with four answers and one correct choice. Gemini reads the PDF when available, with Cloudflare Workers AI as a fallback. The poll description names the source PDF. The answer explanation identifies the physical PDF page and a supporting heading, label, or passage. Telegram shows the explanation after an incorrect answer or when the reader taps the light-bulb icon. Questions are in Persian by default.

Uploading a PDF adds it to the quiz library. Each scheduled run chooses a random PDF from that library and publishes one question. When the selected PDF is unreadable or too large, the Worker tries another source for that run. Temporary AI failures can be retried up to twice. The example Cron Trigger runs hourly on the hour in UTC. Use `30 * * * *` for the top of each hour in Tehran.

## Deploy

1. Install Node.js 24 and run `npm ci`. Create a [Telegram bot](https://core.telegram.org/bots/tutorial) and add it to your channel or group as an administrator with permission to post messages. Get a [Gemini API key](https://aistudio.google.com/apikey) if you want to use Gemini as the primary model. The Workers AI binding in `wrangler.jsonc` works with your Cloudflare account.
2. Set `name` in `wrangler.jsonc` to your Worker name. `devops-bot` matches the original Worker; use a different name for a separate installation. Run `npx wrangler login` and `npm run deploy` to provision the Worker and its SQLite-backed Durable Object.
3. Generate a webhook secret with `openssl rand -hex 32`. Save each value below as a Worker secret. Use the numeric ID of the channel or group. With an existing installation, it is the `chat_id` in a `pdf_pool` entry. With a fresh bot, send a message before registering a webhook, then read `channel_post.chat.id` or `message.chat.id` via [getUpdates](https://core.telegram.org/bots/api#getupdates).

   ```sh
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put GEMINI_API_KEY # Optional with the AI binding
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put QUIZ_CHAT_ID
   ```

4. Copy `.dev.vars.example` to `.dev.vars` and fill in the same `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` locally. Register the webhook using the Worker origin from Wrangler. Telegram sends updates to `/telegram/webhook` and includes the secret in its request header.

   ```sh
   npm run webhook -- https://devops-bot.YOUR-SUBDOMAIN.workers.dev
   ```

5. Post several small, readable PDFs as documents. Wait for the hourly run or use the authenticated manual test below. Vote in the resulting four-option quiz and check the PDF name, answer, and page reference. `npx wrangler tail` shows model selection, success, and sanitized failure codes.

### Optional settings

Set these in Worker variables or secrets. Run `npx wrangler secret put NAME` to set a secret and preserve the `keep_vars` setting when managing non-secret variables through the dashboard.

| Name | Behavior |
| --- | --- |
| `PDF_UPLOAD_CHAT_ID` | Accept documents only in this numeric private chat ID. The owner must start the bot first. Quizzes still go to `QUIZ_CHAT_ID`. With this variable unset, the source is the quiz chat. |
| `QUIZ_LANGUAGE` | `en` for English. The default is `fa` for Persian. |
| `GEMINI_MODELS` | Up to four comma-separated model IDs, tried in order. The default is `gemini-4-hydrogen,gemini-3.8-flash,gemini-3.6-flash`. For more demanding material, put `gemini-4-carbon` first if it is available to your project. Access, quotas, and pricing depend on the Gemini project. [Google model catalog](https://aistudio.google.com/docs/models) |
| `CLOUDFLARE_AI_MODEL` | Workers AI text model used when Gemini fails or its key is absent. Defaults to `@cf/openai/gpt-oss-20b`. Use a model with structured output support. [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/) |
| `QUIZ_ADMIN_TOKEN` | An optional separate secret for `POST /test`. Generate a different value with `openssl rand -hex 32`. |

An authenticated manual test picks a PDF from the same library and publishes a real poll. `202` means queued. `409` means an existing job is busy or there is no PDF. Put `QUIZ_ADMIN_TOKEN` in your local shell environment and use the worker origin as `WORKER_ORIGIN`.

```sh
printf 'Authorization: Bearer %s\n' "$QUIZ_ADMIN_TOKEN" |
  curl --fail-with-body -sS -X POST -H @- "$WORKER_ORIGIN/test"
```

### Polling when Telegram cannot reach the webhook

Add `"* * * * *"` to `triggers.crons` and redeploy. The Worker then checks Telegram's update queue from Cloudflare once per minute and saves all authorized PDFs in each batch. Run `npm run webhook -- --polling` to remove the webhook while keeping existing updates. When switching back to webhooks, remove the per-minute trigger and register the webhook again. Keep the hourly trigger for recurring quizzes.

### Replacing the previous Worker

Keep the existing Telegram and Gemini secrets if they are valid. Set `QUIZ_CHAT_ID` and deploy. For webhook installations, configure a webhook secret and register the webhook again if needed. The previous active PDF and any pending PDF are added to the library during the upgrade.

To import the original PDF pool, add the existing KV namespace as an optional root-level Wrangler binding. Copy the real namespace ID from your Worker settings and keep it in your deployment configuration. On the first library operation, the Worker imports every `pdf_pool` entry belonging to the configured quiz chat. The legacy namespace is read-only in this application.

```jsonc
"kv_namespaces": [{ "binding": "PDF_STORE", "id": "YOUR_EXISTING_NAMESPACE_ID" }]
```

## Limits and privacy

- The hosted Telegram Bot API can download PDFs up to 20 MB. Gemini supports PDFs up to 1,000 pages. Text and readable scans are supported. Unlock encrypted PDFs before uploading, and split oversized documents. [Telegram file limits](https://core.telegram.org/bots/api#getfile) · [Gemini document processing](https://aistudio.google.com/docs/document-processing)
- The Workers AI fallback samples up to 18 physical PDF pages and checks that the citation appears on the cited page. For image-only PDFs it tries OCR on up to two sampled pages with full-page embedded images. Some scans need a searchable OCR layer or a smaller image. Workers AI includes 10,000 Neurons per day in its free allocation. Workers Paid bills usage above that allocation. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [OCR model](https://developers.cloudflare.com/workers-ai/models/moondream3.1-9B-A2B/)
- The Worker persists Telegram file references, original PDF file names when provided, and a short question history. It sends PDFs to Google through the Files API, sets `store: false` on Gemini interactions, and attempts to delete temporary files after processing. Google expires Files API uploads after 48 hours. Review Google's data terms for your billing tier before uploading sensitive documents. [Gemini Files API](https://aistudio.google.com/docs/files) · [Gemini API terms](https://ai.google.dev/gemini-api/terms)
- When the fallback runs, Workers AI receives the extracted page excerpts or the sampled page images used for OCR. [Workers AI data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)
- The webhook uses a shared secret and accepts PDFs from the configured source chat only. Keep credentials in Worker secrets or a gitignored `.dev.vars`. The public health endpoint returns only the service's liveness. `POST /test` requires a separate secret.

## Local checks

```sh
npm ci
npm test
npm run check
```

The tests emulate the Worker and Durable Object locally and mock Telegram and Gemini. Run the deployment smoke test above to confirm that your Telegram account and Gemini project can publish a quiz.

## راه‌اندازی سریع

در Cloudflare نام Worker را در `wrangler.jsonc` تنظیم کنید و Secretها را طبق مراحل بالا بگذارید. سپس webhook را ثبت کنید یا polling را راه بیندازید. چند PDF متنی یا اسکن خوانا در کانال بفرستید. ربات باید ادمین کانال و مجاز به ارسال پیام باشد. PDFها به فهرست اضافه می‌شوند و برای هر آزمون ساعتی یکی تصادفی انتخاب می‌شود. برای شروع آزمون سرِ ساعت تهران، Cron را روی `30 * * * *` بگذارید. اگر می‌خواهید PDF را خصوصی به ربات بدهید و آزمون در کانال منتشر شود، `PDF_UPLOAD_CHAT_ID` را با شناسه عددی چت خصوصی تنظیم کنید.
