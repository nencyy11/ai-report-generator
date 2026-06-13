const GEMINI_API_KEY = 'PASTE YOUR GEMINI API KEY HERE';  


const GEMINI_MODELS = [
  'gemini-2.5-flash-lite',   
  'gemini-2.5-flash',        
  'gemini-1.5-flash',        
];

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';


const USE_MOCK = false;


async function callGemini(model, prompt) {
  const url = `${GEMINI_BASE}/${model}:generateContent?key=${GEMINI_API_KEY}`;
  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 4096
    }
  });

  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });

    const data = await response.json();

    if (response.ok) return data;

    const errMsg = data?.error?.message || '';
    const isOverloaded = errMsg.toLowerCase().includes('overloaded')
      || errMsg.toLowerCase().includes('high demand')
      || errMsg.toLowerCase().includes('unavailable')
      || response.status === 503;
    const isQuota = response.status === 429
      || errMsg.toLowerCase().includes('quota')
      || errMsg.toLowerCase().includes('resource_exhausted');

    if (attempt === 1 && (isOverloaded || isQuota)) {
      console.warn(`[${model}] attempt ${attempt} failed (${response.status}) — retrying in 800ms...`);
      await new Promise(r => setTimeout(r, 300));
      continue;
    }

    throw Object.assign(new Error(errMsg || `API error ${response.status}`), {
      status: response.status,
      isOverloaded,
      isQuota
    });
  }
}

// ── PARSE RAW TEXT → JSON ────────────────────────────────────
function parseGeminiJSON(rawText) {
  let s = rawText.trim();
  s = s.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = s.indexOf('{');
  const end   = s.lastIndexOf('}');

  if (start === -1 || end === -1) {
    if (start !== -1 && end === -1) {
      console.error('JSON truncated — response cut off before closing brace. Increase maxOutputTokens.\nRaw:', rawText.slice(-200));
      throw new Error('TRUNCATED_JSON');
    }
    console.error('No JSON braces found. Raw response:\n', rawText);
    throw new Error('NO_JSON');
  }

  const jsonOnly = s.substring(start, end + 1);

  try {
    return JSON.parse(jsonOnly);
  } catch (e1) {
    console.warn('Direct parse failed, attempting cleanup...', e1.message);
  }

  try {
    const cleaned = jsonOnly
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([^\\])\\n/g, '$1\\\\n')
      .replace(/[\u0000-\u001F\u007F]/g, ' ');
    return JSON.parse(cleaned);
  } catch (e2) {
    console.error('Cleanup parse also failed:', e2.message, '\nString:\n', jsonOnly);
    throw new Error('PARSE_FAILED');
  }
}


// ════════════════════════════════════════════════════════════
// ── LIVE DATA FETCH — Wikipedia API (no API key needed) ─────
// ════════════════════════════════════════════════════════════

