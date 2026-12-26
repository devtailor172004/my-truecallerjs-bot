import {
  login,
  search,
  verifyOtp,
  type LoginResponse,
} from "npm:truecallerjs@2.2.0";

/**
 * Private Telegram bot wrapper for TruecallerJS.
 *
 * Required environment variables:
 *   TG_THIS_BOT_TOKEN          Telegram bot token from BotFather
 *   TG_WEBHOOK_SECRET          Secret configured with Telegram setWebhook
 *   ALLOWED_TELEGRAM_USER_ID   Your numeric Telegram user ID (one user only)
 *
 * Railway:
 *   Attach a persistent Volume mounted at /data.
 *   Deno KV database defaults to /data/truecallerjs.sqlite.
 *   Railway supplies PORT automatically.
 */

const BOT_TOKEN = requiredEnv("TG_THIS_BOT_TOKEN");
const WEBHOOK_SECRET = requiredEnv("TG_WEBHOOK_SECRET");
const ALLOWED_TELEGRAM_USER_ID = requiredEnv("ALLOWED_TELEGRAM_USER_ID");
const KV_PATH = Deno.env.get("KV_PATH") ?? "/data/truecallerjs.sqlite";
const PORT = Number(Deno.env.get("PORT") ?? "8000");

if (!/^\d+$/.test(ALLOWED_TELEGRAM_USER_ID)) {
  throw new Error("ALLOWED_TELEGRAM_USER_ID must be your numeric Telegram user ID.");
}

if (!/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET)) {
  throw new Error("TG_WEBHOOK_SECRET must contain 1-256 letters, numbers, underscores or hyphens.");
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port number.");
}

const ALLOWED_USER_ID = Number(ALLOWED_TELEGRAM_USER_ID);
const kv = await Deno.openKv(KV_PATH);

interface TelegramUser {
  id: number;
}

interface TelegramChat {
  id: number;
  type: string;
}

