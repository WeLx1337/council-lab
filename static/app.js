import {
  GROQ_MODELS,
  UnifiedAIEngine,
  WEBLLM_MODELS,
  detectWebGPUSupport,
} from "./aiEngine.js";
import { I18N, TOUR_STEPS } from "./i18n.js";
import {
  buildAiArchitectPrompt,
  buildArenaJudgePrompt,
  buildArenaVerdictPrompt,
  buildContentsForVoice,
  buildFollowUpConfig,
  buildSystemInstruction,
  buildVerdictPrompt,
  getLengthRuleText,
} from "./prompts.js";
import {
  appendFollowUpItem,
  closeModal,
  getVoicesConfig,
  openModal,
  renderArena,
  renderArenaProgress,
  renderLive,
  renderPersonaCards,
  renderTemplatesUI,
  renderTranscript,
  renderVerdict,
  renderVoiceStrip,
  setFollowupTyping,
  switchTab,
  syncPersonasFromDom,
  updateCharCount,
} from "./render.js";
import { exportVerdictPngCard } from "./shareCard.js";
import {
  $,
  ENABLE_SECONDARY_PACKS,
  ENABLE_WEBGPU,
  LS_BRAND,
  LS_CLOUD_PROV,
  LS_ENGINE_MODE,
  LS_GROQ_KEY,
  LS_HERO_DISMISSED,
  LS_KEY,
  LS_LANG,
  LS_LICENSE,
  LS_METRICS,
  LS_RUNS,
  LS_SIMPLE_MODE,
  LS_SUB_TOKEN,
  LS_TEMPLATE,
  LS_THEME,
  LS_TRIAL_TOKEN,
  LS_TUTORIAL,
  esc,
  getLocalRuns,
  safeStorageGet,
  safeStorageRemove,
  safeStorageSet,
  saveLocalRuns,
  sleep,
  state,
  t,
} from "./state.js";
import { ARCHETYPES, archById, templateById } from "./templates.js";