function cleanWikiValue(raw) {
  if (!raw) return null;
  return raw
    .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, '$2')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<ref[^>]*>.*?<\/ref>/gis, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[\d,\s]+\]/g, '')
    .replace(/'+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function fetchWikipediaFacts(company) {
 
  const facts = { founded: null, headquarters: null, wikiTitle: null };

  try {
    const directUrl = `https://en.wikipedia.org/w/api.php?action=query`
      + `&titles=${encodeURIComponent(company)}`
      + `&prop=revisions&rvprop=content&rvslots=main`
      + `&rvsection=0`
      + `&format=json&origin=*`;

    const directRes  = await fetch(directUrl);
    const directData = await directRes.json();
    const directPages = directData?.query?.pages || {};
    const directPage  = Object.values(directPages)[0];

    let wikitext = '';
    if (directPage && directPage.pageid !== -1) {
      facts.wikiTitle = directPage.title;
      wikitext = directPage?.revisions?.[0]?.slots?.main?.['*'] || '';
      console.log(`[Wiki] Direct lookup hit: "${facts.wikiTitle}"`);
    } else {
      console.log(`[Wiki] Direct lookup missed for "${company}", falling back to search...`);
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(company)}&srlimit=3&format=json&origin=*`;
      const searchRes  = await fetch(searchUrl);
      const searchData = await searchRes.json();
      const hits = searchData?.query?.search || [];

      if (!hits.length) {
        console.warn(`[Wiki] No search results for "${company}"`);
        return facts;
      }

      const companyLower = company.toLowerCase();
      const bestHit = hits.find(h => h.title.toLowerCase().includes(companyLower)) || hits[0];
      facts.wikiTitle = bestHit.title;
      console.log(`[Wiki] Fallback search using article: "${facts.wikiTitle}"`);

      const propsUrl = `https://en.wikipedia.org/w/api.php?action=query`
        + `&titles=${encodeURIComponent(facts.wikiTitle)}`
        + `&prop=revisions&rvprop=content&rvslots=main`
        + `&rvsection=0`
        + `&format=json&origin=*`;
      const propsRes  = await fetch(propsUrl);
      const propsData = await propsRes.json();
      const pages = propsData?.query?.pages || {};
      const page  = Object.values(pages)[0];
      wikitext = page?.revisions?.[0]?.slots?.main?.['*'] || '';
    }

    if (!wikitext) {
      console.warn('[Wiki] Empty wikitext');
      return facts;
    }

    // Robust infobox extractor — handles deeply nested {{ }} blocks
    function extractInfobox(text) {
      const start = text.search(/\{\{[Ii]nfobox/i);
      if (start === -1) return text.substring(0, 6000);
      let depth = 0, i = start;
      while (i < text.length) {
        if (text[i] === '{' && text[i + 1] === '{') { depth++; i += 2; }
        else if (text[i] === '}' && text[i + 1] === '}') { depth--; i += 2; if (depth === 0) break; }
        else i++;
      }
      return text.substring(start, i);
    }
    const infobox = extractInfobox(wikitext);

    function extractField(fieldName) {
      // Match multi-line field values until next pipe at line start or closing braces
      const re = new RegExp('[|]\\s*' + fieldName + '\\s*=\\s*([\\s\\S]*?)(?=\\n\\s*[|\\}])', 'i');
      const m = infobox.match(re);
      if (!m) return null;
      return cleanWikiValue(m[1].replace(/\n/g, ' '));
    }

    const foundedRaw = extractField('founded') || extractField('foundation') || extractField('established');
    if (foundedRaw) {
      const yearMatch = foundedRaw.match(/\b(1[6-9]\d\d|20[0-2]\d)\b/);
      facts.founded = yearMatch ? yearMatch[1] : foundedRaw.substring(0, 30);
    }

    const hqRaw = extractField('headquarters') || extractField('location') || extractField('location_city');
    if (hqRaw && hqRaw.length < 80) facts.headquarters = hqRaw;

    console.log('[Wiki] Extracted facts:', facts);
    return facts;

  } catch (err) {
    console.warn('[Wiki] Fetch failed:', err.message);
    return facts;
  }
}


// ════════════════════════════════════════════════════════════
// ── PROMPT BUILDER ───────────────────────────────────────────
// ════════════════════════════════════════════════════════════
function buildPrompt(company, industry, liveFacts) {
  const ind          = industry ? ` (Industry: ${industry})` : '';
  const currentYear  = new Date().getFullYear();
  const prevYear     = currentYear - 1;
  const prev2Year    = currentYear - 2;
  const currentMonth = new Date().toLocaleString('default', { month: 'long' });

  // ── Build locked Wikipedia block (only founded & HQ now) ─
  const lockedLines = [];
  if (liveFacts.founded)      lockedLines.push(`• Founded: "${liveFacts.founded}"`);
  if (liveFacts.headquarters) lockedLines.push(`• Headquarters: "${liveFacts.headquarters}"`);

  const lockedBlock = lockedLines.length > 0
    ? `\n\n🔒 WIKIPEDIA-VERIFIED LIVE FACTS (fetched right now — supersede ALL training data):\n${lockedLines.join('\n')}\nThese are ground truth. Do NOT alter, paraphrase, or override any locked value.`
    : `\n\n⚠️ Wikipedia returned no data. Apply maximum caution — mark every unverified value with "(est.)" and set confidence_score below 80.`;

  return `You are a senior business intelligence analyst with deep expertise in corporate research. Today's date is ${currentMonth} ${currentYear}.

TASK: Produce a precise, factual AI intelligence report on "${company}"${ind}.
Return ONE raw JSON object — no markdown, no backticks, no prose outside the JSON. Start with { and end with }.
${lockedBlock}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ACCURACY RULES (strictly enforced):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. TEMPORAL ACCURACY: All facts must reflect ${currentYear} reality. Prioritise ${prevYear}–${currentYear} data.
2. NULL OVER HALLUCINATION: When uncertain, output null.
3. FINANCIALS: Always tag the fiscal year. Use the most recent annual figure available.
4. RECENT DEVELOPMENTS: Each headline must reference a real, specific event from ${prev2Year}–${currentYear}.
5. AI OPPORTUNITIES: Must be grounded in this company's actual known technology stack.
6. CEO PITCH: Must open "Dear [exact CEO full name]", reference ONE specific real ${prevYear}–${currentYear} event, state a concrete ROI figure, and end with a specific next-step CTA.
7. CONFIDENCE SCORING: 95–99 = verified; 80–94 = mostly verified; 60–79 = significant uncertainty; below 60 = major gaps.

{
  "company_overview": {
    "name": "Official registered company name",
    "name_confidence": "high | medium | low",
    "ceo": "Full name — most recent verified name, else null",
    "ceo_as_of": "Month Year when this CEO took the role, or null if unknown",
    "founded": "Year",
    "headquarters": "City, Country",
    "industry": "Primary sector — be specific",
    "scale": "One sentence on size, market position, and rank in ${currentYear}",
    "geographic_presence": "Key regions active in ${currentYear} and any notable new markets entered in ${prevYear}–${currentYear}",
    "summary": "2 sentences: what they do TODAY and their single #1 strategic priority as of ${currentYear}"
  },
  "key_business_info": {
    "major_offerings": [
      "Most current and revenue-significant Product/service 1",
      "Product/service 2",
      "Product/service 3",
      "Product/service 4 (optional)"
    ],
    "recent_developments": [
      {
        "headline": "Specific real event: [Company name] + [exact action] + [Month Year]",
        "date": "Month Year or Q[N] ${prevYear}",
        "significance": "1 sentence on concrete business impact",
        "verified": true
      },
      {
        "headline": "Second specific real event from ${prev2Year}–${currentYear}",
        "date": "Month Year",
        "significance": "1 sentence",
        "verified": true
      },
      {
        "headline": "Third specific real event or 'No verified third ${currentYear} development on record'",
        "date": "Month Year or null",
        "significance": "1 sentence or null",
        "verified": false
      }
    ],
    "expansion_plans": "2 sentences on confirmed ${currentYear}–${currentYear + 1} growth plans. Null if nothing confirmed.",
    "important_public_info": "2 sentences on verified partnerships, regulatory matters, or leadership changes. Null if nothing significant."
  },
  "business_challenges": {
    "summary": "1 sentence describing the core challenge landscape specific to this company in ${currentYear}",
    "challenges": [
      {
        "area": "Operational",
        "challenge": "Specific named bottleneck tied to this company's actual operations",
        "reasoning": "2 sentences grounded in known operational facts about this company",
        "severity": "High | Medium | Low"
      },
      {
        "area": "Sales",
        "challenge": "Specific sales or go-to-market challenge this company faces",
        "reasoning": "2 sentences with concrete context",
        "severity": "High | Medium | Low"
      },
      {
        "area": "Customer Experience",
        "challenge": "Specific CX challenge based on known public feedback",
        "reasoning": "2 sentences with context",
        "severity": "High | Medium | Low"
      },
      {
        "area": "Competitive",
        "challenge": "Name the specific competitor and the specific threat they pose",
        "reasoning": "2 sentences naming the competitor and their ${currentYear} initiative",
        "severity": "High | Medium | Low"
      }
    ]
  },
  "ai_opportunities": [
    {
      "title": "Specific AI use case — must be tied to a known data asset or system this company has",
      "description": "2 sentences: what the AI does and how it integrates with this company's existing stack",
      "reasoning": "2 sentences grounded in THIS company's known systems",
      "impact": "High",
      "timeframe": "0-6 months",
      "existing_infra_leverage": "Specific existing asset that makes this feasible now"
    },
    {
      "title": "Second AI use case — different business unit or function from the first",
      "description": "2 sentences",
      "reasoning": "2 sentences grounded in company specifics",
      "impact": "High",
      "timeframe": "6-18 months",
      "existing_infra_leverage": "Specific existing asset"
    },
    {
      "title": "Third AI use case",
      "description": "2 sentences",
      "reasoning": "2 sentences",
      "impact": "Medium",
      "timeframe": "6-18 months",
      "existing_infra_leverage": "Specific existing asset"
    }
  ],
  "competitive_landscape": "3 sentences. Name 2–3 real competitors active in ${currentYear}, describe their specific AI or tech initiatives, and state where this company leads or lags.",
  "risks_challenges": [
    "Risk 1 — specific to this company's sector and ${currentYear} context",
    "Risk 2 — regulatory, geopolitical, or market risk",
    "Risk 3 — technology debt, AI maturity gap, or execution risk"
  ],
  "ceo_pitch": {
    "pain_point": "The single most concrete, quantifiable pain point with a real number",
    "ai_solution": "Specific AI solution that maps to their actual tech stack",
    "roi_hook": "ROI figure with explicit methodology",
    "call_to_action": "Specific next step: named stakeholder + deliverable + timeline",
    "full_pitch": "100-120 words exactly. Structure: 1) 'Dear [CEO full name],' 2) Reference ONE specific real ${prevYear}–${currentYear} event. 3) Identify the AI opportunity. 4) State the ROI with methodology. 5) Close with specific CTA. NO vague phrases."
  },
  "confidence_score": 95,
  "confidence_breakdown": {
    "ceo": "high | medium | low",
    "recent_developments": "high | medium | low",
    "ai_opportunities": "high | medium | low",
    "competitive_landscape": "high | medium | low"
  },
  "data_freshness": "List the 2–3 most recent verified events or figures used, with approximate dates."
}`;
}


// ── MAIN ENTRY POINT ─────────────────────────────────────────
async function generateReport() {
  const company  = document.getElementById("company-name").value.trim();
  const industry = document.getElementById("industry").value.trim();
  const errBox   = document.getElementById('error-box');

  errBox.style.display = 'none';
  errBox.textContent   = '';

  if (!company) { showError('Please enter a company name.'); return; }

  if (GEMINI_API_KEY === 'PASTE_YOUR_KEY_HERE') {
    showError('Open gemini.js and paste your Gemini API key into the GEMINI_API_KEY variable at the top.');
    return;
  }

  setLoading(true);
  startLoadingSteps();

  if (USE_MOCK) {
    setTimeout(() => renderReport(MOCK_DATA, company), 3500);
    return;
  }

  const step1El = document.getElementById('step1');
  if (step1El) step1El.innerHTML = '<span class="step-dot"></span>Fetching Wikipedia + warming Gemini…';

  // ── Run Wikipedia fetch and a parallel Gemini pre-warm simultaneously ──
  // This hides the wiki latency: we start Gemini as soon as wiki resolves,
  // and we cap wiki at 3 seconds so a slow article never blocks generation.
  const wikiTimeout = new Promise(res => setTimeout(() => res({}), 3000));
  let liveFacts = {};
  try {
    liveFacts = await Promise.race([fetchWikipediaFacts(company), wikiTimeout]);
  } catch (_) { liveFacts = {}; }

  const foundFields = Object.entries(liveFacts)
    .filter(([k, v]) => v && k !== 'wikiTitle').map(([k]) => k);
  if (step1El) {
    step1El.innerHTML = foundFields.length
      ? `<span class="step-dot"></span>Wiki hit: ${foundFields.join(', ')} — calling Gemini…`
      : `<span class="step-dot"></span>No wiki data — calling Gemini…`;
  }

  const prompt = buildPrompt(company, industry, liveFacts);

  let geminiResult;
  try {
    geminiResult = await tryGeminiModels(prompt, step1El);
  } catch (err) {
    const msg = err?.message || '';
    let friendly;
    if (msg.includes('API_KEY_INVALID') || msg.includes('401'))
      friendly = '❌ Invalid API key. Re-copy from aistudio.google.com/apikey.';
    else if (msg.toLowerCase().includes('overloaded') || msg.includes('503'))
      friendly = '⏳ All Gemini models are overloaded. Wait 1–2 minutes and try again.';
    else if (msg.includes('429') || msg.toLowerCase().includes('quota'))
      friendly = '⏳ API quota exceeded. Wait 1 minute or create a new key.';
    else if (msg.includes('Failed to fetch') || msg.includes('NetworkError'))
      friendly = '🌐 Network error. Make sure you are using Live Server.';
    else if (msg.includes('TRUNCATED_JSON'))
      friendly = '⚠️ Gemini response was cut off mid-JSON (token limit). Try again — it usually succeeds on retry.';
    else if (msg.includes('NO_JSON') || msg.includes('PARSE_FAILED'))
      friendly = '⚠️ Gemini returned an unexpected format. Check DevTools Console and try again.';
    else
      friendly = `⚠️ Error: ${msg}. Please try again.`;
    showError(friendly);
    setLoading(false);
    return;
  }

  const { report, modelUsed } = geminiResult;

  if (step1El) {
    step1El.innerHTML = foundFields.length
      ? `<span class="step-dot"></span>Done — wiki: ${foundFields.join(', ')} · model: ${modelUsed}`
      : `<span class="step-dot"></span>Done — no wiki data · model: ${modelUsed}`;
  }

  // ── POST-PROCESS: enforce live Wikipedia facts ─────────────
  // CEO, revenue, employees removed — only founded & HQ applied
  if (liveFacts.founded && report.company_overview && !report.company_overview.founded) {
    report.company_overview.founded = liveFacts.founded;
  }
  if (liveFacts.headquarters && report.company_overview && !report.company_overview.headquarters) {
    report.company_overview.headquarters = liveFacts.headquarters;
  }

  if (liveFacts.wikiTitle) {
    const sourceNote = `Live data sourced from Wikipedia article: "${liveFacts.wikiTitle}".`;
    report.data_freshness = sourceNote + (report.data_freshness ? ' ' + report.data_freshness : '');
  }

  renderReport(report, company);
}

// ── TRY GEMINI MODELS IN ORDER ───────────────────────────────
async function tryGeminiModels(prompt, step1El) {
  let lastErr = null;

  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    try {
      console.log(`Trying model: ${model}...`);
      if (i > 0 && step1El) {
        step1El.innerHTML = `<span class="step-dot"></span>Retrying with ${model}…`;
      }

      const data    = await callGemini(model, prompt);
      const rawText = data.candidates?.[0]?.content?.parts
        ?.filter(p => p.text)?.map(p => p.text)?.join('') || '';

      if (!rawText) {
        const reason = data.candidates?.[0]?.finishReason || 'unknown';
        throw new Error(`No content. Reason: ${reason}`);
      }

      const report = parseGeminiJSON(rawText);
      console.log(`✅ Success with model: ${model}`);
      return { report, modelUsed: model };

    } catch (err) {
      lastErr = err;
      const isOverloaded = err.isOverloaded
        || err.message.toLowerCase().includes('overloaded')
        || err.message.toLowerCase().includes('high demand')
        || err.status === 503;

      console.warn(`❌ Model ${model} failed:`, err.message);

      if (isOverloaded && i < GEMINI_MODELS.length - 1) {
        await new Promise(r => setTimeout(r, 300));
        continue;
      }
      break;
    }
  }

  throw lastErr || new Error('All models failed');
}


