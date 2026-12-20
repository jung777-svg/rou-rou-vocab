// 柔柔背單字：LINE 電視時間通知 + LINE webhook（同一個 Supabase Edge Function）
//
// 1. 網站通知：POST JSON { code, tierMinutes, wordsToday, date }
//    - 先用同步碼 hash 驗證（vocab_sync_secret，service role / secret key 讀取）
//    - 同日同 tier 以 line_tv_notification_log 原子搶占防重複
//    - 通過後用 LINE Messaging API push 給 LINE_TARGET_USER_ID
// 2. LINE webhook：帶 x-line-signature 的 POST
//    - 以 LINE_CHANNEL_SECRET 做 HMAC-SHA256 驗簽（用原始 body）
//    - 記錄傳訊息者的 userId 到 line_webhook_users，並回覆顯示 userId，
//      方便家長取得媽媽的 userId 後填入 LINE_TARGET_USER_ID secret
//
// 部署時務必關閉此 function 的 JWT 驗證（verify_jwt = false），
// 因為 LINE webhook 不會帶 Supabase Authorization；網站端則以同步碼驗證。
// 所有密鑰只讀環境變數，不要寫死在程式碼或前端。

const ALLOWED_ORIGIN = "https://jung777-svg.github.io";
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const TIER_MIN_WORDS: Record<number, number> = { 10: 5, 30: 10, 40: 15 };

type JsonObject = Record<string, unknown>;

interface NotifyRequest {
  code: string;
  tierMinutes: number;
  wordsToday: number;
  date: string;
}

interface LineEvent {
  type?: string;
  replyToken?: string;
  source?: {
    type?: string;
    userId?: string;
    groupId?: string;
    roomId?: string;
  };
  message?: {
    type?: string;
    text?: string;
  };
}

function corsHeaders(req: Request): HeadersInit {
  const origin = req.headers.get("origin") ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin === ALLOWED_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = ALLOWED_ORIGIN;
  }
  return headers;
}