interface TelegramMessage {
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

interface TelegramUpdate {
  message?: TelegramMessage;
}

type UserState =
  | { status: "logged_out" }
  | { status: "awaiting_phone" }
  | {
    status: "awaiting_otp";
    phoneNumber: string;
    loginResponse: LoginResponse;
  }
  | { status: "awaiting_installation_id" }
  | { status: "awaiting_country_code"; installationId: string }
  | {
    status: "logged_in";
    installationId: string;
    countryCode: string;
  };

type SearchResultLike = {
  json: () => unknown;
  getName: () => unknown;
  getAlternateName?: () => unknown;
  getCountryDetails?: () => unknown;
};

const lastSearchAt = new Map<number, number>();

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function userKey(chatId: number): Deno.KvKey {
  return ["users", chatId];
}

async function getState(chatId: number): Promise<UserState> {
  const entry = await kv.get<UserState>(userKey(chatId));
  return entry.value ?? { status: "logged_out" };
}

async function saveState(chatId: number, state: UserState): Promise<void> {
  await kv.set(userKey(chatId), state);
}

async function clearState(chatId: number): Promise<void> {
  await kv.delete(userKey(chatId));
}

async function telegramApi<T = unknown>(
  method: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  const body = await response.json().catch(() => ({})) as {
    ok?: boolean;
    result?: T;
    description?: string;
  };

  if (!response.ok || body.ok !== true) {
    throw new Error(
      `Telegram ${method} failed: ${body.description ?? response.statusText}`,
    );
  }

  return body.result as T;
}

async function sendMessage(chatId: number, text: string): Promise<void> {
  // Telegram text messages are limited to 4096 characters.
  const safeText = text.length > 3900
    ? `${text.slice(0, 3900)}\n\n[Output shortened]`
    : text;

  await telegramApi("sendMessage", {
    chat_id: chatId,
    text: safeText,
    disable_web_page_preview: true,
  });
}

async function sendTyping(chatId: number): Promise<void> {
  try {
    await telegramApi("sendChatAction", {
      chat_id: chatId,
      action: "typing",
    });
  } catch (error) {
    console.warn("Could not send Telegram typing indicator:", error);
  }
}

function commandParts(text: string): { command: string; args: string } {
  const firstToken = text.trim().split(/\s+/, 1)[0] ?? "";
  const command = firstToken.split("@")[0].toLowerCase();
  const args = text.trim().slice(firstToken.length).trim();
  return { command, args };
}

function cleanPhoneNumber(input: string): string | null {
  const normalized = input.replace(/[\s().-]/g, "");
  return /^\+?[1-9]\d{6,14}$/.test(normalized) ? normalized : null;
}

function errorInfo(error: unknown): {
  message: string;
  status?: number;
  timeoutSeconds?: number;
} {
  if (error instanceof Error) {
    const value = error as Error & {
      status?: number;
      response?: {
        status?: number;
        data?: { status?: number; message?: string; timeoutSeconds?: number };
      };
    };

    return {
      message: value.message,
      status: value.response?.data?.status ?? value.response?.status ?? value.status,
      timeoutSeconds: value.response?.data?.timeoutSeconds,
    };
  }

  return { message: String(error) };
}

function explainTruecallerError(error: unknown, phase: "login" | "search"): string {
  const info = errorInfo(error);
  const message = info.message.toLowerCase();

  if (/integrity|attestation|play integrity/.test(message)) {
    return "Truecaller rejected this CLI login because Play Integrity attestation is required. This bot cannot generate or bypass that attestation. Use /installation_id only if you already have an Installation ID for your own account.";
  }

  if (info.status === 429) {
    const seconds = info.timeoutSeconds;
    return seconds
      ? `Truecaller rate-limited the request. Please wait ${seconds} seconds before trying again.`
      : "Truecaller rate-limited the request. Please wait before trying again.";
  }

  if (info.status === 40101 || info.status === 42601) {
    return "Truecaller rejected the account credentials. Check your own account in the official app, then use /logout and authenticate again if you have a valid Installation ID.";
  }

  if (info.status === 403 || info.status === 40003) {
    return phase === "login"
      ? "Truecaller refused the login request. The account or client may not satisfy its current verification requirements."
      : "Truecaller refused this lookup request.";
  }

  if (info.status === 500 || info.status === 503 || info.status === 504) {
    return "Truecaller is temporarily unavailable. Please try again later.";
  }

  console.error(`Truecaller ${phase} error:`, error);
  return "The Truecaller request failed. Check the service status and try again later.";
}

function readableValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    const json = JSON.stringify(value);
    return json && json !== "{}" && json !== "[]" ? json : null;
  } catch {
    return null;
  }
}

async function beginLogin(chatId: number): Promise<void> {
  await saveState(chatId, { status: "awaiting_phone" });
  await sendMessage(
    chatId,
    "Enter your own Truecaller account phone number in international format, for example +91XXXXXXXXXX.\n\nUse this bot privately; do not share your login OTP or Installation ID.",
  );
}

async function requestOtp(chatId: number, input: string): Promise<void> {
  const phoneNumber = cleanPhoneNumber(input);
  if (!phoneNumber || !phoneNumber.startsWith("+")) {
    await sendMessage(chatId, "Enter a valid international number, for example +919876543210.");
    return;
  }

  try {
    const response = await login(phoneNumber);

    if (response.status === 5 || response.status === 6) {
      await saveState(chatId, { status: "logged_out" });
      await sendMessage(
        chatId,
        "Truecaller says the verification-attempt limit has been reached. Wait before trying again; repeated attempts may extend the restriction.",
      );
      return;
    }

    if (!(response.status === 1 || response.status === 9 || response.message === "Sent")) {
      await saveState(chatId, { status: "logged_out" });
      await sendMessage(chatId, response.message || "Truecaller did not accept the login request.");
      return;
    }

    await saveState(chatId, {
      status: "awaiting_otp",
      phoneNumber,
      loginResponse: response,
    });
    await sendMessage(chatId, "Enter the OTP sent by Truecaller, if one was delivered.");
  } catch (error) {
    await saveState(chatId, { status: "logged_out" });
    await sendMessage(chatId, explainTruecallerError(error, "login"));
  }
}

