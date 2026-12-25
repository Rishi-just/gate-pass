const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const { MessagingResponse } = require('twilio').twiml;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3001;
const IS_VERCEL = Boolean(process.env.VERCEL);
const BUNDLED_DATA_FILE = path.join(__dirname, 'queue.json');
const DATA_FILE = IS_VERCEL ? '/tmp/queue.json' : BUNDLED_DATA_FILE;
const CONTACTS_FILE = IS_VERCEL ? '/tmp/contacts.json' : path.join(__dirname, 'contacts.json');
const ENV_FILE = path.join(__dirname, '.env');
const PASS_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours

if (IS_VERCEL && !fs.existsSync(DATA_FILE) && fs.existsSync(BUNDLED_DATA_FILE)) {
  try {
    fs.copyFileSync(BUNDLED_DATA_FILE, DATA_FILE);
  } catch (e) {
    console.error('Failed to seed /tmp/queue.json:', e);
  }
}

// Load .env values without extra dependencies
function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) return;
  const lines = fs.readFileSync(ENV_FILE, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}
loadEnv();

const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN; // Set in .env
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WARDEN_CHAT_ID = process.env.WARDEN_CHAT_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'gatepass-verify';

// Middleware
app.use(cors());
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, '../outputs')));

// Load queue from file
function loadQueue() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load queue:', e);
  }
  return [];
}

// Save queue to file
function saveQueue(queue) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(queue, null, 2));
  } catch (e) {
    console.error('Failed to save queue:', e);
  }
}

// Load / save shortlisted parent contacts
function loadContacts() {
  try {
    if (fs.existsSync(CONTACTS_FILE)) {
      return JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load contacts:', e);
  }
  return { parents: [], rejected: [] };
}

function saveContacts(data) {
  try {
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Failed to save contacts:', e);
  }
}

function normalizePhone(val) {
  const digits = String(val || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function extractStudentName(name) {
  const match = String(name || '').match(/father\s+of\s+(.+)/i);
  return match ? match[1].trim() : '';
}

function parseContactsInput(text, contactsArray) {
  const rawList = [];
  if (Array.isArray(contactsArray)) {
    for (const c of contactsArray) {
      if (c && (c.name || c.phone)) rawList.push({ name: String(c.name || '').trim(), phone: String(c.phone || '').trim() });
    }
  } else if (typeof text === 'string' && text.trim()) {
    const trimmed = text.trim();
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) return parseContactsInput(null, arr);
      } catch (_) {}
    }
    if (/BEGIN:VCARD/i.test(trimmed)) {
      const cards = trimmed.split(/BEGIN:VCARD/i);
      for (const card of cards) {
        const fn = (card.match(/FN[^:]*:(.+)/i) || [])[1];
        const tel = (card.match(/TEL[^:]*:(.+)/i) || [])[1];
        if (fn || tel) rawList.push({ name: (fn || '').trim(), phone: (tel || '').trim() });
      }
    } else {
      const lines = trimmed.split(/\r?\n/);
      for (const line of lines) {
        const clean = line.trim();
        if (!clean) continue;
        const parts = clean.split(/[,;\t|]/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2) {
          const firstIsPhone = /^[\+\d\s\-()]{7,}$/.test(parts[0]);
          const name = firstIsPhone ? parts[1] : parts[0];
          const phone = firstIsPhone ? parts[0] : parts[1];
          const studentPhone = parts[2] || '';
          if (/^name$/i.test(name) && /^phone/i.test(phone)) continue;
          rawList.push({ name, phone, studentPhone });
        } else {
          rawList.push({ name: clean, phone: '', studentPhone: '' });
        }
      }
    }
  }

  const parents = [];
  const rejected = [];
  for (const item of rawList) {
    if (/\bfather\s+of\b/i.test(item.name)) {
      parents.push({
        id: normalizePhone(item.phone) || item.name.toLowerCase(),
        name: item.name,
        phone: item.phone,
        studentPhone: item.studentPhone || '',
        studentName: extractStudentName(item.name)
      });
    } else {
      rejected.push(item);
    }
  }
  return { parents, rejected };
}