function jsonResponse(
  req: Request,
  status: number,
  body: JsonObject,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(req),
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function env(name: string): string {
  return (Deno.env.get(name) ?? "").trim();
}

// Supabase 新版 secret key 放在 SUPABASE_SECRET_KEYS（JSON，依 key 名稱索引），
// 舊版則是 SUPABASE_SERVICE_ROLE_KEY。兩者都只在 Edge Function 內使用。
function supabaseAdminKey(): string {
  const secretKeys = env("SUPABASE_SECRET_KEYS");
  if (secretKeys) {
    try {
      const parsed = JSON.parse(secretKeys) as Record<string, unknown>;
      const preferred = parsed.default ?? Object.values(parsed)[0];
      if (typeof preferred === "string" && preferred.trim()) {
        return preferred.trim();
      }
    } catch {
      // 落到舊版環境變數。
    }
  }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

function supabaseBaseUrl(): string {
  return env("SUPABASE_URL").replace(/\/+$/, "");
}

async function supabaseRest(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const baseUrl = supabaseBaseUrl();
  const adminKey = supabaseAdminKey();
  if (!baseUrl || !adminKey) {
    throw new Error("Supabase admin environment is not configured");
  }

  const headers = new Headers(init.headers);
  headers.set("apikey", adminKey);
  // 新版 sb_secret_... 不是 JWT，只能放 apikey；舊版 service_role JWT 才放 Bearer。
  if (!adminKey.startsWith("sb_secret_")) {
    headers.set("Authorization", `Bearer ${adminKey}`);
  }
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return await fetch(`${baseUrl}/rest/v1/${path}`, { ...init, headers });
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Supabase REST ${res.status}: ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return bytesToHex(new Uint8Array(digest));
}

function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

async function verifySyncCode(code: string): Promise<boolean> {
  if (!code) return false;
  const res = await supabaseRest(
    "vocab_sync_secret?id=eq.1&select=code_hash&limit=1",
  );
  const rows = await readJsonResponse<Array<{ code_hash?: unknown }>>(res);
  const expected = typeof rows?.[0]?.code_hash === "string"
    ? rows[0].code_hash.toLowerCase()
    : "";
  if (!expected) throw new Error("Sync code hash is not configured");
  return timingSafeEqual(await sha256Hex(code), expected);
}

function taipeiToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function parseNotifyRequest(value: unknown): NotifyRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as JsonObject;
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const tierMinutes = Number(body.tierMinutes);
  const wordsToday = Number(body.wordsToday);
  const date = typeof body.date === "string" && body.date.trim()
    ? body.date.trim()
    : taipeiToday();

  if (!code || code.length > 200) return null;
  if (!Object.hasOwn(TIER_MIN_WORDS, tierMinutes)) return null;
  if (!Number.isInteger(wordsToday) || wordsToday < 0 || wordsToday > 500) {
    return null;
  }
  if (wordsToday < TIER_MIN_WORDS[tierMinutes]) return null;
  if (!isValidDate(date)) return null;

  // 只接受台北今天或昨天，避免拿舊日期洗通知；跨午夜的延遲請求仍可通過。
  const today = taipeiToday();
  const yesterdayDate = new Date(`${today}T00:00:00Z`);
  yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
  const yesterday = yesterdayDate.toISOString().slice(0, 10);
  if (date !== today && date !== yesterday) return null;

  return { code, tierMinutes, wordsToday, date };
}

async function claimNotification(input: NotifyRequest): Promise<boolean> {
  const res = await supabaseRest("rpc/claim_line_tv_notification", {
    method: "POST",
    body: JSON.stringify({
      p_date: input.date,
      p_tier_minutes: input.tierMinutes,
      p_words_today: input.wordsToday,
    }),
  });
  const result = await readJsonResponse<string>(res);
  return result === "claimed";
}

async function completeNotification(
  input: NotifyRequest,
  success: boolean,
  error?: string,
): Promise<void> {
  const res = await supabaseRest("rpc/complete_line_tv_notification", {
    method: "POST",
    body: JSON.stringify({
      p_date: input.date,
      p_tier_minutes: input.tierMinutes,
      p_success: success,
      p_error: error ?? null,
    }),
  });
  await readJsonResponse<unknown>(res);
}

// 以日期+tier+收件者產生穩定的 UUID 形狀 retry key；
// 同一通知重試時 LINE 可辨識為同一請求，降低逾時重送造成重複訊息的機率。
async function deterministicRetryKey(input: NotifyRequest): Promise<string> {
  const target = env("LINE_TARGET_USER_ID");
  const hex = await sha256Hex(
    `rou-rou-tv:${input.date}:${input.tierMinutes}:${target}`,
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

async function pushLineMessage(input: NotifyRequest): Promise<void> {
  const token = env("LINE_CHANNEL_ACCESS_TOKEN");
  const target = env("LINE_TARGET_USER_ID");
  if (!token || !target) {
    throw new Error("LINE notification environment is not configured");
  }

  const res = await fetch(LINE_PUSH_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Line-Retry-Key": await deterministicRetryKey(input),
    },
    body: JSON.stringify({
      to: target,
      messages: [
        {
          type: "text",
          text:
            `柔柔賺到 ${input.tierMinutes} 分鐘電視時間（今天背了 ${input.wordsToday} 個單字）`,
        },
      ],
    }),
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 500);
    throw new Error(`LINE push ${res.status}: ${detail}`);
  }
}

async function handleNotify(req: Request, rawBody: string): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse(req, 400, { ok: false, error: "invalid_json" });
  }

  const input = parseNotifyRequest(parsed);
  if (!input) {
    return jsonResponse(req, 400, { ok: false, error: "invalid_request" });
  }

  if (!(await verifySyncCode(input.code))) {
    return jsonResponse(req, 401, { ok: false, error: "invalid_sync_code" });
  }

  if (!env("LINE_CHANNEL_ACCESS_TOKEN") || !env("LINE_TARGET_USER_ID")) {
    return jsonResponse(req, 503, {
      ok: false,
      error: "line_not_configured",
    });
  }

  if (!(await claimNotification(input))) {
    return jsonResponse(req, 200, {
      ok: true,
      sent: false,
      duplicate: true,
      date: input.date,
      tierMinutes: input.tierMinutes,
    });
  }

  try {
    await pushLineMessage(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await completeNotification(input, false, message).catch(() => undefined);
    console.error("LINE push failed", message);
    return jsonResponse(req, 502, { ok: false, error: "line_push_failed" });
  }

  await completeNotification(input, true).catch((error) => {
    // LINE 已送出；紀錄更新失敗時不要回報失敗讓前端重試，pending 會防重複。
    console.error("Failed to mark LINE notification as sent", error);
  });

  return jsonResponse(req, 200, {
    ok: true,
    sent: true,
    duplicate: false,
    date: input.date,
    tierMinutes: input.tierMinutes,
    wordsToday: input.wordsToday,
  });
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function verifyLineSignature(
  rawBody: string,
  signature: string,
): Promise<boolean> {
  const secret = env("LINE_CHANNEL_SECRET");
  const signatureBytes = base64ToBytes(signature);
  if (!secret || !signatureBytes) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return await crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    new TextEncoder().encode(rawBody),
  );
}

