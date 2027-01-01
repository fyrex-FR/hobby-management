/*
 * Publication du soir : vient chercher une carte autorisée dans CardVaults,
 * remplit l'annonce, la met en ligne et rend compte. Une seule carte à la fois.
 *
 * Le serveur décide de tout (activé ou non, heure, plafond du jour, espacement).
 * Règle de sûreté : dès que le clic « Mettre en ligne » est parti, une carte
 * dont l'annonce n'est pas retrouvée est « à vérifier », jamais republiée.
 *
 * Chargé par service-worker.js (utilise vintedSession, extensionApi, VINTED_NEW_URL).
 */
const AUTO_ALARM = "vinted-auto";
const AUTO_FILL_TIMEOUT_MS = 3 * 60 * 1000;
const AUTO_LINK_TIMEOUT_MS = 3 * 60 * 1000;
const AUTO_PHOTO_MAX = 1600;
let autoTicking = false;

chrome.alarms.create(AUTO_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === AUTO_ALARM) autoTick().catch(() => {}); });

function parisHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Paris" }).formatToParts(now).find((p) => p.type === "hour").value);
}

async function autoTick(now = new Date()) {
  if (autoTicking) return;
  autoTicking = true;
  try {
    const session = await vintedSession();
    if (session?.auto) { await autoWatch(session, now.getTime()); return; }
    // Une publication à la main est en cours dans le panneau : on ne la dérange pas.
    // Un remplissage abandonné (onglet fermé, ou plus de 15 min) ne doit pas bloquer la publication pour toujours.
    if (session && ["filling", "linking", "awaiting_publish"].includes(session.phase)
      && now.getTime() - (session.filledAt || session.startedAt || 0) < 15 * 60 * 1000
      && await chrome.tabs.get(session.tabId).catch(() => null)) return;
    if (!(await chrome.storage.local.get("scout_token")).scout_token) return;
    // En journée, un simple signe de vie toutes les 10 minutes (affiché dans l'app).
    const hour = parisHour(now);
    if ((hour < 8 || hour >= 23) && now.getMinutes() % 10 !== 0) return;
    const { job } = await extensionApi(`/vinted-auto/claim?v=${chrome.runtime.getManifest().version}`, { method: "POST" });
    if (job) await autoStart(job);
  } finally {
    autoTicking = false;
  }
}

async function autoStart(job) {
  let photos;
  try {
    photos = await autoPhotos(job);
  } catch (error) {
    await autoReport(job.item_id, { state: "failed", error: `Photos illisibles : ${error.message}` });
    return;
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active: true });
  await chrome.storage.session.set({
    vintedSession: {
      tabId: tab.id, cardId: job.card_id, player: job.player, price: job.draft.price, prevStatus: job.status,
      draft: { ...job.draft, cardId: job.card_id, photos, auto: true }, phase: "filling", lastUrl: VINTED_NEW_URL,
      filledAt: null, submittedAt: null, leftFormAt: null, auto: { itemId: job.item_id, startedAt: Date.now() },
    },
  });
  await chrome.tabs.update(tab.id, { url: VINTED_NEW_URL, active: true });
}

/** Appelé chaque minute tant qu'une carte est en cours : détecte blocage et silence. */
async function autoWatch(session, now) {
  if (session.phase === "linking") return;
  if (session.submittedAt) {
    if (now - session.submittedAt > AUTO_LINK_TIMEOUT_MS) {
      await autoFinish(session, { state: "check", error: `Annonce envoyée mais pas retrouvée.${session.seen ? ` Vinted affiche : ${session.seen}` : ""}` }, { keepTab: true });
    }
    return;
  }
  const tab = await chrome.tabs.get(session.tabId).catch(() => null);
  if (!tab) { await autoFinish(session, { state: "failed", error: "Onglet Vinted fermé pendant le remplissage." }); return; }
  if (now - session.auto.startedAt < 60 * 1000) return;
  if (/just a moment|un instant/i.test(tab.title || "") || (tab.url && !CVVinted.isNewItemUrl(tab.url))) {
    await autoFinish(session, { state: "blocked", error: "Vinted demande une connexion ou une vérification sur l’ordinateur." }, { keepTab: true });
  } else if (now - session.auto.startedAt > AUTO_FILL_TIMEOUT_MS) {
    await autoFinish(session, { state: "failed", error: "Vinted n'a pas répondu à temps." });
  }
}

async function autoSubmitting(tabId) {
  const session = await vintedSession();
  if (!session?.auto || session.tabId !== tabId || session.phase !== "awaiting_publish" || session.submittedAt) return false;
  await chrome.storage.session.set({ vintedSession: { ...session, submittedAt: Date.now() } });
  return true;
}

async function autoFailed(tabId, error) {
  const session = await vintedSession();
  if (!session?.auto || session.tabId !== tabId || session.submittedAt) return;
  await autoFinish(session, { state: "failed", error });
}

