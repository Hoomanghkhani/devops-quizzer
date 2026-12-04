# DevOps Quizzer

Turn a PDF into a native Telegram quiz with four answers and one correct choice. Gemini reads the PDF when available, with Cloudflare Workers AI as a fallback. Both paths check that the supporting passage appears on the cited physical PDF page before publishing. The poll description names the PDF, and the answer explanation includes the page number and a short excerpt. Telegram shows the explanation after an incorrect answer or when the reader taps the light-bulb icon. Questions are in Persian by default.

Uploading a PDF adds it to the quiz library and sends a receipt with its library ID. Each scheduled run picks a random active PDF, giving priority to files that have gone at least six hours without a published quiz. Invalid, oversized, or unavailable files are taken out of rotation until reuploaded or enabled by the admin. Unreadable PDFs are paused for 24 hours. The Worker tries another active PDF in the same run. Temporary download and AI failures can be retried up to twice. The example Cron Trigger runs hourly on the hour in UTC. Use `30 * * * *` for the top of each hour in Tehran.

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
| `QUIZ_ADMIN_CHAT_ID` | Numeric ID of the admin's private chat for library commands and failure alerts. Defaults to `PDF_UPLOAD_CHAT_ID` when set. The admin must start the bot first. |

An authenticated manual test picks a PDF from the same library and publishes a real poll. `202` means queued. `409` means an existing job is busy or there is no PDF. Put `QUIZ_ADMIN_TOKEN` in your local shell environment and use the worker origin as `WORKER_ORIGIN`.

```sh
printf 'Authorization: Bearer %s\n' "$QUIZ_ADMIN_TOKEN" |
  curl --fail-with-body -sS -X POST -H @- "$WORKER_ORIGIN/test"
```

### Manage the library in Telegram

Send `/start` to the bot in a private chat to see your numeric Telegram ID. Use that number for `QUIZ_ADMIN_CHAT_ID`.

Type `/` in the configured private admin chat to open Telegram's command menu. For `/pdf_disable` and `/pdf_enable`, add the numeric ID shown by `/pdfs`.

| Command | Behavior |
| --- | --- |
| `/pdfs` | Show PDF names, numeric IDs, and current status. Use the command at the bottom of the reply to see the next page. |
| `/pdf_disable 12` | Take PDF 12 out of rotation. Its history stays in the library. |
| `/pdf_enable 12` | Return PDF 12 to rotation. |
| `/quiz_status` | Show any pending run and the last result, including the Telegram message ID after confirmed delivery. |

The bot alerts the private admin on the third consecutive scheduled failure. If Telegram cannot confirm the alert, the next scheduled failure retries it. A successful scheduled quiz starts the count over. If Telegram's response to a quiz is lost, the bot marks delivery as unconfirmed and keeps that attempt out of the question history. Check the channel before starting a manual run.

### Polling when Telegram cannot reach the webhook

Add `"* * * * *"` to `triggers.crons` and redeploy. The trigger opens a long-polling window each minute. Telegram returns each batch as updates arrive, so the Worker can reply during the window. Run `npm run webhook -- --polling` to remove the webhook while keeping existing updates. When switching back to webhooks, remove the per-minute trigger and register the webhook again. Keep the hourly trigger for recurring quizzes.

### Replacing the previous Worker

Keep the existing Telegram and Gemini secrets if they are valid. Set `QUIZ_CHAT_ID` and deploy. For webhook installations, configure a webhook secret and register the webhook again if needed. The previous active PDF and any pending PDF are added to the library during the upgrade.

To import the original PDF pool, add the existing KV namespace as an optional root-level Wrangler binding. Copy the real namespace ID from your Worker settings and keep it in your deployment configuration. On the first library operation, the Worker imports every `pdf_pool` entry belonging to the configured quiz chat. The legacy namespace is read-only in this application.

```jsonc
"kv_namespaces": [{ "binding": "PDF_STORE", "id": "YOUR_EXISTING_NAMESPACE_ID" }]
```

## Limits and privacy

- The hosted Telegram Bot API can download PDFs up to 20 MB. Gemini supports PDFs up to 1,000 pages. Text and readable scans are supported. Unlock encrypted PDFs before uploading, and split oversized documents. [Telegram file limits](https://core.telegram.org/bots/api#getfile) · [Gemini document processing](https://aistudio.google.com/docs/document-processing)
- For Gemini quizzes, the Worker checks the cited page against the PDF text and can use Workers AI OCR on that page if needed. The Workers AI generation fallback samples up to 18 physical PDF pages. It tries OCR on up to two sampled pages for image-only PDFs. Some scans and PDFs with damaged text layers need a searchable OCR layer. Workers AI includes 10,000 Neurons per day in its free allocation. Workers Paid bills usage above that allocation. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [OCR model](https://developers.cloudflare.com/workers-ai/models/moondream3.1-9B-A2B/)
- The Worker persists Telegram file references, original PDF file names when provided, and a short question history. It sends PDFs to Google through the Files API, sets `store: false` on Gemini interactions, and attempts to delete temporary files after processing. Google expires Files API uploads after 48 hours. Review Google's data terms for your billing tier before uploading sensitive documents. [Gemini Files API](https://aistudio.google.com/docs/files) · [Gemini API terms](https://ai.google.dev/gemini-api/terms)
- Workers AI receives extracted page excerpts when it generates a quiz, or the page images it transcribes for OCR. [Workers AI data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)
- The webhook uses a shared secret and accepts PDFs from the configured source chat only. Keep credentials in Worker secrets or a gitignored `.dev.vars`. The public health endpoint returns only the service's liveness. `POST /test` requires a separate secret.

## Local checks

```sh
npm ci
npm test
npm run check
```

The tests emulate the Worker and Durable Object locally and mock Telegram, Gemini, and Workers AI. They cover Persian references, scan verification, and confirmed and unconfirmed delivery. Run the deployment smoke test above to confirm that your Telegram account and AI providers can publish a quiz.

## راه‌اندازی سریع

در Cloudflare نام Worker را در `wrangler.jsonc` تنظیم کنید و Secretها را طبق مراحل بالا بگذارید. سپس webhook را ثبت کنید یا polling را راه بیندازید. چند PDF متنی یا اسکن خوانا در کانال بفرستید. ربات باید ادمین کانال و مجاز به ارسال پیام باشد. برای شروع آزمون سرِ ساعت تهران، Cron را روی `30 * * * *` بگذارید. با `PDF_UPLOAD_CHAT_ID` می‌توانید فایل‌ها را خصوصی بفرستید و آزمون‌ها را در کانال منتشر کنید. برای فرمان‌های مدیریت و هشدارها، شناسهٔ چت خصوصی ادمین را در `QUIZ_ADMIN_CHAT_ID` بگذارید. اگر `PDF_UPLOAD_CHAT_ID` تنظیم شده باشد، همان چت به‌طور پیش‌فرض برای مدیریت استفاده می‌شود.