function matchParentSender(sender) {
  const { parents } = loadContacts();
  const senderStr = String(sender || '').trim();
  const senderPhone = normalizePhone(senderStr);

  for (const p of parents) {
    if (senderPhone && normalizePhone(p.phone) === senderPhone) {
      return { isParent: true, parentName: p.name, studentName: p.studentName, studentPhone: p.studentPhone || '' };
    }
    if (p.name.toLowerCase() === senderStr.toLowerCase()) {
      return { isParent: true, parentName: p.name, studentName: p.studentName, studentPhone: p.studentPhone || '' };
    }
  }

  if (/\bfather\s+of\b/i.test(senderStr)) {
    return { isParent: true, parentName: senderStr, studentName: extractStudentName(senderStr), studentPhone: '' };
  }

  return { isParent: false, parentName: '', studentName: '', studentPhone: '' };
}

// Generate unique pass ID
function generatePassId(queue = []) {
  let code;
  do {
    code = 'GP-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  } while (queue.some(r => r.passId === code));
  return code;
}

// Fallback rule-based filter & context extraction
function extractContextFallback(message) {
  const lower = String(message || '').toLowerCase();
  const hasPassIntent = /\b(gate\s*pass|out\s*pass|pass|leave|go\s*out|going\s*out|come\s*in|coming\s*in|outside|exit|entry|return|permission)\b/i.test(lower);
  const direction = /\b(out|leave|exit|outside)\b/i.test(lower)
    ? 'Going out'
    : (/\b(in|return|entry|back)\b/i.test(lower) ? 'Coming in' : 'Not specified');
  const timeMatch = message.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i);
  const time = timeMatch ? timeMatch[1].toUpperCase() : 'Not specified';
  return {
    isGatePassRequest: hasPassIntent,
    direction,
    time,
    reason: hasPassIntent ? 'Matched gate pass request' : 'Not a gate pass request'
  };
}

// AI filter (uses Gemini if GEMINI_API_KEY is set, otherwise smart fallback)
async function analyzeMessageWithAI(message, sender) {
  const fallback = extractContextFallback(message);
  if (!GEMINI_API_KEY) return { ...fallback, filteredBy: 'rules' };

  try {
    const prompt = [
      'Classify if this message is a student gate pass request (to go out or come in).',
      'Ignore greetings, spam, or unrelated chat.',
      `Sender: ${sender}`,
      `Message: "${message}"`,
      'Return JSON only: {"isGatePassRequest": boolean, "direction": "Going out"|"Coming in"|"Not specified", "time": string, "reason": string}'
    ].join('\n');

    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      }
    );
    const data = await resp.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) return { ...fallback, filteredBy: 'rules' };
    const parsed = JSON.parse(raw);
    return {
      isGatePassRequest: Boolean(parsed.isGatePassRequest),
      direction: parsed.direction || fallback.direction,
      time: parsed.time || fallback.time,
      reason: parsed.reason || fallback.reason,
      filteredBy: 'gemini'
    };
  } catch (err) {
    console.error('AI filter error:', err.message);
    return { ...fallback, filteredBy: 'rules' };
  }
}

