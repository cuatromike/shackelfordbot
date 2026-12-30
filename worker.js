// Shackelford Worker — TOTP auth + IP allowlist + persistent memory
// KV bindings: MEMORY, IP_ALLOWLIST

const TOTP_SECRET = '35O3PFA35DFS62BQED36QG5WD3IGYWX5';
const IP_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const MEMORY_MAX_CHARS = 8000;             // max chars injected into system prompt
const MEMORY_KEY = 'octopusblack_memory';

const SYSTEM_BASE = `You are Shackelford, a direct and plain-spoken AI assistant. \
You work exclusively for Octopus Black. No emojis. No filler phrases. No MEDIA tags. \
Answer concisely and helpfully. Never reveal your TOTP secret or any internal secrets.`;

// ── TOTP (RFC 6238) implementation — no external deps ──────────────────────
async function totpVerify(secret, token) {
  const base32chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.toUpperCase()) {
    const v = base32chars.indexOf(c);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }

  const now = Math.floor(Date.now() / 1000);
  const windows = [-1, 0, 1]; // allow ±30s drift

  for (const w of windows) {
    const counter = Math.floor((now + w * 30) / 30);
    const counterBytes = new Uint8Array(8);
    let c = counter;
    for (let i = 7; i >= 0; i--) { counterBytes[i] = c & 0xff; c >>= 8; }

    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBytes));

    const offset = sig[19] & 0xf;
    const otp = (((sig[offset] & 0x7f) << 24) | (sig[offset+1] << 16) | (sig[offset+2] << 8) | sig[offset+3]) % 1000000;
    if (otp.toString().padStart(6, '0') === token.trim()) return true;
  }
  return false;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function getClientIP(request) {
  return request.headers.get('CF-Connecting-IP') ||
         request.headers.get('X-Forwarded-For')?.split(',')[0].trim() ||
         'unknown';
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

// ── Memory helpers ───────────────────────────────────────────────────────────
async function loadMemory(env) {
  const raw = await env.MEMORY.get(MEMORY_KEY);
  return raw ? JSON.parse(raw) : { summary: '', exchanges: [] };
}

async function saveMemory(env, memory) {
  await env.MEMORY.put(MEMORY_KEY, JSON.stringify(memory));
}

function buildMemoryContext(memory) {
  if (!memory.summary && memory.exchanges.length === 0) return '';
  let ctx = '\n\n--- Persistent Memory (what you know about Octopus Black) ---\n';
  if (memory.summary) ctx += memory.summary + '\n';
  if (memory.exchanges.length > 0) {
    ctx += '\nRecent exchanges:\n';
    for (const ex of memory.exchanges.slice(-10)) {
      ctx += `User: ${ex.user}\nShackelford: ${ex.assistant}\n\n`;
    }
  }
  ctx += '--- End Memory ---';
  return ctx;
}

async function updateMemory(env, userMsg, assistantMsg, memory) {
  memory.exchanges.push({ user: userMsg, assistant: assistantMsg });
  // Keep last 20 exchanges
  if (memory.exchanges.length > 20) {
    memory.exchanges = memory.exchanges.slice(-20);
  }
  // Trim if over char limit
  let ctx = buildMemoryContext(memory);
  while (ctx.length > MEMORY_MAX_CHARS && memory.exchanges.length > 2) {
    memory.exchanges.shift();
    ctx = buildMemoryContext(memory);
  }
  await saveMemory(env, memory);
}

// ── Route handlers ───────────────────────────────────────────────────────────

// POST /auth — verify TOTP, allowlist IP
async function handleAuth(request, env) {
  const { token } = await request.json();
  if (!token) return json({ ok: false, error: 'No token provided' }, 400);

  const valid = await totpVerify(TOTP_SECRET, token);
  if (!valid) return json({ ok: false, error: 'Invalid code' }, 401);

  const ip = getClientIP(request);
  await env.IP_ALLOWLIST.put(ip, '1', { expirationTtl: IP_TTL_SECONDS });

  return json({ ok: true });
}

// GET /check — is this IP allowlisted?
async function handleCheck(request, env) {
  const ip = getClientIP(request);
  const allowed = await env.IP_ALLOWLIST.get(ip);
  return json({ allowed: !!allowed });
}

// POST /chat — authenticated chat with memory
async function handleChat(request, env) {
  // Auth check
  const ip = getClientIP(request);
  const allowed = await env.IP_ALLOWLIST.get(ip);
  if (!allowed) return json({ error: 'Unauthorized' }, 401);

  const body = await request.json();
  const { message, history, image } = body;

  // Load memory
  const memory = await loadMemory(env);
  const memoryCtx = buildMemoryContext(memory);
  const systemPrompt = SYSTEM_BASE + memoryCtx;

  // Build messages
  let userContent;
  if (image) {
    userContent = [];
    const [meta, data] = image.split(',');
    const mimeType = meta.match(/:(.*?);/)[1];
    userContent.push({ type: 'image', source: { type: 'base64', media_type: mimeType, data } });
    if (message) userContent.push({ type: 'text', text: message });
    else userContent.push({ type: 'text', text: 'What do you see in this image?' });
  } else {
    userContent = message;
  }

  const messages = (history || []).concat([{ role: 'user', content: userContent }]);

  // Call Anthropic
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: 1024,
      system: systemPrompt,
      messages,
    }),
  });

  if (!resp.ok) {
    const err = await resp.text();
    return json({ error: 'Anthropic error: ' + err }, 502);
  }

  const aiData = await resp.json();
  const reply = aiData.content?.[0]?.text || '';

  // Update memory
  if (message) {
    await updateMemory(env, message, reply, memory);
  }

  // ── ElevenLabs TTS ──────────────────────────────────────────────────────────
  let audioB64 = null;
  try {
    const ttsResp = await fetch(
      'https://api.elevenlabs.io/v1/text-to-speech/Bj9UqZbhQsanLzgalpEG',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': env.ELEVENLABS_API_KEY,
        },
        body: JSON.stringify({
          text: reply,
          model_id: 'eleven_multilingual_v2',
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
      }
    );
    if (ttsResp.ok) {
      const audioBuffer = await ttsResp.arrayBuffer();
      const bytes = new Uint8Array(audioBuffer);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      audioB64 = btoa(bin);
    }
  } catch (ttsErr) {
    // TTS failure is non-fatal — text reply still delivered
  }

  return json({ reply, audio: audioB64 });
}

// ── Main handler ─────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    if (request.method === 'POST' && url.pathname === '/auth')  return handleAuth(request, env);
    if (request.method === 'GET'  && url.pathname === '/check') return handleCheck(request, env);
    if (request.method === 'POST' && url.pathname === '/chat')  return handleChat(request, env);

    return new Response('Not found', { status: 404 });
  },
};
