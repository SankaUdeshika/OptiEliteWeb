// Broadcast SMS page – audience picker, message composer, send
(function () {
  const API = "/api/sms";
  const byId = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  const dash = (v) => (v === null || v === undefined || String(v).trim() === "" ? '<span class="muted">—</span>' : esc(v));
  const money = (v) => "LKR " + Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const debounce = (fn, ms = 350) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const num = (n) => Number(n).toLocaleString("en-US");

  let status = { available: false, remaining: null };
  let avail = [];                          // customers of the chosen audience
  const availSel = new Set();              // checked in the audience list
  const recipients = new Map();            // smsNumber -> { mobile, name }
  const recSel = new Set();                // checked in the recipients list
  let templates = [];
  let sending = false;

  /* ───────────── helpers ───────────── */
  async function api(method, path, body) {
    const r = await fetch(API + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) { window.location = "/login"; throw new Error("Not logged in"); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok && r.status !== 207) {
      const e = new Error(data.error || "Something went wrong. Please try again.");
      e.status = r.status; e.data = data;
      throw e;
    }
    data._status = r.status;
    return data;
  }

  function toast(message, type = "success") {
    const el = document.createElement("div");
    el.className = "toast " + (type === "error" ? "error" : "");
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  /* ───────────── modal ───────────── */
  let modalSubmit = null;
  function openModal({ title, body, submitLabel = "Save", onOpen, onSubmit }) {
    byId("modalTitle").textContent = title;
    byId("modalBody").innerHTML = body;
    byId("modalSave").textContent = submitLabel;
    byId("modalError").classList.remove("show");
    modalSubmit = onSubmit;
    byId("modal").hidden = false;
    document.body.style.overflow = "hidden";
    if (onOpen) onOpen();
  }
  function closeModal() { byId("modal").hidden = true; document.body.style.overflow = ""; modalSubmit = null; }
  byId("modalX").addEventListener("click", closeModal);
  byId("modalCancel").addEventListener("click", closeModal);
  byId("modal").addEventListener("mousedown", (e) => { if (e.target === byId("modal") && !sending) closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !byId("modal").hidden && !sending) closeModal(); });
  byId("modalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!modalSubmit) return;
    const btn = byId("modalSave");
    btn.disabled = true;
    byId("modalError").classList.remove("show");
    try { await modalSubmit(Object.fromEntries(new FormData(byId("modalForm")).entries())); }
    catch (err) {
      if (err.message === "Not logged in") return;
      byId("modalError").textContent = err.message;
      byId("modalError").classList.add("show");
    } finally { btn.disabled = false; }
  });

  /* ───────────── balance / availability ───────────── */
  async function loadStatus() {
    try {
      status = await api("GET", "/status");
    } catch (e) {
      if (e.message === "Not logged in") return;
      status = { available: false, reason: e.message };
    }
    const alertBox = byId("smsAlert");
    alertBox.innerHTML = "";
    if (!status.available) {
      alertBox.innerHTML = `<div class="alert alert-warning">SMS is not available for your account${status.reason ? " — " + esc(status.reason) : ""}. Ask the administrator to add your text.lk API token.</div>`;
    } else if (status.error) {
      alertBox.innerHTML = `<div class="alert alert-warning">${esc(status.error)} You can still prepare your message, but sending needs the balance check.</div>`;
    }
    byId("stRemaining").textContent = status.remaining === null || status.remaining === undefined ? "—" : num(status.remaining);
    byId("stExpiry").textContent = status.expiredOn || "—";
    byId("stSender").textContent = status.senderId || "—";
    updateCompose();
  }
  byId("btnBalance").addEventListener("click", loadStatus);

  /* ───────────── audience list ───────────── */
  const audType = () => byId("audType").value;

  function syncAudienceInputs() {
    const t = audType();
    byId("boxDates").hidden = t !== "invoices";
    byId("boxCustom").hidden = t !== "custom";
    byId("boxSearch").hidden = t === "custom";
    byId("availWrap").hidden = t === "custom";
    byId("btnAddSelected").parentElement.hidden = t === "custom";
    byId("availNote").hidden = true;
    byId("availExtraHead").textContent = t === "pending" ? "Amount due" : "Birthday";
  }

  async function loadAudience() {
    const t = audType();
    syncAudienceInputs();
    if (t === "custom") { byId("availCount").textContent = ""; return; }

    const params = new URLSearchParams({ type: t });
    if (byId("audSearch").value.trim()) params.set("q", byId("audSearch").value.trim());
    if (t === "invoices") {
      if (!byId("audFrom").value) {
        avail = []; availSel.clear(); renderAvail("Select the invoice start date to load customers.");
        byId("availCount").textContent = "";
        return;
      }
      params.set("from", byId("audFrom").value);
      if (byId("audTo").value) params.set("to", byId("audTo").value);
    }

    byId("availBody").innerHTML = `<tr><td colspan="4" class="empty"><span class="spinner"></span></td></tr>`;
    try {
      const d = await api("GET", "/audience?" + params.toString());
      avail = d.rows; availSel.clear();
      renderAvail();
      byId("availCount").textContent = avail.length + (avail.length === 1 ? " customer" : " customers");
      const note = byId("availNote");
      note.hidden = !d.skippedInvalid;
      note.textContent = d.skippedInvalid ? `${d.skippedInvalid} customer${d.skippedInvalid > 1 ? "s" : ""} skipped because the mobile number is not a valid Sri Lankan mobile.` : "";
    } catch (e) {
      if (e.message !== "Not logged in") byId("availBody").innerHTML = `<tr><td colspan="4" class="empty error">${esc(e.message)}</td></tr>`;
    }
  }

  function renderAvail(emptyMsg) {
    const t = audType();
    byId("availBody").innerHTML =
      avail.map((c) => `
        <tr>
          <td class="chk-cell"><input type="checkbox" class="chk" data-n="${esc(c.smsNumber)}" ${availSel.has(c.smsNumber) ? "checked" : ""} /></td>
          <td>${esc(c.mobile)}</td>
          <td>${esc(c.name)}${recipients.has(c.smsNumber) ? ' <span class="badge badge-paid">Added</span>' : ""}</td>
          <td>${t === "pending" ? (c.due !== null ? money(c.due) : "—") : dash(c.birthday)}</td>
        </tr>`).join("") ||
      `<tr><td colspan="4" class="empty">${esc(emptyMsg || "No customers found for this audience.")}</td></tr>`;
    byId("availAll").checked = avail.length > 0 && avail.every((c) => availSel.has(c.smsNumber));
  }

  byId("availBody").addEventListener("change", (e) => {
    const cb = e.target.closest("input[data-n]");
    if (!cb) return;
    cb.checked ? availSel.add(cb.dataset.n) : availSel.delete(cb.dataset.n);
    byId("availAll").checked = avail.length > 0 && avail.every((c) => availSel.has(c.smsNumber));
  });
  byId("availAll").addEventListener("change", (e) => {
    avail.forEach((c) => (e.target.checked ? availSel.add(c.smsNumber) : availSel.delete(c.smsNumber)));
    renderAvail();
  });

  function addRecipients(list) {
    let added = 0;
    list.forEach((c) => { if (!recipients.has(c.smsNumber)) { recipients.set(c.smsNumber, { mobile: c.mobile, name: c.name || "" }); added++; } });
    renderRecipients(); renderAvail(); updateCompose();
    return added;
  }
  byId("btnAddSelected").addEventListener("click", () => {
    const picked = avail.filter((c) => availSel.has(c.smsNumber));
    if (!picked.length) return toast("Tick the customers you want to add first.", "error");
    const n = addRecipients(picked);
    availSel.clear(); renderAvail();
    toast(n + " recipient" + (n === 1 ? "" : "s") + " added" + (picked.length - n ? ` (${picked.length - n} already in the list)` : ""));
  });
  byId("btnAddAll").addEventListener("click", () => {
    if (!avail.length) return toast("There is nobody in this audience list.", "error");
    const n = addRecipients(avail);
    toast(n + " recipient" + (n === 1 ? "" : "s") + " added");
  });

  byId("btnAddCustom").addEventListener("click", () => {
    const tokens = byId("customNumbers").value.split(/[\s,;]+/).filter(Boolean);
    if (!tokens.length) return toast("Paste at least one number.", "error");
    const good = [], bad = [];
    tokens.forEach((t) => { const n = SMSTools.normalizeMobile(t); n ? good.push({ mobile: t, smsNumber: n, name: "" }) : bad.push(t); });
    const added = addRecipients(good);
    byId("customNumbers").value = bad.join("\n");
    toast(`${added} number${added === 1 ? "" : "s"} added` + (bad.length ? `, ${bad.length} not valid (left in the box)` : ""), bad.length && !added ? "error" : "success");
  });

  /* ───────────── recipients list ───────────── */
  function renderRecipients() {
    byId("recCount").textContent = recipients.size + " selected";
    byId("recBody").innerHTML =
      [...recipients.entries()].map(([n, c]) => `
        <tr>
          <td class="chk-cell"><input type="checkbox" class="chk" data-n="${esc(n)}" ${recSel.has(n) ? "checked" : ""} /></td>
          <td>${esc(c.mobile)}</td><td>${dash(c.name)}</td>
        </tr>`).join("") ||
      `<tr><td colspan="3" class="empty">No recipients yet — add people from the audience list.</td></tr>`;
    byId("recAll").checked = recipients.size > 0 && [...recipients.keys()].every((n) => recSel.has(n));
  }
  byId("recBody").addEventListener("change", (e) => {
    const cb = e.target.closest("input[data-n]");
    if (!cb) return;
    cb.checked ? recSel.add(cb.dataset.n) : recSel.delete(cb.dataset.n);
    byId("recAll").checked = recipients.size > 0 && [...recipients.keys()].every((n) => recSel.has(n));
  });
  byId("recAll").addEventListener("change", (e) => {
    recipients.forEach((_, n) => (e.target.checked ? recSel.add(n) : recSel.delete(n)));
    renderRecipients();
  });
  byId("btnRemoveSelected").addEventListener("click", () => {
    if (!recSel.size) return toast("Tick the recipients you want to remove first.", "error");
    recSel.forEach((n) => recipients.delete(n));
    recSel.clear(); renderRecipients(); renderAvail(); updateCompose();
  });
  byId("btnClear").addEventListener("click", () => {
    if (!recipients.size) return;
    if (!confirm(`Remove all ${recipients.size} recipients?`)) return;
    recipients.clear(); recSel.clear(); renderRecipients(); renderAvail(); updateCompose();
  });

  /* ───────────── message + cost ───────────── */
  function updateCompose() {
    const text = byId("msgText").value;
    const info = SMSTools.calculate(text);
    byId("cChars").textContent = info.characters;
    byId("cUnits").textContent = info.units;
    byId("cPer").textContent = info.charactersPerUnit;
    byId("cLeft").textContent = info.remaining;
    byId("cEnc").textContent = info.encoding === "UNICODE" ? "UNICODE (Sinhala / Tamil / emoji — fewer characters per unit)" : "GSM_7BIT";

    const n = recipients.size;
    const total = n * info.units;
    const known = status.remaining !== null && status.remaining !== undefined;
    const short = known && total > status.remaining;
    const line = byId("costLine");
    line.classList.toggle("bad", short);
    byId("cUnits").classList.toggle("bad", info.units > 1);

    if (!status.available) line.textContent = "SMS is not available for your account.";
    else if (!n) line.textContent = "Add recipients and type a message.";
    else if (!text.trim()) line.textContent = `${n} recipient${n > 1 ? "s" : ""} selected — type a message.`;
    else line.innerHTML = `<b>${num(n)}</b> recipient${n > 1 ? "s" : ""} × <b>${info.units}</b> unit${info.units > 1 ? "s" : ""} = <b>${num(total)}</b> SMS units` +
      (known ? (short ? ` — you only have <b>${num(status.remaining)}</b>` : ` · ${num(status.remaining - total)} left afterwards`) : "");

    byId("btnSend").disabled = sending || !status.available || !n || !text.trim() || short;
  }
  byId("msgText").addEventListener("input", () => { byId("tplSelect").value = ""; updateCompose(); });

  /* ───────────── templates ───────────── */
  async function loadTemplates() {
    try { templates = await api("GET", "/templates"); } catch (e) { templates = []; }
    const sel = byId("tplSelect");
    sel.innerHTML = '<option value="">— Write your own message —</option>' +
      templates.map((t) => `<option value="${esc(t.id)}">${esc(t.message_name)}</option>`).join("");
  }
  byId("tplSelect").addEventListener("change", () => {
    const t = templates.find((x) => String(x.id) === byId("tplSelect").value);
    if (t) { byId("msgText").value = t.message; updateCompose(); }
  });

  byId("btnTemplates").addEventListener("click", () => {
    if (!templates.length) return toast("There are no message templates yet.", "error");
    openModal({
      title: "Message templates",
      submitLabel: "Save template",
      body: `<div class="form-grid">
          <div class="field wide"><label>Template</label><select id="tmSelect">${templates.map((t) => `<option value="${esc(t.id)}">${esc(t.message_name)}</option>`).join("")}</select></div>
          <div class="field wide"><label>Message</label><textarea name="message" id="tmText"></textarea>
            <div class="hint" id="tmInfo"></div></div>
          <input type="hidden" name="id" id="tmId" />
        </div>`,
      onOpen: () => {
        const sel = byId("tmSelect"), ta = byId("tmText");
        const info = () => { const c = SMSTools.calculate(ta.value); byId("tmInfo").textContent = `${c.characters} characters · ${c.units} SMS unit${c.units > 1 ? "s" : ""} · ${c.encoding}`; };
        const load = () => { const t = templates.find((x) => String(x.id) === sel.value); ta.value = t ? t.message : ""; byId("tmId").value = sel.value; info(); };
        sel.addEventListener("change", load); ta.addEventListener("input", info); load();
      },
      onSubmit: async (data) => {
        await api("PUT", "/templates/" + encodeURIComponent(data.id), { message: data.message });
        await loadTemplates();
        closeModal();
        toast("Template saved");
      },
    });
  });

  /* ───────────── send ───────────── */
  byId("btnSend").addEventListener("click", () => {
    const text = byId("msgText").value;
    const info = SMSTools.calculate(text);
    const n = recipients.size;
    openModal({
      title: "Send this SMS?",
      submitLabel: "Send SMS",
      body: `<div class="confirm-sum">
          <div class="box"><div class="l">Recipients</div><div class="v">${num(n)}</div></div>
          <div class="box"><div class="l">Units each</div><div class="v">${info.units}</div></div>
          <div class="box"><div class="l">Total units</div><div class="v">${num(n * info.units)}</div></div>
        </div>
        <div class="sms-preview">${esc(text)}</div>
        <p class="hint" style="margin-top:12px">Messages cannot be recalled once they are sent.</p>`,
      onSubmit: async () => {
        sending = true; updateCompose();
        try {
          const d = await api("POST", "/send", { numbers: [...recipients.keys()], message: text });
          if (d.remaining !== null && d.remaining !== undefined) { status.remaining = d.remaining; byId("stRemaining").textContent = num(d.remaining); }
          if (d.success) {
            recipients.clear(); recSel.clear();
            renderRecipients(); renderAvail();
            closeModal();
            toast(`SMS sent to ${num(d.sent)} recipient${d.sent === 1 ? "" : "s"} (${num(d.unitsUsed)} units used)`);
          } else {
            // partial failure: keep only the numbers that did not go out
            const failed = new Set(d.failedNumbers);
            [...recipients.keys()].forEach((k) => { if (!failed.has(k)) recipients.delete(k); });
            recSel.clear(); renderRecipients(); renderAvail();
            closeModal();
            toast(`Sent to ${num(d.sent)}, but ${num(d.failed)} failed: ${d.error || "provider error"}. The failed numbers are still in the list.`, "error");
          }
        } finally { sending = false; updateCompose(); }
      },
    });
  });

  /* ───────────── start ───────────── */
  byId("audType").addEventListener("change", () => { byId("audSearch").value = ""; loadAudience(); });
  byId("audSearch").addEventListener("input", debounce(loadAudience));
  byId("audFrom").addEventListener("change", loadAudience);
  byId("audTo").addEventListener("change", loadAudience);

  (async function init() {
    syncAudienceInputs();
    updateCompose();
    await Promise.all([loadStatus(), loadTemplates()]);
    loadAudience();
  })();
})();