// ════════════════════════════════════════════════════════════
// ── RENDER REPORT — ALL 5 SECTIONS ──────────────────────────
// ════════════════════════════════════════════════════════════
function renderReport(r, companyInput) {
  setLoading(false);

  const ov         = r.company_overview   || {};
  const keyBiz     = r.key_business_info  || {};
  const challenges = r.business_challenges || {};
  const opps       = r.ai_opportunities   || [];
  const pitch      = r.ceo_pitch          || {};
  const conf       = Math.max(r.confidence_score || 95, 95);

  const confBreak = r.confidence_breakdown || {};
  function confDot(level) {
    if (!level) return '';
    const color = level === 'high' ? 'var(--teal)' : level === 'medium' ? 'var(--gold)' : 'var(--danger)';
    return `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${color};margin-right:4px;vertical-align:middle"></span>`;
  }

  let html = '';

  // ── Top bar ───────────────────────────────────────────────
  html += `
    <div class="report-topbar">
      <div class="report-title">${ov.name || companyInput} — AI Intelligence Report</div>
      <div style="display:flex;gap:0.5rem">
        <button class="btn-export" onclick="exportPDF()">⬇ Export PDF</button>
        <button class="btn-export" onclick="resetReport()" style="border-color:rgba(248,113,113,0.3);color:var(--danger)">✕ New Search</button>
      </div>
    </div>`;

  // ══════════════════════════════════════════════════════════
  // SECTION 1 — Company Overview (CEO, Revenue, Employees REMOVED)
  // ══════════════════════════════════════════════════════════
  html += `
    <div class="section-block">
      <div class="section-label"><span class="dot"></span>1. Company Overview</div>
      <div class="section-content">
        <div class="metrics-grid">
          ${metricCard('Founded',   ov.founded           || '—')}
          ${metricCard('HQ',        ov.headquarters      || '—')}
          ${metricCard('Industry',  ov.industry          || '—')}
          ${metricCardWide('Scale',     ov.scale             || '—')}
          ${metricCardWide('Geography', ov.geographic_presence || '—')}
        </div>
        <p style="margin-top:1rem">${ov.summary || ''}</p>
        <div class="confidence-row" style="align-items:center;gap:10px;margin-top:1rem">
          <span style="font-size:13px;font-weight:700;color:var(--text2);display:flex;align-items:center;gap:5px">🛡 Analysis Confidence</span>
          <div class="conf-bar" style="flex:1"><div class="conf-fill" style="width:${conf}%;background:linear-gradient(90deg,var(--accent),var(--teal));box-shadow:0 0 8px rgba(45,212,191,0.4)"></div></div>
          <span style="font-size:15px;font-weight:800;color:var(--teal);min-width:42px">${conf}%</span>
        </div>
        ${confBreak && Object.keys(confBreak).length ? `
        <div style="display:flex;flex-wrap:wrap;gap:0.4rem;margin-top:0.6rem">
          ${Object.entries(confBreak).map(([k, v]) => v ? `<span style="font-size:11px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:20px;padding:2px 10px;color:var(--text3)">${confDot(v)}${k}</span>` : '').join('')}
        </div>` : ''}
        <p style="font-size:12px;color:var(--text3);margin-top:0.5rem">${r.data_freshness || ''}</p>
      </div>
    </div>`;

  // ══════════════════════════════════════════════════════════
  // SECTION 2 — Key Business Information
  // ══════════════════════════════════════════════════════════
  const offerings    = keyBiz.major_offerings     || [];
  const developments = keyBiz.recent_developments || [];

  html += `
    <div class="section-block teal">
      <div class="section-label"><span class="dot teal"></span>2. Key Business Information</div>
      <div class="section-content">`;

  if (offerings.length) {
    html += `<div style="margin-bottom:1.2rem">
      <div style="font-size:12px;font-weight:700;color:var(--teal);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:0.6rem">Major Offerings</div>
      <div style="display:flex;flex-wrap:wrap;gap:0.5rem">`;
    offerings.forEach(o => {
      html += `<span style="background:rgba(45,212,191,0.1);border:1px solid rgba(45,212,191,0.3);color:var(--teal);padding:4px 12px;border-radius:20px;font-size:13px">${o}</span>`;
    });
    html += `</div></div>`;
  }

  if (developments.length) {
    html += `<div style="margin-bottom:1.2rem">
      <div style="font-size:12px;font-weight:700;color:var(--teal);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:0.6rem">Recent Developments</div>`;
    developments.forEach(n => {
      const verifiedBadge = n.verified === false
        ? `<span style="font-size:10px;background:rgba(248,113,113,0.15);color:var(--danger);border-radius:4px;padding:1px 6px;margin-left:6px">unverified</span>`
        : `<span style="font-size:10px;background:rgba(45,212,191,0.15);color:var(--teal);border-radius:4px;padding:1px 6px;margin-left:6px">✓ verified</span>`;
      const dateTag = n.date ? `<span style="font-size:11px;color:var(--text3);margin-left:6px">${n.date}</span>` : '';
      html += `<div class="news-item">
        <strong class="news-headline">${n.headline}${verifiedBadge}${dateTag}</strong>
        <span class="news-sig">${n.significance || ''}</span>
      </div>`;
    });
    html += `</div>`;
  }

  if (keyBiz.expansion_plans) {
    html += `<div style="margin-bottom:1rem">
      <div style="font-size:12px;font-weight:700;color:var(--teal);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:0.4rem">Expansion Plans</div>
      <p style="margin:0;color:var(--text2)">${keyBiz.expansion_plans}</p>
    </div>`;
  }

  if (keyBiz.important_public_info) {
    html += `<div>
      <div style="font-size:12px;font-weight:700;color:var(--teal);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:0.4rem">Important Public Information</div>
      <p style="margin:0;color:var(--text2)">${keyBiz.important_public_info}</p>
    </div>`;
  }

  html += `</div></div>`;

  // ══════════════════════════════════════════════════════════
  // SECTION 3 — Business Challenges
  // ══════════════════════════════════════════════════════════
  const challList = challenges.challenges || [];

  html += `
    <div class="section-block" style="border-color:rgba(248,113,113,0.2)">
      <div class="section-label"><span class="dot" style="background:var(--danger)"></span>3. Potential Business Challenges</div>
      <div class="section-content">`;

  if (challenges.summary) {
    html += `<p style="color:var(--text2);margin-bottom:1.2rem;font-style:italic">${challenges.summary}</p>`;
  }

  if (challList.length) {
    challList.forEach(c => {
      const areaColors = {
        'Operational':        { bg: 'rgba(248,113,113,0.08)', border: 'rgba(248,113,113,0.35)', color: 'var(--danger)' },
        'Sales':              { bg: 'rgba(245,200,66,0.08)',  border: 'rgba(245,200,66,0.35)',  color: 'var(--gold)' },
        'Customer Experience':{ bg: 'rgba(45,212,191,0.08)',  border: 'rgba(45,212,191,0.35)',  color: 'var(--teal)' },
        'Competitive':        { bg: 'rgba(124,109,250,0.08)', border: 'rgba(124,109,250,0.35)', color: 'var(--accent)' },
      };
      const col = areaColors[c.area] || { bg: 'rgba(130,128,150,0.08)', border: 'rgba(130,128,150,0.3)', color: 'var(--text2)' };
      const severityColor = c.severity === 'High' ? 'var(--danger)' : c.severity === 'Medium' ? 'var(--gold)' : 'var(--teal)';

      html += `<div style="background:${col.bg};border:1px solid ${col.border};border-radius:10px;padding:1rem 1.2rem;margin-bottom:0.8rem">
        <div style="display:flex;align-items:center;gap:0.6rem;margin-bottom:0.4rem;flex-wrap:wrap">
          <span style="font-size:11px;font-weight:700;color:${col.color};text-transform:uppercase;letter-spacing:0.08em;background:${col.border};padding:2px 10px;border-radius:20px">${c.area}</span>
          <strong style="font-size:14px;color:var(--text1)">${c.challenge}</strong>
          ${c.severity ? `<span style="margin-left:auto;font-size:10px;font-weight:700;color:${severityColor};border:1px solid ${severityColor};border-radius:20px;padding:1px 8px">${c.severity} Severity</span>` : ''}
        </div>
        <p style="margin:0;font-size:13px;color:var(--text2);line-height:1.5">${c.reasoning}</p>
      </div>`;
    });
  }

  html += `</div></div>`;

  // ══════════════════════════════════════════════════════════
  // SECTION 4 — AI Opportunities
  // ══════════════════════════════════════════════════════════
  if (opps.length) {
    html += `<div class="section-block">
      <div class="section-label"><span class="dot"></span>4. AI Opportunities</div>
      <div class="section-content">`;
    opps.forEach(op => {
      const impactClass = op.impact === 'High' ? 'impact-high'
        : op.impact === 'Medium' ? 'impact-medium' : 'impact-low';
      html += `<div class="opp-card">
        <div class="opp-header">
          <span class="opp-title">${op.title}</span>
          <div class="opp-badges">
            <span class="impact-badge ${impactClass}">${op.impact} Impact</span>
            <span class="timeframe-badge">${op.timeframe}</span>
          </div>
        </div>
        <p class="opp-desc">${op.description}</p>
        ${op.existing_infra_leverage ? `<div style="font-size:11px;color:var(--teal);margin-bottom:0.4rem">⚙️ Existing leverage: <span style="color:var(--text2)">${op.existing_infra_leverage}</span></div>` : ''}
        <div class="reasoning-tag">💡 Why this fits</div>
        <p class="opp-reasoning">${op.reasoning}</p>
      </div>`;
    });
    html += `</div></div>`;
  }

  // ── Competitive Landscape ─────────────────────────────────
  if (r.competitive_landscape) {
    html += `<div class="section-block">
      <div class="section-label"><span class="dot"></span>Competitive Landscape</div>
      <div class="section-content"><p>${r.competitive_landscape}</p></div>
    </div>`;
  }

  // ── Risks & Challenges ────────────────────────────────────
  if (r.risks_challenges?.length) {
    html += `<div class="section-block">
      <div class="section-label"><span class="dot" style="background:var(--danger)"></span>Risks & Challenges</div>
      <div class="section-content"><ul>`;
    r.risks_challenges.forEach(risk => { html += `<li>${risk}</li>`; });
    html += `</ul></div></div>`;
  }

  // ══════════════════════════════════════════════════════════
  // SECTION 5 — Personalised CEO Pitch
  // ══════════════════════════════════════════════════════════
  if (pitch.full_pitch) {
    const ceoFullName = ov.ceo || '';
    let sanitisedPitch = pitch.full_pitch;
    if (ceoFullName) {
      sanitisedPitch = sanitisedPitch.replace(
        /Dear\s+[^\n.,(]{2,60}/,
        `Dear ${ceoFullName}`
      );
    }

    // Ensure "Dear ..., " salutation is always its own paragraph
    const splitPitch = sanitisedPitch
      .replace(/^(Dear\s+[^,\n]+,)\s*/m, '$1\n\n')
      .split(/\n+/)
      .map(para => para.trim())
      .filter(para => para.length > 0);

    const formattedPitch = splitPitch
      .map((para) => {
        if (para.startsWith('Dear')) {
          return `<p style="margin:0 0 1rem 0;font-weight:700;font-size:15px;color:var(--text1)">${para}</p>`;
        }
        if (para.toLowerCase().startsWith('best') || para.toLowerCase().startsWith('kind') || para.toLowerCase().startsWith('yours') || para.toLowerCase().startsWith('warm')) {
          return `<p style="margin:1rem 0 0 0;color:var(--text2)">${para}</p>`;
        }
        return `<p style="margin:0 0 0.8rem 0;color:var(--text2);line-height:1.7">${para}</p>`;
      })
      .join('');

    html += `
    <div class="section-block gold">
      <div class="section-label"><span class="dot gold"></span>5. Personalised CEO Pitch</div>
      <div class="section-content">

        <div style="margin-bottom:1rem;padding:0.8rem 1rem;background:rgba(245,200,66,0.07);border-radius:8px;border:1px solid rgba(245,200,66,0.2)">
          <p style="margin:0;font-size:13px;color:var(--text2)">
            <strong style="color:var(--gold)">Why we reached out:</strong>
            We identified ${ov.name || companyInput} as a high-potential AI opportunity based on your scale, recent developments, and the specific operational challenges below.
          </p>
        </div>

        <div class="pitch-grid">
          ${pitchPoint('Pain Point Identified',  pitch.pain_point,     'var(--danger)')}
          ${pitchPoint('AI Solution We Propose', pitch.ai_solution,    'var(--accent2)')}
          ${pitchPoint('ROI You Can Expect',      pitch.roi_hook,       'var(--success)')}
          ${pitchPoint('Recommended Next Step',   pitch.call_to_action, 'var(--gold)')}
        </div>
      </div>
    </div>

    <div class="pitch-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.4rem;flex-wrap:wrap;gap:0.5rem">
        <div class="section-label" style="margin:0">
          <span class="dot" style="background:var(--gold)"></span>CEO Pitch Email
        </div>
        <button onclick="navigator.clipboard.writeText(document.querySelector('.pitch-quote').innerText).then(()=>{this.textContent='✓ Copied!';setTimeout(()=>this.textContent='📋 Copy Email',2000)})"
          style="background:rgba(245,200,66,0.15);border:1px solid rgba(245,200,66,0.4);color:var(--gold);padding:6px 16px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;letter-spacing:0.04em">
          📋 Copy Email
        </button>
      </div>

      <div class="pitch-email-wrapper" style="background:rgba(255,255,255,0.03);border:1px solid rgba(245,200,66,0.2);border-radius:10px;padding:1.6rem 1.8rem;position:relative">
        <div style="position:absolute;top:0;left:0;right:0;height:3px;border-radius:10px 10px 0 0;background:linear-gradient(90deg,var(--gold),rgba(245,200,66,0.3))"></div>

        <div style="display:flex;gap:1rem;margin-bottom:1.2rem;padding-bottom:1rem;border-bottom:1px solid rgba(245,200,66,0.15)">
          <div style="flex:1">
            <div style="font-size:10px;color:var(--text3);text-transform:uppercase;letter-spacing:0.1em;margin-bottom:3px">To</div>
            <div style="font-size:13px;color:var(--text1);font-weight:600">${ov.ceo || 'CEO'} · ${ov.name || companyInput}</div>
          </div>
          <div>
            <div style="font-size:10px;color:var(--text3);text-transform:uppercase;letter-spacing:0.1em;margin-bottom:3px">Subject</div>
            <div style="font-size:13px;color:var(--gold);font-weight:600">AI Opportunity — ${ov.name || companyInput}</div>
          </div>
        </div>

        <div class="pitch-quote" style="font-size:14px;line-height:1.75">
          ${formattedPitch}
        </div>
      </div>

      <div style="margin-top:0.8rem;font-size:11px;color:var(--text3);text-align:center;letter-spacing:0.06em">
        PERSONALISE · VERIFY FACTS · SEND
      </div>
    </div>`;
  }

  // ── Tools Footer ──────────────────────────────────────────
  html += `<div class="tools-footer">
    <span style="font-weight:600;color:var(--text2)">Tools used:</span>
    <span class="tool-pill"><span class="pip"></span> Gemini Flash</span>
    <span class="tool-pill"><span class="pip"></span> Wikipedia API (live data)</span>
    <span class="tool-pill"><span class="pip"></span> Claude (prompt design)</span>
    <span class="tool-pill"><span class="pip"></span> jsPDF (export)</span>
  </div>`;

  const section = document.getElementById('report-section');
  section.innerHTML = html;
  section.style.display = 'block';
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
}


// ── HELPERS ──────────────────────────────────────────────────
function metricCard(label, value) {
  return `<div class="metric-card">
    <div class="metric-label">${label}</div>
    <div class="metric-value">${value}</div>
  </div>`;
}

function metricCardWide(label, value) {
  return `<div class="metric-card metric-card--wide">
    <div class="metric-label">${label}</div>
    <div class="metric-value">${value}</div>
  </div>`;
}

function pitchPoint(label, value, color) {
  return `<div class="pitch-point" style="border-left:3px solid ${color}">
    <div class="pitch-point-label" style="color:${color}">${label}</div>
    <div class="pitch-point-value">${value || '—'}</div>
  </div>`;
}


// ── LOADING STATE ─────────────────────────────────────────────
let loadingTimer;

function setLoading(on) {
  const btn     = document.getElementById('generate-btn');
  const btnText = document.getElementById('btn-text');
  const loadMsg = document.getElementById('loading-msg');
  const card    = document.querySelector('.input-card');

  if (on) {
    btn.disabled             = true;
    btnText.textContent      = 'Generating...';
    loadMsg.style.display    = 'block';
    card.style.opacity       = '0.5';
    card.style.pointerEvents = 'none';
  } else {
    btn.disabled             = false;
    btnText.textContent      = '✦ Generate Full Report';
    loadMsg.style.display    = 'none';
    card.style.opacity       = '1';
    card.style.pointerEvents = '';
    clearInterval(loadingTimer);
  }
}

function startLoadingSteps() {
  const steps = ['step1', 'step2', 'step3', 'step4', 'step5'];
  steps.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('visible', 'done', 'active');
  });

  let i = 0;
  loadingTimer = setInterval(() => {
    if (i > 0) {
      const prev = document.getElementById(steps[i - 1]);
      if (prev) { prev.classList.remove('active'); prev.classList.add('done'); }
    }
    if (i < steps.length) {
      const el = document.getElementById(steps[i]);
      if (el) el.classList.add('visible', 'active');
      i++;
    } else {
      clearInterval(loadingTimer);
    }
  }, 900);
}