// Twilio webhook endpoint - receives incoming SMS
app.post('/webhook/sms', async (req, res) => {
  const from = req.body.From || 'Unknown';
  const body = req.body.Body || '';
  const messageSid = req.body.MessageSid;

  console.log(`Incoming SMS from ${from}: ${body}`);

  const parentCheck = matchParentSender(from);
  if (!parentCheck.isParent) {
    console.log(`Rejected non-parent SMS from ${from}`);
    const twiml = new MessagingResponse();
    return res.type('text/xml').send(twiml.toString());
  }

  const analysis = await analyzeMessageWithAI(body, parentCheck.parentName);
  if (!analysis.isGatePassRequest) {
    console.log(`Ignored non-pass SMS from ${from}: ${analysis.reason}`);
    const twiml = new MessagingResponse();
    return res.type('text/xml').send(twiml.toString());
  }

  const queue = loadQueue();
  const newRequest = {
    id: messageSid || Date.now().toString(),
    sender: parentCheck.parentName,
    studentName: parentCheck.studentName,
    phone: from,
    message: body,
    direction: analysis.direction,
    time: analysis.time,
    filteredBy: analysis.filteredBy,
    status: 'new',
    createdAt: new Date().toISOString()
  };

  queue.unshift(newRequest); // Add to front
  saveQueue(queue);

  // Respond with TwiML (empty response = no auto-reply)
  const twiml = new MessagingResponse();
  res.type('text/xml').send(twiml.toString());
});

// API: Parent Contacts upload & shortlist ("Father of ...")
app.get('/api/contacts', (req, res) => {
  const data = loadContacts();
  res.json(data);
});

app.post('/api/contacts/upload', (req, res) => {
  const { text, contacts } = req.body || {};
  const parsed = parseContactsInput(text, contacts);
  saveContacts(parsed);
  res.json({
    totalUploaded: parsed.parents.length + parsed.rejected.length,
    shortlistedCount: parsed.parents.length,
    rejectedCount: parsed.rejected.length,
    ...parsed
  });
});

// API: Get all queued requests
app.get('/api/queue', (req, res) => {
  const queue = loadQueue();
  res.json(queue);
});

// API: Add new request (for test form)
app.post('/api/queue', async (req, res) => {
  const { sender, message } = req.body;
  if (!sender || !message) {
    return res.status(400).json({ error: 'sender and message required' });
  }

  const parentCheck = matchParentSender(sender);
  if (!parentCheck.isParent) {
    return res.status(403).json({
      ignored: true,
      error: `Rejected: "${sender}" is not a shortlisted parent ("Father of ...").`
    });
  }

  const analysis = await analyzeMessageWithAI(message, parentCheck.parentName);
  if (!analysis.isGatePassRequest) {
    return res.status(400).json({
      ignored: true,
      error: `Ignored: ${analysis.reason}`,
      filteredBy: analysis.filteredBy
    });
  }

  const queue = loadQueue();
  const newRequest = {
    id: Date.now().toString(),
    sender: parentCheck.parentName,
    studentName: parentCheck.studentName,
    phone: sender,
    message,
    direction: analysis.direction,
    time: analysis.time,
    filteredBy: analysis.filteredBy,
    status: 'new',
    createdAt: new Date().toISOString()
  };

  queue.unshift(newRequest);
  saveQueue(queue);
  res.status(201).json(newRequest);
});

// API: Get single request by ID
app.get('/api/queue/:id', (req, res) => {
  const queue = loadQueue();
  const request = queue.find(r => r.id === req.params.id);
  if (!request) return res.status(404).json({ error: 'Not found' });
  res.json(request);
});

// API: Update request status (for warden approval)
app.patch('/api/queue/:id', (req, res) => {
  const queue = loadQueue();
  const index = queue.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Not found' });

  const { status, passId, approvedTime } = req.body;
  if (status) queue[index].status = status;
  if (passId) queue[index].passId = passId;
  if (approvedTime) queue[index].approvedTime = approvedTime;
  queue[index].updatedAt = new Date().toISOString();

  saveQueue(queue);
  res.json(queue[index]);
});

// API: Approve request (generates pass)
app.post('/api/queue/:id/approve', (req, res) => {
  const queue = loadQueue();
  const index = queue.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Not found' });

  const passId = queue[index].passId || generatePassId(queue);
  queue[index].status = 'approved';
  queue[index].passId = passId;
  queue[index].approvedAt = new Date().toISOString();
  saveQueue(queue);

  res.json({ ...queue[index], passId });
});

