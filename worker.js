// Shackelford Chat Worker
// Calls Anthropic for text reply, ElevenLabs for audio, D-ID for talking video
// Secrets required:
//   ANTHROPIC_API_KEY    — Anthropic API key
//   ELEVENLABS_API_KEY   — ElevenLabs API key
//   DID_API_KEY          — D-ID raw key (username:password, will be base64-encoded here)

const ELEVENLABS_VOICE_ID = 'Bj9UqZbhQsanLzgalpEG';
const AVATAR_IMAGE_URL    = 'https://www.shackelfordbot.com/avatar.png';

const SYSTEM_PROMPT = `You are Shackelford, a direct and plain-spoken AI assistant. \
No emojis. No filler phrases. No MEDIA tags. Answer concisely and helpfully.`;

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/chat') {
      return new Response('Not found', { status: 404 });
    }

    let body;
    try { body = await request.json(); }
    catch { return jsonError('Invalid JSON', 400); }

    const message = (body.message || '').trim();
    if (!message) return jsonError('No message provided', 400);

    const history = Array.isArray(body.history) ? body.history : [];
    const messages = [...history, { role: 'user', content: message }];

    // ── 1. Get text reply from Anthropic ──────────────────────────────────────
    let reply = '';
    try {
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5',
          max_tokens: 1024,
          system: SYSTEM_PROMPT,
          messages,
        }),
      });

      if (!anthropicRes.ok) {
        const err = await anthropicRes.text();
        return jsonError('Anthropic error: ' + err, anthropicRes.status);
      }

      const data = await anthropicRes.json();
      reply = data?.content?.[0]?.text || '';
      if (!reply) return jsonError('Empty reply from Anthropic', 500);

      // Strip any MEDIA tags Hermes might inject
      reply = reply.replace(/MEDIA:\/[^\s]+/g, '').trim();
    } catch (err) {
      return jsonError('Failed to reach Anthropic: ' + err.message, 502);
    }

    // ── 2. Convert reply to audio via ElevenLabs ──────────────────────────────
    let audioBase64 = null;
    let ttsError = null;
    let audioBuffer = null;

    try {
      const ttsRes = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`,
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

      if (ttsRes.ok) {
        audioBuffer = await ttsRes.arrayBuffer();
        // Chunked base64 — avoids stack overflow on large buffers
        const bytes = new Uint8Array(audioBuffer);
        const chunkSize = 8192;
        let binary = '';
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        audioBase64 = btoa(binary);
      } else {
        ttsError = `ElevenLabs HTTP ${ttsRes.status}: ${await ttsRes.text()}`;
      }
    } catch (err) {
      ttsError = 'ElevenLabs exception: ' + err.message;
    }

    // ── 3. Create D-ID talking video ──────────────────────────────────────────
    let videoUrl = null;
    let didError = null;

    if (audioBuffer && env.DID_API_KEY) {
      try {
        // D-ID Basic auth: base64-encode the raw key
        const didAuth = 'Basic ' + btoa(env.DID_API_KEY);

        // Upload audio to D-ID as a clip
        const formData = new FormData();
        const audioBlob = new Blob([audioBuffer], { type: 'audio/mpeg' });
        formData.append('audio', audioBlob, 'speech.mp3');

        // POST /talks with source_url (image) + audio_url (uploaded audio)
        // D-ID supports audio as base64 directly in the API
        const talkRes = await fetch('https://api.d-id.com/talks', {
          method: 'POST',
          headers: {
            'Authorization': didAuth,
            'Content-Type': 'application/json',
            'accept': 'application/json',
          },
          body: JSON.stringify({
            source_url: AVATAR_IMAGE_URL,
            script: {
              type: 'audio',
              audio_url: `data:audio/mpeg;base64,${audioBase64}`,
            },
            config: {
              stitch: true,
              result_format: 'mp4',
            },
          }),
        });

        if (talkRes.ok) {
          const talkData = await talkRes.json();
          const talkId = talkData.id;

          if (talkId) {
            // Poll for completion — D-ID is async, usually 5–15s
            for (let attempt = 0; attempt < 20; attempt++) {
              await sleep(2000);
              const pollRes = await fetch(`https://api.d-id.com/talks/${talkId}`, {
                headers: {
                  'Authorization': didAuth,
                  'accept': 'application/json',
                },
              });

              if (pollRes.ok) {
                const pollData = await pollRes.json();
                if (pollData.status === 'done' && pollData.result_url) {
                  videoUrl = pollData.result_url;
                  break;
                } else if (pollData.status === 'error') {
                  didError = 'D-ID render error: ' + JSON.stringify(pollData.error);
                  break;
                }
                // status: 'created' or 'started' — keep polling
              }
            }

            if (!videoUrl && !didError) {
              didError = 'D-ID timed out after 40s';
            }
          }
        } else {
          const errText = await talkRes.text();
          didError = `D-ID HTTP ${talkRes.status}: ${errText}`;
        }
      } catch (err) {
        didError = 'D-ID exception: ' + err.message;
      }
    }

    return new Response(
      JSON.stringify({ reply, audio: audioBase64, videoUrl, ttsError, didError }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      }
    );
  },
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': 'https://www.shackelfordbot.com',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonError(msg, status) {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}