async function verifyLoginOtp(
  chatId: number,
  state: Extract<UserState, { status: "awaiting_otp" }>,
  otpInput: string,
): Promise<void> {
  const otp = otpInput.trim();
  if (!/^\d{4,8}$/.test(otp)) {
    await sendMessage(chatId, "Enter the numeric OTP you received.");
    return;
  }

  try {
    const response = await verifyOtp(
      state.phoneNumber,
      state.loginResponse,
      otp,
    ) as unknown as Record<string, unknown>;

    if (response.suspended) {
      await saveState(chatId, { status: "logged_out" });
      await sendMessage(chatId, "Truecaller reports that this account is suspended.");
      return;
    }

    if (response.status === 11) {
      await sendMessage(chatId, "That OTP was not accepted. Check it and try again.");
      return;
    }

    if (response.status === 7) {
      await saveState(chatId, { status: "logged_out" });
      await sendMessage(chatId, "The OTP retry limit was reached. Please try again later.");
      return;
    }

    if (typeof response.installationId !== "string" || !response.installationId) {
      await saveState(chatId, { status: "logged_out" });
      await sendMessage(
        chatId,
        typeof response.message === "string"
          ? response.message
          : "Truecaller did not return an Installation ID. The CLI login may be blocked by its current verification requirements.",
      );
      return;
    }

    const parsedCountryCode = (state.loginResponse as LoginResponse & {
      parsedCountryCode?: string;
    }).parsedCountryCode;

    await saveState(chatId, {
      status: "logged_in",
      installationId: response.installationId,
      countryCode: parsedCountryCode || "IN",
    });

    await sendMessage(chatId, "Login completed. You can now send one phone number to search, or use /help.");
  } catch (error) {
    await sendMessage(chatId, explainTruecallerError(error, "login"));
  }
}

async function importInstallationId(chatId: number, input: string): Promise<void> {
  const installationId = input.trim().replace(/^@/, "");
  if (installationId.length < 12 || installationId.length > 512 || /\s/.test(installationId)) {
    await sendMessage(chatId, "That Installation ID does not look valid. Enter the ID for your own account, without the leading @.");
    return;
  }

  await saveState(chatId, {
    status: "awaiting_country_code",
    installationId,
  });
  await sendMessage(chatId, "Enter the two-letter country code for your account. For India, enter IN.");
}

async function saveCountryCode(chatId: number, state: Extract<UserState, { status: "awaiting_country_code" }>, input: string): Promise<void> {
  const countryCode = input.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    await sendMessage(chatId, "Enter a two-letter ISO country code, such as IN.");
    return;
  }

  await saveState(chatId, {
    status: "logged_in",
    installationId: state.installationId,
    countryCode,
  });
  await sendMessage(chatId, "Installation ID saved for this private bot account. Use /search followed by a phone number.");
}

async function performSearch(chatId: number, state: Extract<UserState, { status: "logged_in" }>, input: string): Promise<void> {
  const number = cleanPhoneNumber(input);
  if (!number) {
    await sendMessage(chatId, "Enter a valid phone number, for example +919876543210.");
    return;
  }

  const now = Date.now();
  const previous = lastSearchAt.get(chatId) ?? 0;
  if (now - previous < 3000) {
    await sendMessage(chatId, "Please wait a few seconds between lookups.");
    return;
  }
  lastSearchAt.set(chatId, now);

  try {
    const result = await search({
      number,
      countryCode: state.countryCode,
      installationId: state.installationId,
    }) as unknown as SearchResultLike;

    const raw = result.json();
    if (raw instanceof Error) throw raw;

    const name = readableValue(result.getName());
    const alternateName = readableValue(result.getAlternateName?.());
    const countryDetails = readableValue(result.getCountryDetails?.());

    const lines = [
      "PHONE LOOKUP RESULT",
      "",
      `Number: ${number}`,
      `Caller name: ${name ?? "Not returned"}`,
    ];

    if (alternateName) lines.push(`Alternate name: ${alternateName}`);
    if (countryDetails) lines.push(`Country details: ${countryDetails}`);

    lines.push(
      "",
      "Only fields returned by the service are shown. This is not proof of a person's identity.",
    );

    await sendMessage(chatId, lines.join("\n"));
  } catch (error) {
    await sendMessage(chatId, explainTruecallerError(error, "search"));
  }
}