// API: Send pass to student (uses Telegram if chatId is present, auto-deletes after 5 hours)
app.post('/api/queue/:id/send-pass', async (req, res) => {
  const queue = loadQueue();
  const index = queue.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Not found' });

  const item = queue[index];
  if (!item.passId) item.passId = generatePassId(queue);

  const now = Date.now();
  const sentAt = new Date(now).toISOString();
  const expiresAt = new Date(now + PASS_TTL_MS).toISOString();
  const expiryDisplay = new Date(now + PASS_TTL_MS).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let sentVia = 'simulated';

  const targetWhatsApp = item.studentPhone || item.whatsappPhone;
  if (targetWhatsApp && WHATSAPP_TOKEN && WHATSAPP_PHONE_NUMBER_ID) {
    const waText = [
      'VIRTUAL GATE PASS',
      '------------------',
      `Code: ${item.passId}`,
      `Parent: ${item.sender}`,
      item.studentName ? `Student: ${item.studentName}` : null,
      `Direction: ${item.direction}`,
      `Time: ${item.time}`,
      `Valid Until: ${expiryDisplay} (5 hrs)`,
      '------------------',
      'Show this pass at the gate.'
    ].filter(Boolean).join('\n');
    const waOk = await sendWhatsAppMessage(targetWhatsApp, waText);
    if (!waOk) {
      return res.status(502).json({ error: 'Failed to send WhatsApp message' });
    }
    sentVia = 'whatsapp';
  } else if (item.chatId && TELEGRAM_BOT_TOKEN) {
    const passText = [
      '🎫 VIRTUAL GATE PASS',
      '━━━━━━━━━━━━━━━━━━',
      `Code: ${item.passId}`,
      `Holder: ${item.sender}`,
      `Direction: ${item.direction}`,
      `Time: ${item.time}`,
      `Valid Until: ${expiryDisplay} (5 hrs)`,
      '━━━━━━━━━━━━━━━━━━',
      'Auto-deletes after 5 hours.'
    ].join('\n');
    const result = await sendTelegramMessage(item.chatId, passText);
    if (!result.ok) {
      return res.status(502).json({ error: 'Failed to send Telegram message' });
    }
    item.telegramMessageId = result.messageId;
    sentVia = 'telegram';
  }

  item.status = 'pass-sent';
  item.sentAt = sentAt;
  item.expiresAt = expiresAt;
  saveQueue(queue);

  res.json({
    success: true,
    sentVia,
    passId: item.passId,
    expiresAt,
    message: `Virtual card sent (${sentVia}). Auto-deletes in 5 hours.`
  });
});

// API: Reject request (warden)
app.post('/api/queue/:id/reject', async (req, res) => {
  const queue = loadQueue();
  const index = queue.findIndex(r => r.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Not found' });

  queue[index].status = 'rejected';
  queue[index].rejectedAt = new Date().toISOString();
  saveQueue(queue);

  const item = queue[index];
  if (item.whatsappPhone && WHATSAPP_TOKEN && WHATSAPP_PHONE_NUMBER_ID) {
    await sendWhatsAppMessage(item.whatsappPhone, 'Your gate pass request was rejected by the warden.');
  }
  res.json(item);
});

// API: Lookup full pass and holder details by unique code (used by Guard App)
app.get('/api/pass/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const queue = loadQueue();
  const item = queue.find(r => (r.passId || '').toUpperCase() === code);
  if (!item) return res.status(404).json({ error: 'Pass not found' });

  const isExpired = item.status === 'expired' || (item.expiresAt && Date.now() >= Date.parse(item.expiresAt));
  const isUsed = item.status === 'used';
  const isValid = !isExpired && !isUsed && (item.status === 'approved' || item.status === 'pass-sent');

  res.json({
    passId: item.passId,
    holder: item.sender,
    studentName: item.studentName || extractStudentName(item.sender),
    source: item.source || 'web',
    message: item.message,
    direction: item.direction,
    time: item.time,
    status: isExpired ? 'expired' : item.status,
    isExpired,
    isUsed,
    isValid,
    createdAt: item.createdAt,
    approvedAt: item.approvedAt || null,
    sentAt: item.sentAt || null,
    usedAt: item.usedAt || null,
    expiresAt: item.expiresAt || null
  });
});

