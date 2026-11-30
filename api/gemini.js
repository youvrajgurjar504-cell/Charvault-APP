const rateMap = new Map();
let cachedTextModel = '';
let cachedImageModel = '';

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined) {
      try {
        return resolve(typeof req.body === 'string' ? JSON.parse(req.body) : req.body);
      } catch (e) {
        return resolve({});
      }
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (e) { resolve({}); }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'] || '';
  return String(fwd).split(',')[0].trim() || 'unknown';
}

function getTodayKey() {
  const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function getRateStatus(ip, limit) {
  const today = getTodayKey();
  const key = `${ip}:${today}`;
  const current = rateMap.get(key) || 0;
  return {
    allowed: current < limit,
    used: current,
    remaining: Math.max(0, limit - current)
  };
}

function recordRateUse(ip, limit) {
  const today = getTodayKey();
  const key = `${ip}:${today}`;
  const next = (rateMap.get(key) || 0) + 1;
  rateMap.set(key, next);
  if (rateMap.size > 5000) {
    for (const k of rateMap.keys()) {
      if (!k.endsWith(today)) rateMap.delete(k);
    }
  }
  return { used: next, remaining: Math.max(0, limit - next) };
}

async function discoverModels(apiKey, type) {
  const list = [];
  if (type === 'text' && process.env.GEMINI_TEXT_MODEL) {
    list.push(process.env.GEMINI_TEXT_MODEL.trim());
  }
  if (type === 'image' && process.env.GEMINI_IMAGE_MODEL) {
    list.push(process.env.GEMINI_IMAGE_MODEL.trim());
  }
  if (type === 'text' && cachedTextModel && !list.includes(cachedTextModel)) {
    list.push(cachedTextModel);
  }
  if (type === 'image' && cachedImageModel && !list.includes(cachedImageModel)) {
    list.push(cachedImageModel);
  }

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    if (resp.ok) {
      const data = await resp.json();
      const models = (data && data.models) || [];
      const filtered = models
        .filter((m) => {
          if (!m || typeof m.name !== 'string') return false;
          const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
          if (!methods.includes('generateContent')) return false;
          if (!/gemini/i.test(m.name)) return false;
          if (type === 'image') {
            return /image/i.test(m.name);
          }
          return /flash/i.test(m.name) && !/image|audio|tts|robotics|computer-use|embedding/i.test(m.name);
        })
        .map((m) => m.name.replace(/^models\//, ''));

      const ver = (s) => {
        const m = s.match(/gemini-(\d+(?:\.\d+)?)/i);
        return m ? parseFloat(m[1]) : 0;
      };
      const isUnstable = (s) => (/preview|exp|alpha|beta/i.test(s) ? 1 : 0);
      const isLite = (s) => (/lite/i.test(s) ? 1 : 0);

      filtered.sort((a, b) => {
        const vDiff = ver(b) - ver(a);
        if (vDiff !== 0) return vDiff;
        const uDiff = isUnstable(a) - isUnstable(b);
        if (uDiff !== 0) return uDiff;
        const lDiff = isLite(a) - isLite(b);
        if (lDiff !== 0) return lDiff;
        return a.length - b.length;
      });

      for (const name of filtered) {
        if (!list.includes(name)) list.push(name);
      }
    }
  } catch (e) {}

  const fallbacks = type === 'image'
    ? ['gemini-2.5-flash-image', 'gemini-2.0-flash-exp-image-generation']
    : ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'];

  for (const fb of fallbacks) {
    if (!list.includes(fb)) list.push(fb);
  }
  return list.slice(0, 6);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-user-api-key');

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    return res.end();
  }
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed. Use POST.' });
  }

  try {
    const userKey = String(req.headers['x-user-api-key'] || '').trim();
    const serverKey = String(process.env.GEMINI_API_KEY || '').trim();
    const dailyLimit = parseInt(process.env.DAILY_FREE_LIMIT || '5', 10);
    const usingOwnKey = Boolean(userKey);
    const apiKey = usingOwnKey ? userKey : serverKey;

    if (!apiKey) {
      return sendJson(res, 500, {
        error: 'GEMINI_API_KEY missing in Vercel Environment Variables.'
      });
    }

    const body = await readBody(req);
    const mode = body.mode || 'text';
    const prompt = String(body.prompt || '').trim();
    const systemInstruction = String(body.systemInstruction || '').trim();
    const expectJson = Boolean(body.expectJson);
    const aspectRatio = body.aspectRatio || '1:1';

    if (!prompt) {
      return sendJson(res, 400, { error: 'Prompt is required.' });
    }

    const ip = getClientIp(req);
    let quota = { usingOwnKey, limit: dailyLimit, used: 0, remaining: dailyLimit };
    if (!usingOwnKey) {
      const status = getRateStatus(ip, dailyLimit);
      quota.used = status.used;
      quota.remaining = status.remaining;
      if (!status.allowed) {
        return sendJson(res, 429, {
          error: `Aaj ke ${dailyLimit} free AI generations poore ho gaye! Kal try karein ya Settings mein apni API key lagayein.`,
          code: 'DAILY_LIMIT_REACHED',
          quota
        });
      }
    }

    if (mode === 'text') {
      const models = await discoverModels(apiKey, 'text');
      const payload = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.75, maxOutputTokens: 4096 }
      };
      if (systemInstruction) {
        payload.systemInstruction = { parts: [{ text: systemInstruction }] };
      }
      if (expectJson) {
        payload.generationConfig.responseMimeType = 'application/json';
      }

      let lastErr = 'Gemini API failed.';
      let lastStatus = 500;

      for (const model of models) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const apiResp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await apiResp.json().catch(() => ({}));

        if (apiResp.ok) {
          cachedTextModel = model;
          if (!usingOwnKey) {
            const updated = recordRateUse(ip, dailyLimit);
            quota.used = updated.used;
            quota.remaining = updated.remaining;
          }
          const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
          const text = parts.map((p) => p.text || '').join('');
          return sendJson(res, 200, { text, model, quota });
        }

        lastStatus = apiResp.status;
        lastErr = (data && data.error && data.error.message) || lastErr;
        if (apiResp.status === 401 || /API key not valid/i.test(lastErr)) {
          break;
        }
      }

      return sendJson(res, lastStatus, { error: lastErr, quota });
    }

    if (mode === 'image') {
      const models = await discoverModels(apiKey, 'image');
      const imgPrompt = `${prompt}. Aspect ratio ${aspectRatio}. High quality, clean composition, no watermark.`;
      let lastErr = 'Image generation not available on this API key.';

      for (const imgModel of models) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${imgModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const apiResp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: imgPrompt }] }],
            generationConfig: { responseModalities: ['IMAGE', 'TEXT'] }
          })
        });
        const data = await apiResp.json().catch(() => ({}));

        if (apiResp.ok) {
          const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
          const imgPart = parts.find((p) => p.inlineData && p.inlineData.data);
          if (imgPart) {
            cachedImageModel = imgModel;
            if (!usingOwnKey) {
              const updated = recordRateUse(ip, dailyLimit);
              quota.used = updated.used;
              quota.remaining = updated.remaining;
            }
            const mime = imgPart.inlineData.mimeType || 'image/png';
            return sendJson(res, 200, {
              imageDataUrl: `data:${mime};base64,${imgPart.inlineData.data}`,
              model: imgModel,
              quota
            });
          }
        }
        lastErr = (data && data.error && data.error.message) || lastErr;
      }

      return sendJson(res, 400, { error: lastErr, quota });
    }

    return sendJson(res, 400, { error: 'Invalid mode.' });
  } catch (err) {
    return sendJson(res, 500, { error: (err && err.message) || 'Unexpected server error.' });
  }
};
