// Codex Feishu Bot - Cloud Edition
import express from "express";

// ─── 配置 ───
const PORT = process.env.PORT || 3000;
const FEISHU_APP_ID = process.env.FEISHU_APP_ID;
const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET;
const FEISHU_BASE = process.env.FEISHU_BASE_URL || "https://open.feishu.cn/open-apis";
const OPENROUTER_KEY = process.env.OPENROUTER_KEY;
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.AI_MODEL || "deepseek/deepseek-v4-pro";

if (!FEISHU_APP_ID || !FEISHU_APP_SECRET) {
  console.error("Missing FEISHU_APP_ID or FEISHU_APP_SECRET env vars");
  process.exit(1);
}

console.log("Config OK, model:", MODEL);

// ─── 飞书 API 客户端（内联） ───
let _token = null, _tokenExp = 0;
async function feishuToken() {
  if (_token && Date.now() < _tokenExp - 60000) return _token;
  const r = await fetch(FEISHU_BASE + "/auth/v3/tenant_access_token/internal", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET })
  });
  const d = await r.json();
  if (d.code !== 0) throw new Error("Token: " + d.msg);
  _token = d.tenant_access_token;
  _tokenExp = Date.now() + (d.expire || 7200) * 1000;
  return _token;
}

async function fetchMessages(chatId, startTime, endTime) {
  const token = await feishuToken();
  const result = []; let pageToken = null;
  do {
    const p = new URLSearchParams({ container_id_type: "chat", container_id: chatId, page_size: "50", sort_type: "ByCreateTimeDesc" });
    if (pageToken) p.set("page_token", pageToken);
    if (startTime) p.set("start_time", String(startTime));
    if (endTime) p.set("end_time", String(endTime));
    const r = await fetch(FEISHU_BASE + "/im/v1/messages?" + p, { headers: { Authorization: "Bearer " + token } });
    const d = await r.json();
    if (d.code !== 0) throw new Error("Msgs: " + d.code + " " + d.msg);
    if (d.data.items) result.push(...d.data.items);
    pageToken = d.data.page_token;
    if (result.length >= 250) break;
  } while (pageToken);
  return result;
}

async function batchGetUserNames(openIds) {
  const uniq = [...new Set(openIds.filter(Boolean))];
  if (!uniq.length) return {};
  const token = await feishuToken();
  const map = {};
  for (let i = 0; i < uniq.length; i += 50) {
    const batch = uniq.slice(i, i + 50);
    const p = new URLSearchParams({ user_id_type: "open_id" });
    batch.forEach(id => p.append("user_ids", id));
    const r = await fetch(FEISHU_BASE + "/contact/v3/users/batch?" + p, { headers: { Authorization: "Bearer " + token } });
    const d = await r.json();
    if (d.code === 0 && d.data.items) d.data.items.forEach(u => { map[u.open_id] = u.name || u.open_id; });
  }
  return map;
}

async function sendMessage(chatId, text) {
  const token = await feishuToken();
  const r = await fetch(FEISHU_BASE + "/im/v1/messages?receive_id_type=chat_id", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) })
  });
  const d = await r.json();
  console.log("[send]", d.code, d.msg);
}

// ─── AI ───
async function callAI(messages, tools) {
  const body = { model: MODEL, messages, temperature: 0.3, max_tokens: 4096 };
  if (tools) body.tools = tools;
  const r = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + OPENROUTER_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const e = await r.text(); throw new Error("AI " + r.status + " " + e); }
  return r.json();
}

const TOOLS = [{
  type: "function", function: {
    name: "fetch_chat_messages",
    description: "Fetch Feishu group chat messages for a date. Use when user wants data, reports, summaries, pre-shou.",
    parameters: { type: "object", properties: { date: { type: "string", description: "Date YYYY-MM-DD" } }, required: ["date"] }
  }
}, {
  type: "function", function: {
    name: "reply_directly",
    description: "Reply directly. ONLY for greetings/general questions, NEVER for data requests.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
  }
}];

