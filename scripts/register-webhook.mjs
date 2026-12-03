const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const polling = process.argv[2] === "--polling";
const worker = URL.parse(process.argv[2] ?? "");

if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? "")) {
  console.error("Set TELEGRAM_BOT_TOKEN in your local environment.");
  process.exit(1);
}
if (!polling && (
    !/^[A-Za-z0-9_-]{32,256}$/.test(secret ?? "") ||
    worker?.protocol !== "https:" || worker.username || worker.password ||
    worker.pathname !== "/" || worker.search || worker.hash)) {
  console.error("Set TELEGRAM_WEBHOOK_SECRET, then pass the HTTPS Worker origin or --polling.");
  process.exit(1);
}

const method = polling ? "deleteWebhook" : "setWebhook";
const payload = polling ? { drop_pending_updates: false } : {
  url: new URL("/telegram/webhook", worker).href,
  secret_token: secret,
  allowed_updates: ["channel_post", "message"],
};
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    console.error(`Telegram rejected ${method} (HTTP ${response.status}).`);
    process.exitCode = 1;
  } else {
    console.log(polling ? "Telegram webhook removed. Pending updates were preserved." : `Telegram webhook registered for ${worker.origin}`);
  }
} catch {
  console.error(`Telegram did not confirm ${method}.`);
  process.exitCode = 1;
}
