export class AppError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.code = code;
    this.status = Number.isInteger(status) ? status : 0;
  }
}

export function errorDetails(error) {
  return error instanceof AppError
    ? { code: error.code, status: error.status }
    : { code: "internal_error" };
}

export async function fetchProvider(url, options, code, timeout = 15_000) {
  try {
    return await fetch(url, {
      ...options,
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new AppError(code);
  }
}

export async function runWorkersAi(binding, model, input, failureCode) {
  try {
    return await binding.run(model, input);
  } catch (error) {
    throw new AppError(failureCode, error?.status ?? error?.statusCode);
  }
}

export async function responseJson(response, code) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new AppError(code, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new AppError(code, response.status);
  }
}

export async function readBody(message, byteLimit, limitCode) {
  if (Number(message.headers.get("Content-Length")) > byteLimit) {
    await message.body?.cancel().catch(() => {});
    throw new AppError(limitCode);
  }
  const reader = message.body?.getReader();
  if (!reader) return new Blob();

  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Blob(chunks);
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        await reader.cancel().catch(() => {});
        throw new AppError(limitCode);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function secretMatches(expected, provided) {
  if (!expected || !provided || provided.length > 256) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all(
    [expected, provided].map((value) => crypto.subtle.digest("SHA-256", encoder.encode(value))),
  );
  return crypto.subtle.timingSafeEqual(left, right);
}
