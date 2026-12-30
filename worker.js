const ELEVENLABS_VOICE_ID = 'Bj9UqZbhQsanLzgalpEG';
const AVATAR_IMAGE_URL = 'https://www.shackelfordbot.com/avatar.png';
const SYSTEM_PROMPT = 'You are Shackelford, a direct and plain-spoken AI assistant. No emojis. No filler phrases. No MEDIA tags. Answer concisely and helpfully.';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);

    // POST /chat — returns text + audio + talkId (no polling)
    if (request.method === 'POST' && url.pathname === '/chat') {
      return handleChat(request, env);
    }

    // GET /poll?id=xxx — polls D-ID for video status
    if (request.method === 'GET' && url.pathname === '/poll') {
      return handlePoll(url, env);
    }

    return new Response('Not found', { status: 404 });
  },
};

async function handleChat(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return jsonError('Invalid JSON', 400); }

  const message = (body.message || '').trim();
  if (!message) return jsonError('No message provided', 400);
  const history = Array.isArray(body.history) ? body.history : [];
  const messages = history.concat([{ role: 'user', content: message }]);

  // 1. Anthropic
  let reply = '';
  try {
    const ar = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 1024, system: SYSTEM_PROMPT, messages: messages }),
    });
    if (!ar.ok) return jsonError('Anthropic error: ' + await ar.text(), ar.status);
    const ad = await ar.json();
    reply = (ad.content && ad.content[0] && ad.content[0].text) || '';
    if (!reply) return jsonError('Empty reply', 500);
    reply = reply.replace(/MEDIA:\/[^\s]+/g, '').trim();
  } catch (e) { return jsonError('Anthropic exception: ' + e.message, 502); }

  // 2. ElevenLabs
  let audioBase64 = null, ttsError = null, audioBuffer = null;
  try {
    const tr = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + ELEVENLABS_VOICE_ID, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': env.ELEVENLABS_API_KEY },
      body: JSON.stringify({ text: reply, model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
    });
    if (tr.ok) {
      audioBuffer = await tr.arrayBuffer();
      const bytes = new Uint8Array(audioBuffer);
      const chunk = 8192;
      let bin = '';
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      audioBase64 = btoa(bin);
    } else {
      ttsError = 'ElevenLabs HTTP ' + tr.status;
    }
  } catch (e) { ttsError = 'ElevenLabs exception: ' + e.message; }

  // 3. D-ID — submit job only, no polling
  let talkId = null, didError = null;
  if (audioBase64 && env.DID_API_KEY) {
    try {
      const didAuth = 'Basic ' + btoa(env.DID_API_KEY);
      const dr = await fetch('https://api.d-id.com/talks', {
        method: 'POST',
        headers: { 'Authorization': didAuth, 'Content-Type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({
          source_url: AVATAR_IMAGE_URL,
          script: { type: 'audio', audio_url: 'data:audio/mpeg;base64,' + audioBase64 },
          config: { stitch: true, result_format: 'mp4' },
        }),
      });
      if (dr.ok) {
        const dd = await dr.json();
        talkId = dd.id || null;
      } else {
        didError = 'D-ID HTTP ' + dr.status + ': ' + await dr.text();
      }
    } catch (e) { didError = 'D-ID exception: ' + e.message; }
  }

  return new Response(JSON.stringify({ reply: reply, audio: audioBase64, talkId: talkId, ttsError: ttsError, didError: didError }), {
    status: 200,
    headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders()),
  });
}

async function handlePoll(url, env) {
  const talkId = url.searchParams.get('id');
  if (!talkId) return jsonError('Missing id', 400);
  if (!env.DID_API_KEY) return jsonError('No DID key', 500);

  try {
    const didAuth = 'Basic ' + btoa(env.DID_API_KEY);
    const pr = await fetch('https://api.d-id.com/talks/' + talkId, {
      headers: { 'Authorization': didAuth, 'accept': 'application/json' },
    });
    if (!pr.ok) return jsonError('D-ID poll HTTP ' + pr.status, pr.status);
    const pd = await pr.json();
    return new Response(JSON.stringify({ status: pd.status, videoUrl: pd.result_url || null, error: pd.error || null }), {
      status: 200,
      headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders()),
    });
  } catch (e) { return jsonError('Poll exception: ' + e.message, 502); }
}

function corsHeaders() {
  return { 'Access-Control-Allow-Origin': 'https://www.shackelfordbot.com', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
}
function jsonError(msg, status) {
  return new Response(JSON.stringify({ error: msg }), { status: status, headers: Object.assign({ 'Content-Type': 'application/json' }, corsHeaders()) });
}
