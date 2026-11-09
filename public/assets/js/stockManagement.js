// Stock Management page – product stock, lens stock, products, brands & suppliers
(function () {
  const API = "/api/stock-manage";
  const byId = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  const money = (v) =>
    "LKR " + Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dash = (v) => (v === null || v === undefined || String(v).trim() === "" ? '<span class="muted">—</span>' : esc(v));
  const spinnerRow = (cols) => `<tr><td colspan="${cols}" class="empty"><span class="spinner"></span></td></tr>`;
  const emptyRow = (cols, msg, cls = "") => `<tr><td colspan="${cols}" class="empty ${cls}">${esc(msg)}</td></tr>`;
  const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const qs = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== "" && v != null))).toString();
  const opt = (value, label, selected) =>
    `<option value="${esc(value)}"${String(selected) === String(value) ? " selected" : ""}>${esc(label)}</option>`;

  let L = null;                       // lookups from the server
  let tab = "stock";
  const loaded = {};                  // which tabs were loaded already
  let stockRows = [], lensRows = [], productRows = [];

  /* ───────────── api + ui helpers ───────────── */
  async function api(method, path, body) {
    const r = await fetch(API + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401) { window.location = "/login"; throw new Error("Not logged in"); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(data.error || "Something went wrong. Please try again.");
      e.status = r.status; e.data = data;
      throw e;
    }
    return data;
  }

  function toast(message, type = "success") {
    const el = document.createElement("div");
    el.className = "toast " + (type === "error" ? "error" : "");
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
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
    const first = byId("modalBody").querySelector("input:not([type=hidden]):not(:disabled), select:not(:disabled)");
    if (first) first.focus();
  }
  function closeModal() {
    byId("modal").hidden = true;
    document.body.style.overflow = "";
    modalSubmit = null;
  }
  byId("modalX").addEventListener("click", closeModal);
  byId("modalCancel").addEventListener("click", closeModal);
  byId("modal").addEventListener("mousedown", (e) => { if (e.target === byId("modal")) closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !byId("modal").hidden) closeModal(); });
  byId("modalForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!modalSubmit) return;
    const btn = byId("modalSave");
    btn.disabled = true;
    byId("modalError").classList.remove("show");
    try {
      const data = Object.fromEntries(new FormData(byId("modalForm")).entries());
      await modalSubmit(data);
    } catch (err) {
      if (err.message === "Not logged in") return;
      byId("modalError").textContent = err.message;
      byId("modalError").classList.add("show");
    } finally {
      btn.disabled = false;
    }
  });

  const field = (label, html, cls = "", hint = "") =>
    `<div class="field ${cls}"><label>${esc(label)}</label>${html}${hint ? `<div class="hint">${esc(hint)}</div>` : ""}</div>`;

  /* ───────────── lookups ───────────── */
  async function loadLookups() {
    L = await api("GET", "/lookups");
    fillSelect("sf-branch", L.locations, "id", (x) => x.location_name, "All branches");
    fillSelect("sf-brand", L.brands, "id", (x) => x.brand_name, "All brands");
    fillSelect("pf-brand", L.brands, "id", (x) => x.brand_name, "All brands");
    fillSelect("pf-category", L.categories, "id", (x) => x.name, "All categories");
    fillSelect("lf-supplier", L.suppliers, "supplier_id", (x) => x.Supplier_Name, "All suppliers");
    renderBrandsSuppliers();
  }
  function fillSelect(id, list, valueKey, labelFn, placeholder) {
    const el = byId(id);
    const keep = el.value;
    el.innerHTML = `<option value="">${esc(placeholder)}</option>` + list.map((x) => opt(x[valueKey], labelFn(x), keep)).join("");
  }

  /* ═════════════ PRODUCT STOCK ═════════════ */
  const stockFilters = () => ({
    q: byId("sf-q").value.trim(), locationId: byId("sf-branch").value, brandId: byId("sf-brand").value,
    status: byId("sf-status").value, dateFrom: byId("sf-date").value,
  });

  async function loadStock() {
    byId("stockBody").innerHTML = spinnerRow(11);
    try {
      const d = await api("GET", "/stock?" + qs(stockFilters()));
      stockRows = d.rows;
      byId("stockNote").hidden = !d.restrictedToBranch;
      renderStock();
    } catch (e) {
      if (e.message !== "Not logged in") byId("stockBody").innerHTML = emptyRow(11, e.message, "error");
    }
  }

  function renderStock() {
    const rows = stockRows;
    const units = rows.reduce((s, r) => s + Math.max(Number(r.qty) || 0, 0), 0);
    const value = rows.reduce((s, r) => s + Math.max(Number(r.qty) || 0, 0) * (Number(r.saling_price) || 0), 0);
    byId("ssLines").textContent = rows.length;
    byId("ssUnits").textContent = units.toLocaleString("en-US");
    byId("ssValue").textContent = money(value);
    byId("ssOut").textContent = rows.filter((r) => Number(r.qty) <= 0).length;
    byId("stockCount").textContent = rows.length + (rows.length === 1 ? " record" : " records");

    byId("stockBody").innerHTML =
      rows.map((r) => {
        const q = Number(r.qty);
        const flag = q <= 0 ? ' <span class="badge badge-pending">Out</span>' : q <= 2 ? ' <span class="badge badge-unpaid">Low</span>' : "";
        const sizeColor = [r.frame_size, r.color].filter((x) => x && String(x).trim()).join(" · ");
        return `
          <tr>
            <td>#${esc(r.stock_id)}</td>
            <td>${esc(r.product_code)}<span class="cell-sub">${esc(r.brand_name)} ${esc(r.sub_category)}${r.product_name ? " · " + esc(r.product_name) : ""}</span></td>
            <td class="num">${esc(q)}${flag}</td>
            <td>${dash(r.SKU)}</td>
            <td>${sizeColor ? esc(sizeColor) : '<span class="muted">—</span>'}</td>
            <td class="num">${money(r.cost)}</td>
            <td class="num">${money(r.saling_price)}</td>
            <td>${esc(r.Supplier_Name)}</td>
            <td>${esc(r.location_name)}</td>
            <td>${esc(r.stock_date)}</td>
            <td class="num"><div class="row-actions">
              <button class="icon-btn" data-act="edit-stock" data-id="${esc(r.stock_id)}" title="Edit"><i class="fas fa-pen"></i></button>
              <button class="icon-btn danger" data-act="del-stock" data-id="${esc(r.stock_id)}" title="Delete"><i class="fas fa-trash"></i></button>
            </div></td>
          </tr>`;
      }).join("") || emptyRow(11, "No stock found");
  }

  // product picker (live search) used inside the stock form
  function setupProductPicker(preset) {
    const search = byId("ppSearch"), results = byId("ppResults"), chosen = byId("ppChosen"), hidden = byId("ppId");
    const choose = (p) => {
      hidden.value = p.intid;
      chosen.innerHTML = `<span>${esc(p.product_code)} · ${esc(p.brand_name)} ${esc(p.sub_category)}${p.product_name ? " · " + esc(p.product_name) : ""}</span><button type="button" id="ppChange">Change</button>`;
      chosen.hidden = false; search.hidden = true; results.hidden = true;
      byId("ppChange").addEventListener("click", () => { hidden.value = ""; chosen.hidden = true; search.hidden = false; search.value = ""; search.focus(); });
    };
    if (preset) choose(preset);

    let items = [];
    search.addEventListener("input", debounce(async () => {
      const q = search.value.trim();
      if (q.length < 1) { results.hidden = true; return; }
      try {
        items = await api("GET", "/products?" + qs({ q, limit: 8 }));
        results.innerHTML = items.map((p, i) =>
          `<div class="pp-item" data-i="${i}">${esc(p.product_code)} · ${esc(p.brand_name)}<small>${esc(p.sub_category)}${p.product_name ? " · " + esc(p.product_name) : ""} · ${esc(p.total_qty)} in stock</small></div>`
        ).join("") || `<div class="pp-item muted">No products found</div>`;
        results.hidden = false;
      } catch (e) { /* ignore search errors */ }
    }));
    results.addEventListener("mousedown", (e) => {
      const el = e.target.closest(".pp-item[data-i]");
      if (el) choose(items[Number(el.dataset.i)]);
    });
  }

  function openStockModal(row, presetProduct) {
    const editing = !!row;
    const today = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const v = row || {};

    const productField = editing
      ? field("Product", `<input type="text" value="${esc(v.product_code)} · ${esc(v.brand_name)} ${esc(v.sub_category)}" disabled />`, "wide")
      : field("Product", `<div class="pp-wrap">
            <input type="text" id="ppSearch" placeholder="Search by code, brand or name…" autocomplete="off" />
            <div class="pp-results" id="ppResults" hidden></div>
            <div class="pp-chosen" id="ppChosen" hidden></div>
            <input type="hidden" name="productIntId" id="ppId" />
          </div>`, "wide");

    openModal({
      title: editing ? `Edit stock #${v.stock_id}` : "Add stock",
      submitLabel: editing ? "Save changes" : "Add stock",
      body: `<div class="form-grid">
        ${productField}
        ${field("Branch", `<select name="locationId">${L.locations.map((x) => opt(x.id, x.location_name, editing ? v.location_id : L.userLocationId)).join("")}</select>`)}
        ${field("Supplier", `<select name="supplierId">${editing ? "" : '<option value="">Select supplier</option>'}${L.suppliers.map((x) => opt(x.supplier_id, x.Supplier_Name, editing ? v.supplier_id : "")).join("")}</select>`)}
        ${field("Quantity", `<input type="number" name="qty" min="0" step="1" value="${editing ? esc(v.qty) : ""}" />`)}
        ${field("Selling price", `<input type="number" name="sellingPrice" min="0" step="0.01" value="${editing ? esc(v.saling_price) : ""}" />`)}
        ${field("Cost", `<input type="number" name="cost" min="0" step="0.01" value="${editing ? esc(v.cost) : ""}" />`, "", "Optional – buying price")}
        ${field("Stock date", `<input type="date" name="stockDate" value="${esc(editing ? v.stock_date : todayStr)}" />`)}
        ${field("SKU", `<input type="text" name="sku" value="${esc(v.SKU || "")}" />`)}
        ${field("Frame size", `<input type="text" name="frameSize" placeholder="e.g. 52-18" value="${esc(v.frame_size || "")}" />`)}
        ${field("Color", `<input type="text" name="color" value="${esc(v.color || "")}" />`)}
      </div>`,
      onOpen: () => { if (!editing) setupProductPicker(presetProduct); },
      onSubmit: async (data) => {
        if (editing) await api("PUT", "/stock/" + v.stock_id, data);
        else await api("POST", "/stock", data);
        closeModal();
        toast(editing ? "Stock updated" : "Stock added");
        loaded.products = false;
        loadStock();
      },
    });
  }

  byId("stockBody").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const row = stockRows.find((r) => String(r.stock_id) === btn.dataset.id);
    if (!row) return;
    if (btn.dataset.act === "edit-stock") return openStockModal(row);
    if (btn.dataset.act === "del-stock") {
      if (!confirm(`Delete stock #${row.stock_id} (${row.product_code}, qty ${row.qty})?`)) return;
      try { await api("DELETE", "/stock/" + row.stock_id); toast("Stock deleted"); loaded.products = false; loadStock(); }
      catch (err) { toast(err.message, "error"); }
    }
  });

  byId("sf-search").addEventListener("click", loadStock);
  byId("sf-reset").addEventListener("click", () => {
    ["sf-q", "sf-branch", "sf-brand", "sf-status", "sf-date"].forEach((id) => (byId(id).value = ""));
    loadStock();
  });
  byId("sf-q").addEventListener("keydown", (e) => { if (e.key === "Enter") loadStock(); });
  ["sf-branch", "sf-brand", "sf-status"].forEach((id) => byId(id).addEventListener("change", loadStock));

  /* ═════════════ LENS STOCK ═════════════ */
  async function loadLens() {
    byId("lensBody").innerHTML = spinnerRow(6);
    try {
      lensRows = await api("GET", "/lens?" + qs({ q: byId("lf-q").value.trim(), supplierId: byId("lf-supplier").value }));
      byId("lensCount").textContent = lensRows.length + (lensRows.length === 1 ? " lens" : " lenses");
      byId("lensBody").innerHTML =
        lensRows.map((l) => `
          <tr>
            <td>${esc(l.lens_id)}</td>
            <td>${esc(l.lens_code)}</td>
            <td class="num">${money(l.lens_price)}</td>
            <td>${esc(l.Supplier_Name)}</td>
            <td class="num">${l.used_count > 0 ? `${esc(l.used_count)} invoice${l.used_count > 1 ? "s" : ""}` : '<span class="muted">—</span>'}</td>
            <td class="num"><div class="row-actions">
              <button class="icon-btn" data-act="edit-lens" data-id="${esc(l.lens_id)}" title="Edit"><i class="fas fa-pen"></i></button>
              <button class="icon-btn danger" data-act="del-lens" data-id="${esc(l.lens_id)}" title="Delete"><i class="fas fa-trash"></i></button>
            </div></td>
          </tr>`).join("") || emptyRow(6, "No lenses found");
      loaded.lens = true;
    } catch (e) {
      if (e.message !== "Not logged in") byId("lensBody").innerHTML = emptyRow(6, e.message, "error");
    }
  }

  function openLensModal(lens) {
    const editing = !!lens;
    const v = lens || {};
    openModal({
      title: editing ? `Edit lens ${v.lens_id}` : "Add lens",
      submitLabel: editing ? "Save changes" : "Add lens",
      body: `<div class="form-grid">
        ${field("Lens ID", `<input type="text" name="lensId" value="${esc(v.lens_id || "")}" ${editing ? "disabled" : ""} />`)}
        ${field("Lens code", `<input type="text" name="code" value="${esc(v.lens_code || "")}" />`)}
        ${field("Price", `<input type="number" name="price" min="0" step="0.01" value="${editing ? esc(v.lens_price) : ""}" />`)}
        ${field("Supplier", `<select name="supplierId">${editing ? "" : '<option value="">Select supplier</option>'}${L.suppliers.map((x) => opt(x.supplier_id, x.Supplier_Name, editing ? v.supplier_id : "")).join("")}</select>`)}
      </div>`,
      onSubmit: async (data) => {
        if (editing) await api("PUT", "/lens/" + encodeURIComponent(v.lens_id), data);
        else await api("POST", "/lens", data);
        closeModal();
        toast(editing ? "Lens updated" : "Lens added");
        loadLens();
      },
    });
  }

  byId("lensBody").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const lens = lensRows.find((l) => String(l.lens_id) === btn.dataset.id);
    if (!lens) return;
    if (btn.dataset.act === "edit-lens") return openLensModal(lens);
    if (btn.dataset.act === "del-lens") {
      if (!confirm(`Delete lens ${lens.lens_id} (${lens.lens_code})?`)) return;
      try { await api("DELETE", "/lens/" + encodeURIComponent(lens.lens_id)); toast("Lens deleted"); loadLens(); }
      catch (err) { toast(err.message, "error"); }
    }
  });
  byId("lf-search").addEventListener("click", loadLens);
  byId("lf-reset").addEventListener("click", () => { byId("lf-q").value = ""; byId("lf-supplier").value = ""; loadLens(); });
  byId("lf-q").addEventListener("keydown", (e) => { if (e.key === "Enter") loadLens(); });
  byId("lf-supplier").addEventListener("change", loadLens);

  /* ═════════════ PRODUCTS ═════════════ */
  async function loadProducts() {
    byId("productBody").innerHTML = spinnerRow(8);
    try {
      productRows = await api("GET", "/products?" + qs({
        q: byId("pf-q").value.trim(), categoryId: byId("pf-category").value, brandId: byId("pf-brand").value,
      }));
      byId("productCount").textContent = productRows.length + (productRows.length === 1 ? " product" : " products");
      byId("productBody").innerHTML =
        productRows.map((p) => {
          const quality = (L.qualities.find((q) => q.id === p.Quality_id) || {}).name;
          return `
          <tr>
            <td>${esc(p.product_code)}</td>
            <td>${esc(p.brand_name)}</td>
            <td>${esc(p.category_name)}<span class="cell-sub">${esc(p.sub_category)}</span></td>
            <td>${dash(p.product_name)}</td>
            <td>${dash(quality)}</td>
            <td class="num">${p.whole_sale === null ? '<span class="muted">—</span>' : money(p.whole_sale)}</td>
            <td class="num">${esc(p.total_qty)}</td>
            <td class="num"><div class="row-actions">
              <button class="icon-btn add" data-act="stock-for" data-id="${esc(p.intid)}" title="Add stock for this product"><i class="fas fa-plus"></i></button>
              <button class="icon-btn" data-act="edit-product" data-id="${esc(p.intid)}" title="Edit"><i class="fas fa-pen"></i></button>
            </div></td>
          </tr>`;
        }).join("") || emptyRow(8, "No products found");
      loaded.products = true;
    } catch (e) {
      if (e.message !== "Not logged in") byId("productBody").innerHTML = emptyRow(8, e.message, "error");
    }
  }

  function subCategoryOptions(categoryId, selected) {
    return L.subCategories.filter((s) => String(s.category_id) === String(categoryId))
      .map((s) => opt(s.id, s.sub_category, selected)).join("");
  }

  function openProductModal(product) {
    const editing = !!product;
    const v = product || {};
    const categoryId = editing ? v.category_id : "";

    openModal({
      title: editing ? `Edit product ${v.product_code}` : "Add product",
      submitLabel: editing ? "Save changes" : "Add product",
      body: `<div class="form-grid">
        ${field("Product code", `<input type="text" name="code" value="${esc(v.product_code || "")}" ${editing ? "disabled" : ""} />`)}
        ${field("Category", `<select name="categoryId" id="pmCategory" ${editing ? "disabled" : ""}>
            ${editing ? "" : '<option value="">Select category</option>'}${L.categories.map((c) => opt(c.id, c.name, categoryId)).join("")}</select>`)}
        ${field("Sub category", `<select name="subCategoryId" id="pmSub"><option value="">Select sub category</option>${editing ? subCategoryOptions(categoryId, v.sub_category_id) : ""}</select>`)}
        ${field("Brand", `<select name="brandId"><option value="">Select brand</option>${L.brands.map((b) => opt(b.id, b.brand_name, editing ? v.brand_id : "")).join("")}</select>`)}
        ${editing ? "" : field("Quality", `<select name="qualityId"><option value="">Select quality</option>${L.qualities.map((q) => opt(q.id, q.name, "")).join("")}</select>`)}
        ${field("Wholesale price", `<input type="number" name="wholeSale" min="0" step="0.01" value="${editing && v.whole_sale !== null ? esc(v.whole_sale) : ""}" />`, "", "Optional")}
        ${field("Product name", `<input type="text" name="name" id="pmName" value="${esc(v.product_name || "")}" />`, "", "Used for lenses and accessories only")}
        ${field("Description", `<input type="text" name="description" value="${esc(v.description || "")}" />`)}
      </div>`,
      onOpen: () => {
        const cat = byId("pmCategory"), sub = byId("pmSub"), name = byId("pmName");
        const nameless = (id) => L.namelessCategories.includes(Number(id));
        const syncName = () => {
          const off = nameless(cat.value);
          name.disabled = off && !editing;
          if (off && !editing) { name.value = ""; name.placeholder = "Not used for frames / sunglasses"; }
          else name.placeholder = "";
        };
        syncName();
        if (!editing) cat.addEventListener("change", () => {
          sub.innerHTML = '<option value="">Select sub category</option>' + subCategoryOptions(cat.value, "");
          syncName();
        });
      },
      onSubmit: async (data) => {
        if (editing) {
          await api("PUT", "/products/" + v.intid, data);
        } else {
          try {
            await api("POST", "/products", data);
          } catch (err) {
            if (err.status === 409 && err.data && err.data.needsConfirm && confirm(err.message)) {
              await api("POST", "/products", { ...data, confirmDuplicate: true });
            } else throw err;
          }
        }
        closeModal();
        toast(editing ? "Product updated" : "Product added");
        loadProducts();
      },
    });
  }

  byId("productBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const p = productRows.find((x) => String(x.intid) === btn.dataset.id);
    if (!p) return;
    if (btn.dataset.act === "edit-product") return openProductModal(p);
    if (btn.dataset.act === "stock-for") return openStockModal(null, p);
  });
  byId("pf-search").addEventListener("click", loadProducts);
  byId("pf-reset").addEventListener("click", () => { ["pf-q", "pf-category", "pf-brand"].forEach((id) => (byId(id).value = "")); loadProducts(); });
  byId("pf-q").addEventListener("keydown", (e) => { if (e.key === "Enter") loadProducts(); });
  ["pf-category", "pf-brand"].forEach((id) => byId(id).addEventListener("change", loadProducts));

  /* ═════════════ BRANDS & SUPPLIERS ═════════════ */
  function renderBrandsSuppliers() {
    byId("brandCount").textContent = L.brands.length + (L.brands.length === 1 ? " brand" : " brands");
    byId("brandBody").innerHTML =
      L.brands.map((b) => `
        <tr><td>${esc(b.brand_name)}</td><td class="num"><div class="row-actions">
          <button class="icon-btn" data-act="rename-brand" data-id="${esc(b.id)}" title="Rename"><i class="fas fa-pen"></i></button>
          <button class="icon-btn danger" data-act="del-brand" data-id="${esc(b.id)}" title="Delete"><i class="fas fa-trash"></i></button>
        </div></td></tr>`).join("") || emptyRow(2, "No brands yet");

    byId("supplierCount").textContent = L.suppliers.length + (L.suppliers.length === 1 ? " supplier" : " suppliers");
    byId("supplierBody").innerHTML =
      L.suppliers.map((s) => `
        <tr><td>${esc(s.Supplier_Name)}</td><td>${dash(s.CompanyName)}</td><td class="num"><div class="row-actions">
          <button class="icon-btn danger" data-act="del-supplier" data-id="${esc(s.supplier_id)}" title="Delete"><i class="fas fa-trash"></i></button>
        </div></td></tr>`).join("") || emptyRow(3, "No suppliers yet");
  }

  async function mutateLookups(fn, okMessage) {
    try { await fn(); await loadLookups(); loaded.lens = false; loaded.products = false; toast(okMessage); }
    catch (err) { toast(err.message, "error"); }
  }

  byId("btnAddBrand").addEventListener("click", () =>
    mutateLookups(async () => { await api("POST", "/brands", { name: byId("newBrand").value }); byId("newBrand").value = ""; }, "Brand added"));
  byId("newBrand").addEventListener("keydown", (e) => { if (e.key === "Enter") byId("btnAddBrand").click(); });

  byId("btnAddSupplier").addEventListener("click", () =>
    mutateLookups(async () => {
      await api("POST", "/suppliers", { name: byId("newSupplier").value, companyName: byId("newCompany").value });
      byId("newSupplier").value = ""; byId("newCompany").value = "";
    }, "Supplier added"));
  byId("newSupplier").addEventListener("keydown", (e) => { if (e.key === "Enter") byId("btnAddSupplier").click(); });

  byId("brandBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const b = L.brands.find((x) => String(x.id) === btn.dataset.id);
    if (!b) return;
    if (btn.dataset.act === "del-brand") {
      if (!confirm(`Delete brand "${b.brand_name}"?`)) return;
      return mutateLookups(() => api("DELETE", "/brands/" + b.id), "Brand deleted");
    }
    openModal({
      title: "Rename brand",
      body: `<div class="form-grid">${field("Brand name", `<input type="text" name="name" value="${esc(b.brand_name)}" />`, "wide")}</div>`,
      onSubmit: async (data) => {
        await api("PUT", "/brands/" + b.id, data);
        closeModal();
        await loadLookups(); loaded.lens = false; loaded.products = false;
        toast("Brand renamed");
        if (tab === "stock") loadStock();
      },
    });
  });

  byId("supplierBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act='del-supplier']");
    if (!btn) return;
    const s = L.suppliers.find((x) => String(x.supplier_id) === btn.dataset.id);
    if (!s || !confirm(`Delete supplier "${s.Supplier_Name}"?`)) return;
    mutateLookups(() => api("DELETE", "/suppliers/" + s.supplier_id), "Supplier deleted");
  });

  /* ═════════════ tabs ═════════════ */
  const TAB_ACTIONS = {
    stock: { text: "Add Stock", run: () => openStockModal(null) },
    lens: { text: "Add Lens", run: () => openLensModal(null) },
    products: { text: "Add Product", run: () => openProductModal(null) },
    brands: null,
  };

  function showTab(name) {
    tab = name;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    document.querySelectorAll(".tab-panel").forEach((p) => (p.hidden = p.id !== "panel-" + name));
    const a = TAB_ACTIONS[name];
    byId("btnPrimary").style.display = a ? "" : "none";
    if (a) byId("btnPrimaryText").textContent = a.text;
    history.replaceState(null, "", "#" + name);
    if (name === "lens" && !loaded.lens) loadLens();
    if (name === "products" && !loaded.products) loadProducts();
  }

  byId("tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab");
    if (t) showTab(t.dataset.tab);
  });
  byId("btnPrimary").addEventListener("click", () => { const a = TAB_ACTIONS[tab]; if (a) a.run(); });

  /* ═════════════ start ═════════════ */
  (async function init() {
    try { await loadLookups(); }
    catch (e) { if (e.message !== "Not logged in") toast(e.message, "error"); return; }
    const hash = (location.hash || "").replace("#", "");
    loadStock();
    if (TAB_ACTIONS.hasOwnProperty(hash) && hash !== "stock") showTab(hash); else showTab("stock");
  })();
})();