/* Diamond Freedom v3.2 — Unified Engine
 *  - Standard Mode: Multi-session switcher + 1-step Undo + Browser AI (streaming, translation,
 *    proofreading, summarization) + Web Speech (voice input, synthesis, replay, rate, boundary highlight)
 *  - Enhanced Mode (Joy): DwdManagementJoy Think -> Plan -> Review -> Replan multi-model pipeline
 *    with BYOK keys, Test Keys, templates, file attachments, diff ("What changed"), and exports.
 *  - Two-way sync: #joy-sync-session extracts budget, daily orders, location, and launch window
 *    from finished Joy reports; compileMath scales reserve & ramp-up notes from launch_window.
 */
(() => {
  const STORE_KEY = "df_multisession_v2";
  const JOY_KEYS = "dwdj.keys";
  const JOY_CFG = "dwdj.cfg";
  const JOY_HIST = "dwdj.hist";
  const JOY_RUN = "dwdj.run";
  const JOY_PROFILE = "dwdj.profile";

  const SLOT_LABELS = {
    business_format: "Format",
    location: "Location",
    budget_inr: "Budget (₹)",
    daily_orders: "Daily Orders",
    launch_window: "Launch Window",
    menu_focus: "Core Menu",
    compliance_status: "Registrations"
  };

  const $ = (s) => document.querySelector(s);
  const h = (t, p = {}, ...k) => {
    const e = document.createElement(t);
    for (const [a, v] of Object.entries(p)) {
      if (a === "class") e.className = v;
      else if (a === "text") e.textContent = v;
      else if (a.startsWith("on")) e[a] = v;
      else e.setAttribute(a, v);
    }
    k.flat().forEach((c) => e.append(c));
    return e;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const say = (m) => { $("#msg").textContent = m || ""; };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };

  // ---------------- Standard Multi-Session State ----------------
  function newSessionObject(name = "New Business Plan", seed = {}) {
    return {
      id: "sess_" + Math.random().toString(36).slice(2, 9),
      name,
      updatedAt: Date.now(),
      slots: seed.slots ? { ...seed.slots } : {},
      thinkingNote: seed.thinkingNote || "",
      thinkingSource: seed.thinkingSource || "Fallback",
      alternatives: Array.isArray(seed.alternatives) ? [...seed.alternatives] : [],
      plan: seed.plan ? { ...seed.plan } : null,
      messages: Array.isArray(seed.messages) && seed.messages.length
        ? [...seed.messages]
        : [{ role: "agent", text: "Ready. Share your goal, compare alternatives, or switch to Enhanced (Joy) for multi-model Think / Plan / Replan." }]
    };
  }

  function loadStore() {
    const raw = LS.get(STORE_KEY, null);
    if (raw && Array.isArray(raw.sessions) && raw.sessions.length) return raw;
    const first = newSessionObject("Srinagar Food Pilot");
    return { activeId: first.id, sessions: [first], uiMode: "standard" };
  }

  let store = loadStore();
  let lmSession = null;
  let aiController = null;
  let speakOn = true;
  let lastSpokenText = "";
  let undoStack = [];

  function activeSession() {
    let s = store.sessions.find((x) => x.id === store.activeId);
    if (!s) { s = store.sessions[0] || newSessionObject(); store.activeId = s.id; }
    return s;
  }

  function pushUndo() {
    undoStack.push(JSON.parse(JSON.stringify(activeSession())));
    if (undoStack.length > 15) undoStack.shift();
    $("#btn-undo").disabled = false;
  }

  function undoLast() {
    const prev = undoStack.pop();
    if (!prev) return;
    const idx = store.sessions.findIndex((x) => x.id === store.activeId);
    if (idx >= 0) store.sessions[idx] = prev;
    $("#btn-undo").disabled = undoStack.length === 0;
    saveStore("Undone");
    renderStandard();
  }

  function saveStore(label = "Saved") {
    activeSession().updatedAt = Date.now();
    $("#save-status").textContent = LS.set(STORE_KEY, store) ? label : "Storage full";
  }

  function setUiMode(mode) {
    store.uiMode = mode === "joy" ? "joy" : "standard";
    const isJoy = store.uiMode === "joy";
    $("#standard-view").hidden = isJoy;
    $("#joy-view").hidden = !isJoy;
    $("#tab-standard").className = isJoy ? "btn-secondary" : "btn-primary";
    $("#tab-joy").className = isJoy ? "btn-primary" : "btn-secondary";
    saveStore(isJoy ? "Enhanced (Joy)" : "Standard");
  }

  // ---------------- Report Target Extractors ----------------
  function parseBudgetFromText(text) {
    const s = String(text || "");
    const lakh = s.match(/(\d+(?:\.\d+)?)\s*(?:lakh|lac)s?\b/i);
    if (lakh) return Math.round(Number(lakh[1]) * 100000);
    const k = s.match(/\b(\d+(?:\.\d+)?)\s*k\b/i);
    if (k) return Math.round(Number(k[1]) * 1000);
    const cur = s.match(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)/i);
    if (cur) {
      const n = Number(cur[1].replace(/,/g, ""));
      if (Number.isFinite(n) && n > 0) return Math.round(n);
    }
    return null;
  }

  function parseDailyOrdersFromText(text) {
    const s = String(text || "");
    const m =
      s.match(/(\d+(?:\.\d+)?)\s*(?:orders?|covers?|meals?|customers?)\s*(?:\/|\s*per\s*|\s*a\s*)day/i) ||
      s.match(/(?:daily|target)\s*(?:orders?|volume)[:\s-]*(\d+)/i);
    if (!m) return null;
    const n = Math.round(Number(m[1]));
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function parseLocationFromText(text) {
    const s = String(text || "");
    const labeled = s.match(
      /(?:location|city|market|district|area|hub)\s*[:\-–]\s*([A-Za-z][A-Za-z\s&.'-]{1,40}?)(?=\s*(?:\||,|;|\n|$))/i
    );
    if (labeled) {
      const cleaned = labeled[1].trim().replace(/[.]+$/, "");
      if (cleaned && !/^(not set|tbd|n\/a|none)$/i.test(cleaned)) return cleaned;
    }
    const known = s.match(
      /\b(Srinagar|Budgam|Ganderbal|Anantnag|Baramulla|Pulwama|Kupwara|Shopian|Kulgam|Bandipora|Jammu|Kashmir|Delhi|Mumbai|Bengaluru|Bangalore|Pune|Hyderabad)\b/i
    );
    return known ? known[1] : null;
  }

  function parseLaunchWindowFromText(text) {
    const s = String(text || "");
    const labeled = s.match(
      /(?:launch\s*(?:window|date|timeline)?|go-?live|target\s*launch|timeline)\s*[:\-–]\s*([^\n|;]+?)(?=\s*(?:\||;|\n|$))/i
    );
    if (labeled) {
      const val = labeled[1].trim().replace(/[.]+$/, "");
      if (val && !/^(not set|tbd|n\/a|none)$/i.test(val)) return val;
    }
    const rel = s.match(
      /\b(?:within|in|by)?\s*(\d+\s*(?:to|-)\s*\d+|\d+)\s*(days?|weeks?|months?)\b(?=\s*(?:to\s*launch|launch|go-?live|rollout)?)/i
    );
    if (rel) return `${rel[1].replace(/\s+/g, " ")} ${rel[2].toLowerCase()}`;
    const qtrOrMonth = s.match(/\b(Q[1-4]\s*20\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+20\d{2})\b/i);
    return qtrOrMonth ? qtrOrMonth[1] : null;
  }

  function extractTargetsFromJoyReport(reportText) {
    const text = String(reportText || "");
    if (!text.trim()) {
      return { budget_inr: null, daily_orders: null, location: null, launch_window: null };
    }
    const budgetLines = text
      .split(/\r?\n/)
      .filter((l) => /budget|capital|investment|capex|lakh|₹|rs\.?|inr/i.test(l));
    let budget_inr = null;
    for (const line of budgetLines) {
      budget_inr = parseBudgetFromText(line);
      if (budget_inr) break;
    }
    if (!budget_inr) budget_inr = parseBudgetFromText(text);

    return {
      budget_inr,
      daily_orders: parseDailyOrdersFromText(text),
      location: parseLocationFromText(text),
      launch_window: parseLaunchWindowFromText(text)
    };
  }

  // ---------------- Speech Synthesis ----------------
  function setSpeakingUi(on) { $("#speaking-pill").hidden = !on; }
  function stopSpeak() {
    try { window.speechSynthesis?.cancel?.(); } catch {}
    setSpeakingUi(false);
    const hl = document.querySelector(".speak-highlight");
    if (hl) hl.replaceWith(document.createTextNode(hl.textContent || ""));
  }

  function speakText(text) {
    lastSpokenText = String(text || "").trim();
    if (!speakOn || !lastSpokenText || !("speechSynthesis" in window)) return;
    stopSpeak();
    const voices = window.speechSynthesis.getVoices?.() || [];
    const voice = voices[Number($("#voice-select")?.value ?? -1)] || null;
    const rate = Number($("#rate-select")?.value || 1);
    const chunks = (lastSpokenText.match(/[^.!?]+[.!?]?/g) || [lastSpokenText]).slice(0, 8);
    setSpeakingUi(true);
    chunks.forEach((part, idx, arr) => {
      const clean = part.trim();
      if (!clean) return;
      const u = new SpeechSynthesisUtterance(clean);
      if (voice) u.voice = voice;
      u.lang = voice?.lang || "en-IN";
      u.rate = rate;
      u.onboundary = (ev) => {
        if (ev.name !== "word") return;
        const lastAgent = $("#chat-log").querySelector(".msg-agent:last-of-type");
        if (!lastAgent) return;
        const start = Math.max(0, lastSpokenText.indexOf(clean) + ev.charIndex);
        const end = start + (ev.charLength || 6);
        lastAgent.innerHTML = "";
        lastAgent.append(
          document.createTextNode(lastSpokenText.slice(0, start)),
          h("span", { class: "speak-highlight", text: lastSpokenText.slice(start, end) }),
          document.createTextNode(lastSpokenText.slice(end))
        );
      };
      if (idx === arr.length - 1) { u.onend = stopSpeak; u.onerror = stopSpeak; }
      window.speechSynthesis.speak(u);
    });
  }

  function populateVoices() {
    const sel = $("#voice-select");
    if (!sel || !("speechSynthesis" in window)) return;
    const voices = window.speechSynthesis.getVoices?.() || [];
    if (!voices.length) return;
    sel.innerHTML = voices.map((v, i) => `<option value="${i}">${esc(v.name)} (${esc(v.lang)})</option>`).join("");
    const idx = voices.findIndex((v) => /en[-_]IN|India/i.test(v.lang));
    sel.value = String(idx >= 0 ? idx : 0);
  }

  // ---------------- Standard Browser AI ----------------
  async function probeAi(allowDownload = false) {
    const badge = $("#ai-status-badge"), dlBtn = $("#btn-download-ai"), LM = globalThis.LanguageModel;
    if (!LM?.availability) {
      badge.textContent = "AI: Fallback Mode";
      $("#quota-text").textContent = "Prompt API not present; deterministic fallback active.";
      return;
    }
    const status = await LM.availability({ expectedOutputs: [{ type: "text", languages: ["en"] }] });
    if (status === "available") {
      badge.textContent = "AI: Ready"; badge.className = "badge badge-emerald"; dlBtn.hidden = true;
      await ensureSession();
    } else if (status === "downloadable" || status === "downloading") {
      badge.textContent = `AI: ${status}`; badge.className = "badge badge-gold"; dlBtn.hidden = allowDownload;
      if (allowDownload) {
        await ensureSession((e) => { badge.textContent = `AI: ${Math.round((e.loaded || 0) * 100)}%`; });
        badge.textContent = "AI: Ready"; badge.className = "badge badge-emerald"; dlBtn.hidden = true;
      }
    } else {
      badge.textContent = "AI: Unavailable";
      $("#quota-text").textContent = "Browser AI gated; deterministic fallback active.";
    }
  }

  async function ensureSession(onProgress) {
    if (lmSession) return lmSession;
    const LM = globalThis.LanguageModel;
    if (!LM?.create) return null;
    lmSession = await LM.create({
      initialPrompts: [{ role: "system", content: "You are Diamond Freedom, a pragmatic business planner. Flag risks and label estimates." }],
      monitor(m) { if (onProgress) m.addEventListener("downloadprogress", onProgress); }
    });
    $("#quota-text").textContent = lmSession.inputQuota ? `Context quota: ${lmSession.inputUsage ?? 0}/${lmSession.inputQuota} tokens` : "Context quota: active";
    return lmSession;
  }

  async function detectAndTranslate(text) {
    const target = $("#lang-select").value;
    let source = "en";
    if (globalThis.LanguageDetector?.create) {
      try {
        const det = await globalThis.LanguageDetector.create();
        const res = await det.detect(text);
        if (res?.[0]?.detectedLanguage) source = res[0].detectedLanguage;
        det.destroy?.();
      } catch {}
    }
    if (source === target || !globalThis.Translator?.create) return text;
    try {
      const tr = await globalThis.Translator.create({ sourceLanguage: source, targetLanguage: target });
      const out = await tr.translate(text);
      tr.destroy?.();
      return out || text;
    } catch { return text; }
  }

  function parseRampDays(launchWindow) {
    const raw = String(launchWindow || "").trim().toLowerCase();
    if (!raw) return 45;
    const qtr = raw.match(/\bq([1-4])\b/);
    if (qtr) return Number(qtr[1]) * 45;
    const m = raw.match(/(\d+)\s*(?:to|-)\s*(\d+)\s*(days?|weeks?|months?)|(\d+)\s*(days?|weeks?|months?)/);
    if (!m) return 45;
    const val = Number(m[2] || m[4]);
    const unit = m[3] || m[5] || "days";
    if (!Number.isFinite(val) || val <= 0) return 45;
    if (unit.startsWith("month")) return Math.round(val * 30);
    if (unit.startsWith("week")) return Math.round(val * 7);
    return Math.round(val);
  }

  function compileMath(sess) {
    const budget = Math.max(10000, Number(sess.slots.budget_inr) || 200000);
    const orders = Math.max(1, Number(sess.slots.daily_orders) || 30);
    const rampDays = parseRampDays(sess.slots.launch_window);

    const extraReserveShare = rampDays >= 90 ? 0.08 : rampDays >= 60 ? 0.04 : 0;
    const reserveShare = Math.min(0.55, 0.38 + extraReserveShare);
    const capexShare = 1 - reserveShare;

    const capex = Math.round(budget * capexShare);
    const reserve = budget - capex;
    const fixed = 42000;
    const margin = 95;
    const breakEven = Math.ceil(fixed / (margin * 26));
    const monthlyNet = Math.round(orders * 26 * margin - fixed);

    const reserveNote =
      rampDays >= 90
        ? `${rampDays}d ramp: extra 8% reserve held for permits/deposits.`
        : rampDays >= 60
          ? `${rampDays}d ramp: +4% reserve buffer for setup lead time.`
          : `${rampDays}d ramp: lean 38% reserve for fast soft-launch.`;

    sess.plan = {
      capex,
      reserve,
      capexPct: Math.round(capexShare * 100),
      reservePct: Math.round(reserveShare * 100),
      rampDays,
      reserveNote,
      breakEven,
      monthlyNet
    };
  }

  async function runStandardTurn(userText, mode = "standard") {
    const sess = activeSession();
    pushUndo();
    sess.messages.push({ role: "user", text: userText });
    const agentMsg = { role: "agent", text: "" };
    sess.messages.push(agentMsg);
    renderStandard();
    const bubble = $("#chat-log").querySelector(".msg-agent:last-of-type");
    if (bubble) bubble.classList.add("msg-streaming");

    let finalReply = "";
    const lm = await ensureSession();
    if (lm?.promptStreaming) {
      aiController = new AbortController();
      $("#btn-stop-ai").hidden = false;
      try {
        const stream = lm.promptStreaming(
          `Slots: ${JSON.stringify(sess.slots)}. User: "${userText}". ` +
          (mode === "alternatives" ? "Suggest 2 lower-risk alternative formats with trade-offs." : "Give a concise practical answer plus 1 thing to verify."),
          { samplingMode: mode === "alternatives" ? "balanced" : "most-predictable", signal: aiController.signal }
        );
        for await (const chunk of stream) {
          finalReply += chunk;
          agentMsg.text = finalReply;
          if (bubble) bubble.textContent = finalReply;
          $("#chat-log").scrollTop = $("#chat-log").scrollHeight;
        }
      } catch { finalReply = finalReply || "Stopped or unavailable. Continuing with fallback."; }
      finally { aiController = null; $("#btn-stop-ai").hidden = true; }
    } else {
      finalReply = mode === "alternatives"
        ? "Alternative 1: Home-based pre-order pilot (lowest rent). Alternative 2: Lean WhatsApp + cloud kitchen (lower capex)."
        : "Captured. Verify permits, packaging MOQs, and keep ~38% of capital in reserve.";
    }

    if (bubble) bubble.classList.remove("msg-streaming");
    const budget = parseBudgetFromText(userText);
    if (budget) sess.slots.budget_inr = budget;
    const orders = parseDailyOrdersFromText(userText);
    if (orders) sess.slots.daily_orders = orders;
    const loc = parseLocationFromText(userText);
    if (loc) sess.slots.location = loc;
    const win = parseLaunchWindowFromText(userText);
    if (win) sess.slots.launch_window = win;

    sess.thinkingNote = "Verify local trade/food-safety lead times and supplier MOQs before signing a lease.";
    sess.thinkingSource = lm ? "LanguageModel" : "Fallback";
    if (!sess.alternatives.length || mode === "alternatives") {
      sess.alternatives = [
        { title: "Home Bakery / Pre-Order Pilot", budget: 85000, orders: 18, tradeoff: "Lowest rent; validates demand fast." },
        { title: "Direct WhatsApp Cloud Kitchen", budget: 180000, orders: 35, tradeoff: "No storefront rent; packaging matters." }
      ];
    }

    compileMath(sess);
    const localized = await detectAndTranslate(finalReply);
    agentMsg.text = localized;
    saveStore();
    renderStandard();
    speakText(localized);
  }

  function renderStandard() {
    const sess = activeSession();
    $("#session-select").innerHTML = store.sessions.map((s) => `<option value="${s.id}" ${s.id === sess.id ? "selected" : ""}>${esc(s.name)}</option>`).join("");
    $("#active-session-title").textContent = sess.name;

    const log = $("#chat-log");
    log.innerHTML = "";
    sess.messages.forEach((m) => log.append(h("div", { class: "msg " + (m.role === "user" ? "msg-user" : "msg-agent"), text: m.text })));
    log.scrollTop = log.scrollHeight;

    const ts = $("#thinking-strip");
    ts.hidden = !sess.thinkingNote;
    if (sess.thinkingNote) { $("#thinking-source").textContent = sess.thinkingSource; $("#thinking-text").textContent = sess.thinkingNote; }

    const entries = Object.entries(sess.slots).filter(([, v]) => v !== "" && v != null);
    $("#slots-list").innerHTML = entries.length
      ? entries
          .map(([k, v]) => {
            const label = SLOT_LABELS[k] || k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
            return `<div class="slot-row"><span title="${esc(k)}">${esc(label)}</span><input data-k="${esc(k)}" value="${esc(v)}" /></div>`;
          })
          .join("")
      : '<p class="hint">No slots yet.</p>';
    $("#slots-list").querySelectorAll("input").forEach((inp) => {
      inp.onchange = () => { pushUndo(); sess.slots[inp.dataset.k] = inp.value; compileMath(sess); saveStore(); renderStandard(); };
    });

    const altList = $("#alt-list");
    altList.innerHTML = "";
    sess.alternatives.forEach((a) => {
      const btn = h("button", { type: "button", class: "btn-ghost", text: "Apply" });
      btn.onclick = () => {
        pushUndo(); sess.slots.budget_inr = a.budget; sess.slots.daily_orders = a.orders;
        compileMath(sess); saveStore("Applied alternative"); renderStandard();
        speakText(`Applied ${a.title}.`);
      };
      altList.append(h("div", { class: "alt-item" }, h("div", {}, h("strong", { text: a.title }), h("div", { class: "hint", text: a.tradeoff })), btn));
    });

    const econ = $("#economics-box");
    if (sess.plan) {
      const p = sess.plan;
      econ.innerHTML =
        [
          [`Capex (${p.capexPct}%)`, `₹${p.capex.toLocaleString("en-IN")}`],
          [`Reserve (${p.reservePct}%)`, `₹${p.reserve.toLocaleString("en-IN")}`],
          ["Break-Even", `${p.breakEven}/day`],
          ["Est. Monthly", `₹${p.monthlyNet.toLocaleString("en-IN")}`]
        ]
          .map(([l, v]) => `<div class="econ-tile"><div class="lbl">${l}</div><div class="val">${v}</div></div>`)
          .join("") +
        `<p class="hint" style="grid-column:1/-1;margin-top:4px">${esc(p.reserveNote)}</p>`;
    } else {
      econ.innerHTML = '<p class="hint">Unit economics will appear after your first turn.</p>';
    }
  }

  // ---------------- Enhanced Mode: DwdManagementJoy ----------------
  const J = {
    keys: LS.get(JOY_KEYS, {}),
    cfg: LS.get(JOY_CFG, { quality: "balanced", noDs: false }),
    hist: LS.get(JOY_HIST, []),
    run: null, cur: null, busy: false, abort: null, demoN: 0, lock: null
  };

  const MODELS = {
    claude: { fast: "claude-haiku-4-5", balanced: "claude-sonnet-4-5", best: "claude-opus-4-5" },
    chatgpt: { fast: "gpt-4.1-mini", balanced: "gpt-4.1", best: "gpt-4.1" },
    gemini: { fast: "gemini-2.5-flash", balanced: "gemini-2.5-flash", best: "gemini-2.5-pro" },
    deepseek: { fast: "deepseek-chat", balanced: "deepseek-chat", best: "deepseek-reasoner" },
    perplexity: { fast: "sonar", balanced: "sonar-pro", best: "sonar-pro" }
  };
  const PRICE = { "gpt-4.1": [2, 8], "gpt-4.1-mini": [0.4, 1.6], "gemini-2.5-pro": [1.25, 10], "sonar-pro": [3, 15] };
  const NAMES = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", deepseek: "DeepSeek", perplexity: "Perplexity" };
  const WRITE = ["claude", "gemini", "chatgpt", "deepseek"], DRAFT = ["chatgpt", "claude", "gemini", "deepseek"];
  const ORDER = { intake: WRITE, final: WRITE, improve: WRITE, options: DRAFT, build: DRAFT, revise: DRAFT, stress: ["deepseek", "claude", "chatgpt", "gemini"], research: ["perplexity", "gemini", "claude", "chatgpt"], docs: ["gemini", "claude", "chatgpt", "deepseek"] };
  const KEYFIELDS = [
    ["gemini", "Google Gemini (free tier key)", "https://aistudio.google.com/apikey"],
    ["claude", "Anthropic Claude", "https://platform.claude.com/settings/keys"],
    ["chatgpt", "OpenAI (ChatGPT)", "https://platform.openai.com/api-keys"],
    ["deepseek", "DeepSeek", "https://platform.deepseek.com/api_keys"],
    ["perplexity", "Perplexity (live web research)", ""]
  ];
  const SYSTEM = "You are a precise, concise collaborator on a multi-model project. Be specific, flag doubts, and replan cleanly.";
  const LABEL = { intake: "Think & Frame", research: "Research", docs: "Documents", options: "Plan Options", build: "Build", stress: "Stress Review", revise: "Replan & Revise", final: "Final version" };

  async function okJson(r) {
    if (r.ok) return r.json();
    let m = "";
    try { const j = await r.json(); m = j?.error?.message || j?.message || JSON.stringify(j).slice(0, 160); } catch {}
    const e = new Error((r.status + " " + m).trim()); e.status = r.status; throw e;
  }
  const OAI = { chatgpt: "https://api.openai.com/v1/chat/completions", deepseek: "https://api.deepseek.com/v1/chat/completions", perplexity: "https://api.perplexity.ai/chat/completions" };

  async function rawCall(p, model, system, prompt, signal) {
    const k = J.keys[p];
    if (p === "claude") {
      const j = await okJson(await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal,
        headers: { "x-api-key": k, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 4096, system, messages: [{ role: "user", content: prompt }] })
      }));
      return { text: (j.content || []).map((b) => b.text || "").join(""), inp: j.usage?.input_tokens || 0, out: j.usage?.output_tokens || 0 };
    }
    if (p === "gemini") {
      const j = await okJson(await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST", signal,
        headers: { "x-goog-api-key": k, "content-type": "application/json" },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: prompt }] }] })
      }));
      const u = j.usageMetadata || {};
      return { text: (((j.candidates || [])[0]?.content?.parts) || []).map((x) => x.text || "").join(""), inp: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) };
    }
    const j = await okJson(await fetch(OAI[p], {
      method: "POST", signal,
      headers: { Authorization: "Bearer " + k, "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: "system", content: system }, { role: "user", content: prompt }] })
    }));
    const u = j.usage || {};
    return { text: j.choices?.[0]?.message?.content || "", inp: u.prompt_tokens || 0, out: u.completion_tokens || 0 };
  }

  const shortErr = (e) => e?.name === "TypeError" ? "blocked by browser or offline" : String(e?.message || e).slice(0, 140);
  const modelOf = (p) => MODELS[p][J.cfg.quality || "balanced"];
  const chainFor = (role) => ORDER[role].filter((p) => J.keys[p] && !(p === "deepseek" && J.cfg.noDs));

  function demoCall(role) {
    J.demoN++;
    const t = role === "stress" ? "1. Sample issue (medium): verify local quotes.\nVERDICT: " + (J.demoN % 2 ? "revise" : "ship")
      : role === "final" || role === "improve" ? "# Sample Joy Plan\n\nDemo mode output. Add a Gemini key under API keys & settings for live multi-model runs.\n\n## Items to verify\n- Confirm supplier quotes\n\n## Next steps\n- Add a Gemini key\n- Re-run"
      : `[DEMO ${role}] Sample output.`;
    return { text: t, inp: 0, out: 0, provider: "demo", model: "demo" };
  }

  async function callJoyModel(role, prompt, system = SYSTEM) {
    const chain = chainFor(role);
    if (!chain.length) return demoCall(role);
    let last;
    for (const p of chain) {
      const model = modelOf(p);
      for (let a = 0; a < 2; a++) {
        try {
          const r = await rawCall(p, model, system, prompt, J.abort.signal);
          const u = (J.run.usage = J.run.usage || {});
          const x = (u[model] = u[model] || { inp: 0, out: 0 });
          x.inp += r.inp; x.out += r.out;
          return { ...r, provider: p, model };
        } catch (e) {
          if (e.name === "AbortError") throw e;
          last = e;
          if ([400, 401, 403, 404].includes(e.status)) break;
          await sleep(1100 * (a + 1));
        }
      }
      joyNote(`${NAMES[p]} failed (${shortErr(last)}). Trying next model.`);
    }
    throw new Error("No model could answer: " + shortErr(last));
  }

  function joyNote(m) { if (J.run) { J.run.notes = (J.run.notes || []).concat(m).slice(-20); renderJoySteps(); } }
  const clip = (t) => (!t ? "" : t.length > 24000 ? t.slice(0, 24000) + "\n[...truncated...]" : t);
  const verdictOf = (t) => (/VERDICT:\s*(ship|revise|rethink)/i.exec(t || "")?.[1] || "revise").toLowerCase();

  function baseBrief(p) {
    return `PROJECT BRIEF\nName: ${p.name}\nType: ${p.type}\nGoal: ${p.goal}\nAudience: ${p.aud || "not set"}\nConstraints: ${p.con || "not set"}\nNeeds: ${p.needs.join(", ") || "none"}` +
      (p.profile ? `\nCompany profile: ${p.profile}` : "");
  }

  function nextJoyStep(r) {
    const n = (id) => r.steps.filter((s) => s.id === id).length;
    if (n("final")) return null;
    if (!n("intake")) return "intake";
    if (r.p.needs.includes("facts") && !n("research")) return "research";
    if (r.p.docText && !n("docs")) return "docs";
    if (!n("options")) return "options";
    if ((r.p.needs.includes("code") || r.p.needs.includes("office")) && !n("build")) return "build";
    const st = n("stress"), rv = n("revise");
    if (st === rv) return st >= r.p.rounds ? "final" : "stress";
    return verdictOf(r.steps.filter((s) => s.id === "stress").pop().out) === "ship" || st >= r.p.rounds ? "final" : "revise";
  }

  function makeJoyStep(r, id) {
    const tpl = (role, task, ret, prev) => `GOAL: ${r.p.goal}\n\nBRIEF:\n${clip(r.brief)}\n\nPREVIOUS:\n${clip(prev) || "(none)"}\n\nROLE: ${role}\nTASK: ${task}\nRETURN: ${ret}`;
    if (id === "intake") return { role: "intake", prompt: tpl("Project lead", "Tighten brief, success criteria, assumptions, and top 3 risks.", "Updated brief only.", "") };
    if (id === "research") return { role: "research", prompt: tpl("Researcher", "List verifiable facts and source links needed.", "Findings + unverified claims.", "") };
    if (id === "docs") return { role: "docs", prompt: tpl("Analyst", "Extract key facts & contradictions from docs:\n" + clip(r.p.docText), "Findings + contradictions.", r.research) };
    if (id === "options") return { role: "options", prompt: tpl("Strategist", "Propose 3 options with trade-offs, recommend one, and draft it.", "3 options + recommendation + draft.", r.research) };
    if (id === "build") return { role: "build", prompt: tpl("Builder", "Build the working deliverable from the recommended option.", "Deliverable + setup + limits.", r.work) };
    if (id === "stress") return { role: "stress", prompt: tpl("Reviewer", "Find logic/cost/risk flaws. End with VERDICT: ship, revise, or rethink.", "Ranked issues + VERDICT.", r.work) };
    if (id === "revise") return { role: "revise", prompt: tpl("Reviser", "Fix high/medium issues and replan weak spots.", "Revised deliverable.", r.work + "\n\nFEEDBACK:\n" + r.lastCrit) };
    return { role: "final", prompt: tpl("Editor", "Resolve conflicts, mark unverified claims, and produce final deliverable with '## Items to verify' and '## Next steps'.", "Final deliverable.", `RESEARCH:\n${r.research || "(none)"}\n\nWORK:\n${r.work}\n\nREVIEW:\n${r.lastCrit || "(none)"}`) };
  }

  function applyJoy(r, id, out) {
    if (id === "intake") r.brief = out;
    else if (id === "research") r.research = out;
    else if (id === "docs") r.research = (r.research || "") + "\n\n" + out;
    else if (["options", "build", "revise"].includes(id)) r.work = out;
    else if (id === "stress") r.lastCrit = out;
    else if (id === "final") r.final = out;
  }

  async function advanceJoy(r) {
    J.run = r; J.busy = true; J.abort = new AbortController();
    $("#go").disabled = true; $("#stop").disabled = false; $("#impgo").disabled = true;
    try {
      for (;;) {
        const id = nextJoyStep(r); if (!id) break;
        J.working = id; renderJoySteps();
        const st = makeJoyStep(r, id);
        const res = await callJoyModel(st.role, st.prompt);
        const out = id === "research" && res.provider !== "perplexity" ? "Note: no live web source used; treat as unverified.\n\n" + res.text : res.text;
        r.steps.push({ id, provider: res.provider, model: res.model, out });
        applyJoy(r, id, out);
        J.working = null; LS.set(JOY_RUN, r); renderJoySteps();
      }
      r.status = "done";
      const p = { ...r.p }; delete p.docText;
      const entry = { id: r.id, name: r.p.name, created: r.created, final: r.final, checks: [], versions: [], refines: 0, usage: r.usage || {}, p };
      J.hist.unshift(entry); J.hist = J.hist.slice(0, 30); LS.set(JOY_HIST, J.hist); LS.del(JOY_RUN);
      $("#resume").hidden = true; J.cur = entry; showJoyResult(entry); renderJoyList();
      speakText(`Completed ${entry.name}.`);
    } catch (e) {
      J.working = null;
      say(e.name === "AbortError" ? "Stopped. You can resume later." : shortErr(e));
      r.status = e.name === "AbortError" ? "paused" : "failed";
      LS.set(JOY_RUN, r); renderJoySteps(); $("#resume").hidden = false;
    } finally {
      J.busy = false; $("#go").disabled = false; $("#stop").disabled = true; $("#impgo").disabled = false;
    }
  }

  function renderJoySteps() {
    const box = $("#steps"); box.innerHTML = ""; const r = J.run; if (!r) return;
    $("#live").hidden = false; $("#lt").textContent = r.p.name + (r.demo ? " (demo)" : "");
    r.steps.forEach((s) => box.append(h("details", { class: "joy-step" }, h("summary", {}, h("b", { text: `${LABEL[s.id]} · ${NAMES[s.provider] || "Demo"}` })), h("pre", { class: "joy-pre", text: s.out }))));
    if (J.working) box.append(h("div", { class: "joy-step" }, h("b", { text: LABEL[J.working] + "…" })));
    (r.notes || []).forEach((n) => box.append(h("p", { class: "hint", text: n })));
  }

  function showJoyResult(e) {
    J.cur = e; $("#live").hidden = false; $("#res").hidden = false; $("#fin").textContent = e.final; $("#chgbox").hidden = true;
    let ti = 0, to = 0, tot = 0;
    for (const [m, x] of Object.entries(e.usage || {})) { ti += x.inp; to += x.out; if (PRICE[m]) tot += x.inp * PRICE[m][0] / 1e6 + x.out * PRICE[m][1] / 1e6; }
    $("#usage").textContent = ti || to ? `Used ~${ti.toLocaleString()} input / ${to.toLocaleString()} output tokens${tot ? ` (~$${tot.toFixed(2)})` : ""}.` : "Demo run: no tokens used.";
    const vl = $("#vlist"); vl.innerHTML = "";
    const tail = (e.final.split(/\n##\s*Items to verify\s*\n/i)[1] || "").split(/\n##\s/)[0];
    const items = tail.split("\n").map((s) => s.replace(/^\s*[-*]\s+/, "").trim()).filter((x) => x && x.toLowerCase() !== "none");
    if (!items.length) vl.append(h("p", { class: "hint", text: "Nothing flagged." }));
    items.forEach((t) => vl.append(h("label", { class: "chk" }, h("input", { type: "checkbox" }), t)));
    const acts = $("#acts"); acts.innerHTML = "";
    const addBtn = (lbl, fn) => { const b = h("button", { type: "button", class: "btn-ghost", text: lbl }); b.onclick = fn; acts.append(b); };
    addBtn("Copy", () => navigator.clipboard?.writeText(e.final).then(() => say("Copied.")));
    addBtn("Download .md", () => download(e.name.replace(/\W+/g, "-") + ".md", "text/markdown", e.final));
    addBtn("Speak Final", () => speakText(e.final));
    addBtn("What changed", () => {
      const base = e.versions?.slice(-1)[0];
      $("#chgbox").hidden = false; $("#chg").textContent = base ? "Previous version saved before replan." : "No prior version yet.";
    });
  }

  function download(name, type, data) {
    const a = h("a", { href: URL.createObjectURL(new Blob([data], { type })), download: name });
    a.click();
  }

  function renderJoyModeLine() {
    const have = Object.keys(J.keys).filter((k) => J.keys[k]);
    $("#modeline").textContent = have.length
      ? `Writing: ${NAMES[chainFor("final")[0]] || "—"} · Drafting: ${NAMES[chainFor("options")[0]] || "—"} · Review: ${NAMES[chainFor("stress")[0]] || "—"}`
      : "Demo mode: add a free Gemini key under API keys & settings for live runs.";
  }

  function renderJoyList() {
    const ul = $("#list"); ul.innerHTML = "";
    J.hist.forEach((e) => {
      const openBtn = h("button", { type: "button", class: "btn-ghost", style: "flex:1;text-align:left", text: `${e.name} (${new Date(e.created).toLocaleDateString()})` });
      openBtn.onclick = () => { J.run = { p: e.p, steps: [], notes: [] }; $("#steps").innerHTML = ""; showJoyResult(e); };
      const delBtn = h("button", { type: "button", class: "btn-ghost btn-danger", text: "Delete" });
      delBtn.onclick = () => { J.hist = J.hist.filter((x) => x.id !== e.id); LS.set(JOY_HIST, J.hist); renderJoyList(); };
      ul.append(h("li", {}, openBtn, delBtn));
    });
  }

  // ---------------- Wire UI Events ----------------
  $("#tab-standard").onclick = () => setUiMode("standard");
  $("#tab-joy").onclick = () => setUiMode("joy");

  $("#session-select").onchange = (e) => { store.activeId = e.target.value; undoStack = []; $("#btn-undo").disabled = true; saveStore("Switched"); renderStandard(); };
  $("#btn-new-session").onclick = () => { const n = prompt("Plan name:", `Plan ${store.sessions.length + 1}`); if (!n) return; const s = newSessionObject(n.trim()); store.sessions.push(s); store.activeId = s.id; undoStack = []; $("#btn-undo").disabled = true; saveStore("Created"); renderStandard(); };
  $("#btn-dup-session").onclick = () => { const c = activeSession(); const copy = newSessionObject(`${c.name} (Copy)`, c); store.sessions.push(copy); store.activeId = copy.id; saveStore("Duplicated"); renderStandard(); };
  $("#btn-rename-session").onclick = () => { const c = activeSession(); const n = prompt("Rename:", c.name); if (!n) return; pushUndo(); c.name = n.trim(); saveStore("Renamed"); renderStandard(); };
  $("#btn-delete-session").onclick = () => { if (store.sessions.length <= 1) return alert("Keep at least one session."); const c = activeSession(); if (!confirm(`Delete "${c.name}"?`)) return; store.sessions = store.sessions.filter((s) => s.id !== c.id); store.activeId = store.sessions[0].id; undoStack = []; $("#btn-undo").disabled = true; saveStore("Deleted"); renderStandard(); };
  $("#btn-undo").onclick = undoLast;

  $("#chat-form").onsubmit = async (e) => { e.preventDefault(); const t = $("#user-input").value.trim(); if (!t) return; $("#user-input").value = ""; await runStandardTurn(t, "standard"); };
  $("#btn-alt").onclick = () => void runStandardTurn("Suggest 2 lower-risk alternatives for my plan.", "alternatives");
  $("#btn-download-ai").onclick = () => void probeAi(true);
  $("#btn-stop-ai").onclick = () => aiController?.abort();
  $("#btn-speak-toggle").onclick = () => { speakOn = !speakOn; if (!speakOn) stopSpeak(); $("#btn-speak-toggle").textContent = speakOn ? "Speak: ON" : "Speak: OFF"; };
  $("#btn-replay-speak").onclick = () => { if (lastSpokenText) speakText(lastSpokenText); };
  $("#btn-stop-speak").onclick = stopSpeak;
  $("#btn-print").onclick = () => window.print();

  $("#btn-clean").onclick = async () => {
    const el = $("#user-input"), t = el.value.trim(); if (!t) return;
    try {
      if (globalThis.Proofreader?.create) { const pr = await globalThis.Proofreader.create(); const r = await pr.proofread(t); el.value = r?.correctedInput || t; pr.destroy?.(); }
      else if (globalThis.Rewriter?.create) { const rw = await globalThis.Rewriter.create({ tone: "as-is", length: "shorter" }); el.value = await rw.rewrite(t); rw.destroy?.(); }
    } catch {}
  };

  $("#btn-summarize").onclick = async () => {
    const sess = activeSession();
    const transcript = sess.messages.map((m) => `${m.role}: ${m.text}`).join("\n");
    if (!globalThis.Summarizer?.create) return;
    try {
      const sum = await globalThis.Summarizer.create({ type: "key-points", length: "short" });
      const out = await sum.summarize(transcript); sum.destroy?.();
      pushUndo(); sess.messages.push({ role: "agent", text: out }); saveStore("Summarized"); renderStandard(); speakText(out);
    } catch {}
  };

  $("#btn-export").onclick = () => download("diamond-freedom-sessions.json", "application/json", JSON.stringify(store, null, 2));
  $("#input-import").onchange = (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => { try { const p = JSON.parse(String(r.result)); if (!p?.sessions?.length) throw 0; store = p; undoStack = []; $("#btn-undo").disabled = true; saveStore("Imported"); renderStandard(); } catch { say("Invalid JSON backup."); } };
    r.readAsText(f); e.target.value = "";
  };

  const SR = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
  if (SR) {
    $("#btn-voice").hidden = false;
    $("#btn-voice").onclick = () => {
      stopSpeak();
      const rec = new SR(); rec.lang = "en-IN";
      if ("processLocally" in rec) rec.processLocally = true;
      rec.onresult = (ev) => { const t = ev.results?.[0]?.[0]?.transcript || ""; if (t) $("#user-input").value = `${$("#user-input").value} ${t}`.trim(); };
      rec.start();
    };
  }

  // Joy keys & form setup
  const keyInputs = {};
  KEYFIELDS.forEach(([k, t, url]) => {
    const inp = h("input", { type: "password", autocomplete: "off", placeholder: "Paste key", value: J.keys[k] || "" });
    keyInputs[k] = inp;
    $("#keyfields").append(h("label", { class: "joy-label" }, h("span", {}, t + " ", url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: "Get key" }) : ""), inp));
  });
  $("#quality").value = J.cfg.quality || "balanced"; $("#nods").checked = !!J.cfg.noDs;
  const readJoyKeys = () => { J.keys = {}; Object.keys(keyInputs).forEach((k) => { const v = keyInputs[k].value.trim(); if (v) J.keys[k] = v; }); J.cfg = { quality: $("#quality").value, noDs: $("#nods").checked }; };
  $("#savekeys").onclick = () => { readJoyKeys(); LS.set(JOY_KEYS, J.keys); LS.set(JOY_CFG, J.cfg); renderJoyModeLine(); $("#testout").textContent = "Saved in this browser."; };
  $("#clearkeys").onclick = () => { Object.values(keyInputs).forEach((i) => (i.value = "")); J.keys = {}; LS.del(JOY_KEYS); renderJoyModeLine(); $("#testout").textContent = "Keys cleared."; };
  $("#testkeys").onclick = async () => {
    readJoyKeys(); const out = $("#testout"); out.innerHTML = "";
    for (const p of Object.keys(J.keys)) {
      const row = h("div", { text: `${NAMES[p]}: testing…` }); out.append(row);
      const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 15000);
      try { await rawCall(p, modelOf(p), SYSTEM, "Reply OK.", ac.signal); row.textContent = `${NAMES[p]}: works`; row.className = "good"; }
      catch (e) { row.textContent = `${NAMES[p]}: failed (${shortErr(e)})`; row.className = "err"; }
      clearTimeout(tm);
    }
  };

  const NEEDS = [["facts", "Current facts"], ["code", "Code"], ["office", "Docs/sheets"], ["math", "Math/finance"], ["people", "Customers/ops"]];
  $("#needs").append(...NEEDS.map(([v, t]) => h("label", { class: "chk" }, h("input", { type: "checkbox", value: v }), t)));
  const TPL = [
    ["Pick a template…", "", "", "", []],
    ["Business plan", "Business plan", "Market, pricing, operations, risks, and 12-month forecast.", "Business or startup", ["facts", "math"]],
    ["Project proposal", "Project proposal", "Scope, timeline, budget, and risks.", "Business or startup", ["facts", "office"]],
    ["Hiring plan", "Hiring plan", "Roles, interview flow, timeline, and budget.", "Business or startup", ["people", "math"]]
  ];
  $("#tpl").append(...TPL.map((t, i) => h("option", { value: i, text: t[0] })));
  $("#tpl").onchange = () => { const t = TPL[+$("#tpl").value]; if (!t[1]) return; $("#joy-name").value = t[1]; $("#joy-goal").value = t[2]; $("#type").value = t[3]; };
  $("#profile").value = LS.get(JOY_PROFILE, "");
  $("#profile").onchange = () => LS.set(JOY_PROFILE, $("#profile").value);

  $("#joy-sync-session").onclick = () => {
    const sess = activeSession();
    const latestReport = (J.cur && J.cur.final) || (J.hist[0] && J.hist[0].final) || "";
    const extracted = extractTargetsFromJoyReport(latestReport);

    const mergedSlots = { ...sess.slots };
    if (extracted.budget_inr) mergedSlots.budget_inr = extracted.budget_inr;
    if (extracted.daily_orders) mergedSlots.daily_orders = extracted.daily_orders;
    if (extracted.location) mergedSlots.location = extracted.location;
    if (extracted.launch_window) mergedSlots.launch_window = extracted.launch_window;

    $("#joy-name").value = sess.name;
    $("#joy-goal").value = `Build and validate ${sess.name} with slots: ${JSON.stringify(mergedSlots)}`;
    $("#type").value = "Business or startup";

    const hasUpdates = Boolean(
      extracted.budget_inr || extracted.daily_orders || extracted.location || extracted.launch_window
    );
    if (hasUpdates) {
      pushUndo();
      if (extracted.budget_inr) sess.slots.budget_inr = extracted.budget_inr;
      if (extracted.daily_orders) sess.slots.daily_orders = extracted.daily_orders;
      if (extracted.location) sess.slots.location = extracted.location;
      if (extracted.launch_window) sess.slots.launch_window = extracted.launch_window;
      compileMath(sess);
      saveStore("Synced from Joy report");
      renderStandard();
    }

    const found = [];
    if (extracted.location) found.push(`location ${extracted.location}`);
    if (extracted.launch_window) found.push(`launch ${extracted.launch_window}`);
    if (extracted.budget_inr) found.push(`budget ₹${extracted.budget_inr.toLocaleString("en-IN")}`);
    if (extracted.daily_orders) found.push(`${extracted.daily_orders} orders/day`);

    say(
      found.length
        ? `Imported ${sess.name} + extracted ${found.join(", ")} from the finished Joy report.`
        : `Imported ${sess.name} (no new targets found in the Joy report).`
    );
  };

  $("#joy-app").onsubmit = async (ev) => {
    ev.preventDefault(); if (J.busy) return; say(""); readJoyKeys();
    const fl = [...$("#files").files];
    const docText = (await Promise.all(fl.slice(0, 3).map((f) => f.text().then((txt) => `--- ${f.name} ---\n${txt}`)))).join("\n\n") + ($("#doctext").value ? "\n\n" + $("#doctext").value : "");
    const p = {
      name: $("#joy-name").value.trim(), goal: $("#joy-goal").value.trim(), type: $("#type").value,
      aud: $("#aud").value.trim(), con: $("#con").value.trim(),
      needs: [...document.querySelectorAll("#needs input:checked")].map((i) => i.value),
      rounds: +$("#rounds").value, profile: $("#profile").value.trim(), docText: docText.slice(0, 100000)
    };
    const r = { id: Date.now().toString(36), created: Date.now(), p, brief: baseBrief(p), steps: [], research: "", work: "", lastCrit: "", usage: {}, notes: [], status: "running", demo: !Object.keys(J.keys).length };
    $("#res").hidden = true; advanceJoy(r);
  };

  $("#stop").onclick = () => J.abort?.abort();
  $("#resgo").onclick = () => { const r = LS.get(JOY_RUN, null); if (r && !J.busy) { r.status = "running"; readJoyKeys(); advanceJoy(r); } };
  $("#resdel").onclick = () => { LS.del(JOY_RUN); $("#resume").hidden = true; };
  $("#expall").onclick = () => download("dwdmanagementjoy-projects.json", "application/json", JSON.stringify(J.hist, null, 2));
  $("#delall").onclick = () => { if (confirm("Delete all saved Joy projects?")) { J.hist = []; LS.del(JOY_HIST); renderJoyList(); } };

  $("#impgo").onclick = async () => {
    const t = $("#imp").value.trim(); if (!t || !J.cur || J.busy) return;
    J.run = { p: J.cur.p, steps: [], usage: J.cur.usage }; J.busy = true; J.abort = new AbortController(); say("Replanning…");
    try {
      const res = await callJoyModel("improve", `Revise and replan this deliverable:\n${J.cur.final}\n\nRequest: ${t}`);
      J.cur.versions = (J.cur.versions || []).concat(J.cur.final).slice(-5);
      J.cur.final = res.text; J.cur.refines = (J.cur.refines || 0) + 1; LS.set(JOY_HIST, J.hist);
      $("#imp").value = ""; say(""); showJoyResult(J.cur); speakText("Updated the plan.");
    } catch (e) { say(shortErr(e)); } finally { J.busy = false; }
  };

  if ("speechSynthesis" in window) { populateVoices(); window.speechSynthesis.onvoiceschanged = populateVoices; }
  const un = LS.get(JOY_RUN, null);
  if (un && un.status !== "done") { J.run = un; $("#resume").hidden = false; renderJoySteps(); }
  setUiMode(store.uiMode);
  renderStandard(); renderJoyList(); renderJoyModeLine();
  void probeAi(false);
})();
