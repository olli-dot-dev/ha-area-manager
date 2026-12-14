// Device/entity names, manufacturer/model, area/floor names, and entity
// attribute values all originate from data the device itself reports to its
// integration (Zigbee/BLE/mDNS/UPnP/MQTT discovery, ...) or from users
// without admin rights - none of it is trustworthy markup. Every place below
// that concatenates such a value into an innerHTML template literal runs it
// through this first, whether the value lands in element content or inside
// a quoted HTML attribute.
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

class AreaManagerPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._devices = [];
    this._areas = [];
    this._floors = [];
    this._entities = [];
    this._i18n = null;
    this._lang = null; // resolved language code from the WS response (e.g. "ru"), drives _pluralCategory()
    this._ignoredIds = new Set();
    this._ignoredEntityIds = new Set();
    this._pending = {};
    this._selected = new Set();
    this._saving = false;
    this._loaded = false;
    this._error = null;
    this._kind = "device"; // "device" | "entity" - which source list the rest of the state below applies to
    this._view = "unassigned"; // "unassigned" | "ignored" | "assigned"
    this._confirmDelete = null;
    this._filterText = "";
    this._filterManufacturer = "";
    this._filterDomain = "";
    this._entitiesExpanded = false;
    this._setupTime = null;
    this._narrow = false;
    this._sortKey = null; // null | "name" | "integration" | "area"
    this._sortDir = "asc"; // "asc" | "desc"
  }

  // Strings live in panel_translations/<lang>.json, fetched once in _load()
  // via the area_manager/get_translations WS command (the server falls back
  // to en.json for unknown languages and also reports which language it
  // resolved to, stored in this._lang - see _pluralCategory()). A value is
  // either a template string ("{n} without area") or a {category: template}
  // object for plural forms. Every template has at most one placeholder, so
  // the single `arg` fills whatever placeholder the template declares,
  // regardless of its name.
  _t(key, arg) {
    const val = this._i18n?.[key];
    if (val === undefined) return key;
    let template;
    if (typeof val === "object") {
      const category = arg === undefined ? "other" : this._pluralCategory(arg);
      // Fall back through the categories every language we ship at least
      // defines (other/one) in case a given key is missing the exact
      // category this language/count needs.
      template = val[category] ?? val.other ?? val.many ?? val.few ?? val.one;
    } else {
      template = val;
    }
    return arg === undefined ? template : template.replace(/\{\w+\}/g, String(arg));
  }

  // CLDR-style plural category for the current language (this._lang, set in
  // _load() from the WS response) - which category names actually occur
  // depends on the language, see panel_translations/*.json:
  //   - ru: three-way (one/few/many) - own mod10/mod100 rule, e.g. 1 объект
  //     / 2-4 объекта / 0,5-20,25-30... объектов (with the 11-14 exception,
  //     since those end in 1-4 but still take "many").
  //   - fr: French groups 0 *and* 1 into "one" (e.g. "0 entité", not
  //     "0 entités") - unlike German/English, where 0 counts as plural.
  //   - everything else (de/en/es, and any future/unrecognised language):
  //     the common simple split, only exactly 1 is "one".
  _pluralCategory(n) {
    if (this._lang === "ru") {
      const mod10 = n % 10;
      const mod100 = n % 100;
      if (mod10 === 1 && mod100 !== 11) return "one";
      if ([2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100)) return "few";
      return "many";
    }
    if (this._lang === "fr") {
      return n === 0 || n === 1 ? "one" : "other";
    }
    return n === 1 ? "one" : "other";
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._loaded) {
      this._loaded = true;
      this._load();
    }
  }

  // HA passes this to every custom panel so it knows whether the sidebar is
  // currently collapsed (mobile/Companion App) — drives whether the header's
  // <ha-menu-button> shows itself, see _render().
  set narrow(value) {
    const changed = this._narrow !== value;
    this._narrow = value;
    if (changed && this._loaded) this._render();
  }

  async _load() {
    this._error = null;
    this._render();
    try {
      // Fetched before the registry data (not inside the Promise.all below) so
      // the "loading" state right after can already render translated - and
      // only once, since a manual reload doesn't change the language.
      if (!this._i18n) {
        const { lang, strings } = await this._hass.callWS({
          type: "area_manager/get_translations",
          language: this._hass.language || "en",
        });
        this._lang = lang;
        this._i18n = strings;
        this._render();
      }
      const [devices, areas, entities, floors, ignoredIds, ignoredEntityIds, setupTime] = await Promise.all([
        this._hass.callWS({ type: "config/device_registry/list" }),
        this._hass.callWS({ type: "config/area_registry/list" }),
        this._hass.callWS({ type: "config/entity_registry/list" }),
        this._hass.callWS({ type: "config/floor_registry/list" }),
        this._hass.callWS({ type: "area_manager/get_ignored" }),
        this._hass.callWS({ type: "area_manager/get_ignored_entities" }),
        this._hass.callWS({ type: "area_manager/get_setup_time" }),
      ]);
      this._devices = devices;
      this._areas = areas.slice().sort((a, b) => a.name.localeCompare(b.name));
      this._entities = entities;
      // Floors have their own explicit order (top-to-bottom, "level")
      // rather than an alphabetical one like areas - HA's own floor
      // registry UI already sorts by `level`, matching that convention
      // here for the create-area dialog's floor picker (see
      // _promptCreateArea) rather than introducing a second, different
      // ordering.
      this._floors = floors.slice().sort((a, b) => (a.level ?? 0) - (b.level ?? 0));
      this._ignoredIds = new Set(ignoredIds);
      this._ignoredEntityIds = new Set(ignoredEntityIds);
      this._setupTime = setupTime;
    } catch (e) {
      // English fallback for the corner case where the translations fetch
      // itself is what failed - _t() would only echo the raw key here.
      this._error = this._i18n
        ? this._t("errorLoad", e.message)
        : `Error loading data: ${e.message}`;
    }
    this._render();
  }

  // Entities without a device_id can be assigned an area directly (same
  // entity_registry mechanism HA's own entity settings dialog uses) - a
  // second "kind" the whole panel can switch to, alongside devices. Kept as
  // a fully separate ignored-list/list source (see _currentList/_ignoredSet)
  // rather than mixed into the device lists, since device ids and entity
  // ids are different namespaces.
  _deviceLessEntities() {
    return this._entities.filter((e) => !e.device_id);
  }

  _currentList() {
    return this._kind === "device" ? this._devices : this._deviceLessEntities();
  }

  _idKey() {
    return this._kind === "device" ? "id" : "entity_id";
  }

  _ignoredSet() {
    return this._kind === "device" ? this._ignoredIds : this._ignoredEntityIds;
  }

  _domainOf(item) {
    return this._kind === "device"
      ? (item.identifiers?.[0]?.[0] ?? "")
      : item.entity_id.split(".")[0];
  }

  // Column-header sorting. Only "name"/"integration"/"area" are sortable
  // (checkbox/entities/actions columns aren't); works identically for both
  // kinds since name/area resolution already goes through the same
  // device-vs-entity branches used elsewhere (_domainOf, area lookup).
  _nameOf(item) {
    return this._kind === "device"
      ? (item.name_by_user || item.name || item.id)
      : (item.name || item.original_name || item.entity_id);
  }

  // Feature 2.1 from the v2 spec (@iverlaek): suggest an area when a
  // device's name contains an existing area's name - e.g. "Küche Hub"
  // suggests "Küche". Case-insensitive substring match, not a real fuzzy/
  // edit-distance algorithm - simple and predictable beats clever here,
  // since a wrong suggestion is only ever one click away from being
  // ignored (never auto-assigned, see _renderUnassignedRows). If several
  // areas match, the longest matching name wins (most specific match -
  // e.g. "Wohnzimmer" over a hypothetical "Zimmer" for a device named
  // "Wohnzimmer Lampe").
  _suggestedArea(label) {
    if (!label) return null;
    const lower = label.toLowerCase();
    let best = null;
    for (const area of this._areas) {
      if (!area.name) continue;
      if (lower.includes(area.name.toLowerCase()) && (!best || area.name.length > best.name.length)) {
        best = area;
      }
    }
    return best;
  }

  _sortValue(item, key) {
    if (key === "name") return this._nameOf(item);
    if (key === "integration") return this._domainOf(item);
    if (key === "area") {
      const area = this._areas.find((a) => a.area_id === item.area_id);
      return area ? area.name : "";
    }
    return "";
  }

  _sortRows(list) {
    if (!this._sortKey) return list;
    const dir = this._sortDir === "desc" ? -1 : 1;
    const key = this._sortKey;
    return [...list].sort((a, b) =>
      this._sortValue(a, key).toString().localeCompare(this._sortValue(b, key).toString()) * dir
    );
  }

  _sortableTh(key, label) {
    const active = this._sortKey === key;
    const arrow = active ? (this._sortDir === "asc" ? " ▲" : " ▼") : "";
    return `<th class="sortable-th${active ? " sort-active" : ""}" data-sort="${key}">${label}${arrow}</th>`;
  }

  async _saveIgnored() {
    try {
      if (this._kind === "device") {
        await this._hass.callWS({
          type: "area_manager/set_ignored",
          device_ids: [...this._ignoredIds],
        });
      } else {
        await this._hass.callWS({
          type: "area_manager/set_ignored_entities",
          entity_ids: [...this._ignoredEntityIds],
        });
      }
    } catch (e) {
      this._error = this._t("errorSave", e.message);
    }
  }

  async _ignoreItem(id) {
    this._ignoredSet().add(id);
    this._selected.delete(id);
    await this._saveIgnored();
    this._render();
  }

  async _unignoreItem(id) {
    this._ignoredSet().delete(id);
    await this._saveIgnored();
    this._render();
  }

  async _deleteDevice(deviceId) {
    this._confirmDelete = null;
    try {
      await this._hass.callWS({
        type: "area_manager/remove_device",
        device_id: deviceId,
      });
      this._devices = this._devices.filter((d) => d.id !== deviceId);
      this._ignoredIds.delete(deviceId);
      this._selected.delete(deviceId);
      await this._saveIgnored();
    } catch (e) {
      this._error = this._t("errorDelete", e.message);
    }
    this._render();
  }

  // The "no area" option in the assigned tab's dropdown uses this sentinel
  // instead of an empty string, since empty string already means "nothing
  // chosen yet" for the unassigned tab's placeholder option.
  static UNASSIGN_SENTINEL = "__none__";

  // "+ Neuer Bereich…" option (v2 spec item 2.2). There's no single
  // constructor-level delegated listener across the whole shadow root
  // (area-selects live in four separate row-table renderers, the
  // bulk-assign bar, and two detail dialogs, each already wiring its own
  // "change" handler at a different point in time) - instead, every one
  // of those handlers starts with an `_isCreateAreaRequest(e.target)`
  // guard (see below) that intercepts this sentinel before any
  // per-context logic ever treats it as a real area_id.
  static CREATE_SENTINEL = "__create__";

  // Device-less entity domains that never have a meaningful area, whatever
  // their name happens to look like: exactly one `sun.sun`, geofence zones
  // (`zone.*`, e.g. "home"/"work" - a geographic concept, not a structural
  // HA area), and the deprecated `persistent_notification.*` entities. Kept
  // deliberately short/conservative - things like automations or scripts
  // are left out even though many never need an area either, because unlike
  // these three a user might reasonably want one for some of them (e.g. "the
  // motion automation for the Kitchen"), so guessing there would be wrong
  // often enough to erode trust in the suggestion. Only ever pre-selects
  // rows via "select-system" below - same "never acts on its own" rule the
  // suggestion badge (feature 2.1) and "+ New area…" follow; the user still
  // has to review the selection and click the existing bulk "Ignore" button.
  static SYSTEM_DOMAINS = new Set(["sun", "zone", "persistent_notification"]);

  _resolveAreaId(rawValue) {
    return rawValue === AreaManagerPanel.UNASSIGN_SENTINEL ? null : rawValue;
  }

  // Shared <option> list builder for every area-assignment dropdown (row
  // selects in all four unassigned/assigned device/entity tables, the
  // bulk-assign bar, and both detail dialogs) - replaces what used to be
  // 7 separate hand-duplicated snippets. Always ends with the "+ Neuer
  // Bereich…" create-sentinel option (see CREATE_SENTINEL) so every one
  // of those contexts gets it automatically instead of needing it added
  // by hand at each call site.
  _areaOptionsHtml({ currentAreaId = null, includePlaceholder = false, includeUnassign = false } = {}) {
    const placeholder = includePlaceholder
      ? `<option value="">${this._t("chooseArea")}</option>`
      : "";
    const unassign = includeUnassign
      ? `<option value="${AreaManagerPanel.UNASSIGN_SENTINEL}" ${currentAreaId === AreaManagerPanel.UNASSIGN_SENTINEL ? "selected" : ""}>${this._t("unassignOption")}</option>`
      : "";
    const areaOptions = this._areas
      .map((a) => `<option value="${a.area_id}" ${a.area_id === currentAreaId ? "selected" : ""}>${escapeHtml(a.name)}</option>`)
      .join("");
    const create = `<option value="${AreaManagerPanel.CREATE_SENTINEL}">${this._t("createAreaOption")}</option>`;
    return `${placeholder}${unassign}${areaOptions}${create}`;
  }

  // Call at the top of every area-select "change" handler, before it
  // does anything else with e.target.value. Returns true (and takes
  // over) if the sentinel was picked; false for a normal selection, so
  // the caller's own logic continues untouched. Immediately resets the
  // select back to whatever it showed before (data-current-area, or the
  // first/placeholder option if that attribute isn't set - the bulk-
  // assign bar has no single "current" area to fall back to) rather
  // than leaving it stuck on the sentinel value while the dialog below
  // is open, or after the user cancels it.
  _isCreateAreaRequest(selectElement) {
    if (selectElement.value !== AreaManagerPanel.CREATE_SENTINEL) return false;
    selectElement.value = selectElement.dataset.currentArea ?? "";
    this._promptCreateArea(selectElement);
    return true;
  }

  // Small standalone dialog for the new area's name - deliberately its
  // own <dialog> (not reusing the #area-mgr-dlg id the two detail
  // dialogs use) since "+ Neuer Bereich…" is reachable *from inside*
  // either of those, so this one needs to stack on top rather than
  // replace them (see the shared `.area-mgr-stacked-dlg` class in the
  // stylesheet for the visual styling it borrows from #area-mgr-dlg).
  // On success, the new area is spliced into `_areas` (kept sorted,
  // matching the initial load in `set hass`), a matching <option> is
  // inserted directly into every currently-rendered area-select (not
  // just the triggering one - see the comment inside `confirm` below
  // for why), and the triggering select is set to the new area_id with
  // a synthetic "change" redispatched - every existing per-context
  // handler (enable Assign, update the save-all count, enable the
  // bulk-assign button, ...) then picks it up exactly like a normal
  // selection, same trick the suggestion badge (feature 2.1) already
  // uses.
  _promptCreateArea(selectElement) {
    const existing = this.shadowRoot.getElementById("area-mgr-create-dlg");
    if (existing) existing.remove();

    const floorOptions = this._floors
      .map((f) => `<option value="${f.floor_id}">${escapeHtml(f.name)}</option>`)
      .join("");

    const dlg = document.createElement("dialog");
    dlg.id = "area-mgr-create-dlg";
    dlg.className = "area-mgr-stacked-dlg";
    dlg.innerHTML = `
      <div class="dlg-header">
        <h2 class="dlg-title">${this._t("createAreaTitle")}</h2>
        <button class="dlg-close" id="create-area-close" title="${this._t("dlgClose")}">✕</button>
      </div>
      <div class="dlg-body">
        <input type="text" class="create-area-input" id="create-area-input" placeholder="${this._t("createAreaPlaceholder")}">
        <select class="create-area-input" id="create-area-floor">
          <option value="">${this._t("createAreaFloorPlaceholder")}</option>
          ${floorOptions}
        </select>
        <p class="dlg-rename-error" id="create-area-error" style="display:none"></p>
        <div class="dlg-actions">
          <button class="btn-assign" id="create-area-confirm">${this._t("createAreaConfirm")}</button>
          <button class="btn-confirm-no" id="create-area-cancel">${this._t("cancel")}</button>
        </div>
      </div>`;
    this.shadowRoot.appendChild(dlg);
    dlg.showModal();

    const input = dlg.querySelector("#create-area-input");
    const floorSelect = dlg.querySelector("#create-area-floor");
    const errorEl = dlg.querySelector("#create-area-error");
    input.focus();

    const close = () => dlg.close();
    dlg.addEventListener("close", () => dlg.remove());
    dlg.querySelector("#create-area-close").addEventListener("click", close);
    dlg.querySelector("#create-area-cancel").addEventListener("click", close);
    dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });

    const confirm = async () => {
      const name = input.value.trim();
      if (!name) {
        errorEl.textContent = this._t("createAreaEmptyError");
        errorEl.style.display = "";
        input.focus();
        return;
      }
      try {
        const area = await this._hass.callWS({
          type: "config/area_registry/create",
          name,
          ...(floorSelect.value ? { floor_id: floorSelect.value } : {}),
        });
        this._areas.push(area);
        this._areas.sort((a, b) => a.name.localeCompare(b.name));
        dlg.close();

        // Every already-rendered <select>'s own <option> list was built
        // from the old _areas before this one existed - setting .value
        // to an area_id with no matching <option> silently no-ops in
        // every browser, leaving the dropdown looking unchanged until
        // the next full _render() (e.g. a page reload). That's exactly
        // what happened when this was first tested (2026-08-02): the
        // new area only showed up after a manual refresh. Fixed by
        // inserting the new <option> into every currently-visible
        // area-select directly - cheap, and unlike calling _render()
        // here, safe even when one of them lives inside an open
        // device/entity detail dialog (see the "never _render() while
        // a dialog is open" rule in _showDeviceDetail).
        this.shadowRoot.querySelectorAll(".area-select").forEach((sel) => {
          const option = document.createElement("option");
          option.value = area.area_id;
          option.textContent = area.name;
          const createOption = sel.querySelector(`option[value="${AreaManagerPanel.CREATE_SENTINEL}"]`);
          if (createOption) sel.insertBefore(option, createOption);
          else sel.appendChild(option);
        });

        selectElement.value = area.area_id;
        selectElement.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (e) {
        errorEl.textContent = this._t("createAreaError", e.message);
        errorEl.style.display = "";
      }
    };
    dlg.querySelector("#create-area-confirm").addEventListener("click", confirm);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") confirm();
      if (ev.key === "Escape") close();
    });
  }

  // Registry timestamps may arrive as Unix seconds (number) or an ISO string
  // depending on HA version, so handle both defensively rather than assume one.
  _formatTimestamp(value) {
    if (value === undefined || value === null || value === "") return "—";
    const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return date.toLocaleString(this._hass?.language || "en");
  }

  // "Last seen" timestamps get rewritten on every HA restart (the integration
  // writes a fresh state, e.g. "unavailable", on startup), so a value that
  // merely coincides with our own setup time likely just reflects "since at
  // least the last restart" rather than genuine recent activity. Flag that.
  _lastSeenNote(isoValue) {
    if (!isoValue || !this._setupTime) return null;
    const diffMs = Math.abs(new Date(isoValue) - new Date(this._setupTime));
    if (Number.isNaN(diffMs) || diffMs > 5 * 60 * 1000) return null;
    return this._t("dlgLastSeenNote", this._formatTimestamp(this._setupTime));
  }

  // WS command + id field differ by kind, but both device_registry and
  // entity_registry "update" calls take the same area_id semantics.
  _updateWsType() {
    return this._kind === "device" ? "config/device_registry/update" : "config/entity_registry/update";
  }

  _idField() {
    return this._kind === "device" ? "device_id" : "entity_id";
  }

  async _saveItem(id) {
    const raw = this._pending[id];
    if (!raw) return;
    const areaId = this._resolveAreaId(raw);
    try {
      await this._hass.callWS({
        type: this._updateWsType(),
        [this._idField()]: id,
        area_id: areaId,
      });
      delete this._pending[id];
      this._selected.delete(id);
      const item = this._currentList().find((d) => d[this._idKey()] === id);
      if (item) item.area_id = areaId;
      this._render();
    } catch (e) {
      this._error = this._t("errorSave", e.message);
      this._render();
    }
  }

  // Excludes pending entries that match the item's current area (e.g. the
  // user picked a different area in the "assigned" tab, then picked it back)
  // so counts/save-all don't act on a no-op change.
  _pendingEntries() {
    const list = this._currentList();
    const idKey = this._idKey();
    return Object.entries(this._pending).filter(([id, v]) => {
      if (!v) return false;
      const item = list.find((d) => d[idKey] === id);
      const current = (item && item.area_id) || "";
      return v !== current;
    });
  }

  async _saveAll() {
    const toSave = this._pendingEntries();
    if (!toSave.length) return;
    this._saving = true;
    this._render();
    const wsType = this._updateWsType();
    const idField = this._idField();
    const idKey = this._idKey();
    const list = this._currentList();
    try {
      await Promise.all(
        toSave.map(([id, raw]) =>
          this._hass.callWS({
            type: wsType,
            [idField]: id,
            area_id: this._resolveAreaId(raw),
          })
        )
      );
      toSave.forEach(([id, raw]) => {
        delete this._pending[id];
        this._selected.delete(id);
        const item = list.find((d) => d[idKey] === id);
        if (item) item.area_id = this._resolveAreaId(raw);
      });
    } catch (e) {
      this._error = this._t("errorSave", e.message);
    }
    this._saving = false;
    this._render();
  }

  async _bulkAssign(rawAreaId) {
    if (!rawAreaId || this._selected.size === 0) return;
    const areaId = this._resolveAreaId(rawAreaId);
    const ids = [...this._selected];
    this._saving = true;
    this._render();
    const wsType = this._updateWsType();
    const idField = this._idField();
    const idKey = this._idKey();
    const list = this._currentList();
    try {
      await Promise.all(
        ids.map((id) =>
          this._hass.callWS({
            type: wsType,
            [idField]: id,
            area_id: areaId,
          })
        )
      );
      ids.forEach((id) => {
        delete this._pending[id];
        this._selected.delete(id);
        const item = list.find((d) => d[idKey] === id);
        if (item) item.area_id = areaId;
      });
    } catch (e) {
      this._error = this._t("errorSave", e.message);
    }
    this._saving = false;
    this._render();
  }

  async _bulkIgnore() {
    if (this._selected.size === 0) return;
    const ids = [...this._selected];
    const set = this._ignoredSet();
    ids.forEach((id) => {
      set.add(id);
      delete this._pending[id];
      this._selected.delete(id);
    });
    await this._saveIgnored();
    this._render();
  }

  async _renameDevice(deviceId, newName) {
    try {
      await this._hass.callWS({
        type: "config/device_registry/update",
        device_id: deviceId,
        name_by_user: newName || null,
      });
      const dev = this._devices.find((d) => d.id === deviceId);
      if (dev) dev.name_by_user = newName || null;
      return true;
    } catch (e) {
      this._error = this._t("errorSave", e.message);
      return false;
    }
  }

  async _showDeviceDetail(device) {
    // Remove any existing dialog
    const existing = this.shadowRoot.getElementById("area-mgr-dlg");
    if (existing) existing.remove();

    const label = device.name_by_user || device.name || device.id;
    const domain = device.identifiers?.[0]?.[0] ?? "—";
    const areaName = this._areas.find((a) => a.area_id === device.area_id)?.name
      || this._t("noArea");
    const isIgnored = this._ignoredIds.has(device.id);

    // Devices have no "last seen" of their own — derive it as the most recent
    // activity across all of the device's entities, so a stale device (all
    // entities long inactive) is obvious at a glance without expanding details.
    const entities = this._entities.filter((e) => e.device_id === device.id);
    const lastSeenValues = entities
      .map((e) => this._hass.states?.[e.entity_id])
      .filter(Boolean)
      .map((s) => s.last_reported || s.last_updated)
      .filter(Boolean);
    const deviceLastSeen = lastSeenValues.length
      ? lastSeenValues.reduce((latest, v) => (new Date(v) > new Date(latest) ? v : latest))
      : null;

    const areaSelectOptions = this._areaOptionsHtml({
      currentAreaId: device.area_id,
      includePlaceholder: !device.area_id,
      includeUnassign: !!device.area_id,
    });

    const dlg = document.createElement("dialog");
    dlg.id = "area-mgr-dlg";
    dlg.innerHTML = `
      <div class="dlg-header">
        <div class="dlg-title-row">
          <h2 class="dlg-title" id="dlg-title-text">${escapeHtml(label)}</h2>
          <button class="btn-rename" id="dlg-rename" title="${this._t("renameTitle")}">✏️</button>
        </div>
        <button class="dlg-close" id="dlg-close" title="${this._t("dlgClose")}">✕</button>
      </div>
      <div class="dlg-body">
        <p class="dlg-rename-error" id="dlg-rename-error" style="display:none"></p>
        <dl class="dlg-grid">
          ${device.manufacturer ? `<dt>${this._t("dlgManufacturer")}</dt><dd>${escapeHtml(device.manufacturer)}</dd>` : ""}
          ${device.model ? `<dt>${this._t("dlgModel")}</dt><dd>${escapeHtml(device.model)}</dd>` : ""}
          <dt>${this._t("dlgIntegration")}</dt><dd><span class="dlg-chip">${escapeHtml(domain)}</span></dd>
          <dt>${this._t("dlgArea")}</dt><dd>${escapeHtml(areaName)}</dd>
          ${device.created_at ? `<dt>${this._t("dlgCreatedAt")}</dt><dd>${this._formatTimestamp(device.created_at)}</dd>` : ""}
          ${deviceLastSeen ? `<dt>${this._t("dlgLastSeen")}</dt><dd>${this._formatTimestamp(deviceLastSeen)}${this._lastSeenNote(deviceLastSeen) ? `<div class="dlg-lastseen-note">${this._lastSeenNote(deviceLastSeen)}</div>` : ""}</dd>` : ""}
        </dl>
        <div class="dlg-actions">
          <select class="area-select" id="dlg-area-select" data-current-area="${device.area_id || ""}">
            ${areaSelectOptions}
          </select>
          <button class="btn-assign" id="dlg-assign" disabled>${this._t("assign")}</button>
          ${!device.area_id ? `<button class="${isIgnored ? "btn-unignore" : "btn-ignore"}" id="dlg-ignore-toggle">${isIgnored ? this._t("unignore") : this._t("ignore")}</button>` : ""}
          <span id="dlg-delete-slot"></span>
        </div>
        <div class="dlg-section-row">
          <p class="dlg-section">${this._t("dlgEntities")}</p>
          <button class="btn-toggle-entities" id="dlg-toggle-details">${this._t("dlgShowDetails")}</button>
        </div>
        <p class="dlg-loading" id="dlg-loading">${this._t("dlgLoading")}</p>
        <ul class="dlg-entity-list" id="dlg-entity-list" style="display:none"></ul>
        <p class="dlg-empty-entities" id="dlg-empty-entities" style="display:none">${this._t("dlgNoEntities")}</p>
        <button class="dlg-nav-btn" id="dlg-nav">${this._t("dlgGoToDevice")} ↗</button>
      </div>`;

    this.shadowRoot.appendChild(dlg);
    dlg.showModal();

    // Renaming keeps the modal open (user may still want to assign/ignore/delete
    // afterwards), so it deliberately never calls _render() while open — that would
    // wipe shadowRoot.innerHTML (and the open dialog with it) mid-edit. Instead the
    // full re-render is deferred to the "close" handler below, only if a rename happened.
    let renamed = false;

    // Native close (button, backdrop click, Escape) always fires "close" — remove on that
    // single event so Escape (which only triggers the browser default close()) is handled too.
    dlg.addEventListener("close", () => { dlg.remove(); if (renamed) this._render(); });
    dlg.querySelector("#dlg-close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
    dlg.querySelector("#dlg-nav").addEventListener("click", () => {
      dlg.close();
      history.pushState(null, "", `/config/devices/device/${device.id}`);
      window.dispatchEvent(new CustomEvent("location-changed", { bubbles: true }));
    });

    // Rename (header pencil icon)
    const renameBtn = dlg.querySelector("#dlg-rename");
    renameBtn.addEventListener("click", () => {
      const titleText = dlg.querySelector("#dlg-title-text");
      const originalLabel = titleText.textContent;
      const input = document.createElement("input");
      input.type = "text";
      input.className = "rename-input";
      input.value = device.name_by_user || device.name || device.id;
      titleText.replaceWith(input);
      renameBtn.style.display = "none";
      input.focus();
      input.select();

      let committed = false;
      const restoreTitle = (text) => {
        const h2 = document.createElement("h2");
        h2.className = "dlg-title";
        h2.id = "dlg-title-text";
        h2.textContent = text;
        input.replaceWith(h2);
        renameBtn.style.display = "";
      };
      const cancel = () => {
        if (committed) return;
        committed = true;
        restoreTitle(originalLabel);
      };
      const commit = async () => {
        if (committed) return;
        committed = true;
        const newName = input.value.trim();
        const ok = await this._renameDevice(device.id, newName);
        if (ok) {
          renamed = true;
          restoreTitle(newName || device.name || device.id);
        } else {
          const errEl = dlg.querySelector("#dlg-rename-error");
          if (errEl) { errEl.textContent = this._error; errEl.style.display = ""; }
          this._error = null;
          committed = false;
          input.focus();
        }
      };
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") commit();
        if (ev.key === "Escape") cancel();
      });
      input.addEventListener("blur", () => commit());
    });

    // Assign area
    const areaSelect = dlg.querySelector("#dlg-area-select");
    const assignBtn = dlg.querySelector("#dlg-assign");
    areaSelect.addEventListener("change", (e) => {
      if (this._isCreateAreaRequest(e.target)) return;
      assignBtn.disabled = e.target.value === areaSelect.dataset.currentArea;
    });
    assignBtn.addEventListener("click", () => {
      this._pending[device.id] = areaSelect.value;
      dlg.close();
      this._saveItem(device.id);
    });

    // Ignore / unignore toggle (only offered for devices without an area)
    const ignoreToggle = dlg.querySelector("#dlg-ignore-toggle");
    if (ignoreToggle) {
      ignoreToggle.addEventListener("click", () => {
        dlg.close();
        if (isIgnored) this._unignoreItem(device.id);
        else this._ignoreItem(device.id);
      });
    }

    // Delete (always offered, with an inline two-step confirm)
    const deleteSlot = dlg.querySelector("#dlg-delete-slot");
    const renderDeleteButton = () => {
      deleteSlot.innerHTML = `<button class="btn-delete" id="dlg-delete">${this._t("delete")}</button>`;
      deleteSlot.querySelector("#dlg-delete").addEventListener("click", () => {
        deleteSlot.innerHTML = `
          <span class="confirm-text">${this._t("confirmDelete")}</span>
          <button class="btn-confirm-yes" id="dlg-confirm-yes">${this._t("confirmYes")}</button>
          <button class="btn-confirm-no" id="dlg-confirm-no">${this._t("confirmNo")}</button>
        `;
        deleteSlot.querySelector("#dlg-confirm-yes").addEventListener("click", () => {
          dlg.close();
          this._deleteDevice(device.id);
        });
        deleteSlot.querySelector("#dlg-confirm-no").addEventListener("click", renderDeleteButton);
      });
    };
    renderDeleteButton();

    // entities already computed above (needed early for the device-level "last seen")
    dlg.querySelector("#dlg-loading").style.display = "none";
    const toggleDetails = dlg.querySelector("#dlg-toggle-details");
    if (entities.length === 0) {
      dlg.querySelector("#dlg-empty-entities").style.display = "";
      if (toggleDetails) toggleDetails.style.display = "none";
    } else {
      const list = dlg.querySelector("#dlg-entity-list");
      list.style.display = "";
      list.innerHTML = entities.map((e) => {
        const name = e.name || e.original_name;
        const stateObj = this._hass.states?.[e.entity_id];
        const entityLastSeen = stateObj?.last_reported || stateObj?.last_updated;
        const entityLastSeenNote = this._lastSeenNote(entityLastSeen);
        const detailHtml = stateObj
          ? `<dl class="dlg-grid dlg-entity-grid">
              <dt>${this._t("dlgState")}</dt><dd>${escapeHtml(stateObj.state)}</dd>
              <dt>${this._t("dlgLastSeen")}</dt><dd>${this._formatTimestamp(entityLastSeen)}${entityLastSeenNote ? `<div class="dlg-lastseen-note">${escapeHtml(entityLastSeenNote)}</div>` : ""}</dd>
              ${Object.entries(stateObj.attributes || {}).map(([k, v]) =>
                `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(typeof v === "object" && v !== null ? JSON.stringify(v) : v)}</dd>`
              ).join("")}
            </dl>`
          : `<p class="dlg-entity-no-state">${this._t("dlgNoState")}</p>`;
        return `<li>
          ${name ? `<span class="dlg-entity-name">${escapeHtml(name)}</span>` : ""}
          <span class="dlg-entity-id">${escapeHtml(e.entity_id)}</span>
          <div class="dlg-entity-detail">${detailHtml}</div>
        </li>`;
      }).join("");

      let detailsExpanded = false;
      if (toggleDetails) {
        toggleDetails.addEventListener("click", () => {
          detailsExpanded = !detailsExpanded;
          list.classList.toggle("details-expanded", detailsExpanded);
          toggleDetails.textContent = detailsExpanded ? this._t("dlgHideDetails") : this._t("dlgShowDetails");
        });
      }
    }
  }

  // Simpler counterpart to _showDeviceDetail: entities without a device
  // have no manufacturer/model, no rename (device-registry-only concept),
  // no delete (their config lives in YAML/registry elsewhere and would just
  // reappear on reload), and no child-entity list since the entity itself
  // is the atomic item. Just area assign + ignore, plus current state for
  // context.
  async _showEntityDetail(entity) {
    const existing = this.shadowRoot.getElementById("area-mgr-dlg");
    if (existing) existing.remove();

    const label = entity.name || entity.original_name || entity.entity_id;
    const domain = this._domainOf(entity);
    const areaName = this._areas.find((a) => a.area_id === entity.area_id)?.name
      || this._t("noArea");
    const isIgnored = this._ignoredEntityIds.has(entity.entity_id);
    const stateObj = this._hass.states?.[entity.entity_id];
    const lastSeen = stateObj?.last_reported || stateObj?.last_updated;
    const lastSeenNote = this._lastSeenNote(lastSeen);

    const areaSelectOptions = this._areaOptionsHtml({
      currentAreaId: entity.area_id,
      includePlaceholder: !entity.area_id,
      includeUnassign: !!entity.area_id,
    });

    const dlg = document.createElement("dialog");
    dlg.id = "area-mgr-dlg";
    dlg.innerHTML = `
      <div class="dlg-header">
        <div class="dlg-title-row">
          <h2 class="dlg-title">${escapeHtml(label)}</h2>
        </div>
        <button class="dlg-close" id="dlg-close" title="${this._t("dlgClose")}">✕</button>
      </div>
      <div class="dlg-body">
        <dl class="dlg-grid">
          <dt>${this._t("dlgIntegration")}</dt><dd><span class="dlg-chip">${escapeHtml(domain)}</span></dd>
          <dt>${this._t("dlgArea")}</dt><dd>${escapeHtml(areaName)}</dd>
          <dt>${this._t("dlgEntityId")}</dt><dd><span class="dlg-chip">${escapeHtml(entity.entity_id)}</span></dd>
          ${stateObj ? `<dt>${this._t("dlgState")}</dt><dd>${escapeHtml(stateObj.state)}</dd>` : ""}
          ${lastSeen ? `<dt>${this._t("dlgLastSeen")}</dt><dd>${this._formatTimestamp(lastSeen)}${lastSeenNote ? `<div class="dlg-lastseen-note">${lastSeenNote}</div>` : ""}</dd>` : ""}
        </dl>
        <div class="dlg-actions">
          <select class="area-select" id="dlg-area-select" data-current-area="${entity.area_id || ""}">
            ${areaSelectOptions}
          </select>
          <button class="btn-assign" id="dlg-assign" disabled>${this._t("assign")}</button>
          ${!entity.area_id ? `<button class="${isIgnored ? "btn-unignore" : "btn-ignore"}" id="dlg-ignore-toggle">${isIgnored ? this._t("unignore") : this._t("ignore")}</button>` : ""}
        </div>
      </div>`;

    this.shadowRoot.appendChild(dlg);
    dlg.showModal();

    dlg.addEventListener("close", () => dlg.remove());
    dlg.querySelector("#dlg-close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });

    const areaSelect = dlg.querySelector("#dlg-area-select");
    const assignBtn = dlg.querySelector("#dlg-assign");
    areaSelect.addEventListener("change", (e) => {
      if (this._isCreateAreaRequest(e.target)) return;
      assignBtn.disabled = e.target.value === areaSelect.dataset.currentArea;
    });
    assignBtn.addEventListener("click", () => {
      this._pending[entity.entity_id] = areaSelect.value;
      dlg.close();
      this._saveItem(entity.entity_id);
    });

    const ignoreToggle = dlg.querySelector("#dlg-ignore-toggle");
    if (ignoreToggle) {
      ignoreToggle.addEventListener("click", () => {
        dlg.close();
        if (isIgnored) this._unignoreItem(entity.entity_id);
        else this._ignoreItem(entity.entity_id);
      });
    }
  }

  _applyFilter() {
    const text = this._filterText.toLowerCase().trim();
    const mfr = this._filterManufacturer;
    const domain = this._filterDomain;
    let visible = 0;

    this.shadowRoot.querySelectorAll(".device-row").forEach((row) => {
      const matchText =
        !text ||
        (row.dataset.name || "").toLowerCase().includes(text) ||
        (row.dataset.sub || "").toLowerCase().includes(text) ||
        (row.dataset.entities || "").toLowerCase().includes(text);
      const matchMfr = !mfr || row.dataset.manufacturer === mfr;
      const matchDomain = !domain || row.dataset.domain === domain;

      const show = matchText && matchMfr && matchDomain;
      row.style.display = show ? "" : "none";
      if (show) visible++;
    });

    const emptyFilter = this.shadowRoot.getElementById("empty-filter");
    if (emptyFilter) emptyFilter.style.display = visible === 0 ? "" : "none";

    const clearBtn = this.shadowRoot.getElementById("clear-filter");
    if (clearBtn) clearBtn.style.display = (text || mfr || domain) ? "" : "none";

    this._syncSelectAllCheckbox();
  }

  _syncSelectAllCheckbox() {
    const selectAll = this.shadowRoot.getElementById("select-all");
    if (!selectAll) return;
    const visibleCheckboxes = [...this.shadowRoot.querySelectorAll(".device-row .row-checkbox")]
      .filter((cb) => cb.closest(".device-row").style.display !== "none");
    const checkedCount = visibleCheckboxes.filter((cb) => cb.checked).length;
    selectAll.checked = visibleCheckboxes.length > 0 && checkedCount === visibleCheckboxes.length;
    selectAll.indeterminate = checkedCount > 0 && checkedCount < visibleCheckboxes.length;
  }

  _updateBulkBar() {
    const bar = this.shadowRoot.getElementById("bulk-bar");
    if (bar) bar.style.display = this._selected.size === 0 ? "none" : "";
    const count = this.shadowRoot.getElementById("bulk-count");
    if (count) {
      count.textContent = this._selected.size;
      count.title = this._t("bulkSelectedCount", this._selected.size);
    }
    this._syncSelectAllCheckbox();
  }

  _bindBulkListeners() {
    this.shadowRoot.querySelectorAll(".row-checkbox").forEach((cb) => {
      cb.addEventListener("change", (e) => {
        const id = e.target.dataset.device;
        if (e.target.checked) this._selected.add(id);
        else this._selected.delete(id);
        this._updateBulkBar();
      });
    });

    const selectAll = this.shadowRoot.getElementById("select-all");
    if (selectAll) {
      selectAll.addEventListener("change", (e) => {
        const checked = e.target.checked;
        this.shadowRoot.querySelectorAll(".device-row .row-checkbox").forEach((cb) => {
          if (cb.closest(".device-row").style.display === "none") return;
          cb.checked = checked;
          if (checked) this._selected.add(cb.dataset.device);
          else this._selected.delete(cb.dataset.device);
        });
        this._updateBulkBar();
      });
    }

    const bulkAreaSelect = this.shadowRoot.getElementById("bulk-area-select");
    const bulkAssign = this.shadowRoot.getElementById("bulk-assign");
    if (bulkAreaSelect && bulkAssign) {
      bulkAreaSelect.addEventListener("change", (e) => {
        if (this._isCreateAreaRequest(e.target)) return;
        bulkAssign.disabled = !e.target.value;
      });
      bulkAssign.addEventListener("click", () => this._bulkAssign(bulkAreaSelect.value));
    }

    const bulkIgnore = this.shadowRoot.getElementById("bulk-ignore");
    if (bulkIgnore) {
      bulkIgnore.addEventListener("click", () => this._bulkIgnore());
    }

    const bulkClear = this.shadowRoot.getElementById("bulk-clear");
    if (bulkClear) {
      bulkClear.addEventListener("click", () => {
        this._selected.clear();
        this.shadowRoot.querySelectorAll(".row-checkbox").forEach((cb) => { cb.checked = false; });
        this._updateBulkBar();
      });
    }

    this._updateBulkBar();
  }

  _bindFilterListeners() {
    const reapply = () => this._applyFilter();

    const filterText = this.shadowRoot.getElementById("filter-text");
    if (filterText) filterText.addEventListener("input", (e) => { this._filterText = e.target.value; reapply(); });

    const filterMfr = this.shadowRoot.getElementById("filter-manufacturer");
    if (filterMfr) filterMfr.addEventListener("change", (e) => { this._filterManufacturer = e.target.value; reapply(); });

    const filterDomain = this.shadowRoot.getElementById("filter-domain");
    if (filterDomain) filterDomain.addEventListener("change", (e) => { this._filterDomain = e.target.value; reapply(); });

    const clearBtn = this.shadowRoot.getElementById("clear-filter");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        this._filterText = "";
        this._filterManufacturer = "";
        this._filterDomain = "";
        const ft = this.shadowRoot.getElementById("filter-text");
        const fm = this.shadowRoot.getElementById("filter-manufacturer");
        const fd = this.shadowRoot.getElementById("filter-domain");
        if (ft) ft.value = "";
        if (fm) fm.value = "";
        if (fd) fd.value = "";
        reapply();
      });
    }
  }

  _renderEntityCell(device) {
    const devEntities = this._entities.filter((e) => e.device_id === device.id);
    return `<td class="cell-entities">
        <span class="entity-count">${this._t("entityCount", devEntities.length)}</span>
        <div class="entity-details">${
          devEntities.map((e) => {
            const name = e.name || e.original_name;
            return `<div class="entity-row">
              ${name ? `<span class="entity-row-name">${escapeHtml(name)}</span>` : ""}
              <span class="entity-row-id">${escapeHtml(e.entity_id)}</span>
            </div>`;
          }).join("")
        }</div>
      </td>`;
  }

  _entitiesText(device) {
    return this._entities
      .filter((e) => e.device_id === device.id)
      .map((e) => e.name || e.original_name || e.entity_id)
      .join(" ");
  }

  _renderUnassignedRows(unassigned) {
    const areaOptions = this._areaOptionsHtml({ includePlaceholder: true });

    return unassigned.map((d) => {
      const label = d.name_by_user || d.name || d.id;
      const sub = [d.manufacturer, d.model].filter(Boolean).join(" · ");
      const domain = d.identifiers?.[0]?.[0] ?? "";
      const selected = this._pending[d.id] || "";
      const isConfirming = this._confirmDelete === d.id;
      const entitiesText = this._entitiesText(d);
      const suggestion = selected ? null : this._suggestedArea(label);

      const actionCell = isConfirming
        ? `<td class="cell-area cell-confirm" colspan="2">
            <span class="confirm-text">${this._t("confirmDelete")}</span>
            <button class="btn-confirm-yes" data-device="${d.id}">${this._t("confirmYes")}</button>
            <button class="btn-confirm-no" data-device="${d.id}">${this._t("confirmNo")}</button>
          </td>`
        : `<td class="cell-area">
            ${suggestion ? `<button class="suggest-badge" data-device="${d.id}" data-area="${suggestion.area_id}" title="${this._t("suggestTitle", escapeHtml(suggestion.name))}">${this._t("suggestBadge", escapeHtml(suggestion.name))}</button>` : ""}
            <select class="area-select" data-device="${d.id}" data-current-area="">
              ${areaOptions}
            </select>
          </td>
          <td class="cell-actions">
            <div class="actions-wrap">
            <button class="btn-assign" data-device="${d.id}" ${!selected ? "disabled" : ""}>${this._t("assign")}</button>
            <button class="btn-ignore" data-device="${d.id}">${this._t("ignore")}</button>
            <button class="btn-delete" data-device="${d.id}">${this._t("delete")}</button>
            </div>
          </td>`;

      return `
        <tr class="device-row${isConfirming ? " device-row--confirming" : ""}"
            data-device-id="${d.id}"
            data-name="${escapeHtml(label)}"
            data-manufacturer="${escapeHtml(d.manufacturer || "")}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(sub)}"
            data-entities="${escapeHtml(entitiesText)}">
          <td class="cell-checkbox">
            <input type="checkbox" class="row-checkbox" data-device="${d.id}" ${this._selected.has(d.id) ? "checked" : ""}>
          </td>
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            ${sub ? `<div class="device-sub">${escapeHtml(sub)}</div>` : ""}
          </td>
          <td class="cell-integration">
            ${domain ? `<span class="domain-chip">${escapeHtml(domain)}</span>` : `<span class="domain-chip muted">—</span>`}
          </td>
          ${this._renderEntityCell(d)}
          ${actionCell}
        </tr>`;
    }).join("");
  }

  _renderAssignedRows(assigned) {
    return assigned.map((d) => {
      const label = d.name_by_user || d.name || d.id;
      const sub = [d.manufacturer, d.model].filter(Boolean).join(" · ");
      const domain = d.identifiers?.[0]?.[0] ?? "";
      const entitiesText = this._entitiesText(d);
      const currentArea = d.area_id || "";
      const pendingValue = this._pending[d.id];
      const selectedValue = pendingValue !== undefined ? pendingValue : currentArea;
      const isDirty = pendingValue !== undefined && pendingValue !== currentArea;

      const areaSelectOptions = this._areaOptionsHtml({
        currentAreaId: selectedValue,
        includeUnassign: true,
      });

      return `
        <tr class="device-row"
            data-device-id="${d.id}"
            data-name="${escapeHtml(label)}"
            data-manufacturer="${escapeHtml(d.manufacturer || "")}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(sub)}"
            data-entities="${escapeHtml(entitiesText)}">
          <td class="cell-checkbox">
            <input type="checkbox" class="row-checkbox" data-device="${d.id}" ${this._selected.has(d.id) ? "checked" : ""}>
          </td>
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            ${sub ? `<div class="device-sub">${escapeHtml(sub)}</div>` : ""}
          </td>
          <td class="cell-integration">
            ${domain ? `<span class="domain-chip">${escapeHtml(domain)}</span>` : `<span class="domain-chip muted">—</span>`}
          </td>
          ${this._renderEntityCell(d)}
          <td class="cell-area">
            <select class="area-select" data-device="${d.id}" data-current-area="${currentArea}">
              ${areaSelectOptions}
            </select>
          </td>
          <td class="cell-actions">
            <div class="actions-wrap">
            <button class="btn-assign" data-device="${d.id}" ${!isDirty ? "disabled" : ""}>${this._t("assign")}</button>
            </div>
          </td>
        </tr>`;
    }).join("");
  }

  _renderIgnoredRows(ignored) {
    return ignored.map((d) => {
      const label = d.name_by_user || d.name || d.id;
      const sub = [d.manufacturer, d.model].filter(Boolean).join(" · ");
      const domain = d.identifiers?.[0]?.[0] ?? "";
      const area = this._areas.find((a) => a.area_id === d.area_id);
      const areaLabel = area ? area.name : this._t("noArea");
      const entitiesText = this._entitiesText(d);

      return `
        <tr class="device-row"
            data-device-id="${d.id}"
            data-name="${escapeHtml(label)}"
            data-manufacturer="${escapeHtml(d.manufacturer || "")}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(sub)}"
            data-entities="${escapeHtml(entitiesText)}">
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            ${sub ? `<div class="device-sub">${escapeHtml(sub)}</div>` : ""}
          </td>
          <td class="cell-integration">
            ${domain ? `<span class="domain-chip">${escapeHtml(domain)}</span>` : `<span class="domain-chip muted">—</span>`}
          </td>
          ${this._renderEntityCell(d)}
          <td class="cell-area">
            <span class="area-label ${!d.area_id ? "muted" : ""}">${escapeHtml(areaLabel)}</span>
          </td>
          <td class="cell-actions">
            <button class="btn-unignore" data-device="${d.id}">${this._t("unignore")}</button>
          </td>
        </tr>`;
    }).join("");
  }

  // Entity-kind row renderers: mirror the device ones above but simpler -
  // no manufacturer/model/entities-column (the entity itself is the atomic
  // item), no delete/confirm-delete flow. Keep using the "data-device"
  // attribute name for the row id (an entity_id here) so the generic bulk
  // select/area-assign wiring below - which is already parameterized by
  // _kind - doesn't need its own separate set of selectors.
  _renderUnassignedEntityRows(unassigned) {
    const areaSelectOptions = this._areaOptionsHtml({ includePlaceholder: true });

    return unassigned.map((e) => {
      const label = e.name || e.original_name || e.entity_id;
      const domain = this._domainOf(e);
      const selected = this._pending[e.entity_id] || "";

      return `
        <tr class="device-row"
            data-device-id="${e.entity_id}"
            data-name="${escapeHtml(label)}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(e.entity_id)}">
          <td class="cell-checkbox">
            <input type="checkbox" class="row-checkbox" data-device="${e.entity_id}" ${this._selected.has(e.entity_id) ? "checked" : ""}>
          </td>
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            <div class="device-sub">${escapeHtml(e.entity_id)}</div>
          </td>
          <td class="cell-integration">
            <span class="domain-chip">${escapeHtml(domain)}</span>
          </td>
          <td class="cell-area">
            <select class="area-select" data-device="${e.entity_id}" data-current-area="">
              ${areaSelectOptions}
            </select>
          </td>
          <td class="cell-actions">
            <div class="actions-wrap">
            <button class="btn-assign" data-device="${e.entity_id}" ${!selected ? "disabled" : ""}>${this._t("assign")}</button>
            <button class="btn-ignore" data-device="${e.entity_id}">${this._t("ignore")}</button>
            </div>
          </td>
        </tr>`;
    }).join("");
  }

  _renderAssignedEntityRows(assigned) {
    return assigned.map((e) => {
      const label = e.name || e.original_name || e.entity_id;
      const domain = this._domainOf(e);
      const currentArea = e.area_id || "";
      const pendingValue = this._pending[e.entity_id];
      const selectedValue = pendingValue !== undefined ? pendingValue : currentArea;
      const isDirty = pendingValue !== undefined && pendingValue !== currentArea;

      const areaSelectOptions = this._areaOptionsHtml({
        currentAreaId: selectedValue,
        includeUnassign: true,
      });

      return `
        <tr class="device-row"
            data-device-id="${e.entity_id}"
            data-name="${escapeHtml(label)}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(e.entity_id)}">
          <td class="cell-checkbox">
            <input type="checkbox" class="row-checkbox" data-device="${e.entity_id}" ${this._selected.has(e.entity_id) ? "checked" : ""}>
          </td>
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            <div class="device-sub">${escapeHtml(e.entity_id)}</div>
          </td>
          <td class="cell-integration">
            <span class="domain-chip">${escapeHtml(domain)}</span>
          </td>
          <td class="cell-area">
            <select class="area-select" data-device="${e.entity_id}" data-current-area="${currentArea}">
              ${areaSelectOptions}
            </select>
          </td>
          <td class="cell-actions">
            <div class="actions-wrap">
            <button class="btn-assign" data-device="${e.entity_id}" ${!isDirty ? "disabled" : ""}>${this._t("assign")}</button>
            </div>
          </td>
        </tr>`;
    }).join("");
  }

  _renderIgnoredEntityRows(ignored) {
    return ignored.map((e) => {
      const label = e.name || e.original_name || e.entity_id;
      const domain = this._domainOf(e);
      const area = this._areas.find((a) => a.area_id === e.area_id);
      const areaLabel = area ? area.name : this._t("noArea");

      return `
        <tr class="device-row"
            data-device-id="${e.entity_id}"
            data-name="${escapeHtml(label)}"
            data-domain="${escapeHtml(domain)}"
            data-sub="${escapeHtml(e.entity_id)}">
          <td class="cell-name">
            <div class="device-name">${escapeHtml(label)}</div>
            <div class="device-sub">${escapeHtml(e.entity_id)}</div>
          </td>
          <td class="cell-integration">
            <span class="domain-chip">${escapeHtml(domain)}</span>
          </td>
          <td class="cell-area">
            <span class="area-label ${!e.area_id ? "muted" : ""}">${escapeHtml(areaLabel)}</span>
          </td>
          <td class="cell-actions">
            <button class="btn-unignore" data-device="${e.entity_id}">${this._t("unignore")}</button>
          </td>
        </tr>`;
    }).join("");
  }

  _renderBulkBar() {
    const areaSelectOptions = this._areaOptionsHtml({
      includePlaceholder: true,
      includeUnassign: true,
    });
    return `
      <div class="bulk-bar" id="bulk-bar" style="${this._selected.size === 0 ? "display:none" : ""}">
        <span class="bulk-count" id="bulk-count" title="${this._t("bulkSelectedCount", this._selected.size)}">${this._selected.size}</span>
        <select class="area-select" id="bulk-area-select">
          ${areaSelectOptions}
        </select>
        <button class="btn-assign" id="bulk-assign" disabled>${this._t("assign")}</button>
        ${this._view === "unassigned" ? `<button class="btn-ignore" id="bulk-ignore">${this._t("ignore")}</button>` : ""}
        <button class="btn-bulk-clear" id="bulk-clear">${this._t("bulkClear")}</button>
      </div>`;
  }

  _render() {
    // Until the translations WS round-trip resolves there is nothing readable
    // to render (every label would be a raw key) - except a load error, which
    // _load() already words in plain English for exactly this state.
    if (!this._i18n) {
      this.shadowRoot.innerHTML = this._error
        ? `<p style="padding: 16px; color: var(--error-color, #b71c1c);">${escapeHtml(this._error)}</p>`
        : "";
      return;
    }
    const isDeviceKind = this._kind === "device";
    const sourceList = this._currentList();
    const ignoredSet = this._ignoredSet();
    const idKey = this._idKey();

    const unassigned = this._sortRows(sourceList.filter((d) => !d.area_id && !ignoredSet.has(d[idKey])));
    const ignored = this._sortRows(sourceList.filter((d) => ignoredSet.has(d[idKey])));
    const assigned = this._sortRows(sourceList.filter((d) => !!d.area_id));
    const pendingCount = this._pendingEntries().length;
    const hasFilter = this._filterText || this._filterManufacturer || this._filterDomain;

    // Manufacturer is a device-only concept (no equivalent for entities),
    // so these stay empty - and unused - in entity kind.
    const manufacturers = isDeviceKind ? [
      ...new Set(unassigned.map((d) => d.manufacturer).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b)) : [];

    const domains = [
      ...new Set(unassigned.map((d) => this._domainOf(d)).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));

    const assignedManufacturers = isDeviceKind ? [
      ...new Set(assigned.map((d) => d.manufacturer).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b)) : [];

    const assignedDomains = [
      ...new Set(assigned.map((d) => this._domainOf(d)).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));

    const ignoredManufacturers = isDeviceKind ? [
      ...new Set(ignored.map((d) => d.manufacturer).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b)) : [];

    const ignoredDomains = [
      ...new Set(ignored.map((d) => this._domainOf(d)).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));

    const CSS = `
      <style>
        :host {
          display: block;
          padding: 8px 24px 16px;
          font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif);
          color: var(--primary-text-color);
        }
        .header {
          display: flex;
          align-items: center;
          gap: 12px;
          position: sticky;
          top: 0;
          z-index: 10;
          margin: -8px -24px 4px;
          padding: 8px 24px;
          background: var(--card-background-color, #fff);
          border-bottom: 1px solid var(--divider-color, #e0e0e0);
        }
        ha-menu-button { flex-shrink: 0; margin-left: -24px; }
        h1 { font-size: var(--ha-font-size-xl, 20px); font-weight: var(--ha-font-weight-normal, 400); margin: 0; }
        .badge {
          background: var(--primary-color, #03a9f4);
          color: var(--text-primary-color, #fff);
          border-radius: 12px;
          padding: 2px 10px;
          font-size: 0.8em;
          font-weight: 500;
        }
        .subtitle { color: var(--secondary-text-color, #888); margin: 4px 0 16px; font-size: 0.95em; }
        .kind-switch {
          display: inline-flex;
          gap: 2px;
          margin-bottom: 14px;
          padding: 3px;
          border-radius: 8px;
          background: var(--secondary-background-color, #f0f0f0);
        }
        .kind-btn {
          padding: 6px 16px;
          border: none;
          border-radius: 6px;
          background: none;
          cursor: pointer;
          font-size: 0.9em;
          color: var(--secondary-text-color, #888);
          transition: background 0.15s, color 0.15s;
        }
        .kind-btn.active {
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font-weight: 500;
          box-shadow: 0 1px 3px rgba(0,0,0,0.15);
        }
        .tabs {
          display: flex;
          gap: 4px;
          margin-bottom: 16px;
          border-bottom: 2px solid var(--divider-color, #e0e0e0);
        }
        .tab {
          padding: 8px 18px;
          border: none;
          background: none;
          cursor: pointer;
          font-size: 0.95em;
          color: var(--secondary-text-color, #888);
          border-bottom: 2px solid transparent;
          margin-bottom: -2px;
          border-radius: 0;
          transition: color 0.15s;
        }
        .tab.active {
          color: var(--primary-color, #03a9f4);
          border-bottom-color: var(--primary-color, #03a9f4);
          font-weight: 500;
        }
        .filter-bar {
          display: flex;
          gap: 10px;
          margin-bottom: 14px;
          flex-wrap: wrap;
          align-items: center;
        }
        .filter-input {
          flex: 1 1 200px;
          min-width: 160px;
          padding: 8px 12px;
          border: 1px solid var(--divider-color, #ccc);
          border-radius: 6px;
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font-size: 0.95em;
        }
        .filter-select {
          flex: 0 1 180px;
          padding: 7px 10px;
          border: 1px solid var(--divider-color, #ccc);
          border-radius: 6px;
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font-size: 0.95em;
        }
        .btn-clear-filter {
          background: transparent;
          border: 1px solid var(--divider-color, #ccc);
          color: var(--secondary-text-color, #888);
          padding: 7px 14px;
          border-radius: 6px;
          cursor: pointer;
          font-size: 0.88em;
          white-space: nowrap;
        }
        .toolbar { display: flex; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; align-items: center; }
        .error {
          background: var(--error-color, #f44336);
          color: #fff;
          padding: 10px 16px;
          border-radius: 6px;
          margin-bottom: 16px;
        }
        .empty, .empty-filter {
          color: var(--secondary-text-color, #888);
          text-align: center;
          padding: 48px 0;
          font-size: 1.1em;
        }
        .empty-filter { display: none; }
        .table-scroll { width: 100%; overflow-x: auto; }
        table {
          width: 100%;
          min-width: 820px;
          table-layout: fixed;
          border-collapse: collapse;
          background: var(--card-background-color, #fff);
          border-radius: 8px;
          overflow: hidden;
          box-shadow: var(--ha-card-box-shadow, 0 2px 6px rgba(0,0,0,0.1));
        }
        thead th {
          text-align: left;
          padding: 12px 16px;
          font-size: 0.85em;
          font-weight: 500;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: var(--secondary-text-color, #888);
          border-bottom: 1px solid var(--divider-color, #e0e0e0);
        }
        .sortable-th {
          cursor: pointer;
          user-select: none;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .sortable-th:hover { color: var(--primary-text-color); }
        .sortable-th.sort-active { color: var(--primary-color, #03a9f4); }
        .device-row:not(:last-child) td { border-bottom: 1px solid var(--divider-color, #e0e0e0); }
        .device-row:hover { background: var(--table-row-alternative-background-color, rgba(0, 0, 0, 0.06)); }
        .device-row--confirming { background: rgba(244,67,54,0.06); }
        .device-row td { vertical-align: top; }
        .cell-name { padding: 10px 16px; }
        .cell-integration { padding: 10px 16px; width: 110px; }
        .cell-entities { padding: 8px 16px; width: 220px; }
        .cell-area { padding: 10px 16px; width: 190px; }
        .cell-actions { padding: 10px 12px; width: 220px; }
        .actions-wrap { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px; }
        .cell-confirm { width: 420px; }
        .cell-checkbox { padding: 10px 8px; text-align: center; }
        .bulk-bar {
          position: sticky;
          bottom: 12px;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 10px;
          background: var(--card-background-color, #fff);
          border: 1px solid var(--divider-color, #e0e0e0);
          border-radius: 8px;
          padding: 10px 16px;
          margin: 12px 0 0;
          box-shadow: 0 4px 16px rgba(0,0,0,0.15);
          z-index: 2;
        }
        .bulk-bar .area-select { width: auto; min-width: 180px; flex: 1 1 180px; }
        .bulk-count {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 22px;
          height: 22px;
          padding: 0 6px;
          border-radius: 11px;
          background: var(--primary-color, #03a9f4);
          color: var(--text-primary-color, #fff);
          font-size: 0.8em;
          font-weight: 600;
          flex-shrink: 0;
        }
        .entity-count { font-size: 0.85em; color: var(--secondary-text-color, #888); }
        .entity-details { display: none; }
        table.entities-expanded .entity-details { display: block; }
        table.entities-expanded .entity-count { display: none; }
        .entity-row { line-height: 1.35; margin-bottom: 3px; }
        .entity-row:last-child { margin-bottom: 0; }
        .entity-row-name { display: block; font-size: 0.88em; overflow-wrap: anywhere; }
        .entity-row-id { display: block; font-size: 0.78em; font-family: monospace; color: var(--secondary-text-color, #888); overflow-wrap: anywhere; }
        .device-name { font-weight: 500; overflow-wrap: anywhere; }
        .device-sub { font-size: 0.82em; color: var(--secondary-text-color, #888); margin-top: 2px; overflow-wrap: anywhere; }
        .domain-chip {
          display: inline-block;
          background: var(--secondary-background-color, #f0f0f0);
          color: var(--secondary-text-color, #555);
          border-radius: 10px;
          padding: 2px 9px;
          font-size: 0.8em;
          font-family: monospace;
        }
        .domain-chip.muted { opacity: 0.4; }
        .area-label { font-size: 0.9em; }
        .area-label.muted { color: var(--secondary-text-color, #888); font-style: italic; }
        .area-select {
          width: 100%;
          padding: 6px 8px;
          border: 1px solid var(--divider-color, #ccc);
          border-radius: 4px;
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font-size: 0.95em;
        }
        .suggest-badge {
          display: block;
          width: 100%;
          box-sizing: border-box;
          margin: 0 0 4px;
          padding: 3px 8px;
          border: 1px dashed var(--primary-color, #03a9f4);
          border-radius: 10px;
          background: rgba(3,169,244,0.08);
          color: var(--primary-color, #03a9f4);
          font-size: 0.82em;
          font-weight: 500;
          cursor: pointer;
          text-align: left;
        }
        .suggest-badge:hover { background: rgba(3,169,244,0.16); }
        button { padding: 6px 12px; border: none; border-radius: 4px; cursor: pointer; font-size: 0.85em; font-weight: 500; transition: opacity 0.15s; }
        button:disabled { opacity: 0.4; cursor: default; }
        .btn-assign { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); margin-right: 4px; }
        .btn-ignore { background: var(--secondary-background-color, #e8e8e8); color: var(--primary-text-color); border: 1px solid var(--divider-color, #ccc); margin-right: 4px; }
        .btn-delete { background: transparent; border: 1px solid var(--error-color, #f44336); color: var(--error-color, #f44336); }
        .btn-unignore, .btn-bulk-clear { background: var(--secondary-background-color, #e8e8e8); color: var(--primary-text-color); border: 1px solid var(--divider-color, #ccc); }
        .confirm-text { font-size: 0.9em; margin-right: 8px; color: var(--error-color, #f44336); font-weight: 500; }
        .btn-confirm-yes { background: var(--error-color, #f44336); color: #fff; margin-right: 4px; }
        .btn-confirm-no { background: transparent; border: 1px solid var(--divider-color, #ccc); color: var(--primary-text-color); }
        .btn-save-all { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); padding: 9px 20px; }
        .btn-reload { background: transparent; border: 1px solid var(--divider-color, #ccc); color: var(--primary-text-color); padding: 8px 16px; }
        .btn-select-system { background: transparent; border: 1px solid var(--divider-color, #ccc); color: var(--primary-text-color); padding: 8px 16px; }
        .btn-toggle-entities { background: transparent; border: 1px solid var(--divider-color, #ccc); color: var(--primary-text-color); padding: 8px 16px; }
        .loading { text-align: center; padding: 48px 0; color: var(--secondary-text-color, #888); }
        .cell-name, .cell-integration { cursor: pointer; }
        /* Device/entity detail dialogs, plus the smaller "create area"
           dialog stacked on top of them (see _promptCreateArea) - shares
           every rule below except max-width, overridden just after. */
        #area-mgr-dlg, .area-mgr-stacked-dlg {
          border: none;
          border-radius: 12px;
          padding: 0;
          max-width: 560px;
          width: 90vw;
          max-height: 82vh;
          overflow: hidden;
          display: flex;
          flex-direction: column;
          box-shadow: 0 8px 32px rgba(0,0,0,0.28);
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
          font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif);
        }
        .area-mgr-stacked-dlg { max-width: 380px; }
        #area-mgr-dlg::backdrop, .area-mgr-stacked-dlg::backdrop { background: rgba(0,0,0,0.48); }
        .create-area-input {
          width: 100%;
          box-sizing: border-box;
          padding: 8px 10px;
          margin: 0 0 8px;
          border: 1px solid var(--divider-color, #ccc);
          border-radius: 6px;
          font-size: 0.95em;
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color);
        }
        .dlg-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 16px 20px;
          border-bottom: 1px solid var(--divider-color, #e0e0e0);
          flex-shrink: 0;
        }
        .dlg-title { margin: 0; font-size: 1.15em; font-weight: 500; }
        .dlg-title-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
        .btn-rename {
          background: none;
          border: none;
          padding: 2px 4px;
          font-size: 0.85em;
          cursor: pointer;
          line-height: 1;
          color: var(--secondary-text-color, #888);
          flex-shrink: 0;
        }
        .rename-input {
          font-size: 1.1em;
          font-weight: 500;
          padding: 2px 6px;
          border: 1px solid var(--primary-color, #03a9f4);
          border-radius: 4px;
          width: 100%;
          box-sizing: border-box;
        }
        .dlg-rename-error { color: var(--error-color, #f44336); font-size: 0.85em; margin: 0 0 12px; }
        .dlg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 20px; }
        .dlg-actions .area-select { width: auto; min-width: 160px; }
        .dlg-close {
          background: none;
          border: none;
          font-size: 1.3em;
          line-height: 1;
          cursor: pointer;
          color: var(--secondary-text-color, #888);
          padding: 4px 8px;
          border-radius: 4px;
        }
        .dlg-close:hover { background: var(--secondary-background-color, #f0f0f0); }
        .dlg-body { overflow-y: auto; padding: 16px 20px; flex: 1; }
        .dlg-grid {
          display: grid;
          grid-template-columns: auto 1fr;
          gap: 6px 16px;
          margin: 0 0 20px;
          font-size: 0.93em;
        }
        .dlg-grid dt { color: var(--secondary-text-color, #888); font-size: 0.88em; align-self: center; margin: 0; }
        .dlg-grid dd { margin: 0; }
        .dlg-chip {
          display: inline-block;
          background: var(--secondary-background-color, #f0f0f0);
          color: var(--secondary-text-color, #555);
          border-radius: 10px;
          padding: 1px 9px;
          font-size: 0.85em;
          font-family: monospace;
        }
        .dlg-section {
          font-size: 0.82em;
          font-weight: 500;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          color: var(--secondary-text-color, #888);
          margin: 0;
        }
        .dlg-section-row { display: flex; align-items: center; justify-content: space-between; margin: 0 0 8px; }
        .dlg-loading, .dlg-empty-entities { color: var(--secondary-text-color, #888); font-size: 0.9em; margin: 0 0 16px; }
        .dlg-entity-list { list-style: none; padding: 0; margin: 0 0 20px; }
        .dlg-entity-detail {
          display: none;
          margin-top: 6px;
          padding-left: 12px;
          border-left: 2px solid var(--divider-color, #e0e0e0);
        }
        .dlg-entity-list.details-expanded .dlg-entity-detail { display: block; }
        .dlg-entity-grid { gap: 3px 12px; margin: 0; font-size: 0.82em; }
        .dlg-entity-grid dt { font-size: 0.9em; overflow-wrap: anywhere; }
        .dlg-entity-grid dd { overflow-wrap: anywhere; }
        .dlg-entity-no-state { color: var(--secondary-text-color, #888); font-size: 0.82em; margin: 6px 0 0; }
        .dlg-lastseen-note { font-size: 0.78em; color: var(--secondary-text-color, #888); font-style: italic; margin-top: 2px; }
        .dlg-entity-list li {
          display: flex;
          flex-direction: column;
          gap: 1px;
          padding: 7px 0;
          border-bottom: 1px solid var(--divider-color, #e8e8e8);
        }
        .dlg-entity-list li:last-child { border-bottom: none; }
        .dlg-entity-name { font-size: 0.9em; font-weight: 500; }
        .dlg-entity-id { font-family: monospace; font-size: 0.82em; color: var(--secondary-text-color, #777); }
        .dlg-nav-btn {
          display: inline-block;
          background: none;
          border: 1px solid var(--primary-color, #03a9f4);
          color: var(--primary-color, #03a9f4);
          padding: 7px 14px;
          border-radius: 4px;
          cursor: pointer;
          font-size: 0.88em;
          font-weight: 500;
        }
        .dlg-nav-btn:hover { background: rgba(3,169,244,0.08); }
      </style>`;

    const unassignedContent = unassigned.length === 0
      ? `<div class="empty">${this._t("allDone")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholder")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-manufacturer" class="filter-select">
            <option value="">${this._t("allManufacturers")}</option>
            ${manufacturers.map((m) => `<option value="${escapeHtml(m)}" ${this._filterManufacturer === m ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")}
          </select>
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${domains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="toolbar">
          <button class="btn-save-all" id="save-all" ${this._saving || pendingCount === 0 ? "disabled" : ""}>
            ${this._saving ? this._t("saving") : this._t("saveAll", pendingCount)}
          </button>
          <button class="btn-reload" id="reload">${this._t("reload")}</button>
          <button class="btn-toggle-entities" id="toggle-entities">
            ${this._entitiesExpanded ? this._t("collapseEntities") : this._t("expandEntities")}
          </button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:5%">
            <col style="width:31%">
            <col style="width:12%">
            <col style="width:16%">
            <col style="width:17%">
            <col style="width:19%">
          </colgroup>
          <thead><tr>
            <th class="cell-checkbox"><input type="checkbox" id="select-all" title="${this._t("selectAll")}"></th>
            ${this._sortableTh("name", this._t("colDevice"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            <th>${this._t("colEntities")}</th>
            <th>${this._t("colArea")}</th>
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderUnassignedRows(unassigned)}</tbody>
        </table></div>
        ${this._renderBulkBar()}`;

    const ignoredContent = ignored.length === 0
      ? `<div class="empty">${this._t("ignoredEmpty")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholder")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-manufacturer" class="filter-select">
            <option value="">${this._t("allManufacturers")}</option>
            ${ignoredManufacturers.map((m) => `<option value="${escapeHtml(m)}" ${this._filterManufacturer === m ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")}
          </select>
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${ignoredDomains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:32%">
            <col style="width:13%">
            <col style="width:17%">
            <col style="width:18%">
            <col style="width:20%">
          </colgroup>
          <thead><tr>
            ${this._sortableTh("name", this._t("colDevice"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            <th>${this._t("colEntities")}</th>
            ${this._sortableTh("area", this._t("colCurrentArea"))}
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderIgnoredRows(ignored)}</tbody>
        </table></div>`;

    const assignedContent = assigned.length === 0
      ? `<div class="empty">${this._t("assignedEmpty")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholder")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-manufacturer" class="filter-select">
            <option value="">${this._t("allManufacturers")}</option>
            ${assignedManufacturers.map((m) => `<option value="${escapeHtml(m)}" ${this._filterManufacturer === m ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")}
          </select>
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${assignedDomains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="toolbar">
          <button class="btn-save-all" id="save-all" ${this._saving || pendingCount === 0 ? "disabled" : ""}>
            ${this._saving ? this._t("saving") : this._t("saveAll", pendingCount)}
          </button>
          <button class="btn-reload" id="reload">${this._t("reload")}</button>
          <button class="btn-toggle-entities" id="toggle-entities">
            ${this._entitiesExpanded ? this._t("collapseEntities") : this._t("expandEntities")}
          </button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:5%">
            <col style="width:31%">
            <col style="width:12%">
            <col style="width:16%">
            <col style="width:17%">
            <col style="width:19%">
          </colgroup>
          <thead><tr>
            <th class="cell-checkbox"><input type="checkbox" id="select-all" title="${this._t("selectAll")}"></th>
            ${this._sortableTh("name", this._t("colDevice"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            <th>${this._t("colEntities")}</th>
            ${this._sortableTh("area", this._t("colArea"))}
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderAssignedRows(assigned)}</tbody>
        </table></div>
        ${this._renderBulkBar()}`;

    // Entity-kind counterparts: same structure, no manufacturer filter, no
    // "Entities" column/toggle (the entity itself is the atomic item).
    const hasSystemEntities = unassigned.some((e) => AreaManagerPanel.SYSTEM_DOMAINS.has(this._domainOf(e)));
    const unassignedEntityContent = unassigned.length === 0
      ? `<div class="empty">${this._t("allDoneEntities")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholderEntities")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${domains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="toolbar">
          <button class="btn-save-all" id="save-all" ${this._saving || pendingCount === 0 ? "disabled" : ""}>
            ${this._saving ? this._t("saving") : this._t("saveAll", pendingCount)}
          </button>
          <button class="btn-reload" id="reload">${this._t("reload")}</button>
          <button class="btn-select-system" id="select-system" ${hasSystemEntities ? "" : "disabled"} title="${hasSystemEntities ? this._t("selectSystemEntitiesTitle") : this._t("selectSystemEntitiesNoneTitle")}">${this._t("selectSystemEntities")}</button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:5%">
            <col style="width:37%">
            <col style="width:18%">
            <col style="width:20%">
            <col style="width:20%">
          </colgroup>
          <thead><tr>
            <th class="cell-checkbox"><input type="checkbox" id="select-all" title="${this._t("selectAll")}"></th>
            ${this._sortableTh("name", this._t("colEntity"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            <th>${this._t("colArea")}</th>
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderUnassignedEntityRows(unassigned)}</tbody>
        </table></div>
        ${this._renderBulkBar()}`;

    const ignoredEntityContent = ignored.length === 0
      ? `<div class="empty">${this._t("ignoredEmptyEntities")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholderEntities")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${ignoredDomains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:42%">
            <col style="width:18%">
            <col style="width:20%">
            <col style="width:20%">
          </colgroup>
          <thead><tr>
            ${this._sortableTh("name", this._t("colEntity"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            ${this._sortableTh("area", this._t("colCurrentArea"))}
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderIgnoredEntityRows(ignored)}</tbody>
        </table></div>`;

    const assignedEntityContent = assigned.length === 0
      ? `<div class="empty">${this._t("assignedEmptyEntities")}</div>`
      : `
        <div class="filter-bar">
          <input type="search" id="filter-text" class="filter-input"
            placeholder="${this._t("searchPlaceholderEntities")}" value="${escapeHtml(this._filterText)}">
          <select id="filter-domain" class="filter-select">
            <option value="">${this._t("allIntegrations")}</option>
            ${assignedDomains.map((d) => `<option value="${escapeHtml(d)}" ${this._filterDomain === d ? "selected" : ""}>${escapeHtml(d)}</option>`).join("")}
          </select>
          <button class="btn-clear-filter" id="clear-filter" style="${hasFilter ? "" : "display:none"}">${this._t("clearFilter")}</button>
        </div>
        <div class="toolbar">
          <button class="btn-save-all" id="save-all" ${this._saving || pendingCount === 0 ? "disabled" : ""}>
            ${this._saving ? this._t("saving") : this._t("saveAll", pendingCount)}
          </button>
          <button class="btn-reload" id="reload">${this._t("reload")}</button>
        </div>
        <div class="empty-filter" id="empty-filter">${this._t("noFilterMatch")}</div>
        <div class="table-scroll"><table>
          <colgroup>
            <col style="width:5%">
            <col style="width:37%">
            <col style="width:18%">
            <col style="width:20%">
            <col style="width:20%">
          </colgroup>
          <thead><tr>
            <th class="cell-checkbox"><input type="checkbox" id="select-all" title="${this._t("selectAll")}"></th>
            ${this._sortableTh("name", this._t("colEntity"))}
            ${this._sortableTh("integration", this._t("colIntegration"))}
            ${this._sortableTh("area", this._t("colArea"))}
            <th>${this._t("colActions")}</th>
          </tr></thead>
          <tbody>${this._renderAssignedEntityRows(assigned)}</tbody>
        </table></div>
        ${this._renderBulkBar()}`;

    this.shadowRoot.innerHTML = `
      ${CSS}
      <div class="header">
        <ha-menu-button id="menu-button"></ha-menu-button>
        <h1>${this._t("title")}</h1>
      </div>
      <p class="subtitle">${this._t("subtitle")}</p>

      ${this._error ? `<div class="error">${escapeHtml(this._error)}</div>` : ""}

      ${!this._loaded && !this._error
        ? `<div class="loading">${this._t("loading")}</div>`
        : `
          <div class="kind-switch">
            <button class="kind-btn ${isDeviceKind ? "active" : ""}" data-kind="device">
              ${this._t("kindDevices", this._devices.length)}
            </button>
            <button class="kind-btn ${!isDeviceKind ? "active" : ""}" data-kind="entity">
              ${this._t("kindEntities", this._deviceLessEntities().length)}
            </button>
          </div>
          <div class="tabs">
            <button class="tab ${this._view === "unassigned" ? "active" : ""}" data-view="unassigned">
              ${this._t("tabUnassigned", unassigned.length)}
            </button>
            <button class="tab ${this._view === "ignored" ? "active" : ""}" data-view="ignored">
              ${this._t("tabIgnored", ignored.length)}
            </button>
            <button class="tab ${this._view === "assigned" ? "active" : ""}" data-view="assigned">
              ${this._t("tabAssigned", assigned.length)}
            </button>
          </div>
          ${this._view === "unassigned"
            ? (isDeviceKind ? unassignedContent : unassignedEntityContent)
            : this._view === "assigned"
            ? (isDeviceKind ? assignedContent : assignedEntityContent)
            : (isDeviceKind ? ignoredContent : ignoredEntityContent)}
        `}
    `;

    // hass/narrow are complex values ha-menu-button expects as JS properties,
    // not string attributes, so they can't be set via the template above.
    const menuButton = this.shadowRoot.getElementById("menu-button");
    if (menuButton) {
      menuButton.hass = this._hass;
      menuButton.narrow = this._narrow;
    }

    // Kind switching (devices vs. device-less entities) - resets the same
    // per-view state a tab switch does, since it's effectively switching to
    // a whole different source list.
    this.shadowRoot.querySelectorAll(".kind-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        this._kind = e.target.dataset.kind;
        this._view = "unassigned";
        this._confirmDelete = null;
        this._selected.clear();
        this._pending = {};
        this._filterText = "";
        this._filterManufacturer = "";
        this._filterDomain = "";
        this._sortKey = null;
        this._sortDir = "asc";
        this._render();
      });
    });

    // Tab switching
    this.shadowRoot.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        this._view = e.target.dataset.view;
        this._confirmDelete = null;
        this._selected.clear();
        this._pending = {};
        this._filterText = "";
        this._filterManufacturer = "";
        this._filterDomain = "";
        this._sortKey = null;
        this._sortDir = "asc";
        this._render();
      });
    });

    // Column-header sorting - click toggles asc/desc on the same column,
    // switches to asc on a different one. Present on any view/kind that has
    // sortable columns (querySelectorAll is a no-op elsewhere).
    this.shadowRoot.querySelectorAll("th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        if (this._sortKey === key) {
          this._sortDir = this._sortDir === "asc" ? "desc" : "asc";
        } else {
          this._sortKey = key;
          this._sortDir = "asc";
        }
        this._render();
      });
    });

    // Shared between "unassigned" and "assigned": per-row area dropdown + assign button
    if (this._view === "unassigned" || this._view === "assigned") {
      this.shadowRoot.querySelectorAll(".area-select[data-device]").forEach((sel) => {
        if (this._pending[sel.dataset.device] !== undefined) sel.value = this._pending[sel.dataset.device];
        sel.addEventListener("change", (e) => {
          if (this._isCreateAreaRequest(e.target)) return;
          const id = e.target.dataset.device;
          this._pending[id] = e.target.value;
          const btn = this.shadowRoot.querySelector(`.btn-assign[data-device="${id}"]`);
          if (btn) btn.disabled = e.target.value === e.target.dataset.currentArea;
          const saveAll = this.shadowRoot.getElementById("save-all");
          if (saveAll) {
            const count = this._pendingEntries().length;
            saveAll.disabled = count === 0;
            saveAll.textContent = this._t("saveAll", count);
          }
        });
      });

      // Suggestion badge (feature 2.1) - only ever pre-fills the dropdown
      // and re-dispatches "change" so the listener above does the actual
      // work (enable Assign, update the save-all count); never assigns by
      // itself. Removed from the DOM on click rather than waiting for the
      // next _render() - _pending is now set, so a later render would hide
      // it anyway (see the `selected ? null : ...` guard in
      // _renderUnassignedRows), but the click already happened by then.
      this.shadowRoot.querySelectorAll(".suggest-badge[data-device]").forEach((badge) => {
        badge.addEventListener("click", () => {
          const sel = this.shadowRoot.querySelector(`.area-select[data-device="${badge.dataset.device}"]`);
          if (!sel) return;
          sel.value = badge.dataset.area;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          badge.remove();
        });
      });

      this.shadowRoot.querySelectorAll(".btn-assign[data-device]").forEach((btn) =>
        btn.addEventListener("click", (e) => this._saveItem(e.target.dataset.device))
      );

      const saveAll = this.shadowRoot.getElementById("save-all");
      if (saveAll) saveAll.addEventListener("click", () => this._saveAll());

      const reload = this.shadowRoot.getElementById("reload");
      if (reload) {
        reload.addEventListener("click", () => {
          this._loaded = false;
          this._pending = {};
          this._confirmDelete = null;
          this._selected.clear();
          this._load();
        });
      }

      // "Select system entities" (only rendered on the unassigned/entity
      // view; always visible there, but disabled via hasSystemEntities
      // above when the current list has none, rather than hiding the
      // button - keeps its position stable and makes it discoverable
      // even when there's nothing to do). Only ever adds to the checkbox
      // selection, exactly like ticking those rows by hand; the user
      // still reviews the selection and clicks the existing bulk
      // "Ignore" button themselves, nothing is ignored automatically.
      const selectSystem = this.shadowRoot.getElementById("select-system");
      if (selectSystem) {
        selectSystem.addEventListener("click", () => {
          this.shadowRoot.querySelectorAll(".device-row .row-checkbox").forEach((cb) => {
            const row = cb.closest(".device-row");
            if (row.style.display === "none") return;
            if (!AreaManagerPanel.SYSTEM_DOMAINS.has(row.dataset.domain)) return;
            cb.checked = true;
            this._selected.add(cb.dataset.device);
          });
          this._updateBulkBar();
        });
      }

      this._bindBulkListeners();
    }

    // Unassigned-only view listeners (ignore/delete)
    if (this._view === "unassigned") {
      this.shadowRoot.querySelectorAll(".btn-ignore[data-device]").forEach((btn) =>
        btn.addEventListener("click", (e) => this._ignoreItem(e.target.dataset.device))
      );

      this.shadowRoot.querySelectorAll(".btn-delete").forEach((btn) =>
        btn.addEventListener("click", (e) => {
          this._confirmDelete = e.target.dataset.device;
          this._render();
        })
      );

      this.shadowRoot.querySelectorAll(".btn-confirm-yes").forEach((btn) =>
        btn.addEventListener("click", (e) => this._deleteDevice(e.target.dataset.device))
      );

      this.shadowRoot.querySelectorAll(".btn-confirm-no").forEach((btn) =>
        btn.addEventListener("click", () => {
          this._confirmDelete = null;
          this._render();
        })
      );
    }

    // Shared again: entities toggle + filter bar (present on "unassigned", "assigned", and "ignored";
    // the toggle-entities lookup is a no-op where that button doesn't exist, e.g. "ignored")
    if (this._view === "unassigned" || this._view === "assigned" || this._view === "ignored") {
      const toggleEntities = this.shadowRoot.getElementById("toggle-entities");
      if (toggleEntities) {
        toggleEntities.addEventListener("click", () => {
          this._entitiesExpanded = !this._entitiesExpanded;
          const table = this.shadowRoot.querySelector("table");
          if (table) table.classList.toggle("entities-expanded", this._entitiesExpanded);
          toggleEntities.textContent = this._entitiesExpanded
            ? this._t("collapseEntities")
            : this._t("expandEntities");
        });
      }

      // Restore expand state after re-render
      const table = this.shadowRoot.querySelector("table");
      if (table && this._entitiesExpanded) table.classList.add("entities-expanded");

      this._bindFilterListeners();
      this._applyFilter();
    }

    // Ignored view listeners
    if (this._view === "ignored") {
      this.shadowRoot.querySelectorAll(".btn-unignore").forEach((btn) =>
        btn.addEventListener("click", (e) => this._unignoreItem(e.target.dataset.device))
      );
    }

    // Row click → detail dialog (all views), device or entity depending on kind
    const tbody = this.shadowRoot.querySelector("table tbody");
    if (tbody) {
      tbody.addEventListener("click", (e) => {
        if (e.target.closest("button, select, input")) return;
        const row = e.target.closest(".device-row[data-device-id]");
        if (!row) return;
        if (isDeviceKind) {
          const device = this._devices.find((d) => d.id === row.dataset.deviceId);
          if (device) this._showDeviceDetail(device);
        } else {
          const entity = this._deviceLessEntities().find((e) => e.entity_id === row.dataset.deviceId);
          if (entity) this._showEntityDetail(entity);
        }
      });
    }
  }
}

customElements.define("area-manager-panel", AreaManagerPanel);