// API: Guard marks pass as used (student exited)
app.post('/api/pass/:code/use', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const queue = loadQueue();
  const index = queue.findIndex(r => (r.passId || '').toUpperCase() === code);
  if (index === -1) return res.status(404).json({ error: 'Pass not found' });

  const item = queue[index];
  const isExpired = item.status === 'expired' || (item.expiresAt && Date.now() >= Date.parse(item.expiresAt));
  if (isExpired) return res.status(400).json({ error: 'Pass is expired' });
  if (item.status === 'used') return res.status(400).json({ error: 'Pass already used' });

  item.status = 'used';
  item.usedAt = new Date().toISOString();
  saveQueue(queue);
  res.json({ success: true, passId: item.passId, usedAt: item.usedAt });
});

// Virtual Gate Pass Card view by unique code
app.get('/pass/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const queue = loadQueue();
  const item = queue.find(r => (r.passId || '').toUpperCase() === code);
  if (!item) {
    return res.status(404).send('<h2>Pass not found</h2><p>Check the code and try again.</p>');
  }

  const isExpired = item.status === 'expired' || (item.expiresAt && Date.now() >= Date.parse(item.expiresAt));
  const esc = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Gate Pass ${esc(item.passId)}</title>
  <style>
    body { font-family: Arial, sans-serif; background: #f3f5f8; margin: 0; padding: 24px; display: grid; place-items: center; min-height: 100vh; }
    .card { max-width: 380px; width: 100%; background: #fff; border: 2px dashed #4b78d0; border-radius: 12px; padding: 20px; box-shadow: 0 8px 24px #0001; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: bold; background: ${isExpired ? '#fde8e8' : '#e5f5eb'}; color: ${isExpired ? '#9b1c1c' : '#176b36'}; }
    h1 { margin: 10px 0 4px; font-size: 20px; }
    .code { font-size: 24px; font-weight: bold; color: #2768c7; letter-spacing: 1px; margin-bottom: 14px; }
    .row { margin: 8px 0; font-size: 14px; }
    .muted { color: #666; font-size: 12px; margin-top: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">${isExpired ? 'EXPIRED' : 'ACTIVE PASS'}</span>
    <h1>VIRTUAL GATE PASS</h1>
    <div class="code">${esc(item.passId)}</div>
    <div class="row"><strong>Pass Holder:</strong> ${esc(item.sender)}</div>
    <div class="row"><strong>Direction:</strong> ${esc(item.direction)}</div>
    <div class="row"><strong>Requested Time:</strong> ${esc(item.time)}</div>
    <div class="row"><strong>Message:</strong> ${esc(item.message)}</div>
    <div class="row"><strong>Approved At:</strong> ${esc(item.approvedAt ? new Date(item.approvedAt).toLocaleString() : 'N/A')}</div>
    <div class="row"><strong>Expires At:</strong> ${esc(item.expiresAt ? new Date(item.expiresAt).toLocaleString() : 'N/A')}</div>
    <p class="muted">Auto-deletes from Telegram 5 hours after sending.</p>
  </div>
</body>
</html>`);
});

// Telegram helpers (long polling - works on localhost without ngrok)
async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return { ok: false };
  try {
    const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text })
    });
    const data = await resp.json();
    return { ok: Boolean(data.ok), messageId: data.result && data.result.message_id };
  } catch (err) {
    console.error('Telegram sendMessage error:', err.message);
    return { ok: false };
  }
}

async function deleteTelegramMessage(chatId, messageId) {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !messageId) return false;
  try {
    const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId })
    });
    const data = await resp.json();
    return Boolean(data.ok);
  } catch (err) {
    console.error('Telegram deleteMessage error:', err.message);
    return false;
  }
}

async function cleanupExpiredPasses() {
  const queue = loadQueue();
  const now = Date.now();
  let changed = false;

  for (const item of queue) {
    if (item.expiresAt && item.status !== 'expired' && now >= Date.parse(item.expiresAt)) {
      if (item.chatId && item.telegramMessageId) {
        await deleteTelegramMessage(item.chatId, item.telegramMessageId);
      }
      item.status = 'expired';
      item.expiredAt = new Date(now).toISOString();
      changed = true;
    }
  }

  if (changed) saveQueue(queue);
}

async function handleTelegramUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.text || !msg.chat) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const from = msg.from || {};
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ');
  const sender = from.username ? `@${from.username}` : (fullName || `User ${chatId}`);

  if (text === '/start') {
    await sendTelegramMessage(
      chatId,
      `Welcome! Send your gate pass request (example: "I need a gate pass to go out at 4 PM").\nTo check a code, send: /check GP-XXXXXX\nYour Chat ID: ${chatId}`
    );
    return;
  }

  const checkMatch = text.match(/^(?:\/check\s+)?(GP-[A-F0-9]{4,8})$/i);
  if (checkMatch) {
    const code = checkMatch[1].toUpperCase();
    const queue = loadQueue();
    const found = queue.find(r => (r.passId || '').toUpperCase() === code);
    if (!found) {
      await sendTelegramMessage(chatId, `Pass ${code} not found.`);
      return;
    }
    const isExpired = found.status === 'expired' || (found.expiresAt && Date.now() >= Date.parse(found.expiresAt));
    const details = [
      `Code: ${found.passId}`,
      `Status: ${isExpired ? 'EXPIRED' : found.status.toUpperCase()}`,
      `Holder: ${found.sender}`,
      `Direction: ${found.direction}`,
      `Time: ${found.time}`,
      `Message: ${found.message}`
    ].join('\n');
    await sendTelegramMessage(chatId, details);
    return;
  }

  console.log(`Incoming Telegram from ${sender} (${chatId}): ${text}`);

  const parentCheck = matchParentSender(sender);
  if (!parentCheck.isParent) {
    console.log(`Rejected non-parent Telegram from ${sender}`);
    await sendTelegramMessage(
      chatId,
      'Rejected: Only shortlisted parents ("Father of <Student Name>") can request a gate pass.'
    );
    return;
  }

  const analysis = await analyzeMessageWithAI(text, parentCheck.parentName);
  if (!analysis.isGatePassRequest) {
    console.log(`Ignored non-pass Telegram from ${sender}: ${analysis.reason}`);
    await sendTelegramMessage(
      chatId,
      'Ignored: Not a gate pass request. Example: "I need a gate pass to go out at 4 PM"'
    );
    return;
  }

  const queue = loadQueue();
  const newRequest = {
    id: `tg-${msg.message_id}-${Date.now()}`,
    source: 'telegram',
    chatId,
    sender: parentCheck.parentName,
    studentName: parentCheck.studentName,
    message: text,
    direction: analysis.direction,
    time: analysis.time,
    filteredBy: analysis.filteredBy,
    status: 'new',
    createdAt: new Date().toISOString()
  };

  queue.unshift(newRequest);
  saveQueue(queue);

  await sendTelegramMessage(chatId, 'Request received! Waiting for warden approval.');
  if (WARDEN_CHAT_ID) {
    await sendTelegramMessage(
      WARDEN_CHAT_ID,
      `New Gate Pass Request\nFrom: ${sender}\nDirection: ${direction}\nTime: ${time}\nMessage: "${text}"`
    );
  }
}

async function startTelegramPolling() {
  if (!TELEGRAM_BOT_TOKEN) return;
  let offset = 0;
  console.log('Telegram bot polling started.');

  while (true) {
    try {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${offset}&timeout=25`;
      const resp = await fetch(url);
      const data = await resp.json();
      if (data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          offset = update.update_id + 1;
          await handleTelegramUpdate(update);
        }
      } else {
        await new Promise(r => setTimeout(r, 3000));
      }
    } catch (err) {
      console.error('Telegram polling error:', err.message);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

// WhatsApp Cloud API helpers & webhook
async function sendWhatsAppMessage(toPhone, text) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID || !toPhone) return false;
  try {
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: String(toPhone).replace(/\D/g, ''),
          type: 'text',
          text: { body: text }
        })
      }
    );
    const data = await resp.json();
    if (!resp.ok) console.error('WhatsApp send error:', data);
    return resp.ok;
  } catch (err) {
    console.error('WhatsApp sendMessage error:', err.message);
    return false;
  }
}

