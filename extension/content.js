(() => {
  const STORAGE_KEY = "vinted_pending";
  const WINDOW_NAME_PREFIX = "vinted_pending:";
  const SUCCESS_BANNER_ID = "nba-vinted-prefill-success";
  const PRICE_BANNER_ID = "nba-vinted-prefill-price";
  const PHOTOS_BANNER_ID = "nba-vinted-prefill-photos";
  const UPLOAD_ARROW_ID = "nba-vinted-prefill-upload-arrow";
  const ACTION_DELAY_MS = 400;
  let uploadArrowTrackingEnabled = false;
  let activeCardId = null;

  function showBanner({ id, text, background, color, top }) {
    let banner = document.getElementById(id);
    if (!banner) {
      banner = document.createElement("div");
      banner.id = id;
      banner.style.position = "fixed";
      banner.style.left = "16px";
      banner.style.right = "16px";
      banner.style.zIndex = "2147483647";
      banner.style.padding = "12px 14px";
      banner.style.borderRadius = "12px";
      banner.style.fontFamily = "system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
      banner.style.fontSize = "14px";
      banner.style.fontWeight = "700";
      banner.style.boxShadow = "0 6px 20px rgba(0,0,0,.2)";
      banner.style.display = "flex";
      banner.style.alignItems = "center";
      banner.style.justifyContent = "space-between";
      banner.style.gap = "10px";

      const label = document.createElement("span");
      label.style.flex = "1";

      const closeButton = document.createElement("button");
      closeButton.type = "button";
      closeButton.textContent = "✕";
      closeButton.setAttribute("aria-label", "Fermer le bandeau");
      closeButton.style.border = "none";
      closeButton.style.background = "transparent";
      closeButton.style.color = "inherit";
      closeButton.style.fontSize = "14px";
      closeButton.style.fontWeight = "900";
      closeButton.style.cursor = "pointer";
      closeButton.style.lineHeight = "1";
      closeButton.style.padding = "0 2px";
      closeButton.addEventListener("click", () => banner.remove());

      banner.appendChild(label);
      banner.appendChild(closeButton);
      banner.__label = label;
      document.body.appendChild(banner);
    }

    banner.style.top = `${top}px`;
    banner.style.background = background;
    banner.style.color = color;
    if (banner.__label) banner.__label.textContent = text;
  }

  async function readPendingPayload() {
    // Méthode 1 : hash de l'URL (#vinted_pending=...)
    try {
      const match = location.hash.match(/[#&]vinted_pending=([^&]*)/);
      if (match) {
        const decoded = decodeURIComponent(match[1]);
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed === "object") {
          history.replaceState(null, "", location.pathname + location.search);
          return parsed;
        }
      }
    } catch { /* no-op */ }

    // Méthode 2 : brouillon confié par le panneau de l'extension (publication
    // en chaîne). Prioritaire sur les anciens mécanismes ci-dessous.
    try {
      const response = await chrome.runtime.sendMessage({ type: "VINTED_GET_PENDING_DRAFT" });
      if (response?.draft && typeof response.draft === "object") return response.draft;
    } catch { /* no-op */ }

    // Méthode 3 : window.name (legacy)
    try {
      if (window.name && window.name.startsWith(WINDOW_NAME_PREFIX)) {
        const decoded = decodeURIComponent(window.name.slice(WINDOW_NAME_PREFIX.length));
        localStorage.setItem(STORAGE_KEY, decoded);
        window.name = "";
      }
    } catch { /* no-op */ }

    // Méthode 4 : localStorage (legacy)
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch { /* no-op */ }

    return null;
  }

  function queryFirst(selectors) {
    for (const selector of selectors) {
      const candidates = Array.from(document.querySelectorAll(selector));
      const visible = candidates.find((el) => isVisible(el));
      if (visible) return visible;
      if (candidates[0]) return candidates[0];
    }
    return null;
  }


  function findVintedFields() {
    const title = queryFirst([
      'input[name="title"]', 'input[id*="title" i]',
      'input[placeholder*="titre" i]', 'input[placeholder*="title" i]',
      'input[data-testid*="title" i]'
    ]);
    const description = queryFirst([
      'textarea[name="description"]', 'textarea[id*="description" i]',
      'textarea[placeholder*="description" i]', 'textarea[data-testid*="description" i]'
    ]);
    const price = queryFirst([
      'input[name="price"]', 'input[id*="price" i]',
      'input[placeholder*="prix" i]', 'input[placeholder*="price" i]',
      'input[data-testid*="price" i]', 'input[inputmode="decimal"]'
    ]);
    if (!title || !description || !price) return null;
    return { title, description, price };
  }

  function waitForFields(timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const found = findVintedFields();
      if (found) { resolve(found); return; }

      const observer = new MutationObserver(() => {
        const current = findVintedFields();
        if (!current) return;
        clearTimeout(timeoutId);
        observer.disconnect();
        resolve(current);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      const timeoutId = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Champs Vinted non trouvés"));
      }, timeoutMs);
    });
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeText(value) {
    return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  }

  function isVisible(element) {
    if (!element) return false;
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findClickableByLabel(labels) {
    const normalizedLabels = labels.map((l) => normalizeText(l));
    return Array.from(document.querySelectorAll(
      'button, [role="button"], [role="option"], [role="menuitem"], li, a, div, span'
    )).find((el) => {
      if (!isVisible(el)) return false;
      const text = normalizeText(`${el.textContent || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`);
      return normalizedLabels.some((l) => text.includes(l));
    });
  }

  function waitForElement(predicateOrSelector, timeoutMs = 8000) {
    const resolve_ = () => typeof predicateOrSelector === "string"
      ? document.querySelector(predicateOrSelector)
      : predicateOrSelector();

    return new Promise((resolve, reject) => {
      const immediate = resolve_();
      if (immediate) { resolve(immediate); return; }

      const observer = new MutationObserver(() => {
        const current = resolve_();
        if (!current) return;
        clearTimeout(timeoutId);
        observer.disconnect();
        resolve(current);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      const timeoutId = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Element not found"));
      }, timeoutMs);
    });
  }

  function clickWithEvents(element) {
    if (!element) return;
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    element.click();
  }

  function findTextInputByLabel(labels) {
    const normalizedLabels = labels.map((l) => normalizeText(l));
    return Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]')).find((el) => {
      if (!isVisible(el)) return false;
      const lookup = normalizeText(`${el.getAttribute("placeholder") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""}`);
      return normalizedLabels.some((l) => lookup.includes(l));
    });
  }

  /** Élément visible dont le texte est exactement `label` (le plus profond, pas un bloc parent). */
  function findExactText(label) {
    const wanted = normalizeText(label);
    return Array.from(document.querySelectorAll("div, span, li, p, h2, h3, h4, label"))
      .find((el) => el.childElementCount === 0 && normalizeText(el.textContent) === wanted && isVisible(el));
  }

  async function selectBrand(brand) {
    const wanted = String(brand || "").trim();
    if (!wanted) return;
    const brandInput = queryFirst(['input[name="brand"]', 'input[id="brand"]']);
    // Vinted devine souvent la marque tout seul : ne pas y retoucher.
    if (normalizeText(brandInput?.value) === normalizeText(wanted)) return;

    const dropdown = brandInput || findClickableByLabel(["Marque"]);
    if (!dropdown) return;
    clickWithEvents(dropdown);
    await delay(ACTION_DELAY_MS);

    const searchInput = await waitForElement(
      () => findTextInputByLabel(["Trouver une marque", "Rechercher une marque", "Chercher une marque"]),
      3000
    ).catch(() => null);
    if (searchInput) { setInputValue(searchInput, wanted); await delay(ACTION_DELAY_MS); }

    const option = await waitForElement(() => findExactText(wanted), 4000).catch(() => null);
    if (option) clickWithEvents(option);
    await delay(ACTION_DELAY_MS);
  }

  // État mis sur toutes les annonces (choix de Xavier).
  const CONDITION_LABEL = "Très bon état";

  function findConditionInput() {
    return queryFirst(['input[name="condition"]', 'input[id="condition"]', 'input[data-testid*="condition" i]']);
  }

  /**
   * Ouvre la liste par le champ lui-même : chercher le mot « État » dans la page
   * tombait sur un bloc parent ou sur la description (« Excellent état »).
   * L'option est reconnue à son titre exact, les descriptions contenant aussi « très bon état ».
   */
  async function selectCondition() {
    const wanted = normalizeText(CONDITION_LABEL);
    const chosen = () => normalizeText(findConditionInput()?.value) === wanted;
    const findOption = () => findExactText(CONDITION_LABEL);

    for (let attempt = 0; attempt < 2 && !chosen(); attempt++) {
      const input = findConditionInput();
      if (!input) return false;
      if (!findOption()) clickWithEvents(input);
      const option = await waitForElement(findOption, 4000).catch(() => null);
      if (option) clickWithEvents(option);
      await delay(ACTION_DELAY_MS);
    }
    return chosen();
  }

  async function applyVintedSelections(pending) {
    // Marque et état n'apparaissent qu'une fois la catégorie devinée par Vinted, après l'envoi des photos.
    await waitForElement(findConditionInput, 20000).catch(() => null);
    await delay(ACTION_DELAY_MS);
    await selectBrand(pending?.brand || "");
    return { conditionOk: await selectCondition() };
  }

  function setInputValue(element, value) {
    const text = String(value ?? "");
    const prototype = element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor?.set) descriptor.set.call(element, text);
    else element.value = text;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function sanitizeFilenamePart(value) {
    return (String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/_+/g, "_")) || "card";
  }

  function dataUrlToFile(dataUrl, index, baseName) {
    const match = String(dataUrl).match(/^data:(.*?);base64,(.*)$/);
    if (!match) throw new Error("Photo base64 invalide");
    const mime = match[1];
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const extension = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
    const filename = `${index + 1}_${baseName}_${index === 0 ? "front" : "back"}.${extension}`;
    return { filename, blob: new Blob([bytes], { type: mime }) };
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }

  function findUploadZoneElement() {
    const fileInput = queryFirst(['input[type="file"]', 'input[accept*="image"]', 'input[accept*="photo"]']);
    if (fileInput) {
      return fileInput.closest('label, [role="button"], [data-testid*="photo" i], [data-testid*="image" i], div') || fileInput;
    }
    return queryFirst(['[data-testid*="photo-upload" i]', '[data-testid*="photos" i]', '[data-testid*="image-upload" i]', '[class*="photo-upload" i]', '[class*="image-upload" i]']);
  }

  function ensureUploadArrow() {
    let arrow = document.getElementById(UPLOAD_ARROW_ID);
    if (arrow) return arrow;
    arrow = document.createElement("div");
    arrow.id = UPLOAD_ARROW_ID;
    arrow.style.position = "fixed";
    arrow.style.zIndex = "2147483645";
    arrow.style.fontFamily = "system-ui, sans-serif";
    arrow.style.fontSize = "14px";
    arrow.style.fontWeight = "800";
    arrow.style.color = "#22c55e";
    arrow.style.textShadow = "0 2px 8px rgba(0,0,0,.35)";
    arrow.style.pointerEvents = "none";
    arrow.textContent = "⬇ glissez-les ici";
    document.body.appendChild(arrow);
    return arrow;
  }

  function positionUploadArrow() {
    const arrow = ensureUploadArrow();
    const zone = findUploadZoneElement();
    if (!zone) { arrow.style.display = "none"; return; }
    const rect = zone.getBoundingClientRect();
    arrow.style.display = "block";
    arrow.style.left = `${Math.max(12, rect.left + rect.width / 2 - 65)}px`;
    arrow.style.top = `${Math.max(80, rect.top - 28)}px`;
  }

  function enableUploadArrowTracking() {
    positionUploadArrow();
    if (uploadArrowTrackingEnabled) return;
    uploadArrowTrackingEnabled = true;
    window.addEventListener("scroll", positionUploadArrow, { passive: true });
    window.addEventListener("resize", positionUploadArrow);
  }

  function disableUploadArrowTracking() {
    if (!uploadArrowTrackingEnabled) return;
    uploadArrowTrackingEnabled = false;
    window.removeEventListener("scroll", positionUploadArrow);
    window.removeEventListener("resize", positionUploadArrow);
  }

  function removeUploadArrow() {
    disableUploadArrowTracking();
    document.getElementById(UPLOAD_ARROW_ID)?.remove();
  }

  /** Aperçus de photos présents dans le formulaire (hors bandeaux de l'extension). */
  function countPhotoPreviews() {
    return Array.from(document.querySelectorAll("main img, form img")).filter((img) => /^blob:|^data:|vinted\.net/.test(img.src)).length;
  }

  async function tryAutoUploadPhotos(photos, title) {
    const fileInput = queryFirst([
      'input[type="file"][multiple][accept*="image"]',
      'input[type="file"][multiple]',
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ]);
    if (!fileInput) return false;

    try {
      const baseName = sanitizeFilenamePart(title);
      const files = photos.slice(0, 2).map((dataUrl, i) => {
        const { blob, filename } = dataUrlToFile(dataUrl, i, baseName);
        return new File([blob], filename, { type: blob.type, lastModified: Date.now() });
      });

      const before = countPhotoPreviews();
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      fileInput.files = dt.files;
      // Vinted traite le FileList au changement de l'input. Déclencher aussi
      // un drop sur la zone faisait traiter le même lot deux fois et pouvait
      // laisser uniquement le dernier fichier (le verso).
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await delay(800);

      // Vinted vide le champ dès qu'il a pris les photos : on se fie aux aperçus affichés.
      for (let i = 0; i < 24; i++) {
        if (countPhotoPreviews() - before >= files.length) return true;
        await delay(500);
      }
      return fileInput.files?.length === files.length;
    } catch (err) {
      console.log("[NBA Vinted] Erreur upload automatique:", err.message);
      return false;
    }
  }

  function createDraggableThumbnail(dataUrl, index, title) {
    const baseName = sanitizeFilenamePart(title);
    const { blob, filename } = dataUrlToFile(dataUrl, index, baseName);
    const file = new File([blob], filename, { type: blob.type, lastModified: Date.now() });

    const container = document.createElement("div");
    container.style.cssText = "position:relative;width:60px;height:60px;border-radius:8px;overflow:hidden;cursor:grab;border:2px solid #22c55e;box-shadow:0 2px 8px rgba(0,0,0,0.3);flex-shrink:0;";
    container.draggable = true;
    container.title = `Glissez ${index === 0 ? "recto" : "verso"} vers la zone photo`;

    const img = document.createElement("img");
    img.src = dataUrl;
    img.style.cssText = "width:100%;height:100%;object-fit:cover;pointer-events:none;";
    img.draggable = false;

    const label = document.createElement("div");
    label.textContent = index === 0 ? "R" : "V";
    label.style.cssText = "position:absolute;bottom:2px;right:2px;background:#22c55e;color:#052e16;font-size:10px;font-weight:800;padding:1px 4px;border-radius:4px;";

    container.appendChild(img);
    container.appendChild(label);

    container.addEventListener("dragstart", (e) => {
      container.style.opacity = "0.5";
      e.dataTransfer.effectAllowed = "copy";
      e.dataTransfer.setData("text/plain", filename);
      e.dataTransfer.items.add(file);
    });
    container.addEventListener("dragend", () => { container.style.opacity = "1"; });

    return container;
  }

  function showPhotosBanner(photos, title) {
    if (document.getElementById(PHOTOS_BANNER_ID)) return;

    const banner = document.createElement("div");
    banner.id = PHOTOS_BANNER_ID;
    banner.style.cssText = "position:fixed;left:16px;right:16px;top:64px;z-index:2147483646;display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:12px;background:#0f172a;color:#f8fafc;box-shadow:0 6px 20px rgba(0,0,0,.2);font-family:system-ui,sans-serif;font-size:14px;font-weight:700;";

    const thumbs = document.createElement("div");
    thumbs.style.cssText = "display:flex;gap:8px;align-items:center;";
    photos.slice(0, 2).forEach((photo, i) => thumbs.appendChild(createDraggableThumbnail(photo, i, title)));

    const lbl = document.createElement("span");
    lbl.innerHTML = "👆 <strong>Glissez</strong> vers la zone photo";
    lbl.style.flex = "1";

    const btnStyle = "border:1px solid rgba(248,250,252,0.35);border-radius:8px;padding:8px 10px;font-size:12px;font-weight:700;cursor:pointer;background:transparent;color:#f8fafc;";

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.textContent = "📥 Télécharger";
    dlBtn.style.cssText = btnStyle;
    dlBtn.addEventListener("click", () => {
      const baseName = sanitizeFilenamePart(title);
      photos.slice(0, 2).forEach((dataUrl, i) => {
        const { blob, filename } = dataUrlToFile(dataUrl, i, baseName);
        setTimeout(() => downloadBlob(blob, filename), i * 250);
      });
      enableUploadArrowTracking();
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "✕";
    closeBtn.style.cssText = btnStyle;
    closeBtn.addEventListener("click", () => { removeUploadArrow(); banner.remove(); });

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;align-items:center;gap:8px;";
    actions.appendChild(dlBtn);
    actions.appendChild(closeBtn);

    banner.appendChild(thumbs);
    banner.appendChild(lbl);
    banner.appendChild(actions);
    document.body.appendChild(banner);
    enableUploadArrowTracking();
  }

  async function fillVintedForm() {
    const pending = await readPendingPayload();
    if (!pending) return;
    activeCardId = pending.cardId || null;

    const fields = await waitForFields();
    setInputValue(fields.title, pending.title || "");
    setInputValue(fields.description, pending.description || "");
    // Prix tapé comme au clavier (vinted-fill.js). S'il ne tient pas, on
    // remplit quand même le reste et on indique le prix à saisir.
    const priceText = await CVVintedFill.setPrice(fields.price, pending.price);
    const priceShown = String(Number(pending.price || 0).toFixed(2)).replace(".", ",").replace(/,00$/, "");

    // Les photos d'abord : c'est leur envoi qui fait apparaître marque et état.
    const hasPhotos = Array.isArray(pending.photos) && pending.photos.length > 0;
    const uploaded = hasPhotos && await tryAutoUploadPhotos(pending.photos, pending.title);
    const { conditionOk } = await applyVintedSelections(pending);

    const reminder = conditionOk ? "" : ` — état à choisir : ${CONDITION_LABEL}`;
    const text = !hasPhotos ? "Carte pré-remplie ✓"
      : uploaded ? "Carte pré-remplie + photos ajoutées ✓"
      : "Carte pré-remplie ✓ — glissez les photos depuis le bandeau";
    showBanner({ id: SUCCESS_BANNER_ID, text: text + reminder, background: "#16a34a", color: "#ffffff", top: 12 });
    if (hasPhotos && !uploaded) showPhotosBanner(pending.photos, pending.title);

    if (!priceText) {
      showBanner({ id: PRICE_BANNER_ID, text: `Prix à saisir à la main : ${priceShown} €`, background: "#f59e0b", color: "#111827", top: 64 });
    }

    localStorage.removeItem(STORAGE_KEY);
    await chrome.runtime.sendMessage({ type: "VINTED_FORM_FILLED", cardId: activeCardId, priceFailed: !priceText, price: pending.price }).catch(() => {});
    if (pending.auto) await autoPublish(pending, { uploaded, conditionOk, priceOk: Boolean(priceText) });
  }

  /* ---------- Publication du soir : clic final, seulement si tout est bon ---------- */

  const PUBLISH_LABELS = ["mettre en ligne", "ajouter", "publier"];

  function publishButtons() {
    return Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((el) => isVisible(el) && !el.closest(`#${SUCCESS_BANNER_ID}`) && PUBLISH_LABELS.includes(normalizeText(el.textContent)));
  }

  /** Message de Vinted sous le champ prix, ou null. Sa présence veut dire que rien n'a été envoyé. */
  function priceError() {
    const el = Array.from(document.querySelectorAll("div, span, p"))
      .find((e) => !e.children.length && /champ prix|prix doit/i.test(e.textContent) && isVisible(e));
    return el ? el.textContent.trim() : null;
  }

  /** Raison de ne pas publier, ou null si l'annonce est complète. */
  function publishBlocker(pending, { uploaded, conditionOk, priceOk }) {
    const fields = findVintedFields();
    if (!fields) return "Formulaire Vinted introuvable";
    if (fields.title.value.trim() !== String(pending.title).trim()) return "Titre mal rempli";
    if (!fields.description.value.trim()) return "Description vide";
    if (!priceOk || CVVintedFill.readPrice(fields.price) !== Number(pending.price)) return "Prix mal rempli";
    if (priceError()) return `Vinted n'a pas pris le prix : ${priceError()}`;
    if (!uploaded || countPhotoPreviews() < pending.photos.length) return "Photos non envoyées";
    if (!queryFirst(['input[name="category"]'])?.value) return "Catégorie non trouvée par Vinted";
    if (!conditionOk) return "État non rempli";
    if (Array.from(document.querySelectorAll('input[name="bump"]')).some((el) => el.checked)) return "Le Boost payant est coché";
    return null;
  }

  /** Lignes de texte affichées : ce qui apparaît après le clic est le message de Vinted. */
  const visibleLines = () => (document.body.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean);

  /* Journal de la publication du soir (voir vinted-auto.js). Ne doit jamais la faire échouer. */
  const trace = (step, data) => chrome.runtime.sendMessage({ type: "VINTED_TRACE", step, data }).catch(() => {});

  const describe = (el) => el && `${el.tagName.toLowerCase()}[${el.type || el.getAttribute("role") || ""}] ${el.getAttribute("data-testid") || ""} « ${(el.textContent || "").trim().slice(0, 40)} »`;

  function snapshot() {
    const fields = findVintedFields();
    const value = (name) => queryFirst([`input[name="${name}"]`, `input[id="${name}"]`])?.value ?? null;
    return {
      page: location.pathname, visible: document.visibilityState, focus: document.hasFocus(), taille: [innerWidth, innerHeight],
      titre: fields?.title.value.slice(0, 60), description: fields?.description.value.length, prix: fields?.price.value,
      marque: value("brand"), categorie: value("category"), etat: value("condition"), photos: countPhotoPreviews(),
    };
  }

  /** Tous les champs et boutons : un champ propre aux comptes pro apparaît ici. */
  function formDetails() {
    return {
      champs: Array.from(document.querySelectorAll("input, textarea, select")).filter((el) => el.type !== "hidden")
        .map((el) => `${el.name || el.id || el.type}=${el.type === "checkbox" || el.type === "radio" ? el.checked : el.value ? "rempli" : "VIDE"}${el.required ? "*" : ""}`).join(" "),
      boutons: Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).filter(isVisible)
        .map((el) => (el.textContent || el.value || "").trim().slice(0, 30)).filter(Boolean).join(" | "),
    };
  }

  const problems = () => Array.from(document.querySelectorAll('[aria-invalid="true"], [role="alert"], [role="dialog"], [data-testid*="error" i], [data-testid*="validation" i], [class*="validation" i], [class*="error" i]'))
    .filter(isVisible).slice(0, 8).map((el) => `${el.getAttribute("name") || el.getAttribute("data-testid") || el.tagName}: ${(el.textContent || "").trim().slice(0, 80)}`);

  /** Ce qui se trouve réellement au milieu du bouton (une fenêtre peut le recouvrir). */
  function coveredBy(button) {
    button.scrollIntoView({ block: "center" });
    const r = button.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return top && !button.contains(top) && !top.contains(button) ? describe(top) : null;
  }

  async function autoPublish(pending, checks) {
    await trace("début", { ...checks, attendu: { prix: pending.price, marque: pending.brand, photos: pending.photos?.length } });
    await delay(2000); // laisse Vinted finir d'enregistrer les photos
    // Bug Vinted : le prix tapé au remplissage s'affiche mais n'est pas retenu. On le retape une fois tout chargé.
    const retypePrice = async () => {
      const field = findVintedFields()?.price;
      if (field) checks.priceOk = Boolean(await CVVintedFill.setPrice(field, pending.price));
      await delay(1500);
    };
    await retypePrice();
    await trace("prix retapé", snapshot());
    // Vinted devine parfois une autre marque (« Pokémon ») : on la repose, et on ne publie pas si elle ne tient pas.
    const wantedBrand = normalizeText(pending.brand || "");
    const brandOk = () => !wantedBrand || normalizeText(queryFirst(['input[name="brand"]', 'input[id="brand"]'])?.value) === wantedBrand;
    if (!brandOk()) await selectBrand(pending.brand);
    if (!brandOk()) {
      await chrome.runtime.sendMessage({ type: "VINTED_AUTO_FAILED", error: "Marque mal remplie" }).catch(() => {});
      return;
    }
    await trace("formulaire", formDetails());
    await trace("alertes avant", problems());
    const buttons = publishButtons();
    await trace("bouton", { nombre: buttons.length, choisi: describe(buttons[0]), desactive: buttons[0]?.disabled, masque_par: buttons[0] ? coveredBy(buttons[0]) : null });
    const reason = publishBlocker(pending, checks)
      || (buttons.length !== 1 ? "Bouton « Mettre en ligne » introuvable" : null)
      || (buttons[0].disabled || buttons[0].getAttribute("aria-disabled") === "true" ? "Vinted refuse encore la mise en ligne" : null);
    if (reason) {
      await trace("pas de clic", { reason, ...snapshot() });
      await chrome.runtime.sendMessage({ type: "VINTED_AUTO_FAILED", error: reason }).catch(() => {});
      return;
    }
    // Le service worker note le départ AVANT le clic : en cas de doute ensuite, la carte n'est jamais republiée.
    const go = await chrome.runtime.sendMessage({ type: "VINTED_AUTO_SUBMITTING" }).catch(() => null);
    if (!go?.ok) return;
    const before = new Set(visibleLines());
    await trace("clic", snapshot());
    // Le clic atteint-il bien le bouton, et le formulaire est-il envoyé ?
    const spy = (e) => trace(`événement ${e.type}`, { cible: describe(e.target), annulé: e.defaultPrevented });
    for (const type of ["click", "submit", "invalid"]) document.addEventListener(type, (e) => setTimeout(() => spy(e), 0), { capture: true, once: true });
    buttons[0].click();
    await delay(5000);
    // Resté sur le formulaire : on note ce que Vinted affiche, pour le rapporter si l'annonce n'existe pas.
    if (location.pathname.includes("/items/new")) {
      const seen = [...new Set(visibleLines().filter((l) => !before.has(l)))].join(" | ").slice(0, 200);
      await chrome.runtime.sendMessage({ type: "VINTED_AUTO_SEEN", text: seen || "rien de nouveau, formulaire toujours affiché" }).catch(() => {});
    }
    await trace("après clic", { ...snapshot(), alertes: problems(), nouveau: [...new Set(visibleLines().filter((l) => !before.has(l)))].join(" | ").slice(0, 400) });
    // Erreur de prix affichée = rien n'est parti : on peut retaper et recliquer, une seule fois.
    if (priceError() && location.pathname.includes("/items/new")) {
      await retypePrice();
      const again = publishButtons();
      if (!priceError() && !publishBlocker(pending, checks) && again.length === 1 && !again[0].disabled) {
        again[0].click();
        await delay(5000);
      }
    }
    const refused = priceError();
    if (refused) await chrome.runtime.sendMessage({ type: "VINTED_AUTO_REJECTED", error: `Vinted a refusé l'annonce : ${refused}` }).catch(() => {});
  }

  const SUBMIT_LABELS = ["ajouter", "publier", "mettre en ligne", "upload"];
  document.addEventListener("click", (event) => {
    if (!location.pathname.includes("/items/new")) return;
    const button = event.target instanceof Element ? event.target.closest('button, [role="button"], input[type="submit"]') : null;
    if (!button) return;
    const text = normalizeText(`${button.textContent || ""} ${button.getAttribute("aria-label") || ""} ${button.value || ""}`);
    // Libellé exact : « Ajouter des photos » ne doit pas compter comme une publication.
    const isSubmit = button.getAttribute("type") === "submit" || SUBMIT_LABELS.includes(text);
    if (isSubmit) chrome.runtime.sendMessage({ type: "VINTED_SUBMITTED" }).catch(() => {});
  }, true);

  let lastUrl = location.href;
  let bootstrapRan = false;

  /**
   * Articles affichés sur un profil, dans l'ordre (le plus récent en premier) :
   * adresse + titre (Vinted y met titre, marque et prix). Attend que la grille
   * apparaisse, l'annonce tout juste créée pouvant arriver un peu après.
   */
  async function profileListings(timeoutMs = 10000) {
    // La grille du profil n'est pas triée par date : on demande les annonces les plus récentes.
    const memberId = (location.pathname.match(/^\/member\/(\d+)/) || [])[1];
    try {
      const response = await fetch(`/api/v2/wardrobe/${memberId}/items?page=1&per_page=12&order=newest_first`, {
        credentials: "include", headers: { Accept: "application/json" },
      });
      const newest = (await response.json()).items.map(wardrobeItem);
      if (newest.length) return newest.map((i) => ({ url: i.url, title: i.price ? `${i.title}, ${i.price} €` : i.title }));
    } catch { /* API indisponible : on lit la grille */ }
    const collect = () => {
      const seen = new Set();
      const out = [];
      for (const link of document.querySelectorAll('main a[href*="/items/"], a[href*="/items/"]')) {
        const href = link.href.split("?")[0];
        if (!/\/items\/\d+/.test(href) || seen.has(href)) continue;
        seen.add(href);
        const img = link.closest("[data-testid]")?.querySelector("img") || link.querySelector("img");
        out.push({ url: href, title: link.getAttribute("title") || link.getAttribute("aria-label") || img?.getAttribute("alt") || link.textContent.trim().slice(0, 200) });
        if (out.length >= 12) break;
      }
      return out;
    };
    const start = Date.now();
    let items = collect();
    while (items.length === 0 && Date.now() - start < timeoutMs) {
      await delay(400);
      items = collect();
    }
    await delay(600);
    return collect();
  }

  let profileScannedFor = null;

  /* ---------- Rattrapage : lecture de toutes les annonces du profil ---------- */

  function wardrobeState(item) {
    const status = String(item.status || item.item_status || "").toLowerCase();
    if (item.is_closed || item.is_sold || item.item_closing_action === "sold" || /sold|vendu/.test(status)) return "sold";
    if (item.is_reserved || item.reserved || /reserv/.test(status)) return "reserved";
    if (item.is_hidden || item.hidden || /hidden|masqu/.test(status)) return "hidden";
    return "active";
  }

  function wardrobeItem(item) {
    const amount = item.price?.amount ?? item.price_numeric ?? item.price;
    const price = Number(String(amount ?? "").replace(",", "."));
    return {
      url: item.url || (item.path ? `${location.origin}${item.path}` : `${location.origin}/items/${item.id}`),
      title: item.title || "",
      price: Number.isFinite(price) && price > 0 ? price : null,
      state: wardrobeState(item),
      photo: item.photo?.url || item.photos?.[0]?.url || item.photo?.thumbnails?.[0]?.url || null,
    };
  }

  /** API utilisée par le site lui-même pour la penderie (cookies de session). */
  async function wardrobeFromApi(memberId) {
    const items = [];
    let page = 1;
    let pages = 1;
    do {
      const response = await fetch(`/api/v2/wardrobe/${memberId}/items?page=${page}&per_page=96&order=relevance`, {
        credentials: "include", headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`API Vinted ${response.status}`);
      const data = await response.json();
      items.push(...(data.items || []).map(wardrobeItem));
      pages = data.pagination?.total_pages || 1;
      page += 1;
    } while (page <= pages && page <= 30);
    return items;
  }

  /** Repli : fait défiler le profil pour charger toute la grille, puis la lit (sans les statuts). */
  async function wardrobeFromPage() {
    let previous = -1;
    let stable = 0;
    for (let i = 0; i < 60 && stable < 3; i++) {
      window.scrollTo(0, document.body.scrollHeight);
      await delay(700);
      const count = document.querySelectorAll('a[href*="/items/"]').length;
      stable = count === previous ? stable + 1 : 0;
      previous = count;
    }
    window.scrollTo(0, 0);
    const seen = new Set();
    const out = [];
    for (const link of document.querySelectorAll('a[href*="/items/"]')) {
      const href = link.href.split("?")[0];
      if (!/\/items\/\d+/.test(href) || seen.has(href)) continue;
      seen.add(href);
      const title = link.getAttribute("title") || link.getAttribute("aria-label") || "";
      const price = (title.match(/(\d+(?:[.,]\d{1,2})?)\s*€/) || [])[1];
      const img = link.closest("[data-testid]")?.querySelector("img") || link.querySelector("img");
      out.push({ url: href, title, price: price ? Number(price.replace(",", ".")) : null, state: "unknown", photo: img?.src || null });
    }
    return out;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "VINTED_SCAN_WARDROBE") return false;
    const memberId = (location.pathname.match(/^\/member\/(\d+)/) || [])[1];
    if (!memberId) { sendResponse({ error: "Ouvre ton profil Vinted (ta photo → Mon profil) puis relance." }); return false; }
    wardrobeFromApi(memberId)
      .then((listings) => ({ source: "api", listings }))
      .catch(async (error) => ({ source: "page", apiError: error.message, listings: await wardrobeFromPage() }))
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  });

  async function bootstrap() {
    const published = location.pathname.match(/^\/items\/\d+(?:-[^/?#]+)?\/?$/);
    if (published) {
      chrome.runtime.sendMessage({ type: "VINTED_LISTING_PUBLISHED", url: `${location.origin}${location.pathname}` }).catch(() => {});
      return;
    }
    // Vinted renvoie parfois sur le profil après « Ajouter » : l'extension y
    // retrouve l'annonce créée (elle n'en tient compte que juste après une publication).
    if (/^\/member\/\d+/.test(location.pathname)) {
      if (profileScannedFor === location.href) return;
      profileScannedFor = location.href;
      // La nouvelle annonce met parfois quelques secondes à apparaître : on relit le profil plusieurs fois.
      // Le service worker ignore ces lectures dès que l'annonce est associée.
      const profileUrl = location.href;
      for (let attempt = 0; attempt < 6 && location.href === profileUrl; attempt++) {
        if (attempt) await delay(10000);
        const listings = await profileListings();
        chrome.runtime.sendMessage({ type: "VINTED_PROFILE_LISTINGS", url: profileUrl, listings }).catch(() => {});
      }
      return;
    }
    if (!location.pathname.includes("/items/new")) return;
    if (bootstrapRan) return;
    bootstrapRan = true;
    try {
      await fillVintedForm();
    } catch (error) {
      showBanner({ id: SUCCESS_BANNER_ID, text: "Pré-remplissage impossible sur cette page.", background: "#f59e0b", color: "#111827", top: 12 });
      chrome.runtime.sendMessage({ type: "VINTED_DRAFT_ERROR", cardId: activeCardId, error: error?.message }).catch(() => {});
    }
  }

  // Surveille les navigations SPA
  new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      bootstrapRan = false;
      bootstrap();
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