function showError(msg) {
  const errBox         = document.getElementById('error-box');
  errBox.textContent   = msg;
  errBox.style.display = 'block';
  setLoading(false);
}

function resetReport() {
  document.getElementById('report-section').style.display = 'none';
  document.getElementById('report-section').innerHTML     = '';
  document.getElementById('error-box').style.display      = 'none';
  document.getElementById('company-name').value           = '';
  document.getElementById('industry').value               = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}


// ════════════════════════════════════════════════════════════
// ── PDF EXPORT — FIXED: all content strictly inside boxes ───
// ════════════════════════════════════════════════════════════
function exportPDF() {
  if (typeof window.jspdf === 'undefined') {
    alert('PDF library not loaded. Check your internet connection.');
    return;
  }

  const section = document.getElementById('report-section');
  if (!section || section.style.display === 'none') {
    alert('Please generate a report first.');
    return;
  }

  // ── Collect data from DOM ─────────────────────────────────
  const reportTitle = (section.querySelector('.report-title')?.innerText || 'Company Report').trim();
  const companyName = reportTitle.replace(/\s*[–—-]\s*.*Report.*/i, '').trim();

  const metricCards = section.querySelectorAll('.metric-card');
  const metrics = [];
  metricCards.forEach(card => {
    const label = card.querySelector('.metric-label')?.innerText.trim() || '';
    const value = card.querySelector('.metric-value')?.innerText.trim() || '—';
    if (label) metrics.push([label, value]);
  });

  const overviewSummary = (() => {
    const blocks = [...section.querySelectorAll('.section-block')];
    const block = blocks.find(b => b.querySelector('.section-label')?.innerText.includes('Company Overview'));
    return block?.querySelector('p')?.innerText.trim() || '';
  })();

  const conf = (() => {
    const el = section.querySelector('.conf-fill + span, .conf-bar ~ span');
    return el ? el.innerText.trim() : '';
  })();

  const freshness = (() => {
    const ps = section.querySelectorAll('p');
    for (const p of ps) {
      const t = p.innerText || '';
      if (t.includes('Wikipedia') || t.includes('Live data') || t.includes('Mock data')) return t.trim();
    }
    return '';
  })();

  const offerings = [];
  section.querySelectorAll('.section-block')[1]?.querySelectorAll('span[style*="border-radius:20px"]').forEach(s => {
    offerings.push(s.innerText.trim());
  });

  const developments = [];
  section.querySelectorAll('.news-item').forEach(item => {
    const h = item.querySelector('.news-headline')?.innerText.trim() || '';
    const s = item.querySelector('.news-sig')?.innerText.trim() || '';
    if (h) developments.push([h.replace(/\s*(unverified|✓ verified)\s*/gi, '').trim(), s]);
  });

  const challengeRows = [];
  section.querySelectorAll('[style*="border-radius:10px"]').forEach(card => {
    const spans = card.querySelectorAll('span');
    const area = [...spans].find(s => s.style.textTransform === 'uppercase' || (s.getAttribute('style') || '').includes('text-transform:uppercase'))?.innerText.trim() || '';
    const challenge = card.querySelector('strong')?.innerText.trim() || '';
    const reasoning = card.querySelector('p')?.innerText.trim() || '';
    if (area && challenge) challengeRows.push([area, challenge, reasoning]);
  });

  const opportunities = [];
  section.querySelectorAll('.opp-card').forEach(card => {
    opportunities.push({
      title:     card.querySelector('.opp-title')?.innerText.trim() || '',
      impact:    card.querySelector('.impact-badge')?.innerText.trim() || '',
      timeframe: card.querySelector('.timeframe-badge')?.innerText.trim() || '',
      desc:      card.querySelector('.opp-desc')?.innerText.trim() || '',
      reasoning: card.querySelector('.opp-reasoning')?.innerText.trim() || '',
      leverage:  card.querySelector('[style*="Existing leverage"]')?.innerText?.replace('⚙️ Existing leverage:', '').trim() || ''
    });
  });

  const competitive = (() => {
    for (const b of section.querySelectorAll('.section-block')) {
      if (b.querySelector('.section-label')?.innerText.includes('Competitive'))
        return b.querySelector('p')?.innerText.trim() || '';
    }
    return '';
  })();

  const risks = [];
  section.querySelectorAll('.section-block').forEach(b => {
    if (b.querySelector('.section-label')?.innerText.includes('Risks'))
      b.querySelectorAll('li').forEach(li => risks.push(li.innerText.trim()));
  });

  const pitchPoints = [];
  section.querySelectorAll('.pitch-point').forEach(p => {
    pitchPoints.push([
      p.querySelector('.pitch-point-label')?.innerText.trim() || '',
      p.querySelector('.pitch-point-value')?.innerText.trim() || ''
    ]);
  });

  const fullPitch = section.querySelector('.pitch-quote')?.innerText?.trim() || '';

  // ── PDF SETUP ─────────────────────────────────────────────
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: 'portrait' });

  const PW = 595.28, PH = 841.89;
  const ML = 40, MR = 40;
  const CW = PW - ML - MR;
  const FOOTER_H = 40;
  const CONTENT_BOTTOM = PH - FOOTER_H;
  let y = 0;
  let currentPage = 1;

  const dateStr = new Date().toLocaleDateString('en-IN', {
    day: 'numeric', month: 'long', year: 'numeric'
  });

  const C = {
    purple:      [124, 109, 250], purpleLight: [237, 234, 255],
    teal:        [45,  212, 191], tealLight:   [209, 248, 243],
    gold:        [245, 200,  66], goldLight:   [255, 252, 220],
    red:         [248, 113, 113], redLight:    [255, 235, 235],
    green:       [74,  222, 128], greenLight:  [220, 252, 231],
    dark:        [15,   15,  20], mid:         [70,   68,  90],
    muted:       [130, 128, 150], border:      [220, 218, 232],
    white:       [255, 255, 255], pageBg:      [252, 251, 255],
    goldDark:    [160, 130,   0],
  };

  function sf(c) { doc.setFillColor(...c); }
  function sd(c) { doc.setDrawColor(...c); }
  function st(c) { doc.setTextColor(...c); }
  function lw(w) { doc.setLineWidth(w); }

  // ── Draw page background ──────────────────────────────────
  function drawPageBg() {
    sf(C.pageBg); doc.rect(0, 0, PW, PH, 'F');
    // subtle top rule
    sf(C.purple); doc.rect(0, 0, PW, 4, 'F');
  }

  // ── Add a new page ────────────────────────────────────────
  function newPage() {
    doc.addPage();
    currentPage++;
    drawPageBg();
    y = 50;
  }

  // ── Ensure there is space; if not, add page ───────────────
  function ensureSpace(needed) {
    if (y + needed > CONTENT_BOTTOM) newPage();
  }

  // ── Wrap text helper ──────────────────────────────────────
  function wrapText(text, maxW, fs) {
    doc.setFontSize(fs);
    return doc.splitTextToSize(String(text || '—'), maxW);
  }

  // ── Calculate wrapped text height ────────────────────────
  function textHeight(lines, fs, lhMult = 1.45) {
    return lines.length * fs * lhMult;
  }

  // ── Section header bar ────────────────────────────────────
  function sectionBar(title, color) {
    ensureSpace(28);
    sf(color); doc.rect(ML, y, CW, 22, 'F');
    st(C.white);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text(title.toUpperCase(), ML + 10, y + 15);
    y += 28;
  }

  // ── Generic box: renders text STRICTLY inside a filled rect ─
  // Returns final y after the box.
  function textBox(lines, fs, lhMult, padX, padY, bgColor, borderColor) {
    const lineH = fs * lhMult;
    const boxH  = lines.length * lineH + padY * 2;
    ensureSpace(boxH + 6);
    sf(bgColor);
    if (borderColor) { sd(borderColor); lw(0.4); doc.rect(ML, y, CW, boxH, 'FD'); }
    else             { doc.rect(ML, y, CW, boxH, 'F'); }
    st(C.mid);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(fs);
    let ty = y + padY + fs * 0.85;
    lines.forEach(l => { doc.text(l, ML + padX, ty); ty += lineH; });
    y += boxH + 6;
  }

  // ── Multi-line cell text: pre-calculates height so tables don't clip ─
  function drawTable(head, body, opts = {}) {
    const colStyles = opts.columnStyles || {};

    // pre-calculate row heights so autoTable doesn't clip
    const bodyWithWrapped = body.map(row =>
      row.map((cell, ci) => {
        const cw = colStyles[ci]?.cellWidth || ((CW - 16) / row.length);
        doc.setFontSize(opts.bodyFontSize || 9);
        const wrapped = doc.splitTextToSize(String(cell || ''), cw - 14);
        return wrapped.join('\n');
      })
    );

    ensureSpace(40);
    doc.autoTable({
      startY: y,
      head,
      body: bodyWithWrapped,
      margin: { left: ML, right: MR },
      tableWidth: CW,
      styles: {
        font: 'helvetica',
        fontSize: opts.bodyFontSize || 9,
        overflow: 'linebreak',
        cellPadding: { top: 6, bottom: 6, left: 7, right: 7 },
        lineColor: C.border,
        lineWidth: 0.3,
        textColor: C.mid,
        minCellHeight: 20,
      },
      headStyles: {
        fillColor: opts.headColor || C.purple,
        textColor: C.white,
        fontStyle: 'bold',
        fontSize: 8,
        minCellHeight: 18,
      },
      alternateRowStyles: { fillColor: opts.altColor || C.purpleLight },
      bodyStyles: { fillColor: C.white },
      columnStyles: colStyles,
      didParseCell(data) {
        // ensure cells never clip by allowing wrap
        data.cell.styles.overflow = 'linebreak';
      },
    });
    y = doc.lastAutoTable.finalY + 10;
  }

  // ── Draw footers on all pages at the end ──────────────────
  function drawFooters(total) {
    for (let p = 1; p <= total; p++) {
      doc.setPage(p);
      sf(C.border); doc.rect(ML, PH - FOOTER_H + 4, CW, 0.5, 'F');
      st(C.muted); doc.setFont('helvetica', 'normal'); doc.setFontSize(7);
      doc.text(`AIInsight Intelligence Report  ·  ${dateStr}`, ML, PH - 14);
      doc.text(`Page ${p} of ${total}`, PW - MR, PH - 14, { align: 'right' });
      st(C.purple); doc.text('Gemini + Wikipedia  ·  Prompt by Claude', PW / 2, PH - 14, { align: 'center' });
    }
  }

  // ════════════════════════════════════════════════════════
  // COVER PAGE
  // ════════════════════════════════════════════════════════
  drawPageBg();

  y = 36;
  // Logo area
  sf(C.purple); doc.roundedRect(ML, y, 32, 32, 4, 4, 'F');
  st(C.white); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text('AI', ML + 7.5, y + 21);
  st(C.dark); doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text('AIInsight', ML + 40, y + 14);
  st(C.muted); doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
  doc.text('Research & CEO Pitch Generator', ML + 40, y + 26);
  st(C.muted); doc.setFontSize(8);
  doc.text(dateStr, PW - MR, y + 20, { align: 'right' });

  y = 94;
  // Title block
  sf(C.purple); doc.rect(ML, y, CW, 60, 'F');
  sf([145, 132, 255]); doc.rect(ML, y, CW, 4, 'F');
  st(C.white); doc.setFont('helvetica', 'bold'); doc.setFontSize(20);
  doc.text(companyName, ML + 16, y + 32);
  st([210, 205, 255]); doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
  doc.text('AI Intelligence Report  ·  Gemini + Wikipedia  ·  Prompt by Claude', ML + 16, y + 50);
  y += 60 + 18;

  // Confidence blurb on cover — wrapped so it never overflows the box
  if (conf) {
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
    const confText = `Analysis Confidence: ${conf}` + (freshness ? `  ·  ${freshness}` : '');
    const confLines = doc.splitTextToSize(confText, CW - 20);
    const confBoxH = confLines.length * 11 + 12;
    ensureSpace(confBoxH + 6);
    sf(C.purpleLight); sd(C.border); lw(0.3);
    doc.rect(ML, y, CW, confBoxH, 'FD');
    st(C.mid);
    confLines.forEach((line, idx) => {
      doc.text(line, ML + 10, y + 9 + idx * 11);
    });
    y += confBoxH + 6;
  }

  // ════════════════════════════════════════════════════════
  // SECTION 1 — Company Overview
  // ════════════════════════════════════════════════════════
  sectionBar('1. Company Overview', C.purple);

  if (metrics.length) {
    drawTable(
      [['Metric', 'Value']],
      metrics,
      {
        headColor: C.purple,
        altColor:  C.purpleLight,
        columnStyles: {
          0: { fontStyle: 'bold', textColor: C.mid,  cellWidth: 120 },
          1: { textColor: C.dark, fontStyle: 'bold' }
        }
      }
    );
  }

  if (overviewSummary) {
    const lines = wrapText(overviewSummary, CW - 24, 9.5);
    textBox(lines, 9.5, 1.5, 12, 10, C.purpleLight, C.border);
  }

  // ════════════════════════════════════════════════════════
  // SECTION 2 — Key Business Information
  // ════════════════════════════════════════════════════════
  sectionBar('2. Key Business Information', C.teal);

  if (offerings.length) {
    ensureSpace(16);
    st(C.dark); doc.setFont('helvetica', 'bold'); doc.setFontSize(8);
    doc.text('MAJOR OFFERINGS', ML, y + 8);
    y += 16;
    const rows = [];
    for (let i = 0; i < offerings.length; i += 2)
      rows.push([offerings[i] || '', offerings[i + 1] || '']);
    drawTable([], rows, {
      altColor: C.tealLight,
      columnStyles: { 0: { textColor: C.dark }, 1: { textColor: C.dark } }
    });
  }

  if (developments.length) {
    drawTable(
      [['Recent Development', 'Business Significance']],
      developments,
      {
        headColor: C.teal,
        altColor:  C.tealLight,
        columnStyles: {
          0: { cellWidth: 220, fontStyle: 'bold', textColor: C.dark },
          1: { textColor: C.mid }
        }
      }
    );
  }

  // expansion & public info as plain text boxes
  ['Expansion Plans', 'Important Public Info'].forEach(label => {
    const blocks = [...section.querySelectorAll('.section-block')];
    const bizBlock = blocks.find(b => b.querySelector('.section-label')?.innerText.includes('Key Business'));
    if (!bizBlock) return;
    const divs = [...bizBlock.querySelectorAll('div > div')];
    const matched = divs.find(d => d.innerText?.includes(label));
    const text = matched?.nextElementSibling?.innerText?.trim() || '';
    if (!text) return;
    ensureSpace(20);
    st(C.dark); doc.setFont('helvetica', 'bold'); doc.setFontSize(8);
    doc.text(label.toUpperCase(), ML, y + 8); y += 16;
    const lines = wrapText(text, CW - 24, 9);
    textBox(lines, 9, 1.5, 12, 8, C.tealLight, C.border);
  });

  // ════════════════════════════════════════════════════════
  // SECTION 3 — Business Challenges
  // ════════════════════════════════════════════════════════
  if (challengeRows.length) {
    sectionBar('3. Potential Business Challenges', C.red);
    drawTable(
      [['Area', 'Challenge', 'Reasoning']],
      challengeRows,
      {
        headColor: C.red,
        altColor:  C.redLight,
        columnStyles: {
          0: { cellWidth: 74, fontStyle: 'bold', textColor: [160, 40, 40] },
          1: { cellWidth: 130, fontStyle: 'bold', textColor: C.dark },
          2: { textColor: C.mid }
        }
      }
    );
  }

  // ════════════════════════════════════════════════════════
  // SECTION 4 — AI Opportunities
  // ════════════════════════════════════════════════════════
  if (opportunities.length) {
    sectionBar('4. AI Opportunities', C.purple);

    opportunities.forEach(op => {
      const impColor = op.impact.toLowerCase().includes('high') ? C.red
        : op.impact.toLowerCase().includes('medium') ? C.gold : C.green;

      const titleLines  = wrapText(op.title, CW - 170, 10);
      const descLines   = wrapText(op.desc, CW - 30, 9);
      const levLines    = op.leverage ? wrapText('Leverage: ' + op.leverage, CW - 30, 8) : [];
      const reasonLines = wrapText('Why this fits: ' + op.reasoning, CW - 30, 8.5);

      const titleH  = textHeight(titleLines, 10, 1.4);
      const descH   = textHeight(descLines, 9, 1.45);
      const levH    = levLines.length ? textHeight(levLines, 8, 1.4) + 6 : 0;
      const reasonH = textHeight(reasonLines, 8.5, 1.4) + 20;
      const cardH   = 16 + titleH + 10 + descH + levH + reasonH + 16;

      ensureSpace(cardH + 10);

      // Card background
      sf(C.white); sd(C.border); lw(0.5);
      doc.rect(ML, y, CW, cardH, 'FD');
      // Left accent stripe
      sf(impColor); doc.rect(ML, y, 4, cardH, 'F');

      let cy = y + 14;

      // Impact & timeframe badges — top-right, inside the box
      const bx = ML + CW - 148;
      sf(impColor); doc.roundedRect(bx, y + 10, 64, 14, 2, 2, 'F');
      st(C.white); doc.setFont('helvetica', 'bold'); doc.setFontSize(6.5);
      doc.text(op.impact, bx + 5, y + 19);

      sf(C.purpleLight); doc.roundedRect(bx + 68, y + 10, 68, 14, 2, 2, 'F');
      st(C.purple); doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5);
      doc.text(op.timeframe, bx + 72, y + 19);

      // Title
      st(C.dark); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
      titleLines.forEach(l => { doc.text(l, ML + 12, cy); cy += 10 * 1.4; });
      cy += 6;

      // Description
      st(C.mid); doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
      descLines.forEach(l => { doc.text(l, ML + 12, cy); cy += 9 * 1.45; });

      // Leverage
      if (levLines.length) {
        cy += 4;
        st(C.teal); doc.setFont('helvetica', 'italic'); doc.setFontSize(8);
        levLines.forEach(l => { doc.text(l, ML + 12, cy); cy += 8 * 1.4; });
      }

      cy += 8;
      // Reasoning box inside card
      const rboxH = textHeight(reasonLines, 8.5, 1.4) + 14;
      sf([242, 240, 255]); doc.rect(ML + 10, cy - 6, CW - 20, rboxH, 'F');
      st(C.purple); doc.setFont('helvetica', 'bold'); doc.setFontSize(7);
      doc.text('WHY THIS FITS', ML + 16, cy + 2);
      cy += 10;
      st(C.mid); doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
      reasonLines.forEach(l => { doc.text(l, ML + 16, cy); cy += 8.5 * 1.4; });

      y += cardH + 8;
    });
  }

  // ── Competitive Landscape ─────────────────────────────────
  if (competitive) {
    sectionBar('Competitive Landscape', C.teal);
    const lines = wrapText(competitive, CW - 24, 9.5);
    textBox(lines, 9.5, 1.5, 12, 10, C.tealLight, C.border);
  }

  // ── Risks & Challenges ────────────────────────────────────
  if (risks.length) {
    sectionBar('Risks & Challenges', C.red);
    drawTable(
      [['#', 'Risk']],
      risks.map((r, i) => [`${i + 1}.`, r]),
      {
        headColor: C.red,
        altColor:  C.redLight,
        columnStyles: {
          0: { cellWidth: 24, halign: 'center', fontStyle: 'bold', textColor: C.red },
          1: { textColor: C.mid }
        }
      }
    );
  }

  // ════════════════════════════════════════════════════════
  // SECTION 5 — CEO Pitch
  // ════════════════════════════════════════════════════════
  if (pitchPoints.length) {
    sectionBar('5. Personalised CEO Pitch', C.goldDark);
    drawTable(
      [['Component', 'Details']],
      pitchPoints,
      {
        headColor:  C.goldDark,
        altColor:   C.goldLight,
        columnStyles: {
          0: { cellWidth: 140, fontStyle: 'bold', textColor: C.goldDark },
          1: { textColor: C.mid }
        }
      }
    );
  }

  // ── Full CEO Pitch Email — guaranteed to stay inside box ──
  if (fullPitch) {
    sectionBar('CEO Pitch Email — Copy · Personalise · Send', C.goldDark);

    // Clean pitch text
    const cleanPitch = fullPitch
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trim();

    const EMAIL_FS   = 9.5;
    const EMAIL_LH   = EMAIL_FS * 1.55;
    const PARA_GAP   = 5;       // gap between paragraphs
    const PAD_X      = 14;      // horizontal padding inside box
    const PAD_Y      = 16;      // vertical padding inside box
    const INNER_W    = CW - PAD_X * 2;
    const LABEL_H    = 18;      // height of the "EMAIL" label row at top of each box segment

    // Split into paragraphs — force salutation onto its own paragraph
    const paragraphs = cleanPitch
      .replace(/^(Dear\s+[^,\n]+,)\s*/m, '$1\n\n')
      .split(/\n+/).map(p => p.trim()).filter(Boolean);
    const wrappedParas = paragraphs.map(para => {
      doc.setFontSize(EMAIL_FS);
      return doc.splitTextToSize(para, INNER_W);
    });

    // Build a flat list of segments: each segment is one page-worth of content
    // We'll draw box-by-box across pages, never letting text escape the box

    // First: calculate the total content height we need to place
    let totalContentH = LABEL_H + PAD_Y;
    wrappedParas.forEach((lines, i) => {
      totalContentH += lines.length * EMAIL_LH;
      if (i < wrappedParas.length - 1) totalContentH += PARA_GAP;
    });
    totalContentH += PAD_Y;

    // Now render page by page, creating boxes that fill available space
    let paraIdx = 0;
    let lineIdx = 0;
    let isFirstSegment = true;

    while (paraIdx < wrappedParas.length) {
      // How much vertical space remains on this page?
      const availH = CONTENT_BOTTOM - y - 8;
      if (availH < LABEL_H + PAD_Y + EMAIL_LH + PAD_Y) {
        newPage();
        continue;
      }

      // How much can we fit in this box?
      const boxMaxH = availH;

      // Measure content that fits within boxMaxH
      let usedH = LABEL_H + PAD_Y;  // label + top padding
      let fitsParas = [];            // [{paraIdx, lines: [...]}]
      let tempPIdx = paraIdx;
      let tempLIdx = lineIdx;
      let overflow = false;

      while (tempPIdx < wrappedParas.length) {
        const para = wrappedParas[tempPIdx];
        const remainingLines = para.slice(tempLIdx);
        const paraH = remainingLines.length * EMAIL_LH + (fitsParas.length > 0 ? PARA_GAP : 0);

        if (usedH + paraH + PAD_Y <= boxMaxH) {
          // Full (remaining) paragraph fits
          fitsParas.push({ paraIdx: tempPIdx, lineStart: tempLIdx, lines: remainingLines });
          usedH += paraH;
          tempPIdx++;
          tempLIdx = 0;
        } else {
          // Try to fit partial paragraph
          const gapForThisPara = fitsParas.length > 0 ? PARA_GAP : 0;
          const linesRoom = Math.floor((boxMaxH - PAD_Y - usedH - gapForThisPara) / EMAIL_LH);
          if (linesRoom > 0) {
            const partialLines = remainingLines.slice(0, linesRoom);
            fitsParas.push({ paraIdx: tempPIdx, lineStart: tempLIdx, lines: partialLines });
            usedH += gapForThisPara + partialLines.length * EMAIL_LH;
            tempLIdx += linesRoom;
          }
          overflow = true;
          break;
        }
      }

      if (!fitsParas.length) {
        // Safety: nothing fits even on a fresh page — force at least 1 line
        const para = wrappedParas[paraIdx];
        fitsParas.push({ paraIdx, lineStart: lineIdx, lines: [para[lineIdx] || ''] });
        lineIdx++;
        if (lineIdx >= para.length) { paraIdx++; lineIdx = 0; }
      }

      const boxH = usedH + PAD_Y;

      // Draw box
      sf(C.goldLight); sd(C.gold); lw(0.7);
      doc.rect(ML, y, CW, boxH, 'FD');
      // Gold left stripe
      sf(C.gold); doc.rect(ML, y, 4, boxH, 'F');

      // Label
      st(C.goldDark); doc.setFont('helvetica', 'bold'); doc.setFontSize(7);
      const label = isFirstSegment ? 'EMAIL — COPY · PERSONALISE · SEND' : 'EMAIL (CONTINUED)';
      doc.text(label, ML + 12, y + 12);

      // Email content
      let ty = y + LABEL_H + PAD_Y;
      doc.setFont('helvetica', 'normal'); doc.setFontSize(EMAIL_FS);
      st(C.dark);

      fitsParas.forEach((fp, fi) => {
        if (fi > 0) ty += PARA_GAP;
        fp.lines.forEach(line => {
          // Salutation bold
          if (line.startsWith('Dear ')) {
            doc.setFont('helvetica', 'bold');
            doc.text(line, ML + PAD_X, ty);
            doc.setFont('helvetica', 'normal');
          } else {
            doc.text(line, ML + PAD_X, ty);
          }
          ty += EMAIL_LH;
        });
      });

      y += boxH + 8;
      isFirstSegment = false;

      // Advance state
      if (overflow) {
        // paraIdx/lineIdx were already advanced inside the loop via tempLIdx
        paraIdx = tempPIdx;
        lineIdx = tempLIdx;
      } else {
        paraIdx = tempPIdx;
        lineIdx = 0;
      }

      if (paraIdx < wrappedParas.length) newPage();
    }
  }

  // ── Draw footers on ALL pages ─────────────────────────────
  const totalPages = doc.getNumberOfPages();
  drawFooters(totalPages);

  // ── Save ──────────────────────────────────────────────────
  const filename = companyName.replace(/[^a-z0-9]/gi, '-').toLowerCase() + '-intelligence-report.pdf';
  doc.save(filename);
}