// ─── Express ───
const app = express();
app.use(express.json({ limit: "1mb" }));

const histories = new Map();

app.post("/webhook", async (req, res) => {
  const body = req.body;
  if (body.challenge) return res.json({ challenge: body.challenge });
  if (body.header?.event_type === "im.message.receive_v1") {
    res.json({ code: 0 });
    handle(body.event).catch(e => console.error("[bot]", e.message));
  } else res.json({ code: 0 });
});

app.get("/", (req, res) => res.send("Codex Feishu Bot 🟢"));

async function handle(event) {
  const msg = event?.message;
  if (!msg) return;
  const chatId = msg.chat_id, chatType = msg.chat_type, msgType = msg.msg_type;
  if (chatType !== "group" && chatType !== "p2p") return;

  let text = "";
  if (msgType === "text" && msg.content) {
    try { text = (typeof msg.content === "string" ? JSON.parse(msg.content) : msg.content).text || ""; } catch {}
  }
  text = text.replace(/@_user_\w+\s*/g, "").replace(/@_all\s*/g, "").trim();
  if (!text) return;

  console.log("[msg]", chatId.substring(0, 20), ":", text);

  let hist = histories.get(chatId) || [];
  hist.push({ role: "user", content: text });
  if (hist.length > 12) hist = hist.slice(-12);

  const today = new Date().toISOString().slice(0, 10);
  const sys = { role: "system", content: "You are Codex, a Feishu assistant. Today is " + today + ". When user wants data/reports/summaries/bookings/pre-shou, you MUST call fetch_chat_messages. Only use reply_directly for greetings. Reply in Chinese. Pre-shou format: Name OrderID Amount (add '已收' if confirmed). Be concise." };

  try {
    const ai = await callAI([sys, ...hist], TOOLS);
    const choice = ai.choices?.[0];
    const aiMsg = choice?.message;
    console.log("[AI]", choice?.finish_reason, "tools:", aiMsg?.tool_calls?.length || 0);

    if (aiMsg?.tool_calls?.length > 0) {
      for (const tc of aiMsg.tool_calls) {
        const args = JSON.parse(tc.function.arguments);
        if (tc.function.name === "fetch_chat_messages") {
          const d = new Date(args.date + "T00:00:00+08:00");
          const start = Math.floor(d.getTime() / 1000), end = start + 86400;
          console.log("[fetch]", args.date);
          const msgs = await fetchMessages(chatId, start, end);
          const seen = new Set(), uniq = msgs.filter(m => seen.has(m.message_id) ? false : seen.add(m.message_id));
          uniq.sort((a, b) => Number(a.create_time) - Number(b.create_time));
          const ids = uniq.map(m => m.sender?.id).filter(id => id?.startsWith("ou_"));
          const names = await batchGetUserNames(ids);
          const out = uniq.map(m => {
            const name = names[m.sender?.id] || m.sender?.id || "?";
            const time = new Date(Number(m.create_time)).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
            let t = ""; try { const c = JSON.parse(m.body?.content || "{}"); t = c.text || ""; } catch {}
            return { time, sender: name, text: t };
          });
          console.log("[fetch] done:", out.length);
          hist.push({ role: "assistant", tool_calls: [tc] });
          hist.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ date: args.date, messages: out.slice(-200) }) });
          const sr = await callAI([sys, ...hist]);
          const sum = sr.choices?.[0]?.message?.content;
          if (sum) { await sendMessage(chatId, sum); hist.push({ role: "assistant", content: sum }); }
        } else if (tc.function.name === "reply_directly") {
          await sendMessage(chatId, args.text);
          hist.push({ role: "assistant", content: args.text });
        }
      }
    } else if (aiMsg?.content) {
      await sendMessage(chatId, aiMsg.content);
      hist.push({ role: "assistant", content: aiMsg.content });
    }
    histories.set(chatId, hist);
  } catch (e) {
    console.error("[bot] err:", e.message);
    await sendMessage(chatId, "Error: " + e.message);
  }
}

app.listen(PORT, () => console.log("Bot ready on port", PORT));