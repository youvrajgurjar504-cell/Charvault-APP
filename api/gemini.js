const rateMap = new Map();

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
      const models = [
        process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash',
        'gemini-2.5-flash-lite'
      ];

      let lastErr = 'Gemini API failed.';
      let lastStatus = 500;

      for (const model of models) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const payload = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 2048,
            thinkingConfig: { thinkingBudget: 0 }
          }
        };
        if (systemInstruction) {
          payload.systemInstruction = { parts: [{ text: systemInstruction }] };
        }
        if (expectJson) {
          payload.generationConfig.responseMimeType = 'application/json';
        }

        const apiResp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await apiResp.json().catch(() => ({}));

        if (apiResp.ok) {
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
      const imgModel = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${imgModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const imgPrompt = `${prompt}. Aspect ratio ${aspectRatio}. High quality, clean composition, no watermark.`;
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
          if (!usingOwnKey) {
            const updated = recordRateUse(ip, dailyLimit);
            quota.used = updated.used;
            quota.remaining = updated.remaining;
          }
          const mime = imgPart.inlineData.mimeType || 'image/png';
          return sendJson(res, 200, {
            imageDataUrl: `data:${mime};base64,${imgPart.inlineData.data}`,
            quota
          });
        }
      }
      return sendJson(res, 400, {
        error: (data && data.error && data.error.message) || 'Image generation not available on this API key.',
        quota
      });
    }

    return sendJson(res, 400, { error: 'Invalid mode.' });
  } catch (err) {
    return sendJson(res, 500, { error: (err && err.message) || 'Unexpected server error.' });
  }
};
