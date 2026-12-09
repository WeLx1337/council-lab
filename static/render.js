/**
 * DOM rendering, incremental chat/Q&A updates, and accessible modal focus management.
 */

import { $, esc, state, t } from "./state.js";
import { ARCHETYPES, TEMPLATES, archById, templateById } from "./templates.js";

const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let activeModal = null;
let previousFocus = null;

function handleModalKeydown(e) {
  if (!activeModal || activeModal.classList.contains("hidden")) return;
  if (e.key === "Escape") {
    e.preventDefault();
    closeModal(activeModal);
    return;
  }
  if (e.key === "Tab") {
    const focusables = Array.from(activeModal.querySelectorAll(FOCUSABLE_SEL)).filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

function groundingSourcesHtml(sources) {
  const links = (Array.isArray(sources) ? sources : [])
    .filter((source) => {
      try {
        return ["https:", "http:"].includes(new URL(source?.url).protocol);
      } catch {
        return false;
      }
    })
    .slice(0, 8)
    .map((source) => `<a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">${esc(source.title || source.url)}</a>`);
  return links.length
    ? `<div class="grounding-sources muted"><strong>${esc(t("webSearchSources"))}:</strong> ${links.join(" · ")}</div>`
    : "";
}

document.addEventListener("keydown", handleModalKeydown);

export function openModal(modalEl) {
  if (!modalEl) return;
  previousFocus = document.activeElement;
  activeModal = modalEl;
  modalEl.classList.remove("hidden");
  const focusables = Array.from(modalEl.querySelectorAll(FOCUSABLE_SEL)).filter((el) => el.offsetParent !== null);
  if (focusables[0]) {
    requestAnimationFrame(() => focusables[0].focus());
  }
}

export function closeModal(modalEl) {
  if (!modalEl) return;
  modalEl.classList.add("hidden");
  if (activeModal === modalEl) {
    activeModal = null;
    if (previousFocus && typeof previousFocus.focus === "function") {
      previousFocus.focus();
    }
    previousFocus = null;
  }
}

export function switchTab(name) {
  document.querySelectorAll(".tab").forEach((tabEl) => tabEl.classList.toggle("active", tabEl.dataset.tab === name));
  document.querySelectorAll(".tab-pane").forEach((pane) => pane.classList.toggle("active", pane.id === `tab-${name}`));
  if (name === "history") {
    renderTranscript();
  }
}

export function updateCharCount() {
  const inp = $("triggerInput");
  const out = $("triggerCharCount");
  if (!inp || !out) return;
  const len = inp.value.length;
  out.textContent = `${len} / 2000`;
  out.classList.toggle("char-warn", len > 1800);
}

export function syncPersonasFromDom() {
  const lang = state.lang;
  state.personas = state.personas.map((p, i) => {
    const arch = archById($(`vArch${i}`)?.value || p.archId);
    return {
      idx: i,
      archId: arch.id,
      name: $(`vName${i}`)?.value.trim() || p.name || arch[lang].defaultName,
      model: p.model || "gemini-2.5-flash-lite",
      desc: $(`vDesc${i}`)?.value.trim() || arch[lang].desc,
    };
  });
}

export function getVoicesConfig() {
  syncPersonasFromDom();
  const lang = state.lang;
  return state.personas.map((p) => ({
    ...p,
    archName: archById(p.archId)[lang].name,
  }));
}

export function renderTemplatesUI() {
  const lang = state.lang;
  const visibleTemplates = TEMPLATES;
  const activeTpl = templateById(state.templateId);
  $("templateBadge").textContent = activeTpl[lang].badge;
  $("templateDesc").textContent = activeTpl[lang].desc;

  $("templatePills").innerHTML = visibleTemplates
    .map((tpl) => {
      return `<button class="tpl-pill ${tpl.id === state.templateId ? "active" : ""}" type="button" data-tpl="${tpl.id}">${esc(tpl[lang].name)}</button>`;
    })
    .join("");

  const optsHtml = visibleTemplates
    .filter((tpl) => tpl.id !== "custom")
    .map((tpl) => `<option value="${tpl.id}">${esc(tpl[lang].name)}</option>`)
    .join("");
  if ($("arenaPanelA") && $("arenaPanelB")) {
    const prevA = $("arenaPanelA").value || "startup";
    const prevB = $("arenaPanelB").value || "life";
    $("arenaPanelA").innerHTML = optsHtml;
    $("arenaPanelB").innerHTML = optsHtml;
    $("arenaPanelA").value = prevA;
    $("arenaPanelB").value = prevB;
  }

  $("starterChips").innerHTML = activeTpl[lang].starters
    .map((s) => `<button class="chip" type="button" data-trigger="${esc(s.text)}">${esc(s.label)}</button>`)
    .join("");
}

export function renderVoiceStrip() {
  const strip = $("voiceStrip");
  if (!strip || !state.personas.length) return;
  strip.innerHTML = state.personas
    .map((v, i) => {
      const displayName = $(`vName${i}`)?.value.trim() || v.name;
      const count = state.messages.filter((m) => m.kind !== "twist" && m.voiceIdx === i).length;
      const activeCls = state.activeVoiceIdx === i ? `active-${i % 6}` : "";
      return `
        <div class="voice-pill ${activeCls}">
          <span class="voice-name-${i % 6}">${esc(displayName)}</span>
          <span class="muted">${count}×</span>
        </div>`;
    })
    .join("");
}

export function renderPersonaCards(updateSummaryBadgeFn) {
  const lang = state.lang;
  $("personasCountLabel").textContent = `${state.personas.length} ${t("personasWord")}`;
  $("btnAddPersona").disabled = state.personas.length >= 6;

  $("voicesContainer").innerHTML = state.personas
    .map((p, i) => {
      const archOpts = ARCHETYPES.map(
        (a) => `<option value="${a.id}" ${a.id === p.archId ? "selected" : ""}>${esc(a[lang].name)}</option>`
      ).join("");
      const removeBtn =
        state.personas.length > 2
          ? `<button class="btn btn-ghost btn-sm" type="button" data-del-persona="${i}" title="Remove">&times;</button>`
          : "";

      return `
        <section class="card voice-card" data-idx="${i}">
          <div class="voice-head">
            <div class="voice-title">
              <span class="voice-badge vb-${i % 6}">${i + 1}</span>
              <input id="vName${i}" class="name-input" type="text" value="${esc(p.name)}" maxlength="24" />
            </div>
            <div class="btn-row">
              <button class="btn btn-ghost btn-sm" type="button" data-rand-voice="${i}">${esc(t("randOneBtn"))}</button>
              ${removeBtn}
            </div>
          </div>
          <div class="field">
            <label for="vArch${i}">Archetype</label>
            <select id="vArch${i}" data-arch-idx="${i}">${archOpts}</select>
          </div>
          <div class="field mt-xs">
            <textarea id="vDesc${i}" rows="2">${esc(p.desc)}</textarea>
          </div>
        </section>`;
    })
    .join("");

  renderVoiceStrip();
  if (updateSummaryBadgeFn) updateSummaryBadgeFn();
}

function buildMessageHtml(m) {
  if (m.kind === "twist") {
    return `<div class="twist-card" dir="auto"><strong>${esc(t("twistLabel"))}</strong> ${esc(m.text)}</div>`;
  }
  const latencyTag = m.latencyMs ? ` (${(m.latencyMs / 1000).toFixed(1)}s)` : "";
  const cIdx = m.voiceIdx % 6;
  return `
    <div class="thought-card" data-idx="${cIdx}">
      <div class="thought-meta">
        <span class="voice-name-${cIdx}">${esc(m.voiceName)}</span>
        <span>#${m.turn}</span>
        <span>${esc(m.archName)} &middot; ${esc(m.model)}${latencyTag}</span>
      </div>
      <div class="thought-body" dir="auto">${esc(m.text)}</div>
      ${groundingSourcesHtml(m.groundingSources)}
    </div>`;
}

export function renderLive({ incremental = false } = {}) {
  const container = $("liveStream");
  const trigger = $("triggerInput").value.trim();

  if (state.messages.length === 0) {
    state.renderedMsgCount = 0;
    state.renderedRunKey = "";
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">&#129504;</div>
        <h3>${esc(t("emptyTitle"))}</h3>
        <p>${esc(t("emptyBody"))}</p>
      </div>`;
    renderVoiceStrip();
    if ($("tab-history").classList.contains("active")) renderTranscript();
    return;
  }

  const runKey = `${state.lang}:${trigger}`;
  const canAppend =
    incremental &&
    state.renderedRunKey === runKey &&
    state.renderedMsgCount > 0 &&
    state.renderedMsgCount <= state.messages.length &&
    container.querySelector(".trigger-banner");

  if (canAppend) {
    const newMsgs = state.messages.slice(state.renderedMsgCount);
    if (newMsgs.length > 0) {
      container.insertAdjacentHTML("beforeend", newMsgs.map(buildMessageHtml).join(""));
      state.renderedMsgCount = state.messages.length;
    }
  } else {
    container.innerHTML =
      `<div class="trigger-banner" dir="auto"><strong>${esc(t("triggerLabel"))}</strong> ${esc(trigger)}</div>` +
      state.messages.map(buildMessageHtml).join("");
    state.renderedMsgCount = state.messages.length;
    state.renderedRunKey = runKey;
  }

  container.scrollTop = container.scrollHeight;
  renderVoiceStrip();
  if ($("tab-history").classList.contains("active")) {
    renderTranscript();
  }
}

export function renderTranscript() {
  const q = ($("historySearch").value || "").trim().toLowerCase();
  const list = q
    ? state.messages.filter((m) => m.text.toLowerCase().includes(q) || (m.voiceName || "").toLowerCase().includes(q))
    : state.messages;

  $("historyTranscript").innerHTML = list.length
    ? list
        .map((m) => {
          if (m.kind === "twist") {
            return `<div class="twist-card" style="margin-bottom:8px;"><strong>${esc(t("twistLabel"))}</strong> ${esc(m.text)}</div>`;
          }
          const cIdx = m.voiceIdx % 6;
          return `
            <div class="note-item">
              <div class="thought-meta">
                <span class="voice-name-${cIdx}">${esc(m.voiceName)}</span>
                <span>#${m.turn}</span>
                <span>${esc(m.model)}</span>
              </div>
              <div dir="auto">${esc(m.text)}</div>
            </div>`;
        })
        .join("")
    : `<p class="muted">—</p>`;
}

export function appendFollowUpItem(item) {
  const thread = $("followupThread");
  if (!thread) return;
  const html = `
    <div class="followup-q" dir="auto">Q → ${esc(item.targetLabel)}: ${esc(item.question)}</div>
    <div class="followup-a" dir="auto"><strong>${esc(item.targetLabel)}</strong> <span class="muted">(${esc(item.model)})</span>\n${esc(item.answer)}</div>`;
  thread.insertAdjacentHTML("beforeend", html);
}

export function setFollowupTyping(show, label = "") {
  const el = $("followupTyping");
  if (!el) return;
  el.classList.toggle("hidden", !show);
  const txt = el.querySelector(".followup-typing-text");
  if (txt) txt.textContent = label || t("followupTyping");
}

export function renderVerdict() {
  const el = $("verdictContent");
  const dot = $("verdictDot");
  const toolbar = $("verdictToolbar");
  if (!state.verdict) {
    dot.className = "dot dot-off";
    toolbar.classList.add("hidden");
    el.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">&#9878;&#65039;</div>
        <h3>${esc(t("verdictEmptyTitle"))}</h3>
        <p>${esc(t("verdictEmptyBody"))}</p>
      </div>`;
    return;
  }
  dot.className = "dot dot-ok";
  toolbar.classList.remove("hidden");
  const v = state.verdict;
  const colors = ["var(--v0)", "var(--v1)", "var(--v2)", "var(--v3)", "var(--v4)", "var(--v5)"];

  const barsHtml = (v.dominance || [])
    .map(
      (d, idx) => `
    <div class="bar-row">
      <strong>${esc(d.voice)}</strong>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, Math.max(0, d.percent || 0))}%;background:${colors[idx % 6]}"></div></div>
      <span>${d.percent}%</span>
    </div>`
    )
    .join("");

  const upsidesHtml = (v.upsides || []).map((u) => `<li>${esc(u)}</li>`).join("");
  const risksHtml = (v.risks || []).map((r) => `<li>${esc(r)}</li>`).join("");
  const stepsHtml = (v.nextSteps || []).map((s) => `<li>${esc(s)}</li>`).join("");
  const notesHtml = (v.blindSpots || [])
    .map((n) => `<div class="note-item"><strong>${esc(n.title)}</strong><div class="muted">${esc(n.detail)}</div></div>`)
    .join("");
  const ideasHtml = (v.weirdSparks || [])
    .map((i) => `<div class="idea-item"><strong>${esc(i.title)}</strong><div>${esc(i.detail)}</div></div>`)
    .join("");

  const illusionCard = v.illusionCheck
    ? `<div class="report-card">
         <h3>${esc(t("briefIllusionTitle"))}</h3>
         <p><span class="illusion-badge ${v.illusionCheck.held !== false ? "illusion-held" : "illusion-cracked"}">${esc(v.illusionCheck.statusLabel || (v.illusionCheck.held !== false ? "Consistent" : "Cracked"))}</span></p>
         <p class="muted mt-xs">${esc(v.illusionCheck.summary || "")}</p>
       </div>`
    : "";

  const voices = getVoicesConfig();
  const targetOpts = [
    `<option value="council">${esc(t("followupCouncilOpt"))}</option>`,
    ...voices.map((p) => `<option value="${p.idx}">${esc(t("followupAskPrefix"))} ${esc(p.name)} (${esc(p.archName)})</option>`),
  ].join("");
  const chipBtns = t("followupChips")
    .map((c) => `<button class="chip" type="button" data-fq="${esc(c)}">${esc(c)}</button>`)
    .join("");
  const threadHtml = state.followUps
    .map(
      (f) => `
      <div class="followup-q" dir="auto">Q → ${esc(f.targetLabel)}: ${esc(f.question)}</div>
      <div class="followup-a" dir="auto"><strong>${esc(f.targetLabel)}</strong> <span class="muted">(${esc(f.model)})</span>\n${esc(f.answer)}${groundingSourcesHtml(f.groundingSources)}</div>`
    )
    .join("");

  const topBanner = state.isSharedBrief
    ? `<div class="shared-brief-banner">
         <span>${esc(t("sharedBannerTitle"))}</span>
         <button id="btnClearShared" class="btn btn-primary btn-sm" type="button">${esc(t("sharedBannerBtn"))}</button>
       </div>`
    : state.isSampleDemo
    ? `<div class="shared-brief-banner">
         <span>${esc(t("sampleBannerTitle"))}</span>
         <button id="btnClearSample" class="btn btn-primary btn-sm" type="button">${esc(t("sampleBannerBtn"))}</button>
       </div>`
    : "";

  el.innerHTML = `
    ${topBanner}
    <div class="report-grid">
      <div class="report-card">
        <h3>${esc(t("briefVerdictTitle"))}</h3>
        <div class="verdict-callout"><strong>${esc(v.headline || "")}</strong><p class="mt-xs">${esc(v.finalDecision || "")}</p></div>
        ${groundingSourcesHtml(v.groundingSources)}
      </div>

      <div class="report-card">
        <h3>${esc(t("briefStepsTitle"))}</h3>
        <ol class="steps-list">${stepsHtml || "<li>—</li>"}</ol>
      </div>

      <div class="share-cta-card">
        <div>
          <strong>${esc(t("verdictShareTitle"))}</strong>
          <div class="muted" style="font-size:12px;">${esc(t("verdictShareSub"))}</div>
        </div>
        <div class="btn-row" style="flex-wrap:wrap;">
          <button id="btnInlineExportPng" class="btn btn-primary btn-sm" type="button">${esc(t("exportPngBtn"))}</button>
          <button id="btnInlineShareLink" class="btn btn-secondary btn-sm" type="button">${esc(t("copyShareLinkBtn"))}</button>
          <button id="btnShareWhatsApp" class="btn btn-secondary btn-sm" type="button">${esc(t("shareWhatsAppBtn"))}</button>
          <button id="btnShareX" class="btn btn-secondary btn-sm" type="button">${esc(t("shareXBtn"))}</button>
        </div>
      </div>

      ${illusionCard}

      <div class="report-card">
        <h3>${esc(t("briefMatrixTitle"))}</h3>
        <div class="matrix-grid">
          <div class="matrix-col"><h4>${esc(t("briefUpsides"))}</h4><ul>${upsidesHtml || "<li>—</li>"}</ul></div>
          <div class="matrix-col"><h4>${esc(t("briefRisks"))}</h4><ul>${risksHtml || "<li>—</li>"}</ul></div>
        </div>
      </div>

      <div class="report-card">
        <h3>${esc(t("briefDomTitle"))}</h3>
        ${barsHtml}
        <p class="muted mt-xs">${esc(v.winnerReason || "")}</p>
      </div>

      ${
        v.bestQuote
          ? `<div class="report-card"><h3>${esc(t("briefQuoteTitle"))}</h3><div class="quote-box">"${esc(v.bestQuote)}"</div></div>`
          : ""
      }

      <div class="report-card">
        <h3>${esc(t("briefBlindTitle"))}</h3>
        ${notesHtml || '<p class="muted">—</p>'}
      </div>

      <div class="report-card">
        <h3>${esc(t("briefSparksTitle"))}</h3>
        ${ideasHtml || '<p class="muted">—</p>'}
      </div>

      <div class="followup-box">
        <h3>${esc(t("followupTitle"))}</h3>
        <p class="muted" style="margin:0 0 10px;font-size:12px;">${esc(t("followupSubtitle"))}</p>
        <form id="followupForm" class="followup-controls">
          <select id="followupTargetSelect">${targetOpts}</select>
          <input id="followupInput" dir="auto" type="text" placeholder="${esc(t("followupPh"))}" />
          <button id="btnSendFollowup" class="btn btn-primary btn-sm" type="submit">${esc(t("followupSendBtn"))}</button>
        </form>
        <div id="followupChips" class="starter-chips">${chipBtns}</div>
        <div id="followupTyping" class="typing-indicator hidden" style="margin-top:8px;border-radius:8px;border:1px solid var(--border-soft);">
          <span class="typing-dots"><span></span><span></span><span></span></span>
          <span class="followup-typing-text">${esc(t("followupTyping"))}</span>
        </div>
        <div id="followupThread" class="followup-thread">${threadHtml}</div>
      </div>
    </div>`;
}

export function renderArenaProgress(stepIdx, nameA, nameB) {
  const el = $("arenaContent");
  if (!el) return;
  const phases = [t("arenaPhase1"), t("arenaPhase2"), t("arenaPhase3")];
  el.innerHTML = `
    <div class="empty-state">
      <div class="empty-icon">&#9876;&#65039;</div>
      <h3>${esc(nameA)} vs ${esc(nameB)}</h3>
      <div class="arena-progress">
        ${phases
          .map(
            (p, idx) =>
              `<div class="arena-step ${idx < stepIdx ? "done" : idx === stepIdx ? "active" : ""}">${esc(p)}</div>`
          )
          .join("")}
      </div>
    </div>`;
}

export function renderArena() {
  const el = $("arenaContent");
  if (!el) return;
  if (!state.arenaResult) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">&#9876;&#65039;</div>
        <h3>${esc(t("arenaEmptyTitle"))}</h3>
        <p>${esc(t("arenaEmptyBody"))}</p>
      </div>`;
    return;
  }
  const r = state.arenaResult;
  const renderSide = (side) => `
    <div class="arena-col">
      <div class="report-card">
        <h3>${esc(side.name)}</h3>
        <div class="verdict-callout"><strong>${esc(side.verdict.headline || "")}</strong><p class="mt-xs">${esc(side.verdict.finalDecision || "")}</p></div>
        <ol class="steps-list mt-xs">${(side.verdict.nextSteps || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
      </div>
      <div class="report-card">
        ${side.turns.map((m) => `<div class="note-item"><strong>${esc(m.voiceName)}:</strong> <span class="muted">${esc(m.message)}</span></div>`).join("")}
      </div>
    </div>`;

  el.innerHTML = `
    <div class="report-grid">
      <div class="report-card">
        <h3>&#9878;&#65039; ${state.lang === "ar" ? "حكم المقارنة النهائي" : "Arena Judge Comparison"}</h3>
        <p><strong>${state.lang === "ar" ? "نقطة الاتفاق:" : "Where Both Agreed:"}</strong> ${esc(r.judge.agreed || "")}</p>
        <p><strong>${state.lang === "ar" ? "أكبر تعارض:" : "Biggest Clash:"}</strong> ${esc(r.judge.clashed || "")}</p>
        <p class="verdict-callout mt-xs"><strong>${state.lang === "ar" ? "التوصية الجامعة:" : "Balanced Winner Takeaway:"}</strong> ${esc(r.judge.takeaway || "")}</p>
      </div>
      <div class="arena-grid">
        ${renderSide(r.sideA)}
        ${renderSide(r.sideB)}
      </div>
    </div>`;
}
