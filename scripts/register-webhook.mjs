const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const worker = URL.parse(process.argv[2] ?? "");

if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? "") ||
    !/^[A-Za-z0-9_-]{32,256}$/.test(secret ?? "") ||
    worker?.protocol !== "https:" || worker.username || worker.password ||
    worker.pathname !== "/" || worker.search || worker.hash) {
  console.error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET, then pass the HTTPS Worker origin.");
  process.exit(1);
}

try {
  const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      url: new URL("/telegram/webhook", worker).href,
      secret_token: secret,
      allowed_updates: ["channel_post", "message"],
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    console.error(`Telegram rejected setWebhook (HTTP ${response.status}).`);
    process.exitCode = 1;
  } else {
    console.log("Telegram webhook registered for", worker.origin);
  }
} catch {
  console.error("Telegram webhook registration could not be confirmed.");
  process.exitCode = 1;
}
