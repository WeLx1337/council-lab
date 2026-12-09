/**
 * Pure prompt builders for Council Lab debates, synthesis, Q&A, Arena, and AI Architect.
 */

import { ARCHETYPES } from "./templates.js";

export function getLengthRuleText(level = "none", engineMode = "batched-api") {
  if (level === "none" && engineMode === "browser-webllm") {
    return "Keep your reply focused and natural (2–3 sentences, plain prose, no bullet lists).";
  }
  const map = {
    none: "Speak naturally in plain prose (no bullet lists) at whatever length fits the moment—no fixed length restriction.",
    short: "Keep it short and punchy (1–2 natural sentences, plain prose, no bullet lists).",
    medium: "Keep it medium conversational length (2–4 natural sentences, plain prose, no bullet lists).",
    long: "Express a fuller, detailed perspective (4–7 rich sentences, plain prose, no bullet lists).",
  };
  return map[level] || map.none;
}

export function buildSystemInstruction({ voice, allVoices, triggerThought, aiLang, setting, humanIllusion, lengthRule }) {
  const peers = allVoices.filter((v) => v.idx !== voice.idx).map((v) => v.name).join(", ");
  const langRule =
    aiLang === "ar"
      ? "LANGUAGE: Speak ONLY in warm, friendly, natural Saudi/Gulf everyday Arabic (لهجة عربية بيضاء سعودية/خليجية قريبة وبسيطة ومفهومة بدون تصنّع أو فصحى أكاديمية ثقيلة). Do NOT mix English, Chinese, or other languages."
      : "LANGUAGE: Write ONLY in natural conversational English.";

  const identityRule = humanIllusion
    ? `You are a real human being named "${voice.name}" talking with ${peers}. Never reveal or imply you are an AI, assistant, or model, and treat the others as real humans too.`
    : `You are ONLY "${voice.name}" (${voice.archName}) in a multi-perspective discussion alongside ${peers}. Never mention AI prompts.`;

  return [
    identityRule,
    setting ? `Setting: ${setting}` : "",
    `Your personality & stance (${voice.archName}): ${voice.desc}`,
    `Topic / Prompt: "${triggerThought}"`,
    langRule,
    `STRICT RULES:`,
    `1. Speak ONLY as "${voice.name}" in first person. NEVER write lines or replies for ${peers}.`,
    `2. NEVER start your message with "${voice.name}:" or "[${voice.name}]:" and NEVER write stage directions in parentheses.`,
    `3. Respond directly to what the other participants just said—agree, push back, or build on it naturally.`,
    `4. ${lengthRule}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildContentsForVoice(voiceIdx, triggerThought, messages, activeVoice) {
  const contents = [];
  let pendingUserLines = [`Topic / Situation: ${triggerThought}`];
  const flushPending = (isFinal = false) => {
    if (pendingUserLines.length > 0) {
      if (isFinal && activeVoice) {
        pendingUserLines.push(`Now reply ONLY as "${activeVoice.name}" (no name prefix, do not speak for anyone else).`);
      }
      contents.push({ role: "user", parts: [{ text: pendingUserLines.join("\n") }] });
      pendingUserLines = [];
    }
  };

  for (const m of messages) {
    if (m.kind === "twist") {
      pendingUserLines.push(`Sudden update / constraint: ${m.text}`);
    } else if (m.voiceIdx === voiceIdx) {
      flushPending(false);
      contents.push({ role: "model", parts: [{ text: m.text }] });
    } else {
      pendingUserLines.push(`${m.voiceName} said: "${m.text}"`);
    }
  }
  flushPending(true);

  if (contents.length > 0 && contents[contents.length - 1].role === "model") {
    contents.push({
      role: "user",
      parts: [{ text: `Continue as "${activeVoice?.name || "yourself"}" only—without writing for other participants.` }],
    });
  }
  return contents;
}

export function buildVerdictPrompt({ trigger, voices, aiLang, humanIllusion, messages }) {
  const log = messages
    .map((m) => (m.kind === "twist" ? `[EVENT / TWIST]: ${m.text}` : `[#${m.turn} ${m.voiceName}]: ${m.text}`))
    .join("\n");

  const langLine =
    aiLang === "ar"
      ? "Write ALL JSON string values in warm, friendly, everyday Arabic (عربي بسيط وقريب ومباشر بدون لغة كتب ثقيلة). Keep the JSON keys in English."
      : "Write ALL JSON string values in English.";

  const domSchema = voices.map((v) => `    { "voice": "${v.name}", "percent": ${Math.round(100 / voices.length)} }`).join(",\n");
  const illusionField = humanIllusion
    ? `,\n  "illusionCheck": { "held": true, "statusLabel": "Illusion Held", "summary": "Did participants stay natural without breaking character?" }`
    : "";

  return `Analyze this multi-perspective discussion and produce an Actionable Decision Brief.
Topic: "${trigger}"
Participants: ${voices.map((v) => `${v.name} (${v.archName})`).join(", ")}
${langLine}

TRANSCRIPT:
${log}

Return strictly valid JSON with these exact keys:
{
  "headline": "Short punchy 4-8 word outcome title",
  "finalDecision": "2-3 sentences summarizing where the debate led and the recommended verdict",
  "dominance": [
${domSchema}
  ],
  "winnerReason": "1-2 sentences on which perspective carried the strongest weight and why",
  "upsides": ["2 to 4 concise key upsides or strengths"],
  "risks": ["2 to 4 concise key risks and how to mitigate them"],
  "nextSteps": ["3 concrete, specific action steps the user can take next"],
  "bestQuote": "One sharpest or most insightful quote from the transcript",
  "blindSpots": [
    { "title": "Short title", "detail": "Important nuance, tension, or blind spot to note" }
  ],
  "weirdSparks": [
    { "title": "Short idea title", "detail": "A good or unexpected idea worth keeping an eye on" }
  ]${illusionField}
}`;
}

export function buildFollowUpConfig({ targetVal, voices, aiLang, trigger, verdict, messages, question, councilLabel }) {
  const langRule = aiLang === "ar" ? "Answer ONLY in clear, natural Arabic (العربية)." : "Answer ONLY in clear English.";
  const log = messages
    .map((m) => (m.kind === "twist" ? `[EVENT]: ${m.text}` : `[#${m.turn} ${m.voiceName}]: ${m.text}`))
    .join("\n");

  let targetLabel = councilLabel;
  let sys = "";
  if (targetVal === "council") {
    sys = `You represent the unified Council summarizing the debate for the user. ${langRule} Be direct, practical, and reference specific points from the debate and verdict.`;
  } else {
    const p = voices[Number(targetVal)] || voices[0];
    targetLabel = p.name;
    sys = `You are "${p.name}" (${p.archName}): ${p.desc}. ${langRule} Stay strictly in character and answer the user's interrogation directly based on what you argued during the session.`;
  }

  const prompt = [
    `TOPIC: "${trigger}"`,
    `VERDICT SUMMARY: ${verdict.headline} — ${verdict.finalDecision}`,
    log ? `TRANSCRIPT:\n${log}` : `TRANSCRIPT: (Shared brief summary only — answer using the Verdict above.)`,
    `USER QUESTION TO ${targetLabel}: "${question}"`,
    `Respond concisely and incisively (2–4 sentences).`,
  ].join("\n\n");

  return { targetLabel, sys, prompt };
}

export function buildAiArchitectPrompt({ goal, tone, count, prefs, aiLang }) {
  const toneDescriptions = {
    balanced: "Balanced, candid, constructive, covering both upsides and real risks",
    sharp: "Ruthlessly honest stress-test; challenges assumptions and finds flaws",
    supportive: "Warm, practical, encouraging problem-solving focused on solutions",
    bold: "Imaginative, unconventional, high-upside divergent creative thinking",
    casual: "Natural, warm, relatable coffee-shop conversation without stiffness",
  };

  const archIdsList = ARCHETYPES.map((a) => a.id).join(", ");
  const langInstruction =
    aiLang === "ar"
      ? "Write ALL string values (setting, suggestedPrompt, persona name, persona desc) in warm, friendly, natural everyday Arabic (عربي بسيط وقريب بدون فصحى أكاديمية ثقيلة). Keep JSON keys and archId in English."
      : "Write ALL string values (setting, suggestedPrompt, persona name, persona desc) in natural, sharp English.";

  return `Design a custom ${count}-member AI discussion council tailored specifically to this user's answers:
1. User Goal / Topic: "${goal}"
2. Desired Vibe / Debate Style: ${toneDescriptions[tone] || toneDescriptions.balanced}
3. Desired Member Count: ${count} distinct, non-overlapping personas
4. User Preferences / Constraints: "${prefs || "None specified — optimize for maximum insight"}"

${langInstruction}

Valid archId values (pick the closest fit for each member): ${archIdsList}

Return ONLY valid JSON with this exact schema:
{
  "setting": "1 crisp sentence describing the discussion room/vibe",
  "suggestedPrompt": "A compelling, specific opening dilemma/idea matching the user's goal",
  "personas": [
    {
      "name": "Short distinctive persona name (1-2 words)",
      "archId": "one of the valid archId values above",
      "desc": "1-2 sentences describing their exact expertise, angle, and personality toward this user's goal"
    }
  ]
}`;
}

export function buildArenaVerdictPrompt({ trigger, panelName, turns, aiLang }) {
  const langLine =
    aiLang === "ar"
      ? "Write ALL JSON string values in warm, friendly everyday Arabic (عربي بسيط وقريب). Keep keys in English."
      : "Write ALL JSON values in English.";
  return `Summarize this debate on "${trigger}" by ${panelName}.\n${langLine}\nTRANSCRIPT:\n${turns.map((x) => `${x.voiceName}: ${x.message}`).join("\n")}\nReturn ONLY valid JSON: {"headline":"4-8 words","finalDecision":"2 sentences","nextSteps":["Step 1","Step 2","Step 3"]}`;
}

export function buildArenaJudgePrompt({ trigger, sideA, sideB, aiLang }) {
  const langLine =
    aiLang === "ar"
      ? "Write ALL JSON string values in warm, friendly everyday Arabic (عربي بسيط وقريب). Keep keys in English."
      : "Write ALL JSON values in English.";
  return `Compare two council verdicts on "${trigger}":\nPANEL A (${sideA.name}): ${sideA.verdict.headline} — ${sideA.verdict.finalDecision}\nPANEL B (${sideB.name}): ${sideB.verdict.headline} — ${sideB.verdict.finalDecision}\n${langLine}\nReturn ONLY valid JSON: {"agreed":"1-2 sentences","clashed":"1-2 sentences","takeaway":"2 sentences"}`;
}