(() => {
  "use strict";

  const MAX_SHARE_HASH_LEN = 8000;
  const engine = new UnifiedAIEngine();

  function trackMetric(event) {
    try {
      const m = JSON.parse(safeStorageGet(LS_METRICS, "{}"));
      m[event] = (m[event] || 0) + 1;
      safeStorageSet(LS_METRICS, JSON.stringify(m));
    } catch {
      // ignore storage errors
    }
    if (state.backendAvailable) {
      fetch("/api/metrics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event }),
      }).catch(() => {});
    }
  }

  async function copyToClipboard(text, btnEl, successKey = "copied") {
    try {
      await navigator.clipboard.writeText(text);
      if (btnEl) {
        const prev = btnEl.textContent;
        btnEl.textContent = t(successKey);
        setTimeout(() => {
          btnEl.textContent = prev;
        }, 1500);
      }
      return true;
    } catch {
      showError(t("clipboardFail"));
      return false;
    }
  }

  function updateAdvancedSummaryBadge() {
    const badge = $("advancedSummaryBadge");
    if (badge) {
      badge.textContent = `${state.personas.length} ${t("personasWord")} · ${getMaxTurns()} ${t("turnsWord")}`;
    }
  }

  function setAdvancedExpanded(expanded) {
    const wrap = $("advancedControlsWrap");
    const btn = $("btnToggleAdvanced");
    if (!wrap || !btn) return;
    wrap.classList.toggle("hidden", !expanded);
    btn.setAttribute("aria-expanded", expanded ? "true" : "false");
    const lbl = btn.querySelector("[data-i18n]");
    if (lbl) {
      lbl.setAttribute("data-i18n", expanded ? "hideAdvancedBtn" : "showAdvancedBtn");
      lbl.textContent = t(expanded ? "hideAdvancedBtn" : "showAdvancedBtn");
    }
    safeStorageSet(LS_SIMPLE_MODE, expanded ? "1" : "0");
    updateAdvancedSummaryBadge();
  }

  function encodeShareBrief(verdict, topic) {
    const payload = {
      topic: String(topic || "").slice(0, 220),
      brand: state.whiteLabel || "Council Lab",
      v: {
        headline: verdict.headline || "",
        finalDecision: verdict.finalDecision || "",
        winnerReason: verdict.winnerReason || "",
        dominance: (verdict.dominance || []).slice(0, 6),
        upsides: (verdict.upsides || []).slice(0, 4),
        risks: (verdict.risks || []).slice(0, 4),
        nextSteps: (verdict.nextSteps || []).slice(0, 4),
        bestQuote: verdict.bestQuote || "",
      },
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    let bin = "";
    bytes.forEach((b) => {
      bin += String.fromCharCode(b);
    });
    const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${window.location.origin}${window.location.pathname}#brief=${b64}`;
  }

  function loadSharedBriefFromHash() {
    const h = window.location.hash || "";
    if (!h.startsWith("#brief=") || h.length > MAX_SHARE_HASH_LEN) return false;
    try {
      let b64 = h.slice(7).replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const data = JSON.parse(new TextDecoder().decode(bytes));
      if (!data?.v?.headline) return false;
      if (data.topic) {
        $("triggerInput").value = String(data.topic).slice(0, 2000);
        updateCharCount();
      }
      state.verdict = {
        blindSpots: [],
        weirdSparks: [],
        ...data.v,
      };
      state.messages = [];
      state.followUps = [];
      state.isSharedBrief = true;
      state.isSampleDemo = false;
      renderVerdict();
      switchTab("verdict");
      setStatus("done");
      return true;
    } catch {
      return false;
    }
  }

  function clearSampleOrSharedState() {
    state.isSampleDemo = false;
    state.isSharedBrief = false;
    if (window.location.hash.startsWith("#brief=")) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    state.messages = [];
    state.verdict = null;
    state.followUps = [];
    renderLive();
    renderVerdict();
    switchTab("live");
    setStatus("idle");
    $("triggerInput").value = "";
    updateCharCount();
    $("triggerInput").focus();
  }

  function runInstantSampleDemo() {
    if (state.loopActive) return;
    trackMetric("sample_watched");
    state.stopRequested = true;
    state.isSharedBrief = false;
    loadTemplate("startup", { overwritePrompt: false });
    state.isSampleDemo = true;
    const isAr = state.lang === "ar";
    const sampleTopic = isAr
      ? "معي ١٥ ألف ريال: أفتح متجر إلكتروني لمنتج متخصص على سلة في السعودية، ولا أبدأ بتقديم خدمات رقمية بدون رأس مال؟"
      : "With 15,000 SAR saved: should I launch a niche e-commerce store on Salla in Saudi Arabia, or start a zero-capital digital service agency?";
    $("triggerInput").value = sampleTopic;
    updateCharCount();

    const p = state.personas;
    state.messages = isAr
      ? [
          { kind: "voice", turn: 1, voiceIdx: 0, voiceName: p[0]?.name || "المستثمر", archName: p[0]?.archName || "مستثمر صريح", model: "Sample", text: "اسمعني بصراحة: ١٥ ألف ريال في التجارة الإلكترونية تطير بسرعة على البضاعة وتكاليف الإعلانات في تيك توك وسناب قبل ما تفهم السوق. الخدمات الرقمية تدخل لك كاش صافي من أول أسبوع.", latencyMs: 120 },
          { kind: "voice", turn: 2, voiceIdx: 1, voiceName: p[1]?.name || "الزبون", archName: p[1]?.archName || "الزبون العادي", model: "Sample", text: "كعميل في السعودية، لو فتحت متجر جديد بدون تقييمات أو ضمان واضح ومرتجع سهل بتردد أشتري منك—إلا إذا منتجك يحل مشكلة فعلية ما ألقاها في أمازون ونون.", latencyMs: 140 },
          { kind: "voice", turn: 3, voiceIdx: 2, voiceName: p[2]?.name || "خبير الانتشار", archName: p[2]?.archName || "فاهم في الانتشار", model: "Sample", text: "تقدر تجمع الميزتين بذكاء: ابدأ خدمة رقمية تجيب لك دخل وتكبر منها رأس مالك إلى ٤٠ ألف، وبنفس الوقت اختبر طلب المتجر بصفحة هبوط وإعلان بـ ٥٠٠ ريال بس!", latencyMs: 110 },
          { kind: "voice", turn: 4, voiceIdx: 3, voiceName: p[3]?.name || "المطور", archName: p[3]?.archName || "مطور عملي", model: "Sample", text: "أهم شي لا تصرف ولا ريال على برمجة أو مستودع الحين. سواء سلة أو خدمة، تقدر تطلع بباقة جاهزة خلال ٤٨ ساعة وتقيس الطلب الحقيقي بالريال قبل الالتزام.", latencyMs: 130 },
        ]
      : [
          { kind: "voice", turn: 1, voiceIdx: 0, voiceName: p[0]?.name || "Skeptical VC", archName: p[0]?.archName || "Skeptical VC", model: "Sample", text: "15,000 SAR burns fast in e-commerce across inventory, Salla fees, and Snapchat/TikTok ad testing. A service business gives you immediate positive cashflow.", latencyMs: 120 },
          { kind: "voice", turn: 2, voiceIdx: 1, voiceName: p[1]?.name || "Customer", archName: p[1]?.archName || "Target Customer", model: "Sample", text: "As a buyer, why would I trust a brand-new store over Amazon or Noon unless your product solves a very specific local gap with fast Apple Pay/Mada checkout?", latencyMs: 140 },
          { kind: "voice", turn: 3, voiceIdx: 2, voiceName: p[2]?.name || "Growth", archName: p[2]?.archName || "Growth Strategist", model: "Sample", text: "Run a hybrid play: launch the service to generate cashflow first, and test e-commerce demand using a 500 SAR ad pre-order test before buying inventory.", latencyMs: 110 },
          { kind: "voice", turn: 4, voiceIdx: 3, voiceName: p[3]?.name || "Builder", archName: p[3]?.archName || "Pragmatic Builder", model: "Sample", text: "Keep burn near zero in week one—ship a clean Salla landing test or service offer in 48 hours and let real paid orders decide.", latencyMs: 130 },
        ];

    state.verdict = isAr
      ? {
          headline: "ابدأ بالخدمات لتمويل المتجر واختبر الطلب بـ ٥٠٠ ريال",
          finalDecision: "لا ترمِ الـ ١٥ ألف ريال في بضاعة ومخزون من أول يوم. ابدأ بخدمة رقمية تجيب لك دخلاً شهرياً سريعاً، وبالتوازي اختبر فكرة المتجر بإعلان تجريبي بـ ٥٠٠ ريال على سلة قبل الشراء بالجملة.",
          dominance: [
            { voice: p[0]?.name || "المستثمر", percent: 32 },
            { voice: p[1]?.name || "الزبون", percent: 26 },
            { voice: p[2]?.name || "خبير الانتشار", percent: 24 },
            { voice: p[3]?.name || "المطور", percent: 18 },
          ],
          winnerReason: "المجلس أجمع إن حماية الكاش في البداية وإثبات الطلب قبل شراء البضاعة يضاعف فرص النجاح.",
          upsides: ["تحافظ على الـ ١٥ ألف ريال كاحتياط أمان بدل حرقها بالإعلانات", "تدخل سيولة سريعة من أول شهر عبر الخدمة الرقمية", "تتأكد من سعر المنتج وتكلفة الاستحواذ الفعلية في السوق السعودي قبل التوسع"],
          risks: ["شراء كمية بضاعة من الصين أو محلياً قبل تجربة الإعلانات قد يجمد رأس مالك", "تشتيت تركيزك بين الخدمة والمتجر بنفس الأسبوع يبطئ النتائج"],
          nextSteps: ["اختر خدمة واحدة مطلوبة لأصحاب المتاجر أو الشركات الصغيرة واعرضها بباقة واضحة", "خصص ٥٠٠ ريال فقط لاختبار منتج واحد على سلة ومعرفة تكلفة الطلب", "لا تطلب كمية مخزون كبيرة إلا بعد تحقيق ١٥ طلبية حقيقية بهامش ربح صافي واضح"],
          bestQuote: "الـ ١٥ ألف ريال تشتري لك وقت وتجربة ذكية—لا تحرقها على مخزون قبل ما تشوف زبوناً يدفع.",
          blindSpots: [{ title: "تكلفة الإعلانات والاسترجاع", detail: "كثير ينسى يحسب نسبة المرتجع وعمولة الدفع (مدى/تابي) ضمن هامش الربح." }],
          weirdSparks: [{ title: "اجمع بين المسارين", detail: "لو قدمت خدمة لأصحاب متاجر سلة، بتفهم السوق من جوا وتكتشف أكثر منتج عليه طلب." }],
        }
      : {
          headline: "Cashflow via Services First + 500 SAR Store Validation",
          finalDecision: "Keep your 15,000 SAR out of upfront inventory. Launch a lean service offer for fast revenue while spending max 500 SAR to test real customer demand for your e-commerce product.",
          dominance: [
            { voice: p[0]?.name || "Skeptical VC", percent: 32 },
            { voice: p[1]?.name || "Customer", percent: 26 },
            { voice: p[2]?.name || "Growth", percent: 24 },
            { voice: p[3]?.name || "Builder", percent: 18 },
          ],
          winnerReason: "Protecting initial capital while validating actual acquisition cost won consensus across all four perspectives.",
          upsides: ["Protects your 15,000 SAR runway from early ad-spend burn", "Generates immediate weekly cashflow from services", "Proves true Saudi CAC and checkout conversion before bulk orders"],
          risks: ["Buying inventory upfront risks dead stock if CPA exceeds margin", "Splitting focus without strict weekly milestones slows execution"],
          nextSteps: ["Package one clear B2B service and pitch 10 local businesses this week", "Run a 500 SAR validation test for 1 hero product before ordering bulk stock", "Factor payment fees, shipping, and return rates into net margin upfront"],
          bestQuote: "15,000 SAR buys you smart experiments—never lock it into inventory before real buyers pay.",
          blindSpots: [{ title: "Hidden Fulfillment Costs", detail: "Include shipping, return rates, and BNPL/payment fees in unit economics." }],
          weirdSparks: [{ title: "Turn Clients into Market Research", detail: "Serving local store owners reveals exact product gaps before you stock anything." }],
        };
    state.followUps = [];
    renderLive();
    renderVerdict();
    setStatus("done");
    switchTab("verdict");
  }

  function getAiLanguage() {
    const val = $("aiLangSelect").value;
    return val === "match" ? state.lang : val;
  }

  function getEngineApiConfig(extra = {}) {
    return {
      geminiKey: state.apiKey.trim(),
      groqKey: state.groqKey.trim(),
      subscriptionToken: state.subscriptionToken.trim(),
      trialToken: (state.trial?.token || "").trim(),
      licenseKey: state.licenseKey.trim(),
      templateId: extra.templateId ?? state.templateId,
      feature: extra.feature ?? (templateById(state.templateId).pro ? "pro_pack" : ""),
      cloudProvider: $("cloudProviderSelect")?.value || state.cloudProvider || "gemini",
      groqModel: $("groqModelSelect")?.value || GROQ_MODELS[0].id,
      groqEndpoint: $("groqEndpointInput")?.value.trim(),
      batchedGeminiModel: $("batchedGeminiModelSelect")?.value || "gemini-2.5-flash-lite",
    };
  }

  function isWhitelabelAllowed() {
    if (!state.proGateEnabled) return true;
    if (state.licenseKey && state.proUnlocked) return true;
    return Boolean(state.subscription?.active && state.subscription?.isWhitelabel);
  }

  function getRunAuthHeaders(extra = {}) {
    const headers = { ...extra };
    if (state.subscriptionToken) headers["X-Subscription-Token"] = state.subscriptionToken;
    else if (state.trial?.token) headers["X-Trial-Token"] = state.trial.token;
    return headers;
  }

  function updateTrialUI() {
    const tr = state.trial || {};
    const cfg = getEngineApiConfig();
    const hasOwnKey = cfg.cloudProvider === "groq" ? Boolean(cfg.groqKey) : Boolean(cfg.geminiKey);
    const isSub = Boolean(state.subscription?.active && state.subscriptionToken);
    const pill = $("trialHeaderPill");
    const heroBtn = $("btnQuickStartFree");
    const startBtn = $("btnStart");
    const heroTitle = $("heroTitleText");
    const heroStatus = $("trialHeroStatus");
    const rem = tr.sessionsRemaining ?? 0;
    const total = tr.sessionsTotal ?? 2;
    const subCredits = state.subscription?.creditsBalance ?? state.subscription?.remaining ?? 0;
    const isAr = state.lang === "ar";
    const isLocalWebllm = ENABLE_WEBGPU && state.engineMode === "browser-webllm";

    if (hasOwnKey || isSub || isLocalWebllm) {
      if (pill) {
        pill.className = "trial-pill";
        pill.textContent = isSub
          ? isAr
            ? `✨ ${subCredits} نقطة`
            : `✨ ${subCredits} Credits`
          : isLocalWebllm
          ? isAr
            ? "🧠 ذكاء محلي"
            : "🧠 Local AI"
          : isAr
          ? "🔑 مفتاحك مفعل"
          : "🔑 BYOK Active";
      }
      if (heroTitle) heroTitle.textContent = tr.enabled ? t("heroTitle") : t("heroTitleByok");
      if (heroBtn) {
        heroBtn.classList.remove("hidden");
        heroBtn.textContent = t("startBtn");
      }
      if (startBtn) startBtn.textContent = t("startBtn");
      if (heroStatus) heroStatus.textContent = tr.enabled ? t("heroSub") : t("heroSubByok");
      updateKeyStatusUI();
      return;
    }

    if (!tr.enabled) {
      if (pill) pill.classList.add("hidden");
      if (heroBtn) heroBtn.classList.add("hidden");
      if (heroTitle) heroTitle.textContent = t("heroTitleByok");
      if (heroStatus) heroStatus.textContent = t("heroSubByok");
      if (startBtn) startBtn.textContent = t("startBtn");
      updateKeyStatusUI();
      return;
    }
    if (heroTitle) heroTitle.textContent = t("heroTitle");

    const freeCtaText =
      rem > 0
        ? isAr
          ? `⚡ ابدأ جلسة مجانية (${rem}/${total})`
          : `⚡ Start Free Session (${rem}/${total})`
        : isAr
        ? "🔑 أضف مفتاحك أو اشحن رصيداً"
        : "🔑 Add Key or Get Credits";

    if (pill) {
      pill.classList.remove("hidden");
      pill.className = `trial-pill ${rem > 0 ? "" : "trial-empty"}`;
      pill.textContent = isAr ? `🎁 ${rem}/${total} مجانية` : `🎁 ${rem}/${total} Free`;
    }
    if (heroBtn) {
      heroBtn.classList.remove("hidden");
      heroBtn.textContent = freeCtaText;
    }
    if (startBtn) {
      startBtn.textContent = rem > 0 ? freeCtaText : t("startBtn");
    }
    if (heroStatus) {
      heroStatus.textContent =
        rem > 0
          ? isAr
            ? `متبقي لك ${rem} من ${total} جلسات مجانية على السيرفر بدون مفاتيح API.`
            : `${rem} of ${total} free server sessions ready — zero API keys needed.`
          : t("trialUsedUpMsg");
    }
    updateKeyStatusUI();
  }

  function isProLocked() {
    return state.proGateEnabled && !state.proUnlocked;
  }

  function updateSubscriptionUI() {
    const sub = state.subscription || {};
    const isSub = Boolean(sub.active && state.subscriptionToken);
    const credits = sub.creditsBalance ?? sub.remaining ?? 0;
    const isAr = state.lang === "ar";
    $("subBadgePill").textContent = isSub
      ? isAr
        ? `✨ مفعل · ${credits} نقطة`
        : `✨ Active · ${credits} credits`
      : isAr
      ? "مجاني / مفتاحك"
      : "Free / BYOK";
    $("btnProModal").textContent = isSub
      ? isAr
        ? `💎 ${credits} نقطة`
        : `💎 ${credits} Credits`
      : t("proBtn");
    const showCommercialBtn = Boolean(
      isSub ||
        state.proGateEnabled ||
        sub.checkoutUrl ||
        sub.starterPackUrl ||
        sub.founderPackUrl ||
        sub.allowDemoSubscribe
    );
    $("btnProModal").classList.toggle("hidden", !showCommercialBtn);
    $("btnLogoutSub").classList.toggle("hidden", !isSub);
    $("btnDemoSubscribe").classList.toggle("hidden", isSub || !sub.allowDemoSubscribe);
    if ($("btnStarterCheckout")) {
      if (sub.starterPackUrl) {
        $("btnStarterCheckout").href = sub.starterPackUrl;
        $("btnStarterCheckout").classList.remove("hidden");
      } else {
        $("btnStarterCheckout").classList.add("hidden");
      }
    }
    if ($("btnFounderCheckout")) {
      if (sub.founderPackUrl) {
        $("btnFounderCheckout").href = sub.founderPackUrl;
        $("btnFounderCheckout").classList.remove("hidden");
      } else {
        $("btnFounderCheckout").classList.add("hidden");
      }
    }
    if (sub.checkoutUrl && !isSub && !sub.starterPackUrl && !sub.founderPackUrl) {
      $("btnSubCheckout").href = sub.checkoutUrl;
      $("btnSubCheckout").classList.remove("hidden");
    } else {
      $("btnSubCheckout").classList.add("hidden");
    }
    if ($("whiteLabelFieldWrap")) {
      $("whiteLabelFieldWrap").classList.toggle("hidden", !isWhitelabelAllowed());
    }
    updateKeyStatusUI();
  }

  function syncDrawerVisibility() {
    const isWebllm = ENABLE_WEBGPU && state.engineMode === "browser-webllm";
    $("webllmModelWrap")?.classList.toggle("hidden", !isWebllm);
    const isGroq = $("cloudProviderSelect").value === "groq";
    $("geminiKeyWrap").classList.toggle("hidden", isGroq);
    $("batchedGeminiWrap").classList.toggle("hidden", isGroq);
    $("groqKeyWrap").classList.toggle("hidden", !isGroq);
    $("groqModelWrap").classList.toggle("hidden", !isGroq);
    $("groqUrlWrap").classList.toggle("hidden", !isGroq);
  }

  function setWebllmProgress(show, progress = 0, text = "") {
    const banner = $("webllmProgressBanner");
    banner.classList.toggle("hidden", !show);
    if (!show) return;
    const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
    $("webllmProgressBar").style.width = `${pct}%`;
    $("webllmProgressPct").textContent = `${pct}%`;
    $("webllmProgressText").textContent = text;
  }

  function applyTheme(theme) {
    state.theme = theme;
    safeStorageSet(LS_THEME, theme);
    document.documentElement.setAttribute("data-theme", theme);
    $("btnThemeToggle").textContent = theme === "dark" ? t("themeLight") : t("themeDark");
  }

  function openProModal(reasonMsg = "") {
    trackMetric("pro_modal_opened");
    $("whiteLabelInput").value = state.whiteLabel;
    $("licenseKeyInput").value = state.licenseKey;
    const statusText = !state.proGateEnabled
      ? t("proPreviewOpen")
      : state.proUnlocked
      ? t("proUnlockedMsg")
      : reasonMsg || t("proLockedMsg");
    $("proStatusText").textContent = statusText;
    updateSubscriptionUI();
    openModal($("proModal"));
  }

  function loadTemplate(templateId, { overwritePrompt = true } = {}) {
    const tpl = templateById(templateId);
    if (tpl.pro && isProLocked()) {
      openProModal(t("proLockedMsg"));
      return;
    }
    state.templateId = tpl.id;
    state.isSampleDemo = false;
    safeStorageSet(LS_TEMPLATE, tpl.id);

    const lang = state.lang;
    state.personas = tpl.personas.map((p, idx) => {
      const arch = archById(p.archId);
      const name = p.customName ? p.customName[lang] : arch[lang].defaultName;
      return {
        idx,
        archId: arch.id,
        name,
        desc: arch[lang].desc,
        model: "gemini-2.5-flash-lite",
      };
    });

    $("humanIllusionToggle").checked = Boolean(tpl.humanIllusion);
    $("contextInput").value = tpl[lang].frame;

    if (overwritePrompt) {
      $("triggerInput").value = tpl[lang].starters[0]?.text || "";
      updateCharCount();
    }

    renderTemplatesUI();
    renderPersonaCards(updateAdvancedSummaryBadge);
    if (tpl.id === "custom") {
      setAdvancedExpanded(true);
    }
  }

  function applyLanguage(lang, { resetTemplateTexts = false } = {}) {
    state.lang = lang;
    safeStorageSet(LS_LANG, lang);
    document.documentElement.setAttribute("lang", lang);
    document.documentElement.setAttribute("dir", lang === "ar" ? "rtl" : "ltr");

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-ph]").forEach((el) => {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph")));
    });
    $("btnLangToggle").textContent = t("langSwitch");
    $("btnThemeToggle").textContent = state.theme === "dark" ? t("themeLight") : t("themeDark");
    $("gpuBadge").textContent = state.webgpuSupported ? t("gpuReady") : t("gpuFallback");

    if (resetTemplateTexts && state.messages.length === 0) {
      loadTemplate(state.templateId, { overwritePrompt: true });
    } else {
      renderTemplatesUI();
      renderPersonaCards(updateAdvancedSummaryBadge);
    }

    updateKeyStatusUI();
    updateTrialUI();
    renderVoiceStrip();
    renderLive({ incremental: false });
    renderVerdict();
    renderArena();
    refreshRuns();
    setStatus(state.status);
    if (!$("tutorialModal").classList.contains("hidden")) renderTutorialStep();
  }

  function updateKeyStatusUI() {
    const dot = $("keyDot");
    const hint = $("keyModeHint");
    if (state.subscription?.active && state.subscriptionToken) {
      dot.className = "dot dot-ok";
      hint.textContent =
        state.lang === "ar"
          ? `(اشتراكك السحابي شغال: باقي ${state.subscription.remaining} رصيد — بدون مفتاح API)`
          : `(Cloud Subscription active: ${state.subscription.remaining} credits left — no API key needed)`;
    } else if (state.engineMode === "browser-webllm" || state.apiKey || state.groqKey) {
      dot.className = "dot dot-ok";
      hint.textContent = state.apiKey ? t("browserKeyHint") : t("serverKeyHint");
    } else if (state.backendAvailable && state.hasServerKey) {
      dot.className = "dot dot-ok";
      hint.textContent = t("serverKeyHint");
    } else if (!state.backendAvailable) {
      dot.className = "dot dot-warn";
      hint.textContent = t("staticKeyHint");
    } else {
      dot.className = "dot dot-warn";
      hint.textContent = t("needKeyHint");
    }
  }

  function populateEngineDropdowns() {
    $("webllmModelSelect").innerHTML = WEBLLM_MODELS.map(
      (m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`
    ).join("");
    $("groqModelSelect").innerHTML = GROQ_MODELS.map(
      (m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`
    ).join("");
    $("batchedGeminiModelSelect").innerHTML = state.models
      .map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`)
      .join("");
  }

  function getMaxTurns() {
    const n = parseInt($("maxTurnsInput").value, 10);
    return Number.isFinite(n) ? Math.max(4, Math.min(40, n)) : 12;
  }

  function voiceTurnCount() {
    return state.messages.filter((m) => m.kind !== "twist").length;
  }

  function clearTourHighlight() {
    document.querySelectorAll(".tour-highlight").forEach((el) => el.classList.remove("tour-highlight"));
    $("tourSpotlight")?.classList.add("hidden");
  }

  function positionTourPopover(targetEl) {
    const popover = $("tutorialModal");
    const spotlight = $("tourSpotlight");
    if (!popover || popover.classList.contains("hidden")) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;

    if (!targetEl) {
      spotlight.classList.add("hidden");
      popover.style.left = `${Math.max(margin, (vw - popover.offsetWidth) / 2)}px`;
      popover.style.top = `${Math.max(margin, (vh - popover.offsetHeight) / 2)}px`;
      return;
    }

    const r = targetEl.getBoundingClientRect();
    const pad = 6;
    spotlight.style.left = `${Math.max(2, r.left - pad)}px`;
    spotlight.style.top = `${Math.max(2, r.top - pad)}px`;
    spotlight.style.width = `${Math.min(vw - 4, r.width + pad * 2)}px`;
    spotlight.style.height = `${Math.min(vh - 4, r.height + pad * 2)}px`;
    spotlight.classList.remove("hidden");

    const pw = popover.offsetWidth || 380;
    const ph = popover.offsetHeight || 240;
    const gap = 14;
    let left = margin;
    let top = margin;

    if (vw - r.right >= pw + gap + margin) {
      left = r.right + gap;
      top = Math.min(vh - ph - margin, Math.max(margin, r.top));
    } else if (r.left >= pw + gap + margin) {
      left = r.left - pw - gap;
      top = Math.min(vh - ph - margin, Math.max(margin, r.top));
    } else if (vh - r.bottom >= ph + gap + margin) {
      left = Math.min(vw - pw - margin, Math.max(margin, r.left));
      top = r.bottom + gap;
    } else if (r.top >= ph + gap + margin) {
      left = Math.min(vw - pw - margin, Math.max(margin, r.left));
      top = r.top - ph - gap;
    } else {
      left = Math.min(vw - pw - margin, Math.max(margin, (vw - pw) / 2));
      top = Math.min(vh - ph - margin, Math.max(margin, vh - ph - margin));
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function renderTutorialStep() {
    const steps = TOUR_STEPS[state.lang] || TOUR_STEPS.en;
    state.tourStep = Math.max(0, Math.min(steps.length - 1, state.tourStep));
    const step = steps[state.tourStep];

    $("tutorialStepCounter").textContent = `${t("tourStepWord")} ${state.tourStep + 1} ${t("tourOfWord")} ${steps.length}`;
    $("tutorialIcon").textContent = step.icon;
    $("tutorialTitle").textContent = step.title;
    $("tutorialBody").textContent = step.body;
    $("tutorialTip").textContent = step.tip;

    $("btnTourPrev").disabled = state.tourStep === 0;
    $("btnTourNext").textContent = state.tourStep === steps.length - 1 ? t("tourFinish") : t("tourNext");

    $("tutorialDots").innerHTML = steps
      .map((_, idx) => `<button class="tour-dot ${idx === state.tourStep ? "active" : ""}" type="button" data-tour-dot="${idx}"></button>`)
      .join("");

    clearTourHighlight();
    const targetEl = step.target ? document.querySelector(step.target) : null;
    if (targetEl) {
      targetEl.classList.add("tour-highlight");
      targetEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      requestAnimationFrame(() => positionTourPopover(targetEl));
      setTimeout(() => positionTourPopover(targetEl), 240);
    } else {
      requestAnimationFrame(() => positionTourPopover(null));
    }
  }

  function openTutorial(stepIdx = 0) {
    state.tourStep = stepIdx;
    openModal($("tutorialModal"));
    renderTutorialStep();
  }

  function closeTutorial() {
    safeStorageSet(LS_TUTORIAL, "1");
    closeModal($("tutorialModal"));
    clearTourHighlight();
  }

  function setStatus(status) {
    state.status = status;
    const badge = $("statusBadge");
    badge.className = `status-badge status-${status === "analyzing" ? "running" : status}`;
    const labels = {
      idle: t("idleStatus"),
      running: `${t("runningStatus")} (${voiceTurnCount()} / ${getMaxTurns()})`,
      paused: t("pausedStatus"),
      analyzing: t("analyzingStatus"),
      done: t("doneStatus"),
    };
    badge.textContent = labels[status] || t("idleStatus");

    const running = status === "running" || status === "analyzing";
    const paused = status === "paused";
    $("btnStart").disabled = running;
    $("btnStep").disabled = running;
    $("btnPauseResume").classList.toggle("hidden", !(status === "running" || paused));
    $("btnPauseResume").textContent = paused ? t("resumeBtn") : t("pauseBtn");
    $("btnStopAnalyze").classList.toggle("hidden", !(status === "running" || paused));
    $("btnExtend").classList.toggle("hidden", !(status === "done" && voiceTurnCount() > 0));
    $("turnCounterPill").textContent = `${voiceTurnCount()} / ${getMaxTurns()}`;
  }

  function showError(msg) {
    $("errorBanner").classList.toggle("hidden", !msg);
    $("errorBanner").textContent = msg || "";
  }

  function showTyping(show, text = "") {
    $("typingIndicator").classList.toggle("hidden", !show);
    $("typingLabel").textContent = text;
    if (!show) state.activeVoiceIdx = null;
    renderVoiceStrip();
  }

  async function runWithCooldownRetry(fn, label) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if ((err.status === 429 || err.status === 503) && attempt < 4 && !state.stopRequested) {
          let left = err.retryAfterSec || (err.status === 503 ? 10 : 60);
          if (left > 120) {
            const mins = Math.ceil(left / 60);
            throw new Error(`All cloud models hit a longer quota limit (retry in ~${mins} min). Switch to In-Browser AI or add another API key.`);
          }
          const reason = err.status === 503 ? "503 Busy" : "429 Rate Limit";
          while (left > 0 && !state.stopRequested) {
            showTyping(true, `${label} — ${reason}. ${left}s...`);
            await sleep(1000);
            left -= 1;
          }
          if (state.stopRequested) throw new Error("Stopped during cooldown.");
          continue;
        }
        throw err;
      }
    }
  }

  function waitIfPaused() {
    if (!state.pauseRequested || state.stopRequested) return Promise.resolve();
    setStatus("paused");
    return new Promise((resolve) => {
      state._resumeResolve = resolve;
    });
  }

  function resumeFromPause() {
    if (state._resumeResolve) {
      const fn = state._resumeResolve;
      state._resumeResolve = null;
      fn();
    }
  }

  function chooseNextVoiceIdx(voices) {
    const voiceMsgs = state.messages.filter((m) => m.kind !== "twist");
    if ($("orderSelect").value === "round_robin" || voiceMsgs.length === 0) {
      return voiceMsgs.length % voices.length;
    }
    const lastIdx = voiceMsgs[voiceMsgs.length - 1].voiceIdx;
    const pool = voices.map((v) => v.idx).filter((idx) => idx !== lastIdx);
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function openAiArchitectModal() {
    const chips = t("archGoalChips");
    if (Array.isArray(chips)) {
      $("archGoalChips").innerHTML = chips
        .map((c) => `<button class="chip" type="button" data-arch-goal="${esc(c)}">${esc(c)}</button>`)
        .join("");
    }
    if (!$("archGoalInput").value.trim() && $("triggerInput").value.trim()) {
      $("archGoalInput").value = $("triggerInput").value.trim();
    }
    $("archStatusMsg").textContent = "";
    openModal($("aiArchitectModal"));
  }

  async function generateAiCustomCouncil(e) {
    e?.preventDefault();
    const goal = $("archGoalInput").value.trim();
    const statusEl = $("archStatusMsg");
    if (!goal) {
      statusEl.textContent = t("archEmptyGoal");
      return;
    }
    if (!(await ensureServerTrialSession(false))) {
      closeModal($("aiArchitectModal"));
      $("keyDrawer").classList.remove("hidden");
      showError(state.trial?.enabled ? t("trialUsedUpMsg") : state.backendAvailable ? t("needKeyHint") : t("staticKeyHint"));
      return;
    }

    const tone = $("archToneSelect").value || "balanced";
    const count = Math.max(2, Math.min(6, parseInt($("archCountSelect").value, 10) || 4));
    const prefs = $("archPrefsInput").value.trim();
    const fillPrompt = $("archFillPromptToggle").checked;
    const aiLang = getAiLanguage();
    const architectPrompt = buildAiArchitectPrompt({ goal, tone, count, prefs, aiLang });

    const btn = $("btnRunAiArchitect");
    btn.disabled = true;
    statusEl.textContent = t("archBuildingMsg");
    showError(null);

    try {
      let chosenWebllmModel = $("webllmModelSelect").value;
      if (state.engineMode === "browser-webllm" && aiLang === "ar" && chosenWebllmModel.startsWith("Llama-")) {
        chosenWebllmModel = "Qwen2.5-3B-Instruct-q4f32_1-MLC";
      }
      state.stopRequested = false;
      const result = await runWithCooldownRetry(
        () =>
          engine.synthesizeVerdict({
            mode: state.engineMode,
            prompt: architectPrompt,
            apiConfig: getEngineApiConfig({ templateId: "custom", feature: "" }),
            webllmModel: chosenWebllmModel,
            onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
          }),
        "AI Council Builder"
      );
      setWebllmProgress(false);

      const validArchSet = new Set(ARCHETYPES.map((a) => a.id));
      let rawPersonas = Array.isArray(result?.personas) ? result.personas.slice(0, count) : [];

      if (rawPersonas.length < 2) {
        const lang = state.lang;
        rawPersonas = Array.from({ length: count }, (_, idx) => {
          const arch = ARCHETYPES[(idx + 1) % ARCHETYPES.length];
          return {
            name: arch[lang].defaultName,
            archId: arch.id,
            desc: `${arch[lang].desc} (${goal.slice(0, 60)})`,
          };
        });
      }

      loadTemplate("custom", { overwritePrompt: false });
      state.personas = rawPersonas.map((p, idx) => {
        const mappedArch = validArchSet.has(p.archId) ? p.archId : ARCHETYPES[(idx + 1) % ARCHETYPES.length].id;
        const archObj = archById(mappedArch);
        return {
          idx,
          archId: mappedArch,
          name: String(p.name || archObj[state.lang].defaultName).trim().slice(0, 24),
          desc: String(p.desc || archObj[state.lang].desc).trim(),
          model: "gemini-2.5-flash-lite",
        };
      });

      if (result?.setting && typeof result.setting === "string") {
        $("contextInput").value = result.setting.trim();
      }
      if (fillPrompt) {
        $("triggerInput").value = (result?.suggestedPrompt && String(result.suggestedPrompt).trim()) || goal;
      } else if (!$("triggerInput").value.trim()) {
        $("triggerInput").value = goal;
      }
      updateCharCount();

      renderPersonaCards(updateAdvancedSummaryBadge);
      setAdvancedExpanded(true);
      closeModal($("aiArchitectModal"));
      statusEl.textContent = "";
      $("templateDesc").textContent = t("archBuiltMsg");
      $("advancedControlsWrap")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      setWebllmProgress(false);
      statusEl.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  async function handleFollowUpSubmit(questionText) {
    const q = (questionText || "").trim();
    if (!q || !state.verdict || state.loopActive) return;

    const targetVal = $("followupTargetSelect").value;
    const voices = getVoicesConfig();
    const aiLang = getAiLanguage();
    const { targetLabel, sys, prompt } = buildFollowUpConfig({
      targetVal,
      voices,
      aiLang,
      trigger: $("triggerInput").value.trim(),
      verdict: state.verdict,
      messages: state.messages,
      question: q,
      councilLabel: t("followupCouncilOpt"),
    });

    $("btnSendFollowup").disabled = true;
    setFollowupTyping(true, `${targetLabel} — ${t("followupTyping")}`);
    try {
      let chosenWebllmModel = $("webllmModelSelect").value;
      if (state.engineMode === "browser-webllm" && aiLang === "ar" && chosenWebllmModel.startsWith("Llama-")) {
        chosenWebllmModel = "Qwen2.5-3B-Instruct-q4f32_1-MLC";
      }
      state.stopRequested = false;
      const res = await runWithCooldownRetry(
        () =>
          engine.askFollowUp({
            mode: state.engineMode,
            systemInstruction: sys,
            prompt,
            apiConfig: getEngineApiConfig({ feature: "" }),
            webllmModel: chosenWebllmModel,
            onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
          }),
        targetLabel
      );
      setWebllmProgress(false);
      const item = { targetLabel, question: q, answer: res.text, model: res.model };
      state.followUps.push(item);
      appendFollowUpItem(item);
      $("followupInput").value = "";
      await saveRun();
    } catch (err) {
      setWebllmProgress(false);
      showError(`Follow-up error: ${err.message}`);
    } finally {
      setFollowupTyping(false);
      const btn = $("btnSendFollowup");
      if (btn) btn.disabled = false;
    }
  }

  async function generateNextTurn() {
    const trigger = $("triggerInput").value.trim();
    if (!trigger) throw new Error("Write an idea or decision prompt first.");
    const voices = getVoicesConfig();
    const maxTokens = $("msgLengthSelect").value === "long" ? 6144 : 4096;
    const lengthRule = getLengthRuleText($("msgLengthSelect")?.value, state.engineMode);

    if (state.engineMode === "batched-api") {
      if (state.batchQueue.length === 0) {
        const remaining = Math.max(1, getMaxTurns() - voiceTurnCount());
        const roundSize = Math.min(voices.length, remaining);
        showTyping(true, `Batched Cloud API: generating ${roundSize}-turn round in 1 call...`);
        const batch = await runWithCooldownRetry(
          () =>
            engine.generateBatchedRound({
              voices,
              triggerThought: trigger,
              simulationFrame: $("contextInput").value.trim(),
              humanIllusion: $("humanIllusionToggle").checked,
              historyMessages: state.messages,
              roundSize,
              aiLang: getAiLanguage(),
              lengthRule,
              orderMode: $("orderSelect").value,
              apiConfig: getEngineApiConfig(),
              maxOutputTokens: maxTokens,
            }),
          "Batched Round"
        );
        state.batchQueue.push(...batch);
      }

      const next = state.batchQueue.shift();
      if (!next) throw new Error("Empty batched turn.");
      state.activeVoiceIdx = next.voiceIdx;
      showTyping(true, `${next.voiceName} (${next.archName})...`);
      await sleep(550);

      state.messages.push({
        kind: "voice",
        turn: voiceTurnCount() + 1,
        voiceIdx: next.voiceIdx,
        voiceName: next.voiceName,
        archName: next.archName,
        model: next.model,
        text: next.message,
        latencyMs: next.latencyMs,
      });
      showTyping(false);
      renderLive({ incremental: true });
      $("turnCounterPill").textContent = `${voiceTurnCount()} / ${getMaxTurns()}`;
      return;
    }

    // In-Browser WebLLM
    const vIdx = chooseNextVoiceIdx(voices);
    const voice = voices[vIdx];
    state.activeVoiceIdx = vIdx;

    let chosenWebllmModel = $("webllmModelSelect").value;
    if (getAiLanguage() === "ar" && chosenWebllmModel.startsWith("Llama-")) {
      chosenWebllmModel = "Qwen2.5-3B-Instruct-q4f32_1-MLC";
      $("webllmModelSelect").value = chosenWebllmModel;
    }

    showTyping(true, `${voice.name} (Local WebLLM)...`);

    let resp;
    try {
      resp = await runWithCooldownRetry(
        () =>
          engine.generateSingleTurn({
            voice,
            allVoices: voices,
            systemInstruction: buildSystemInstruction({
              voice,
              allVoices: voices,
              triggerThought: trigger,
              aiLang: getAiLanguage(),
              setting: $("contextInput").value.trim(),
              humanIllusion: $("humanIllusionToggle").checked,
              lengthRule,
            }),
            contents: buildContentsForVoice(vIdx, trigger, state.messages, voice),
            webllmModel: chosenWebllmModel,
            onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
          }),
        voice.name
      );
    } catch (err) {
      const msg = String(err?.message || err);
      if (err?.isWebGpuShaderError || msg.includes("ShaderModule") || msg.includes("GPUPipelineError") || msg.includes("WebGPU")) {
        setWebllmProgress(false);
        state.engineMode = "batched-api";
        safeStorageSet(LS_ENGINE_MODE, "batched-api");
        $("engineModeSelect").value = "batched-api";
        $("gpuBadge").className = "gpu-badge gpu-off";
        $("gpuBadge").textContent = t("gpuFallback");
        updateKeyStatusUI();
        showError("Local WebGPU shader failed on this device — switched to Fast Cloud API (Batched).");
        return generateNextTurn();
      }
      throw err;
    }

    setWebllmProgress(false);
    state.messages.push({
      kind: "voice",
      turn: voiceTurnCount() + 1,
      voiceIdx: vIdx,
      voiceName: voice.name,
      archName: voice.archName,
      model: resp.model,
      text: resp.text,
      latencyMs: resp.latencyMs,
    });
    showTyping(false);
    renderLive({ incremental: true });
    $("turnCounterPill").textContent = `${voiceTurnCount()} / ${getMaxTurns()}`;
  }

  async function synthesizeVerdict() {
    if (voiceTurnCount() < 2) return;
    state.stopRequested = false; // Allow synthesis + 429 cooldown even after "Stop & Summarize"
    setStatus("analyzing");
    showTyping(true, t("analyzingStatus"));
    const trigger = $("triggerInput").value.trim();
    const voices = getVoicesConfig();
    const aiLang = getAiLanguage();
    const humanIllusion = $("humanIllusionToggle").checked;
    const prompt = buildVerdictPrompt({ trigger, voices, aiLang, humanIllusion, messages: state.messages });

    try {
      let chosenWebllmModel = $("webllmModelSelect").value;
      if (state.engineMode === "browser-webllm" && aiLang === "ar" && chosenWebllmModel.startsWith("Llama-")) {
        chosenWebllmModel = "Qwen2.5-3B-Instruct-q4f32_1-MLC";
      }
      state.verdict = await runWithCooldownRetry(
        () =>
          engine.synthesizeVerdict({
            mode: state.engineMode,
            prompt,
            apiConfig: getEngineApiConfig(),
            webllmModel: chosenWebllmModel,
            onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
          }),
        "Brief Synthesizer"
      );
      trackMetric("briefs_generated");
      setWebllmProgress(false);
      renderVerdict();
      switchTab("verdict");
      await saveRun();
    } catch (err) {
      setWebllmProgress(false);
      showError(`Brief error: ${err.message}`);
    } finally {
      showTyping(false);
      setStatus("done");
    }
  }

  async function runArenaComparison() {
    if (state.loopActive) return;
    if (isProLocked()) {
      openProModal(t("proLockedMsg"));
      return;
    }
    if (!hasCloudCredentialsReady()) {
      $("keyDrawer").classList.remove("hidden");
      showError(t("needKeyHint"));
      return;
    }
    const trigger = $("triggerInput").value.trim();
    if (!trigger) {
      showError("Write an idea or dilemma on the left first.");
      return;
    }

    const lang = state.lang;
    const aiLang = getAiLanguage();
    const tplA = templateById($("arenaPanelA").value);
    const tplB = templateById($("arenaPanelB").value);
    const buildVoices = (tpl) =>
      tpl.personas.map((p, idx) => {
        const arch = archById(p.archId);
        return {
          idx,
          name: p.customName ? p.customName[lang] : arch[lang].defaultName,
          archName: arch[lang].name,
          desc: arch[lang].desc,
          model: "gemini-2.5-flash-lite",
        };
      });

    const voicesA = buildVoices(tplA);
    const voicesB = buildVoices(tplB);
    const btn = $("btnRunArena");
    btn.disabled = true;
    state.loopActive = true;
    state.stopRequested = false;
    showError(null);

    try {
      const apiCfg = getEngineApiConfig({ feature: "arena" });
      let chosenWebllm = $("webllmModelSelect").value;
      if (state.engineMode === "browser-webllm" && aiLang === "ar" && chosenWebllm.startsWith("Llama-")) {
        chosenWebllm = "Qwen2.5-3B-Instruct-q4f32_1-MLC";
      }

      const runOnePanel = async (tpl, voices) => {
        let turns = [];
        if (state.engineMode === "browser-webllm") {
          for (let i = 0; i < Math.min(4, voices.length); i++) {
            const v = voices[i];
            const panelSys = [
              `You are ONLY "${v.name}" (${v.archName}) on panel "${tpl[lang].name}".`,
              `Setting: ${tpl[lang].frame}`,
              `Personality: ${v.desc}`,
              `Topic: "${trigger}"`,
              aiLang === "ar"
                ? "LANGUAGE: Speak ONLY in warm, friendly, natural everyday Arabic (لهجة عربية بيضاء قريبة وبسيطة)."
                : "LANGUAGE: Speak ONLY in natural conversational English.",
              "Keep your reply sharp and concise (1-3 sentences, plain prose, no name prefix).",
            ].join("\n");
            const res = await engine.generateSingleTurn({
              voice: v,
              allVoices: voices,
              systemInstruction: panelSys,
              contents: buildContentsForVoice(i, trigger, turns.map((x) => ({ kind: "voice", voiceIdx: x.voiceIdx, voiceName: x.voiceName, text: x.message })), v),
              webllmModel: chosenWebllm,
              onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
            });
            turns.push({ voiceIdx: i, voiceName: v.name, message: res.text });
          }
        } else {
          turns = await runWithCooldownRetry(
            () =>
              engine.generateBatchedRound({
                voices,
                triggerThought: trigger,
                simulationFrame: tpl[lang].frame,
                humanIllusion: Boolean(tpl.humanIllusion),
                historyMessages: [],
                roundSize: Math.min(4, voices.length),
                aiLang,
                lengthRule: "Keep each turn punchy (1–3 sentences).",
                orderMode: "round_robin",
                apiConfig: apiCfg,
                maxOutputTokens: 4096,
                feature: "arena",
                templateId: tpl.id,
              }),
            tpl[lang].name
          );
        }

        const vPrompt = buildArenaVerdictPrompt({ trigger, panelName: tpl[lang].name, turns, aiLang });
        const verdict = await runWithCooldownRetry(
          () =>
            engine.synthesizeVerdict({
              mode: state.engineMode,
              prompt: vPrompt,
              apiConfig: apiCfg,
              webllmModel: chosenWebllm,
              onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
              feature: "arena",
              templateId: tpl.id,
            }),
          "Panel Brief"
        );
        return { name: tpl[lang].name, turns, verdict };
      };

      renderArenaProgress(0, tplA[lang].name, tplB[lang].name);
      const sideA = await runOnePanel(tplA, voicesA);

      renderArenaProgress(1, tplA[lang].name, tplB[lang].name);
      const sideB = await runOnePanel(tplB, voicesB);

      renderArenaProgress(2, tplA[lang].name, tplB[lang].name);
      const judgePrompt = buildArenaJudgePrompt({ trigger, sideA, sideB, aiLang });
      const judge = await runWithCooldownRetry(
        () =>
          engine.synthesizeVerdict({
            mode: state.engineMode,
            prompt: judgePrompt,
            apiConfig: apiCfg,
            webllmModel: chosenWebllm,
            onWebllmProgress: (rep) => setWebllmProgress(true, rep.progress, rep.text),
            feature: "arena",
          }),
        "Arena Judge"
      );

      trackMetric("arena_run");
      setWebllmProgress(false);
      state.arenaResult = { sideA, sideB, judge };
      renderArena();
    } catch (err) {
      setWebllmProgress(false);
      showError(`Arena error: ${err.message}`);
      renderArena();
    } finally {
      state.loopActive = false;
      btn.disabled = false;
    }
  }

  async function saveRun() {
    if (state.messages.length === 0) return;
    const payload = {
      id: state.runId || `council_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date().toISOString(),
      title: state.verdict?.headline || $("triggerInput").value.trim().slice(0, 65),
      config: {
        templateId: state.templateId,
        triggerThought: $("triggerInput").value.trim(),
        setting: $("contextInput").value.trim(),
        humanIllusion: $("humanIllusionToggle").checked,
        voices: getVoicesConfig(),
        maxTurns: getMaxTurns(),
        lengthLevel: $("msgLengthSelect").value,
        engineMode: state.engineMode,
      },
      messages: state.messages,
      verdict: state.verdict,
      followUps: state.followUps,
    };
    state.runId = payload.id;

    const saveToLocal = () => {
      const runs = getLocalRuns().filter((r) => r.id !== payload.id);
      runs.unshift(payload);
      saveLocalRuns(runs);
      refreshRuns();
    };

    const canUseCloudRuns = state.backendAvailable && (state.serverRunsEnabled || Boolean(state.subscriptionToken || state.trial?.token));
    if (!canUseCloudRuns) {
      saveToLocal();
      return;
    }
    try {
      const resp = await fetch("/api/runs", {
        method: "POST",
        credentials: "same-origin",
        headers: getRunAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        saveToLocal();
        return;
      }
      const res = await resp.json();
      if (res.clientOnly || !res.cloudSynced) {
        saveToLocal();
        return;
      }
      if (res.id) state.runId = res.id;
      refreshRuns();
    } catch {
      saveToLocal();
    }
  }

  async function refreshRuns() {
    let runs = [];
    const canUseCloudRuns = state.backendAvailable && (state.serverRunsEnabled || Boolean(state.subscriptionToken || state.trial?.token));
    if (!canUseCloudRuns) {
      runs = getLocalRuns().map((r) => ({ id: r.id, title: r.title, turnCount: (r.messages || []).length }));
    } else {
      try {
        const resp = await fetch("/api/runs", {
          credentials: "same-origin",
          headers: getRunAuthHeaders(),
        });
        if (!resp.ok) {
          runs = getLocalRuns().map((r) => ({ id: r.id, title: r.title, turnCount: (r.messages || []).length }));
        } else {
          const data = await resp.json();
          runs = data.cloudSynced === false
            ? getLocalRuns().map((r) => ({ id: r.id, title: r.title, turnCount: (r.messages || []).length }))
            : data.runs || [];
        }
      } catch {
        runs = getLocalRuns().map((r) => ({ id: r.id, title: r.title, turnCount: (r.messages || []).length }));
      }
    }
    $("runsCountBadge").textContent = String(runs.length);
    $("savedRunsList").innerHTML = runs.length
      ? runs
          .map(
            (r) => `
          <div class="saved-run-item">
            <div class="saved-run-title">${esc(r.title)}</div>
            <div class="muted">${r.turnCount} ${esc(t("turnsWord"))}</div>
            <div class="btn-row">
              <button class="btn btn-secondary btn-sm" type="button" data-load="${esc(r.id)}">${esc(t("openBtn"))}</button>
              <button class="btn btn-ghost btn-sm" type="button" data-del="${esc(r.id)}">${esc(t("delBtn"))}</button>
            </div>
          </div>`
          )
          .join("")
      : `<p class="muted">${esc(t("noRuns"))}</p>`;
  }

  function hasCloudCredentialsReady() {
    if (ENABLE_WEBGPU && state.engineMode === "browser-webllm") return true;
    if (state.backendAvailable && state.subscription?.active && state.subscriptionToken && (state.subscription.remaining ?? 1) > 0) {
      return true;
    }
    const cfg = getEngineApiConfig();
    if (cfg.cloudProvider === "groq") {
      return Boolean(cfg.groqKey);
    }
    if (cfg.geminiKey) return true;
    if (state.backendAvailable && state.trial?.enabled && ((state.trial.sessionsRemaining ?? 0) > 0 || (state.trial.activeCallsRemaining ?? 0) > 0)) {
      return true;
    }
    return Boolean(state.backendAvailable && state.hasServerKey);
  }

  async function ensureServerTrialSession(isNewSession = true) {
    if (ENABLE_WEBGPU && state.engineMode === "browser-webllm") return true;
    const cfg = getEngineApiConfig();
    const hasOwnKey = cfg.cloudProvider === "groq" ? Boolean(cfg.groqKey) : Boolean(cfg.geminiKey);
    if (hasOwnKey) return true;
    if (state.backendAvailable && state.subscription?.active && state.subscriptionToken && (state.subscription.remaining ?? 1) > 0) {
      return true;
    }
    if (!state.backendAvailable) return false;
    if (!state.trial?.enabled) return Boolean(state.hasServerKey);

    if (!isNewSession && (state.trial.activeCallsRemaining ?? 0) > 0 && state.trial.token) {
      return true;
    }
    if ((state.trial.sessionsRemaining ?? 0) <= 0 && (state.trial.activeCallsRemaining ?? 0) <= 0) {
      return false;
    }

    try {
      const res = await fetch("/api/trial/start-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trialToken: state.trial.token || "" }),
      }).then((r) => r.json());

      if (res?.ok && res.trial) {
        state.trial = { ...state.trial, ...res.trial, token: res.trial.trialToken || state.trial.token };
        if (state.trial.token) safeStorageSet(LS_TRIAL_TOKEN, state.trial.token);
        updateTrialUI();
        return true;
      }
      if (res?.trial) {
        state.trial = { ...state.trial, ...res.trial };
        updateTrialUI();
      }
      return false;
    } catch {
      return false;
    }
  }

  async function runLoop(reset = false) {
    if (state.loopActive) return;
    showError(null);
    state.isSharedBrief = false;
    state.isSampleDemo = false;
    if (!hasCloudCredentialsReady() || !(await ensureServerTrialSession(reset))) {
      $("keyDrawer").classList.remove("hidden");
      showError(state.trial?.enabled ? t("trialUsedUpMsg") : state.backendAvailable ? t("needKeyHint") : t("staticKeyHint"));
      return;
    }
    if (reset) {
      trackMetric("debates_started");
      state.runId = null;
      state.batchQueue = [];
      state.messages = [];
      state.verdict = null;
      state.followUps = [];
      renderLive({ incremental: false });
      renderVerdict();
    }
    state.loopActive = true;
    state.pauseRequested = false;
    state.stopRequested = false;
    switchTab("live");

    try {
      while (!state.stopRequested && voiceTurnCount() < getMaxTurns()) {
        await waitIfPaused();
        if (state.stopRequested) break;
        setStatus("running");
        await generateNextTurn();
        if (voiceTurnCount() >= getMaxTurns() || state.stopRequested) break;

        const baseDelay = parseInt($("delaySelect").value, 10) || 1800;
        const delayMs = state.engineMode === "batched-api" && state.batchQueue.length > 0 ? Math.min(baseDelay, 1200) : baseDelay;
        await sleep(delayMs);
      }
      await saveRun();
      if (voiceTurnCount() >= 2) {
        await synthesizeVerdict();
      } else {
        setStatus("done");
      }
    } catch (err) {
      setWebllmProgress(false);
      showTyping(false);
      showError(err.message);
      setStatus("paused");
    } finally {
      state.loopActive = false;
      resumeFromPause();
    }
  }

  function randomizePersona(idx, avoidIds = []) {
    syncPersonasFromDom();
    const pool = ARCHETYPES.filter((a) => !avoidIds.includes(a.id));
    const chosen = pool[Math.floor(Math.random() * pool.length)] || ARCHETYPES[0];
    state.personas[idx] = {
      ...state.personas[idx],
      archId: chosen.id,
      name: chosen[state.lang].defaultName,
      desc: chosen[state.lang].desc,
    };
    renderPersonaCards(updateAdvancedSummaryBadge);
    return chosen.id;
  }

  async function init() {
    applyTheme(state.theme);
    $("apiKeyInput").value = state.apiKey;
    $("groqKeyInput").value = state.groqKey;
    $("cloudProviderSelect").value = state.cloudProvider;

    try {
      const cfgRes = await fetch("/api/config");
      const isJson = (cfgRes.headers.get("content-type") || "").includes("application/json");
      if (cfgRes.ok && isJson) {
        const cfg = await cfgRes.json();
        if (!cfg || typeof cfg !== "object" || !cfg.mode) throw new Error("Invalid config");
        state.backendAvailable = true;
        state.hasServerKey = Boolean(cfg.hasServerKey);
        state.serverRunsEnabled = Boolean(cfg.serverRunsEnabled);
        state.proGateEnabled = Boolean(cfg.proGateEnabled);
        state.trial.enabled = Boolean(cfg.guestTrialEnabled);
        state.trial.sessionsTotal = cfg.guestTrialSessions || 2;
        state.subscription.checkoutUrl = cfg.subscriptionCheckoutUrl || "";
        state.subscription.starterPackUrl = cfg.starterPackUrl || "";
        state.subscription.founderPackUrl = cfg.founderPackUrl || "";
        state.subscription.starterPackCredits = cfg.starterPackCredits || 25;
        state.subscription.founderPackCredits = cfg.founderPackCredits || 100;
        state.subscription.allowDemoSubscribe = Boolean(cfg.allowDemoSubscribe);
        state.subscription.quota = cfg.subscriptionMonthlyQuota || 100;
        if (cfg.sponsorText) {
          $("sponsorLink").textContent = cfg.sponsorText;
          $("sponsorLink").href = cfg.sponsorUrl || "#";
          $("sponsorBanner").classList.remove("hidden");
        }
        if (state.subscriptionToken) {
          const subRes = await fetch(`/api/subscription/status?token=${encodeURIComponent(state.subscriptionToken)}`)
            .then((r) => r.json())
            .catch(() => null);
          if (subRes?.active) {
            state.subscription = { ...state.subscription, ...subRes };
            state.proUnlocked = true;
          } else if (subRes && !subRes.active) {
            state.subscriptionToken = "";
            safeStorageRemove(LS_SUB_TOKEN);
          }
        }
        if (state.proGateEnabled && !state.proUnlocked && state.licenseKey) {
          const licRes = await fetch("/api/verify-license", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ licenseKey: state.licenseKey }),
          })
            .then((r) => r.json())
            .catch(() => null);
          state.proUnlocked = Boolean(licRes?.valid);
          if (!state.proUnlocked) {
            state.licenseKey = "";
            safeStorageRemove(LS_LICENSE);
          }
        }
        const mRes = await fetch("/api/models").then((r) => r.json()).catch(() => null);
        if (mRes?.models?.length) state.models = mRes.models;
        if (state.trial.enabled) {
          const trRes = await fetch(`/api/trial/status?trialToken=${encodeURIComponent(state.trial.token || "")}`)
            .then((r) => r.json())
            .catch(() => null);
          if (trRes) {
            state.trial = { ...state.trial, ...trRes, token: trRes.trialToken || state.trial.token };
          }
        }
      } else {
        state.backendAvailable = false;
      }
    } catch {
      state.backendAvailable = false;
    }
    engine.setBackendAvailable(state.backendAvailable);
    engine.onSubscriptionUpdate = (subInfo) => {
      state.subscription = { ...state.subscription, ...subInfo, active: true };
      updateSubscriptionUI();
      updateTrialUI();
    };
    engine.onTrialUpdate = (trialInfo) => {
      state.trial = { ...state.trial, ...trialInfo, token: trialInfo.trialToken || state.trial.token };
      updateTrialUI();
    };

    if (ENABLE_WEBGPU) {
      const gpu = await detectWebGPUSupport();
      state.webgpuSupported = gpu.supported;
      $("gpuBadge").className = `gpu-badge ${gpu.supported ? "gpu-ok" : "gpu-off"}`;
      $("enginePickerWrap")?.classList.toggle("hidden", !gpu.supported);
      const savedMode = safeStorageGet(LS_ENGINE_MODE);
      state.engineMode = savedMode === "browser-webllm" && gpu.supported ? "browser-webllm" : "batched-api";
    } else {
      state.webgpuSupported = false;
      $("enginePickerWrap")?.classList.add("hidden");
      state.engineMode = "batched-api";
    }
    $("engineModeSelect").value = state.engineMode;

    populateEngineDropdowns();
    syncDrawerVisibility();
    loadTemplate(state.templateId, { overwritePrompt: true });
    applyLanguage(state.lang, { resetTemplateTexts: false });
    updateSubscriptionUI();
    updateTrialUI();
    updateCharCount();

    // Events
    $("engineModeSelect").addEventListener("change", () => {
      state.engineMode = $("engineModeSelect").value;
      safeStorageSet(LS_ENGINE_MODE, state.engineMode);
      state.batchQueue = [];
      syncDrawerVisibility();
      updateTrialUI();
    });

    $("cloudProviderSelect").addEventListener("change", () => {
      state.cloudProvider = $("cloudProviderSelect").value;
      safeStorageSet(LS_CLOUD_PROV, state.cloudProvider);
      syncDrawerVisibility();
      updateTrialUI();
    });

    $("btnLangToggle").addEventListener("click", () => {
      const nextLang = state.lang === "en" ? "ar" : "en";
      if (state.isSampleDemo) {
        applyLanguage(nextLang, { resetTemplateTexts: true });
        runInstantSampleDemo();
      } else {
        applyLanguage(nextLang, { resetTemplateTexts: state.messages.length === 0 });
      }
    });
    $("btnThemeToggle").addEventListener("click", () => applyTheme(state.theme === "dark" ? "light" : "dark"));

    $("btnToggleKey").addEventListener("click", () => $("keyDrawer").classList.toggle("hidden"));
    $("btnCloseKeyDrawer").addEventListener("click", () => $("keyDrawer").classList.add("hidden"));

    $("btnSaveKey").addEventListener("click", () => {
      state.apiKey = $("apiKeyInput").value.trim();
      state.groqKey = $("groqKeyInput").value.trim();
      if (state.apiKey) safeStorageSet(LS_KEY, state.apiKey);
      else safeStorageRemove(LS_KEY);
      if (state.groqKey) safeStorageSet(LS_GROQ_KEY, state.groqKey);
      else safeStorageRemove(LS_GROQ_KEY);
      updateTrialUI();
      $("keyTestResult").textContent = "Saved locally.";
    });

    $("btnClearKey").addEventListener("click", () => {
      $("apiKeyInput").value = "";
      $("groqKeyInput").value = "";
      state.apiKey = "";
      state.groqKey = "";
      safeStorageRemove(LS_KEY);
      safeStorageRemove(LS_GROQ_KEY);
      updateTrialUI();
      $("keyTestResult").textContent = "Cleared.";
    });

    $("btnTestKey").addEventListener("click", async () => {
      state.apiKey = $("apiKeyInput").value.trim();
      state.groqKey = $("groqKeyInput").value.trim();
      if (state.apiKey) safeStorageSet(LS_KEY, state.apiKey);
      if (state.groqKey) safeStorageSet(LS_GROQ_KEY, state.groqKey);
      updateKeyStatusUI();
      const out = $("keyTestResult");
      out.textContent = "Testing...";
      try {
        const isGroq = $("cloudProviderSelect").value === "groq";
        const res = await engine.testConnection({
          provider: isGroq ? "groq" : "gemini",
          apiKey: isGroq ? state.groqKey : state.apiKey,
          endpointUrl: $("groqEndpointInput").value.trim(),
          model: isGroq ? $("groqModelSelect").value : $("batchedGeminiModelSelect").value || "gemini-2.5-flash-lite",
        });
        out.textContent = `OK (${res.model} · ${res.latencyMs}ms)`;
      } catch (err) {
        out.textContent = `Error: ${err.message}`;
      }
    });

    $("templatePills").addEventListener("click", (e) => {
      const tid = e.target.closest("[data-tpl]")?.getAttribute("data-tpl");
      if (tid) {
        loadTemplate(tid, { overwritePrompt: true });
        if (tid === "custom") {
          $("advancedControlsWrap")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
    });
    $("starterChips").addEventListener("click", (e) => {
      const trig = e.target.closest("[data-trigger]")?.getAttribute("data-trigger");
      if (trig) {
        $("triggerInput").value = trig;
        state.isSampleDemo = false;
        updateCharCount();
      }
    });
    $("triggerInput").addEventListener("input", () => {
      if (state.isSampleDemo) state.isSampleDemo = false;
      updateCharCount();
    });

    $("btnAddPersona").addEventListener("click", () => {
      syncPersonasFromDom();
      if (state.personas.length >= 6) return;
      const arch = archById("regular");
      state.personas.push({
        idx: state.personas.length,
        archId: arch.id,
        name: `${arch[state.lang].defaultName} ${state.personas.length + 1}`,
        desc: arch[state.lang].desc,
        model: "gemini-2.5-flash-lite",
      });
      renderPersonaCards(updateAdvancedSummaryBadge);
    });

    $("voicesContainer").addEventListener("change", (e) => {
      const idx = e.target.getAttribute("data-arch-idx");
      if (idx !== null) {
        syncPersonasFromDom();
        const i = Number(idx);
        const arch = archById(e.target.value);
        state.personas[i].archId = arch.id;
        state.personas[i].name = arch[state.lang].defaultName;
        state.personas[i].desc = arch[state.lang].desc;
        renderPersonaCards(updateAdvancedSummaryBadge);
      }
    });
    $("voicesContainer").addEventListener("input", (e) => {
      if (e.target.classList.contains("name-input")) renderVoiceStrip();
    });
    $("voicesContainer").addEventListener("click", (e) => {
      const randIdx = e.target.closest("[data-rand-voice]")?.getAttribute("data-rand-voice") ?? null;
      if (randIdx !== null) randomizePersona(Number(randIdx));
      const delIdx = e.target.closest("[data-del-persona]")?.getAttribute("data-del-persona") ?? null;
      if (delIdx !== null && state.personas.length > 2) {
        syncPersonasFromDom();
        state.personas.splice(Number(delIdx), 1);
        state.personas = state.personas.map((p, i) => ({ ...p, idx: i }));
        renderPersonaCards(updateAdvancedSummaryBadge);
      }
    });

    $("btnRandomizeAll").addEventListener("click", () => {
      const picked = [];
      for (let i = 0; i < state.personas.length; i++) picked.push(randomizePersona(i, picked));
    });
    $("btnResetAll").addEventListener("click", () => loadTemplate(state.templateId, { overwritePrompt: false }));

    document.querySelectorAll(".tab").forEach((tabEl) => tabEl.addEventListener("click", () => switchTab(tabEl.dataset.tab)));

    $("btnStart").addEventListener("click", () => runLoop(true));
    $("btnStep").addEventListener("click", async () => {
      if (state.loopActive) return;
      showError(null);
      if (!(await ensureServerTrialSession(state.messages.length === 0))) {
        $("keyDrawer").classList.remove("hidden");
        showError(state.trial?.enabled ? t("trialUsedUpMsg") : state.backendAvailable ? t("needKeyHint") : t("staticKeyHint"));
        return;
      }
      state.loopActive = true;
      state.stopRequested = false;
      switchTab("live");
      setStatus("running");
      try {
        await generateNextTurn();
        await saveRun();
        setStatus(voiceTurnCount() >= getMaxTurns() ? "done" : "paused");
      } catch (err) {
        setWebllmProgress(false);
        showTyping(false);
        showError(err.message);
        setStatus("paused");
      } finally {
        state.loopActive = false;
      }
    });

    $("btnPauseResume").addEventListener("click", () => {
      state.pauseRequested = !state.pauseRequested;
      if (!state.pauseRequested) {
        resumeFromPause();
        setStatus("running");
      } else {
        setStatus("paused");
      }
    });
    $("btnStopAnalyze").addEventListener("click", () => {
      state.stopRequested = true;
      state.pauseRequested = false;
      resumeFromPause();
      if (!state.loopActive && voiceTurnCount() >= 2) synthesizeVerdict();
    });
    $("btnExtend").addEventListener("click", () => {
      $("maxTurnsInput").value = String(voiceTurnCount() + 4);
      runLoop(false);
    });
    $("btnClearStage").addEventListener("click", () => {
      state.stopRequested = true;
      state.pauseRequested = false;
      resumeFromPause();
      state.isSampleDemo = false;
      state.isSharedBrief = false;
      state.batchQueue = [];
      state.runId = null;
      state.messages = [];
      state.verdict = null;
      state.followUps = [];
      showError(null);
      showTyping(false);
      setWebllmProgress(false);
      renderLive({ incremental: false });
      renderVerdict();
      setStatus("idle");
    });

    $("twistForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = $("twistInput").value.trim();
      if (!txt) return;
      state.batchQueue = [];
      state.messages.push({ kind: "twist", text: txt });
      $("twistInput").value = "";
      renderLive({ incremental: true });
    });

    // Follow-up & inline Verdict CTAs
    $("verdictContent").addEventListener("submit", (e) => {
      if (e.target.id === "followupForm") {
        e.preventDefault();
        handleFollowUpSubmit($("followupInput").value);
      }
    });
    const shareBriefHandler = async (btnEl) => {
      if (!state.verdict) return;
      const url = encodeShareBrief(state.verdict, $("triggerInput").value.trim());
      if (await copyToClipboard(url, btnEl, "linkCopied")) {
        trackMetric("share_links_copied");
      }
    };
    const exportPngHandler = () => {
      if (!state.verdict) return;
      exportVerdictPngCard({
        verdict: state.verdict,
        topic: $("triggerInput").value.trim(),
        lang: getAiLanguage(),
        theme: state.theme,
        brandName: state.whiteLabel || "Council Lab",
        isWhitelabel: isWhitelabelAllowed(),
      });
      trackMetric("png_cards_exported");
    };
    const buildSocialShareText = () => {
      const v = state.verdict;
      if (!v) return null;
      const url = encodeShareBrief(v, $("triggerInput").value.trim());
      const firstStep = (v.nextSteps && v.nextSteps[0]) || "";
      if (state.lang === "ar") {
        return {
          url,
          wa: `🧠 *${t("appTitle")}: ${v.headline}*\n\n⚖️ ${v.finalDecision}${firstStep ? `\n✅ الخطوة الجاية: ${firstStep}` : ""}\n\n🔗 شاهد الملخص كامل أو جرّب فكرتك:\n${url}`,
          x: `جرّبت فكرتي في مختبر المجلس مع خبراء ذكاء:\n\n⚖️ ${v.headline}${firstStep ? `\n✅ ${firstStep}` : ""}\n\nشاهد النتيجة وجرّب فكرتك:`,
        };
      }
      return {
        url,
        wa: `🧠 *${t("appTitle")}: ${v.headline}*\n\n⚖️ ${v.finalDecision}${firstStep ? `\n✅ Next step: ${firstStep}` : ""}\n\n🔗 View brief or test your idea:\n${url}`,
        x: `Stress-tested an idea with Council Lab:\n\n⚖️ ${v.headline}${firstStep ? `\n✅ ${firstStep}` : ""}`,
      };
    };
    $("verdictContent").addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      const fq = btn?.getAttribute("data-fq");
      if (fq) handleFollowUpSubmit(fq);
      if (btn?.id === "btnClearShared" || btn?.id === "btnClearSample") {
        clearSampleOrSharedState();
      }
      if (btn?.id === "btnInlineShareLink") shareBriefHandler(btn);
      if (btn?.id === "btnShareWhatsApp") {
        const s = buildSocialShareText();
        if (s) {
          trackMetric("share_links_copied");
          window.open(`https://wa.me/?text=${encodeURIComponent(s.wa)}`, "_blank", "noopener,noreferrer");
        }
      }
      if (btn?.id === "btnShareX") {
        const s = buildSocialShareText();
        if (s) {
          trackMetric("share_links_copied");
          window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(s.x)}&url=${encodeURIComponent(s.url)}`, "_blank", "noopener,noreferrer");
        }
      }
      if (btn?.id === "btnInlineExportPng") exportPngHandler();
    });

    $("btnReanalyze").addEventListener("click", () => {
      if (!state.loopActive) synthesizeVerdict();
    });
    $("btnCopyShareLink").addEventListener("click", () => shareBriefHandler($("btnCopyShareLink")));
    $("btnCopyVerdict").addEventListener("click", async () => {
      if (!state.verdict) return;
      const v = state.verdict;
      const txt = [
        `🧠 ${t("appTitle")}: ${v.headline}`,
        ``,
        `⚖️ ${v.finalDecision}`,
        ``,
        ...(v.nextSteps || []).map((s, idx) => `${idx + 1}. ${s}`),
        ``,
        ...(v.dominance || []).map((d) => `• ${d.voice}: ${d.percent}%`),
        v.bestQuote ? `\n💬 "${v.bestQuote}"` : "",
      ].join("\n");
      await copyToClipboard(txt, $("btnCopyVerdict"), "copied");
    });

    $("btnToggleHistory").addEventListener("click", () => {
      $("runsDrawer").classList.toggle("hidden");
      refreshRuns();
    });
    $("btnCloseRuns").addEventListener("click", () => $("runsDrawer").classList.add("hidden"));
    $("savedRunsList").addEventListener("click", async (e) => {
      const lid = e.target.closest("[data-load]")?.getAttribute("data-load");
      const did = e.target.closest("[data-del]")?.getAttribute("data-del");
      if (lid) {
        let data = null;
        const canUseCloudRuns = state.backendAvailable && (state.serverRunsEnabled || Boolean(state.subscriptionToken || state.trial?.token));
        if (!canUseCloudRuns) {
          data = getLocalRuns().find((r) => r.id === lid);
        } else {
          const resp = await fetch(`/api/runs/${encodeURIComponent(lid)}`, {
            credentials: "same-origin",
            headers: getRunAuthHeaders(),
          });
          data = !resp.ok ? getLocalRuns().find((r) => r.id === lid) : await resp.json();
        }
        if (data) {
          state.runId = data.id;
          state.batchQueue = [];
          state.isSampleDemo = false;
          state.isSharedBrief = false;
          state.messages = data.messages || [];
          state.verdict = data.verdict || null;
          state.followUps = data.followUps || [];
          if (data.config?.templateId) loadTemplate(data.config.templateId, { overwritePrompt: false });
          if (data.config?.voices?.length) {
            state.personas = data.config.voices.map((v, i) => ({
              idx: i,
              archId: v.archId || "regular",
              name: v.name,
              desc: v.desc,
              model: v.model || "gemini-2.5-flash-lite",
            }));
            renderPersonaCards(updateAdvancedSummaryBadge);
          }
          if (data.config?.triggerThought) {
            $("triggerInput").value = data.config.triggerThought;
            updateCharCount();
          }
          if (data.config?.setting) $("contextInput").value = data.config.setting;
          if (typeof data.config?.humanIllusion === "boolean") $("humanIllusionToggle").checked = data.config.humanIllusion;
          if (data.config?.lengthLevel) $("msgLengthSelect").value = data.config.lengthLevel;
          renderLive({ incremental: false });
          renderVerdict();
          setStatus("done");
          $("runsDrawer").classList.add("hidden");
          switchTab(state.verdict ? "verdict" : "live");
        }
      }
      if (did) {
        const canUseCloudRuns = state.backendAvailable && (state.serverRunsEnabled || Boolean(state.subscriptionToken || state.trial?.token));
        if (!canUseCloudRuns) {
          saveLocalRuns(getLocalRuns().filter((r) => r.id !== did));
        } else {
          const resp = await fetch(`/api/runs/${encodeURIComponent(did)}`, {
            method: "DELETE",
            credentials: "same-origin",
            headers: getRunAuthHeaders(),
          });
          if (!resp.ok) {
            saveLocalRuns(getLocalRuns().filter((r) => r.id !== did));
          }
        }
        refreshRuns();
      }
    });

    $("historySearch").addEventListener("input", renderTranscript);
    $("btnCopyMd").addEventListener("click", async () => {
      const md = state.messages
        .map((m) => (m.kind === "twist" ? `> ⚡ ${m.text}` : `**#${m.turn} ${m.voiceName}:** ${m.text}`))
        .join("\n\n");
      await copyToClipboard(md, $("btnCopyMd"), "copied");
    });
    $("btnDownloadMd").addEventListener("click", () => {
      const md = state.messages
        .map((m) => (m.kind === "twist" ? `> ⚡ ${m.text}` : `### #${m.turn} ${m.voiceName}\n\n${m.text}`))
        .join("\n\n");
      const url = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `council-lab-${state.runId || "run"}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    // Interactive Tutorial events
    $("btnTutorial").addEventListener("click", () => openTutorial(0));
    $("btnCloseTutorial").addEventListener("click", closeTutorial);
    $("btnTourSkip").addEventListener("click", closeTutorial);
    $("btnTourPrev").addEventListener("click", () => {
      state.tourStep = Math.max(0, state.tourStep - 1);
      renderTutorialStep();
    });
    $("btnTourNext").addEventListener("click", () => {
      const steps = TOUR_STEPS[state.lang] || TOUR_STEPS.en;
      if (state.tourStep >= steps.length - 1) closeTutorial();
      else {
        state.tourStep += 1;
        renderTutorialStep();
      }
    });
    $("tutorialDots").addEventListener("click", (e) => {
      const idx = e.target.getAttribute("data-tour-dot");
      if (idx !== null) {
        state.tourStep = Number(idx);
        renderTutorialStep();
      }
    });
    const repositionActiveTour = () => {
      if ($("tutorialModal").classList.contains("hidden")) return;
      const steps = TOUR_STEPS[state.lang] || TOUR_STEPS.en;
      const step = steps[state.tourStep];
      const targetEl = step?.target ? document.querySelector(step.target) : null;
      positionTourPopover(targetEl);
    };
    window.addEventListener("resize", () => requestAnimationFrame(repositionActiveTour));
    window.addEventListener("scroll", () => requestAnimationFrame(repositionActiveTour), true);

    $("btnPrintBrief").addEventListener("click", () => {
      switchTab("verdict");
      window.print();
    });
    $("btnExportPng").addEventListener("click", exportPngHandler);
    $("btnRunArena").addEventListener("click", runArenaComparison);
    $("btnDismissSponsor")?.addEventListener("click", () => $("sponsorBanner").classList.add("hidden"));

    $("btnProModal").addEventListener("click", () => openProModal());
    $("trialHeaderPill")?.addEventListener("click", () => openProModal());
    $("btnClosePro").addEventListener("click", () => closeModal($("proModal")));
    $("proModal").addEventListener("click", (e) => {
      if (e.target.id === "proModal") closeModal($("proModal"));
    });

    $("btnDemoSubscribe").addEventListener("click", async () => {
      const msg = $("subActionMsg");
      msg.textContent = "Activating demo credit pack...";
      try {
        const res = await fetch("/api/subscription/demo-activate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }).then((r) => r.json());
        if (res.ok && res.token) {
          state.subscriptionToken = res.token;
          safeStorageSet(LS_SUB_TOKEN, res.token);
          state.subscription = { ...state.subscription, ...res.subscriber, active: true };
          state.proUnlocked = true;
          $("subTokenInput").value = res.token;
          updateSubscriptionUI();
          updateTrialUI();
          refreshRuns();
          const credits = res.subscriber.creditsBalance ?? res.subscriber.credits_balance ?? res.subscriber.remaining ?? 25;
          msg.textContent = `Demo pack active! Token saved (${credits} non-expiring credits).`;
        } else {
          msg.textContent = res.error || "Could not activate demo credit pack.";
        }
      } catch (err) {
        msg.textContent = `Error: ${err.message}`;
      }
    });

    $("btnRestoreSub").addEventListener("click", async () => {
      const tok = $("subTokenInput").value.trim();
      const msg = $("subActionMsg");
      if (!tok) {
        msg.textContent = "Enter your credit access token (sub_...).";
        return;
      }
      msg.textContent = "Checking...";
      try {
        const res = await fetch("/api/subscription/lookup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: tok }),
        }).then((r) => r.json());
        if (res.ok && res.token) {
          state.subscriptionToken = res.token;
          safeStorageSet(LS_SUB_TOKEN, res.token);
          state.subscription = { ...state.subscription, ...res.subscriber, active: true };
          state.proUnlocked = true;
          updateSubscriptionUI();
          updateTrialUI();
          refreshRuns();
          const credits = res.subscriber.creditsBalance ?? res.subscriber.credits_balance ?? res.subscriber.remaining ?? 0;
          msg.textContent = `Pack active (${credits} non-expiring credits left).`;
        } else {
          msg.textContent = res.error || "Token not found.";
        }
      } catch (err) {
        msg.textContent = `Error: ${err.message}`;
      }
    });

    $("btnLogoutSub").addEventListener("click", () => {
      state.subscriptionToken = "";
      state.subscription = { ...state.subscription, active: false, remaining: 0 };
      if (!state.licenseKey) state.proUnlocked = false;
      safeStorageRemove(LS_SUB_TOKEN);
      $("subTokenInput").value = "";
      $("subActionMsg").textContent = "Signed out of subscription.";
      updateSubscriptionUI();
    });
    $("btnActivatePro").addEventListener("click", async () => {
      const brand = $("whiteLabelInput").value.trim() || "Council Lab";
      const lic = $("licenseKeyInput").value.trim();
      state.whiteLabel = brand;
      safeStorageSet(LS_BRAND, brand);
      const out = $("proActivateMsg");

      if (!state.proGateEnabled) {
        if (lic) {
          state.licenseKey = lic;
          safeStorageSet(LS_LICENSE, lic);
        }
        out.textContent = "Saved!";
        return;
      }

      if (!lic) {
        out.textContent = "Enter a license key first.";
        return;
      }
      out.textContent = "Verifying...";
      try {
        const res = await fetch("/api/verify-license", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ licenseKey: lic }),
        }).then((r) => r.json());
        if (res.valid) {
          state.proUnlocked = true;
          state.licenseKey = lic;
          safeStorageSet(LS_LICENSE, lic);
          out.textContent = res.message || "Pro activated!";
          updateSubscriptionUI();
        } else {
          out.textContent = res.error || "Invalid license key.";
        }
      } catch (err) {
        out.textContent = `Error: ${err.message}`;
      }
    });
    $("btnClearPro").addEventListener("click", () => {
      state.proUnlocked = Boolean(state.subscription?.active);
      state.licenseKey = "";
      state.whiteLabel = "Council Lab";
      safeStorageRemove(LS_LICENSE);
      safeStorageRemove(LS_BRAND);
      $("whiteLabelInput").value = "Council Lab";
      $("licenseKeyInput").value = "";
      $("proActivateMsg").textContent = "Reset.";
      updateSubscriptionUI();
    });

    const renderLegalBody = () => {
      $("legalBody").innerHTML =
        state.lang === "ar"
          ? `<h4>١. الخصوصية وبياناتك</h4><p>مفاتيح الـ API اختيارية وتنحفظ داخل متصفحك بس (localStorage)، وما نخزّنها أو نبيعها بأي قاعدة بيانات.</p><h4>٢. مزودو الذكاء الاصطناعي</h4><p>لو شغّلت الوضع السحابي ينرسل النص لـ Google Gemini أو Groq عشان يجاوب. أما الذكاء المحلي (WebLLM) فيشتغل بالكامل على جهازك بدون ما يطلع برا.</p><h4>٣. تنبيه مهم</h4><p>كل النقاشات والملخصات هنا للعصف الذهني وتبادل الأفكار فقط، وما تعتبر استشارة مالية أو قانونية أو طبية.</p>`
          : `<h4>1. Privacy &amp; Local Storage</h4><p>Your optional API keys and public-mode saved sessions stay strictly inside your browser (localStorage) and are never stored in a shared database.</p><h4>2. Third-Party AI Providers</h4><p>Cloud modes forward prompts to your selected AI provider (Google Gemini or Groq). In-Browser AI (WebLLM) runs entirely on your local device via WebGPU.</p><h4>3. AI Disclaimer &amp; Terms</h4><p>All council debates, verdicts, and recommendations are AI-generated for brainstorming and exploratory purposes only and do not constitute legal, financial, career, or medical advice. You are responsible for reviewing outputs before acting.</p>`;
    };

    $("btnLegalModal").addEventListener("click", () => {
      renderLegalBody();
      openModal($("legalModal"));
    });
    $("btnCloseLegal").addEventListener("click", () => closeModal($("legalModal")));
    $("btnCloseLegalBottom").addEventListener("click", () => closeModal($("legalModal")));
    $("legalModal").addEventListener("click", (e) => {
      if (e.target.id === "legalModal") closeModal($("legalModal"));
    });

    if (safeStorageGet(LS_HERO_DISMISSED) === "1") {
      $("heroStrip")?.classList.add("hidden");
    }
    setAdvancedExpanded(state.templateId === "custom" || safeStorageGet(LS_SIMPLE_MODE) === "1");

    $("btnToggleAdvanced")?.addEventListener("click", () => {
      const expanded = $("advancedControlsWrap").classList.contains("hidden");
      setAdvancedExpanded(expanded);
    });
    $("maxTurnsInput")?.addEventListener("input", updateAdvancedSummaryBadge);
    $("btnSampleDemo")?.addEventListener("click", runInstantSampleDemo);
    $("btnQuickStartFree")?.addEventListener("click", async () => {
      if (state.loopActive) return;
      const cfg = getEngineApiConfig();
      const hasOwn = cfg.cloudProvider === "groq" ? Boolean(cfg.groqKey) : Boolean(cfg.geminiKey);
      if (!hasOwn && !state.subscription?.active && state.trial?.enabled && (state.trial.sessionsRemaining ?? 0) <= 0 && (state.trial.activeCallsRemaining ?? 0) <= 0) {
        $("keyDrawer").classList.remove("hidden");
        showError(t("trialUsedUpMsg"));
        return;
      }
      if (!$("triggerInput").value.trim()) {
        const activeTpl = templateById(state.templateId);
        $("triggerInput").value = activeTpl[state.lang]?.starters?.[0]?.text || "";
        updateCharCount();
      }
      await runLoop(true);
    });
    $("btnDismissHero")?.addEventListener("click", () => {
      $("heroStrip")?.classList.add("hidden");
      safeStorageSet(LS_HERO_DISMISSED, "1");
    });

    $("btnOpenAiArchitect")?.addEventListener("click", openAiArchitectModal);
    $("btnCloseAiArchitect")?.addEventListener("click", () => closeModal($("aiArchitectModal")));
    $("btnCancelAiArchitect")?.addEventListener("click", () => closeModal($("aiArchitectModal")));
    $("aiArchitectModal")?.addEventListener("click", (e) => {
      if (e.target.id === "aiArchitectModal") closeModal($("aiArchitectModal"));
    });
    $("archGoalChips")?.addEventListener("click", (e) => {
      const val = e.target.getAttribute("data-arch-goal");
      if (val) $("archGoalInput").value = val;
    });
    $("aiArchitectForm")?.addEventListener("submit", generateAiCustomCouncil);

    // Never auto-popup tutorial modal on first visit — let visitor explore cleanly
    loadSharedBriefFromHash();
  }

  init();
})();
