/**
 * Shareable Social Result Card Generator (1200x675 PNG via HTML5 Canvas)
 * Supports Dark & Light themes, English (LTR) & Arabic (RTL), and optional White-Label branding.
 */

export function wrapLines(ctx, text, maxWidth, maxLines = 4) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  let truncated = false;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = w;
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
    } else {
      line = test;
    }
  }
  if (!truncated && line && lines.length < maxLines) {
    lines.push(line);
  }
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] = last.length > 3 ? `${last.slice(0, -3)}...` : `${last}...`;
  }
  return lines;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.rect(x, y, w, h);
  }
  ctx.closePath();
}

export function exportVerdictPngCard({
  verdict,
  topic,
  lang = "en",
  theme = "dark",
  brandName = "Council Lab",
  isWhitelabel = false,
}) {
  const W = 1200;
  const H = 675;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  const isDark = theme === "dark";
  const isRtl = lang === "ar";
  const fontFam = isRtl ? "Cairo, Segoe UI, Tahoma, sans-serif" : "Inter, Segoe UI, sans-serif";

  const pal = isDark
    ? {
        bg1: "#0b0d15",
        bg2: "#16192b",
        card: "#171d2c",
        border: "#2b354d",
        text: "#eef2fa",
        muted: "#9aa8c0",
        primary: "#8b5cf6",
        accent: "#34d399",
      }
    : {
        bg1: "#f3f5fb",
        bg2: "#e8ecf8",
        card: "#ffffff",
        border: "#d5deec",
        text: "#111827",
        muted: "#526075",
        primary: "#6d28d9",
        accent: "#059669",
      };

  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, pal.bg1);
  grad.addColorStop(1, pal.bg2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  drawRoundedRect(ctx, 44, 38, W - 88, H - 76, 22);
  ctx.fillStyle = pal.card;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = pal.border;
  ctx.stroke();

  ctx.textAlign = isRtl ? "right" : "left";
  const xEdge = isRtl ? W - 82 : 82;
  const contentW = W - 164;

  const defaultBrand = isRtl ? "مختبر المجلس" : "Council Lab";
  const safeBrand = isWhitelabel ? String(brandName || defaultBrand).slice(0, 36) : defaultBrand;
  ctx.fillStyle = pal.primary;
  ctx.font = `800 18px ${fontFam}`;
  ctx.fillText(isRtl ? safeBrand : safeBrand.toUpperCase(), xEdge, 88, contentW);

  ctx.fillStyle = pal.muted;
  ctx.font = `600 16px ${fontFam}`;
  const topicLines = wrapLines(ctx, topic, contentW, 1);
  ctx.fillText(topicLines[0] || "", xEdge, 118);

  ctx.fillStyle = pal.text;
  ctx.font = `800 32px ${fontFam}`;
  const headLines = wrapLines(ctx, verdict.headline || "Council Verdict", contentW, 2);
  let y = 168;
  for (const l of headLines) {
    ctx.fillText(l, xEdge, y);
    y += 40;
  }

  ctx.fillStyle = pal.muted;
  ctx.font = `500 20px ${fontFam}`;
  const decLines = wrapLines(ctx, verdict.finalDecision || "", contentW, 3);
  y += 12;
  for (const l of decLines) {
    ctx.fillText(l, xEdge, y);
    y += 28;
  }

  const barColors = ["#38bdf8", "#f472b6", "#fbbf24", "#34d399", "#a78bfa", "#fb7185"];
  const dom = (verdict.dominance || []).slice(0, 4);
  let barY = 395;
  ctx.fillStyle = pal.text;
  ctx.font = `700 16px ${fontFam}`;
  ctx.fillText(isRtl ? "تأثير المشاركين" : "INFLUENCE BREAKDOWN", xEdge, barY - 16);

  const halfW = 470;
  dom.forEach((d, idx) => {
    const pct = Math.max(0, Math.min(100, Number(d.percent) || 0));
    const bx = isRtl ? W - 82 - halfW : 82;
    ctx.fillStyle = pal.text;
    ctx.font = `600 15px ${fontFam}`;
    ctx.textAlign = isRtl ? "right" : "left";
    ctx.fillText(`${d.voice} (${pct}%)`, isRtl ? W - 82 : 82, barY + 14);

    drawRoundedRect(ctx, bx, barY + 22, halfW, 10, 5);
    ctx.fillStyle = pal.border;
    ctx.fill();

    drawRoundedRect(ctx, isRtl ? bx + halfW - (halfW * pct) / 100 : bx, barY + 22, Math.max(8, (halfW * pct) / 100), 10, 5);
    ctx.fillStyle = barColors[idx % barColors.length];
    ctx.fill();
    barY += 46;
  });

  const sx = isRtl ? 82 : 610;
  const sw = 500;
  ctx.textAlign = isRtl ? "right" : "left";
  const stepX = isRtl ? sx + sw : sx;
  ctx.fillStyle = pal.accent;
  ctx.font = `700 16px ${fontFam}`;
  ctx.fillText(isRtl ? "أهم الخطوات القادمة" : "NEXT CONCRETE STEPS", stepX, 379);

  let sy = 408;
  ctx.fillStyle = pal.text;
  ctx.font = `500 16px ${fontFam}`;
  for (const [i, step] of (verdict.nextSteps || []).slice(0, 3).entries()) {
    const lines = wrapLines(ctx, `${i + 1}. ${step}`, sw, 2);
    for (const l of lines) {
      ctx.fillText(l, stepX, sy);
      sy += 23;
    }
    sy += 8;
  }

  ctx.fillStyle = pal.muted;
  ctx.font = `600 13px ${fontFam}`;
  ctx.textAlign = isRtl ? "right" : "left";
  const footerText = isWhitelabel
    ? isRtl
      ? `تم الإنشاء عبر ${safeBrand}`
      : `Generated with ${safeBrand}`
    : isRtl
    ? "مدعوم عبر مختبر المجلس · Council Lab"
    : "Powered by Council Lab";
  ctx.fillText(footerText, xEdge, H - 60, contentW);

  const url = canvas.toDataURL("image/png");
  const a = document.createElement("a");
  a.href = url;
  a.download = `council-lab-verdict-${Date.now()}.png`;
  a.click();
}