/** Vinted affiche une erreur de saisie et reste sur le formulaire : l'envoi n'a pas eu lieu. */
async function autoRejected(tabId, error) {
  const session = await vintedSession();
  if (!session?.auto || session.tabId !== tabId || !session.submittedAt) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.url && CVVinted.isNewItemUrl(tab.url)) await autoFinish(session, { state: "failed", error }, { keepTab: true });
}

function autoPublished(session, url) {
  return autoFinish(session, { state: "published", url });
}

async function autoFinish(session, result, { keepTab = false } = {}) {
  await traceQueue;
  const last = await vintedSession();
  const tab = await chrome.tabs.get(session.tabId).catch(() => null);
  const trace = [...((last?.tabId === session.tabId ? last.trace : session.trace) || []),
    { t: Date.now() - session.auto.startedAt, step: "fin", data: JSON.stringify({ state: result.state, url: tab?.url, active: tab?.active }).slice(0, 700) }];
  await chrome.storage.session.set({ vintedSession: null });
  await autoReport(session.auto.itemId, { ...result, trace });
  if (!keepTab) await chrome.tabs.remove(session.tabId).catch(() => {});
}

/** Si le compte rendu se perd, le serveur s'en aperçoit au bout de 10 minutes et met en pause. */
async function autoReport(itemId, result) {
  const body = JSON.stringify({ ...result, error: result.error ? String(result.error).slice(0, 300) : undefined });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await extensionApi(`/vinted-auto/items/${encodeURIComponent(itemId)}/result`, { method: "POST", body });
      return;
    } catch { await new Promise((resolve) => setTimeout(resolve, 2000)); }
  }
}

/* ---------- Journal : tout ce qui se passe pendant une publication, envoyé avec le compte rendu ---------- */

const TRACE_MAX = 150;
let traceQueue = Promise.resolve();

/** Les écritures sont mises à la suite : deux étapes simultanées ne s'écrasent pas. */
function traceAdd(tabId, step, data) {
  traceQueue = traceQueue.then(async () => {
    const s = await vintedSession();
    if (!s?.auto || s.tabId !== tabId) return;
    const entry = { t: Date.now() - s.auto.startedAt, step, data: data === undefined ? undefined : JSON.stringify(data).slice(0, 700) };
    await chrome.storage.session.set({ vintedSession: { ...s, trace: [...(s.trace || []), entry].slice(-TRACE_MAX) } });
  }).catch(() => {});
  return traceQueue;
}

// Les envois faits par la page Vinted (adresse et code de réponse seulement, observés sans toucher à la page).
function traceRequest(details, extra) {
  if (details.tabId < 0 || details.method === "GET" || details.method === "OPTIONS") return;
  const url = new URL(details.url);
  if (!url.pathname.startsWith("/api/") && !url.hostname.includes("datadome") && !url.hostname.includes("captcha")) return;
  traceAdd(details.tabId, "réseau", { method: details.method, url: url.hostname + url.pathname, ...extra });
}
const TRACE_URLS = { urls: ["https://www.vinted.fr/*"] };
chrome.webRequest?.onCompleted.addListener((d) => traceRequest(d, { status: d.statusCode }), TRACE_URLS);
chrome.webRequest?.onErrorOccurred.addListener((d) => traceRequest(d, { erreur: d.error }), TRACE_URLS);

/* ---------- Photos (le service worker n'a pas de page : OffscreenCanvas) ---------- */

async function autoPhotos(job) {
  const urls = [job.image_front_url, job.image_back_url, job.extra_image_url].filter(Boolean);
  return Promise.all(urls.map((url, i) => autoPhoto(url, i === 0 ? CVVinted.numberedBadge(job.numbered) : "")));
}

async function autoPhoto(url, label) {
  const response = await fetch(CVVinted.cdnUrl(url));
  if (!response.ok) throw new Error(`photo ${response.status}`);
  const image = await createImageBitmap(await response.blob());
  const scale = Math.min(1, AUTO_PHOTO_MAX / Math.max(image.width, image.height));
  const canvas = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  if (label) drawNumberedBadge(ctx, canvas.width, label);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(binary)}`;
}

/** Même pastille que l'app (lib/vintedPhotoBadge.ts) et le panneau. */
function drawNumberedBadge(ctx, width, label) {
  const margin = Math.max(16, Math.round(width * 0.035));
  const fontSize = Math.max(24, Math.round(width * 0.055));
  const padX = Math.round(fontSize * 0.65), padY = Math.round(fontSize * 0.45);
  ctx.font = `900 ${fontSize}px system-ui, sans-serif`;
  const w = Math.ceil(ctx.measureText(label).width + padX * 2), h = Math.ceil(fontSize + padY * 2);
  const x = Math.max(margin, width - w - margin), y = margin;
  ctx.fillStyle = "rgba(9, 9, 11, 0.88)";
  ctx.beginPath(); ctx.roundRect(x, y, w, h, Math.round(h * 0.24)); ctx.fill();
  ctx.fillStyle = "#f5c542"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(label, x + w / 2, y + h / 2 + fontSize * 0.03);
}
