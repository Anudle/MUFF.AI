/**
 * Telegram, as a private alert channel — nothing else.
 *
 * This file used to be the league's bot: a long-polling command loop, the
 * digest's delivery to the league chat, and the Game of the Week poll. All of
 * that was retired in December 2026: the league reads the digest in WhatsApp
 * and on the league site, and the Telegram chat had no traction. What is left
 * is one function, used only to reach the admin's private chat
 * (TELEGRAM_ADMIN_CHAT_ID): WhatsApp sender failures and scout alerts.
 *
 * The filename is kept so those importers did not have to move.
 *
 * Zero runtime dependencies: raw fetch against the Bot API.
 */

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) throw new Error("Missing TELEGRAM_BOT_TOKEN — get one from @BotFather.");
const API = `https://api.telegram.org/bot${TOKEN}`;

export async function sendMessage(chatId: number, text: string): Promise<void> {
  const res = await fetch(`${API}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
  });
  // Throw, don't log: each caller decides whether a failed alert is fatal.
  if (!res.ok) {
    throw new Error(`Telegram sendMessage failed: ${res.status} ${await res.text()}`);
  }
}