app.get('/webhook/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook/whatsapp', async (req, res) => {
  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg || msg.type !== 'text') return res.sendStatus(200);

    const waPhone = msg.from;
    const profileName = value?.contacts?.[0]?.profile?.name || '';
    const text = (msg.text?.body || '').trim();
    console.log(`Incoming WhatsApp from ${waPhone} (${profileName}): ${text}`);

    const parentCheck = matchParentSender(waPhone).isParent
      ? matchParentSender(waPhone)
      : matchParentSender(profileName);

    if (!parentCheck.isParent) {
      await sendWhatsAppMessage(
        waPhone,
        'Rejected: Only shortlisted parents ("Father of <Student Name>") can request a gate pass.'
      );
      return res.sendStatus(200);
    }

    const analysis = await analyzeMessageWithAI(text, parentCheck.parentName);
    if (!analysis.isGatePassRequest) {
      await sendWhatsAppMessage(
        waPhone,
        'Ignored: Not a gate pass request. Example: "I need a gate pass to go out at 4 PM"'
      );
      return res.sendStatus(200);
    }

    const queue = loadQueue();
    const newRequest = {
      id: `wa-${msg.id || Date.now()}`,
      source: 'whatsapp',
      whatsappPhone: waPhone,
      sender: parentCheck.parentName,
      studentName: parentCheck.studentName,
      phone: waPhone,
      message: text,
      direction: analysis.direction,
      time: analysis.time,
      filteredBy: analysis.filteredBy,
      status: 'new',
      createdAt: new Date().toISOString()
    };
    queue.unshift(newRequest);
    saveQueue(queue);

    await sendWhatsAppMessage(waPhone, 'Request received! Waiting for warden approval.');
  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
  }
  return res.sendStatus(200);
});

// Telegram webhook endpoint (used on Vercel serverless)
app.post('/webhook/telegram', async (req, res) => {
  try {
    await cleanupExpiredPasses();
    await handleTelegramUpdate(req.body || {});
  } catch (err) {
    console.error('Telegram webhook error:', err.message);
  }
  res.status(200).json({ ok: true });
});

// Serve the main HTML, Guard App, and PWA files
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../outputs/index.html'));
});
app.get('/guard', (req, res) => {
  res.sendFile(path.join(__dirname, '../outputs/guard.html'));
});
app.get('/manifest.json', (req, res) => {
  res.sendFile(path.join(__dirname, '../outputs/manifest.json'));
});
app.get('/guard-manifest.json', (req, res) => {
  res.sendFile(path.join(__dirname, '../outputs/guard-manifest.json'));
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, '../outputs/sw.js'));
});

if (!IS_VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Twilio webhook: http://localhost:${PORT}/webhook/sms`);
    console.log(`Queue API: http://localhost:${PORT}/api/queue`);
    cleanupExpiredPasses();
    setInterval(cleanupExpiredPasses, 60 * 1000);
    startTelegramPolling();
  });
}

module.exports = app;