async function recordLineUser(event: LineEvent): Promise<void> {
  const userId = event.source?.userId?.trim();
  if (!userId) return;

  const now = new Date().toISOString();
  const messageText = event.message?.type === "text"
    ? (event.message.text ?? "").slice(0, 500)
    : null;

  // 先讀既有次數再 upsert；webhook 流量很低，且主要用途是取得媽媽 userId。
  const existingRes = await supabaseRest(
    `line_webhook_users?user_id=eq.${
      encodeURIComponent(userId)
    }&select=event_count,first_seen_at&limit=1`,
  );
  const existing = await readJsonResponse<
    Array<{ event_count?: unknown; first_seen_at?: unknown }>
  >(existingRes);

  const res = await supabaseRest("line_webhook_users?on_conflict=user_id", {
    method: "POST",
    headers: { "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      user_id: userId,
      last_event_type: event.type ?? null,
      last_message_text: messageText,
      event_count: Number(existing?.[0]?.event_count ?? 0) + 1,
      first_seen_at: typeof existing?.[0]?.first_seen_at === "string"
        ? existing[0].first_seen_at
        : now,
      last_seen_at: now,
    }),
  });
  await readJsonResponse<unknown>(res);
}

async function replyWithUserId(event: LineEvent): Promise<void> {
  const token = env("LINE_CHANNEL_ACCESS_TOKEN");
  const replyToken = event.replyToken?.trim();
  const userId = event.source?.userId?.trim();
  if (!token || !replyToken || !userId) return;
  if (event.type !== "message" && event.type !== "follow") return;

  const res = await fetch(LINE_REPLY_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      replyToken,
      messages: [
        {
          type: "text",
          text:
            `已收到。你的 LINE userId 是：\n${userId}\n\n家長請把這串填入 Supabase Edge Function secret：LINE_TARGET_USER_ID`,
        },
      ],
    }),
  });

  if (!res.ok) {
    console.error(
      "LINE reply failed",
      res.status,
      (await res.text()).slice(0, 300),
    );
  }
}

async function handleLineWebhook(
  req: Request,
  rawBody: string,
  signature: string,
): Promise<Response> {
  if (!(await verifyLineSignature(rawBody, signature))) {
    return jsonResponse(req, 401, { ok: false, error: "invalid_signature" });
  }

  let payload: { events?: unknown };
  try {
    payload = JSON.parse(rawBody) as { events?: unknown };
  } catch {
    return jsonResponse(req, 400, { ok: false, error: "invalid_json" });
  }

  const events = Array.isArray(payload.events)
    ? payload.events as LineEvent[]
    : [];

  // LINE Verify 會送空 events；驗簽通過就回 200。
  await Promise.all(events.map(async (event) => {
    await recordLineUser(event).catch((error) => {
      console.error("Failed to record LINE webhook user", error);
    });
    await replyWithUserId(event).catch((error) => {
      console.error("Failed to reply with LINE userId", error);
    });
  }));

  return jsonResponse(req, 200, { ok: true, events: events.length });
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }

  if (req.method !== "POST") {
    return jsonResponse(req, 405, { ok: false, error: "method_not_allowed" });
  }

  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-line-signature")?.trim() ?? "";
    if (signature) return await handleLineWebhook(req, rawBody, signature);
    return await handleNotify(req, rawBody);
  } catch (error) {
    console.error("line-notify failed", error);
    return jsonResponse(req, 500, { ok: false, error: "internal_error" });
  }
});