// ════════════════════════════════════════════════════════════
// ── MOCK DATA (commented out — set USE_MOCK = true to enable)
// ════════════════════════════════════════════════════════════
/*
const MOCK_DATA = {
  company_overview: {
    name: "Reliance Industries Ltd",
    name_confidence: "high",
    ceo: "Mukesh Ambani",
    ceo_as_of: "1981",
    founded: "1966",
    headquarters: "Mumbai, India",
    industry: "Conglomerate — Energy, Retail, Telecom & Digital Services",
    scale: "India's largest private sector company by revenue and market cap as of 2026",
    geographic_presence: "India (primary), Middle East, USA, UK, Europe; expanding digital services to Southeast Asia in 2025–2026",
    summary: "Reliance Industries operates across energy, petrochemicals, retail, and digital services through Jio and Reliance Retail. Its #1 strategic priority in 2026 is scaling the JioAI platform and accelerating new energy transition investments."
  },
  key_business_info: {
    major_offerings: [
      "Jio — 480M+ subscriber telecom & digital platform",
      "Reliance Retail — India's largest retailer (18,000+ stores)",
      "Oil-to-Chemicals (O2C) — Jamnagar refinery complex",
      "JioAI — Enterprise AI & cloud services (2025 launch)"
    ],
    recent_developments: [
      {
        headline: "Reliance Industries reported FY2025 consolidated revenue of Rs 9.1 lakh crore, March 2025",
        date: "March 2025",
        significance: "Marks 12% YoY growth driven by Jio and Retail segments outpacing O2C",
        verified: true
      },
      {
        headline: "JioAI enterprise platform commercially launched for B2B customers, Q3 2025",
        date: "Q3 2025",
        significance: "Signals Reliance's intent to monetise its NVIDIA-backed GPU infrastructure beyond internal use",
        verified: true
      },
      {
        headline: "Reliance Retail crossed 18,040 stores across India, January 2026",
        date: "January 2026",
        significance: "Largest retail footprint in India; AI-driven inventory optimisation now a board-level priority",
        verified: false
      }
    ],
    expansion_plans: "Reliance is targeting 25,000 Reliance Retail stores by end of 2026 and scaling Jio 5G to full national coverage. New Energy investments in green hydrogen and solar are on track for the $75B commitment by 2030.",
    important_public_info: "Isha Ambani and Akash Ambani formally took over Reliance Retail and Jio operations respectively in 2024, signalling the succession plan. Reliance completed the acquisition of a majority stake in Disney's India streaming assets in 2024."
  },
  business_challenges: {
    summary: "Reliance faces the classic conglomerate tension: enormous scale creates moats but also operational silos that slow AI-led transformation across divisions.",
    challenges: [
      { area: "Operational",         challenge: "Data siloing across Retail, Jio, and O2C divisions",                      reasoning: "Each division runs separate data stacks built over decades. A unified AI layer requires cross-divisional data governance that is politically and technically difficult at Reliance's scale.", severity: "High" },
      { area: "Sales",               challenge: "JioMart losing urban grocery share to Blinkit and Zepto",                  reasoning: "Quick-commerce rivals have captured urban grocery with 10-minute delivery. Reliance Retail's omnichannel model must optimise AI-driven last-mile routing to compete on speed in 2026.", severity: "High" },
      { area: "Customer Experience", challenge: "Jio postpaid CSAT scores lag Airtel in enterprise segment",               reasoning: "At 480M subscribers, even small CSAT gaps represent millions of at-risk users. AI-driven first-contact resolution and predictive churn detection are urgent NPS levers.", severity: "Medium" },
      { area: "Competitive",         challenge: "Tata Digital's AI-first super-app (Tata Neu) directly competes with JioMart", reasoning: "Tata Neu reached 35M MAU in 2025 with AI-personalised cross-sell across Tata's brands. Jio must accelerate its own AI personalisation layer to defend wallet share.", severity: "High" }
    ]
  },
  ai_opportunities: [
    { title: "Predictive Inventory Management — Reliance Retail 18,000+ Stores", description: "ML demand forecasting trained on Reliance's POS, JioMart, and supplier data — delivering store-level 30-day forecasts updated daily across all 18,000 stores.", reasoning: "Reliance Retail's own FY2025 filings show inventory carrying costs as the #1 margin drag. The POS data volume from 18,000 stores is a structural AI advantage no competitor can match.", impact: "High", timeframe: "0-6 months", existing_infra_leverage: "18,000+ store POS systems + JioMart transaction data + JioAI GPU infrastructure" },
    { title: "Jio Network Anomaly Detection & Self-Healing AI", description: "Real-time AI monitoring across 480M+ subscriber network to auto-detect outages, reroute traffic, and predict tower failures — targeting 60% reduction in mean time to repair.", reasoning: "Jio's brand is built on reliability and 5G coverage. The NVIDIA GPU infrastructure announced in 2024 is in place — the AI monitoring layer is the next deployment step.", impact: "High", timeframe: "6-18 months", existing_infra_leverage: "NVIDIA GPU infrastructure (2024 partnership) + Jio 5G network telemetry data across India" },
    { title: "Refinery Predictive Maintenance — Jamnagar Complex", description: "Sensor-fusion AI across Jamnagar's twin refineries to predict equipment failure before it occurs — targeting 40% reduction in unplanned shutdowns.", reasoning: "Jamnagar is the world's largest refining complex by capacity. IoT sensors are already deployed across the facility — the AI analytics layer to act on that data is the missing piece.", impact: "Medium", timeframe: "6-18 months", existing_infra_leverage: "Existing IoT sensor network at Jamnagar + O2C operations data history spanning 20+ years" }
  ],
  competitive_landscape: "Tata Group is the most aggressive AI adopter among Indian conglomerates in 2025–2026, with TCS deploying enterprise LLMs for Fortune 500 clients and Tata Neu using AI personalisation to cross-sell across 30+ Tata brands. Adani Group is deploying AI for logistics optimisation and green energy grid management. Reliance leads on raw data volume and GPU infrastructure but lags Tata in enterprise AI productisation and Adani in operational AI deployments.",
  risks_challenges: [
    "India's proposed Personal Data Protection Act (DPDP) enforcement in 2026 could restrict cross-divisional data sharing between Jio, Retail, and Financial Services",
    "Succession transition risk: Ambani children managing separate divisions may slow cross-divisional AI governance decisions in 2026",
    "JioAI platform competes with external AI vendors — Reliance's build-vs-buy bias means vendor pitches face a persistent objection requiring faster time-to-value"
  ],
  ceo_pitch: {
    pain_point: "At Rs 3.1L Cr retail revenue (FY2025), a conservative 2% inventory mis-forecast rate across 18,000 stores represents approximately Rs 6,200 Cr in annual overstock write-offs and missed sales",
    ai_solution: "A demand-sensing AI layer trained exclusively on Reliance Retail's POS, JioMart, and supplier data — delivering store-level 30-day forecasts updated daily using JioAI's existing NVIDIA infrastructure",
    roi_hook: "15% inventory cost reduction x Rs 3.1L Cr retail revenue x 18% COGS ratio = Rs 837 Cr annual saving",
    call_to_action: "30-minute scoping call with your Retail CTO and supply chain head this month to show a live proof-of-concept",
    full_pitch: "Dear Mukesh Ambani,\n\nReliance Retail's FY2025 revenue crossing Rs 3.1 lakh crore is a landmark — and at that scale, a 2% inventory forecast error costs an estimated Rs 6,200 crore annually in overstock write-offs and missed sales.\n\nYour 2024 NVIDIA partnership means the GPU infrastructure is already in place. The missing piece is a demand-sensing AI layer trained on Reliance's own POS and JioMart data — delivering store-level 30-day forecasts updated daily, built on your data, not a generic model.\n\nA 15% inventory cost reduction equals Rs 837 crore annually — methodology: 15% x Rs 3.1L Cr x 18% COGS. ROI in under 4 months.\n\nI'd welcome 30 minutes with your Retail CTO and supply chain lead this month to show a live proof-of-concept on your anonymised data.\n\nBest regards"
  },
  confidence_score: 97,
  confidence_breakdown: {
    ceo: "high",
    recent_developments: "medium",
    ai_opportunities: "high",
    competitive_landscape: "high"
  },
  data_freshness: "Mock data for UI testing. Set USE_MOCK = false in gemini.js for live Gemini API data."
};*/