async function handleMessage(message: TelegramMessage): Promise<void> {
  const chatId = message.chat.id;
  const fromId = message.from?.id;
  const text = message.text?.trim();

  if (!text || !fromId) return;

  // This bot is intended for one owner in a private Telegram chat only.
  if (message.chat.type !== "private" || fromId !== ALLOWED_USER_ID) {
    if (message.chat.type === "private") {
      await sendMessage(chatId, "This is a private bot and is not enabled for this Telegram account.");
    }
    return;
  }

  await sendTyping(chatId);

  const state = await getState(chatId);
  const { command, args } = commandParts(text);

  if (command === "/start" || command === "/help") {
    await sendMessage(
      chatId,
      "Private TruecallerJS bot\n\nCommands:\n/login - Start account login\n/installation_id - Import your own existing Installation ID\n/info - Show login status\n/search +91XXXXXXXXXX - Search a number\n/logout - Clear this bot's saved login\n/help - Show commands\n\nUse only your own account and make lookups only when you have a legitimate reason. Truecaller may reject CLI authentication when Play Integrity attestation is required.",
    );
    return;
  }

  if (command === "/login") {
    if (state.status === "logged_in") {
      await sendMessage(chatId, "You are already logged in. Use /logout before starting another login.");
      return;
    }
    await beginLogin(chatId);
    return;
  }

  if (command === "/installation_id") {
    if (state.status === "logged_in") {
      await sendMessage(chatId, "You are already logged in. Use /logout first if you need to replace your session.");
      return;
    }
    await saveState(chatId, { status: "awaiting_installation_id" });
    await sendMessage(
      chatId,
      "Enter the existing Installation ID for your own Truecaller account, without the leading @. This is a sensitive authentication credential; use this private bot only.",
    );
    return;
  }

  if (command === "/logout" || command === "/stop") {
    await clearState(chatId);
    lastSearchAt.delete(chatId);
    await sendMessage(chatId, "Your saved login state has been removed from this bot's database.");
    return;
  }

  if (command === "/info") {
    if (state.status === "logged_in") {
      await sendMessage(chatId, `Status: Logged in\nCountry code: ${state.countryCode}\nInstallation ID: stored privately (not displayed).`);
    } else {
      await sendMessage(chatId, `Status: ${state.status === "logged_out" ? "Logged out" : "Login in progress"}.`);
    }
    return;
  }

  if (state.status === "awaiting_phone") {
    await requestOtp(chatId, text);
    return;
  }

  if (state.status === "awaiting_otp") {
    await verifyLoginOtp(chatId, state, text);
    return;
  }

  if (state.status === "awaiting_installation_id") {
    await importInstallationId(chatId, text);
    return;
  }

  if (state.status === "awaiting_country_code") {
    await saveCountryCode(chatId, state, text);
    return;
  }

  if (state.status !== "logged_in") {
    await sendMessage(chatId, "Please use /login or /installation_id first.");
    return;
  }

  if (command === "/search") {
    if (!args) {
      await sendMessage(chatId, "Usage: /search +919876543210");
      return;
    }
    await performSearch(chatId, state, args);
    return;
  }

  // Also accept a phone number sent directly without /search.
  await performSearch(chatId, state, text);
}

Deno.serve(
  {
    hostname: "0.0.0.0",
    port: PORT,
    onError(error) {
      console.error("Unhandled server error:", error);
      return new Response("Internal Server Error", { status: 500 });
    },
  },
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
      return new Response("TruecallerJS bot is running.", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not Found", { status: 404 });
    }

    const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (providedSecret !== WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: TelegramUpdate;
    try {
      update = await request.json() as TelegramUpdate;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (update.message) {
      try {
        await handleMessage(update.message);
      } catch (error) {
        console.error("Failed to process Telegram update:", error);
        const chatId = update.message.chat?.id;
        if (typeof chatId === "number") {
          try {
            await sendMessage(chatId, "The bot encountered an internal error. Please try again later.");
          } catch (sendError) {
            console.error("Could not send error message:", sendError);
          }
        }
      }
    }

    // Acknowledge Telegram after handling the update so it does not repeatedly resend it.
    return new Response("OK", { status: 200 });
  },
);

console.log(`TruecallerJS bot listening on 0.0.0.0:${PORT}; KV database: ${KV_PATH}`);

