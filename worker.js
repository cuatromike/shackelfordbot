const ELEVENLABS_VOICE_ID = 'Bj9UqZbhQsanLzgalpEG';
const SYSTEM_PROMPT = 'You are Shackelford, a direct and plain-spoken AI assistant. No emojis. No filler phrases. No MEDIA tags. Answer concisely and helpfully.';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/chat') return handleChat(request, env);
    return new Response('Not found', { status: 404 });
  },
};

async function handleChat(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return jsonError('Invalid JSON', 400); }

  const message = (body.message || '').trim();
  const history = Array.isArray(body.history) ? body.history : [];
  const image   = body.image || null; // { data: base64string, mediaType: 'image/jpeg' | 'image/png' | etc }

  if (!message && !image) return jsonError('No message or image provided', 400);

  // Build the user content block — text + optional image
  let userContent;
  if (image && image.data && image.mediaType) {
    userContent = [
      { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
    ];
    if (message) userContent.push({ type: 'text', text: message });
    else         userContent.push({ type: 'text', text: 'What do you see in this image?' });
  } else {
    userContent = message;
  }

  const messages = history.concat([{ role: 'user', content: userContent }]);

  // 1. Anthropic
  let reply = '';
  try {
    const ar = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 1024, system: SYSTEM_PROMPT, messages }),
    });
    if (!ar.ok) return jsonError('Anthropic error: ' + await ar.text(), ar.status);
    const ad = await ar.json();
    reply = (ad.content && ad.content[0] && ad.content[0].text) || '';
    if (!reply) return jsonError('Empty reply', 500);
    reply = reply.replace(/MEDIA:\/[^\s]+/g, '').trim();
  } catch (e) { return jsonError('Anthropic exception: ' + e.message, 502); }

  // 2. ElevenLabs
  let audioBase64 = null, ttsError = null;
  try {
    const tr = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + ELEVENLABS_VOICE_ID, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': env.ELEVENLABS_API_KEY },
      body: JSON.stringify({ text: reply, model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
    });
    if (tr.ok) {
      const bytes = new Uint8Array(await tr.arrayBuffer());
      const chunk = 8192;
      let bin = '';
      for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      audioBase64 = btoa(bin);
    } else { ttsError = 'ElevenLabs HTTP ' + tr.status; }
  } catch (e) { ttsError = 'ElevenLabs exception: ' + e.message; }

  return new Response(JSON.stringify({ reply, audio: audioBase64, ttsError }), {
    status: 200, headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders()),
  });
}

function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://www.shackelfordbot.com', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
}
function jsonError(msg, status) {
  return new Response(JSON.stringify({ error: msg }), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders()) });
}
