/* АгроСпектр — веб-интерфейс KMeans-пайплайна */
(function () {
  "use strict";

  const STATE_FALLBACK = [
    { code: 0, key: "bare", name: "Голая почва / пар", color: "#8B5A2B" },
    { code: 1, key: "winter", name: "Озимые (вегетация)", color: "#FED976" },
    { code: 2, key: "spring", name: "Яровые (вегетация)", color: "#91CF60" },
    { code: 3, key: "row", name: "Пропашные (вегетация)", color: "#1A9850" },
    { code: 4, key: "harvested", name: "Убранные (после уборки)", color: "#94A3B8" },
  ];

  const state = {
    config: null,
    currentYear: null,
    data: null,
    districtsGeoLoaded: false,
    processedIds: new Set(),
    districtLayers: {},
    overlayByDistrict: {},
    overlayGroup: null,
    fieldsGroup: null,
    labelsGroup: null,
    boundaryLayer: null,
    boundaryById: {},
    labelMarkers: {},
    fieldsByDistrict: {},
    fieldLayerCache: {},
    fieldMetaCache: {},
    fieldsLoadedForYear: null,
    pollTimer: null,
    pollDelay: 2000,
    lastRunKey: null,
    selectedField: null,
    selectedFieldLayer: null,
    mapReady: false,
    detailLayerGroup: null,
    detailCache: {},
    expandedDoneKey: null,
    activeDetailLayer: null,
    doneSig: null,
    doneMetaByKey: {},
    mapMode: "cluster",
    algorithm: "kmeans",
    stateMonth: 8,
    stateOverlayGroup: null,
    stateOverlayByDistrict: {},
    districtMetaByDid: {},
    statesDef: STATE_FALLBACK.slice(),
    globalStates: [],
    playTimer: null,
  };

  const map = L.map("map", {
    center: [51.65, 46.6],
    zoom: 7,
    minZoom: 5,
    maxZoom: 17,
    zoomControl: true,
    preferCanvas: true,
    attributionControl: false,
  });

  const canvasRenderer = L.canvas({ padding: 0.5, tolerance: 4 });

  state.overlayGroup = L.layerGroup().addTo(map);
  state.fieldsGroup = L.layerGroup();
  state.stateOverlayGroup = L.layerGroup();
  state.labelsGroup = L.layerGroup().addTo(map);
  if (!map.getPane("detailPane")) {
    const dp = map.createPane("detailPane");
    dp.style.zIndex = 450;
  }
  state.detailLayerGroup = L.layerGroup().addTo(map);

  let osmLayer = null;

  // ------------------------------------------------------------------ utils
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function fmt(v, nd) {
    if (v === null || v === undefined || !isFinite(Number(v))) return "—";
    return Number(v).toFixed(nd == null ? 2 : nd).replace(".", ",");
  }
  function shortClusterName(name, idx) {
    const n = String(name || "");
    const vm = n.match(/\(вариант\s*(\d+)\)/);
    const suffix = vm ? " " + vm[1] : "";
    if (n.indexOf("Пашня без") >= 0 || n.indexOf("голая почва") >= 0) return "Голая почва";
    if (n.indexOf("Озимые") >= 0) return "Озимые" + suffix;
    if (n.indexOf("Пропашные") >= 0) return "Пропашные" + suffix;
    if (n.indexOf("Яровые") >= 0) return "Яровые" + suffix;
    if (n.indexOf("Многолетние") >= 0) return "Травы" + suffix;
    return "Кластер " + (idx + 1) + suffix;
  }
  function profileColor(profiles, cluster) {
    const p = (profiles || []).find(x => Number(x.cluster) === Number(cluster));
    if (p && p.color) return p.color;
    const colors = (state.config && state.config.colors) || ["#8B5A2B", "#FED976", "#91CF60", "#1A9850"];
    return colors[Math.abs(Number(cluster)) % colors.length] || "#94a3b8";
  }
  function shortDistrictName(name) {
    return String(name || "").replace("городской округ ", "").replace("Городской округ ", "")
      .replace(" район", "").replace(" Район", "").replace("ЗАТО ", "");
  }

  async function api(path, opts) {
    const method = String((opts && opts.method) || "GET").toUpperCase();
    let url = path;
    if (path.startsWith("/api/config")) {
      url = "api/config.json";
    } else if (path.startsWith("/api/state")) {
      const q = new URLSearchParams((path.split("?")[1] || ""));
      const yr = q.get("year") || (state && state.currentYear) || 2018;
      const alg = q.get("algorithm") || (state && state.algorithm) || "kmeans";
      url = "api/state_" + encodeURIComponent(alg) + "_" + encodeURIComponent(yr) + ".json";
    } else if (path.startsWith("/api/district_detail")) {
      const q = new URLSearchParams((path.split("?")[1] || ""));
      const yr = q.get("year") || (state && state.currentYear) || 2018;
      const alg = q.get("algorithm") || (state && state.algorithm) || "kmeans";
      const did = q.get("district_id") || "";
      url = "api/detail_" + encodeURIComponent(alg) + "_" + encodeURIComponent(yr) + "_" + encodeURIComponent(did) + ".json";
    } else if (path.startsWith("/api/run")) {
      throw new Error("Это демонстрационная версия с готовыми результатами. Пересчёт запускается в локальной версии пайплайна (см. README).");
    } else if (path.startsWith("/api/stop")) {
      return { ok: true, state: state.data };
    } else if (path.startsWith("/api/detail_layer")) {
      throw new Error("Отдельные слои сцен в демонстрационной версии отключены.");
    }
    const r = await fetch(url, Object.assign({ cache: "no-store" }, (method === "GET" ? {} : (opts || {}))));
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) {
      const msg = (data && (data.error || data.message)) || ("HTTP " + r.status);
      throw new Error(msg);
    }
    return data;
  }

  // ------------------------------------------------------------------ map base
  function loadDistrictBoundaries() {
    return api("data/districts.geojson").then(geo => {
      state.boundaryLayer = L.geoJSON(geo, {
        style: () => ({
          color: "#64748b", weight: 1.0, opacity: 0.8,
          fillColor: "#ffffff", fillOpacity: 0.18, dashArray: "4 3",
        }),
        onEachFeature: (feature, layer) => {
          const p = feature.properties || {};
          const did = String(p.district_id);
          state.boundaryById[did] = layer;
          layer.bindTooltip(esc(p.name || did), { sticky: true, direction: "auto", className: "field-tip" });
          layer.on("click", () => selectDistrict(did));
        },
      }).addTo(map);
      if (state.boundaryLayer.getBounds().isValid()) {
        map.fitBounds(state.boundaryLayer.getBounds().pad(0.02));
      }
      state.districtsGeoLoaded = true;
      // labels at centroids
      const ds = (state.config && state.config.districts) || [];
      ds.forEach(d => {
        if (!isFinite(Number(d.centroid_lat)) || !isFinite(Number(d.centroid_lon))) return;
        const icon = L.divIcon({
          className: "",
          html: '<div class="district-label">' + esc(shortDistrictName(d.name)) + "</div>",
          iconSize: null,
          iconAnchor: [0, 0],
        });
        const m = L.marker([Number(d.centroid_lat), Number(d.centroid_lon)], {
          icon: icon, interactive: false, keyboard: false,
        });
        state.labelMarkers[String(d.district_id)] = m;
      });
      updateLabelsVisibility();
      styleBoundaries();
      return geo;
    }).catch(() => null);
  }

  function updateLabelsVisibility() {
    const show = $("labelsToggle").checked && map.getZoom() >= 7;
    Object.values(state.labelMarkers).forEach(m => {
      if (show) {
        if (!state.labelsGroup.hasLayer(m)) state.labelsGroup.addLayer(m);
      } else if (state.labelsGroup.hasLayer(m)) {
        state.labelsGroup.removeLayer(m);
      }
    });
  }

  function styleBoundaries() {
    if (!state.boundaryLayer) return;
    state.boundaryLayer.eachLayer(layer => {
      const did = String((layer.feature.properties || {}).district_id);
      const done = state.processedIds.has(did);
      layer.setStyle({
        color: done ? "#0f172a" : "#64748b",
        weight: done ? 1.5 : 1.0,
        opacity: done ? 0.9 : 0.7,
        fillColor: done ? "#ffffff" : "#e2e8f0",
        fillOpacity: done ? 0.0 : 0.22,
        dashArray: done ? null : "4 3",
      });
    });
  }

  // ------------------------------------------------------------------ year chips
  function renderYearChips() {
    const cfg = state.config;
    const years = (cfg.available_years || []).slice();
    const withData = new Set(((state.data && state.data.years_with_data) || []).map(Number));
    const wrap = $("yearChips");
    wrap.innerHTML = "";
    years.forEach(y => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "year-chip" + (Number(y) === Number(state.currentYear) ? " active" : "");
      b.dataset.year = String(y);
      b.innerHTML = esc(y) + (y === cfg.base_year ? '<span class="key-star" title="ключевой год (база полей)">★</span>' : "") +
        (withData.has(Number(y)) ? '<span class="dot" title="есть результаты"></span>' : "");
      b.title = y === cfg.base_year ? "Ключевой год — база контуров полей ЕФИС" : "Кластеризация за " + y + " г.";
      b.addEventListener("click", () => selectYear(Number(y)));
      wrap.appendChild(b);
    });
    const isBase = Number(state.currentYear) === Number(cfg.base_year);
    $("yearStatus").textContent = isBase ? "ключевой год" : "другой год";
    $("yearStatus").className = "pill" + (isBase ? "" : " other");
    $("hintBase").textContent = cfg.base_year;
    $("kpiBase").textContent = cfg.base_year;
    $("kpiYear").textContent = state.currentYear;
  }

  function clearYearMapLayers() {
    stopStatePlay();
    state.overlayGroup.clearLayers();
    state.fieldsGroup.clearLayers();
    if (state.stateOverlayGroup) state.stateOverlayGroup.clearLayers();
    if (state.detailLayerGroup) state.detailLayerGroup.clearLayers();
    state.stateOverlayByDistrict = {};
    state.districtMetaByDid = {};
    state.fieldMetaCache = {};
    state.fieldsByDistrict = {};
    state.fieldLayerCache = {};
    state.districtLayers = {};
    state.overlayByDistrict = {};
    state.fieldsLoadedForYear = null;
    state.processedIds = new Set();
    state.selectedField = null;
    state.selectedFieldLayer = null;
    state.detailCache = {};
    state.expandedDoneKey = null;
    state.activeDetailLayer = null;
    state.doneSig = null;
    styleBoundaries();
  }

  function selectYear(year) {
    if (!Number.isFinite(Number(year))) return;
    state.currentYear = Number(year);
    clearYearMapLayers();
    renderYearChips();
    refreshState();
  }

  // ------------------------------------------------------------------ adding map layers per district
  function statesDefList() {
    return (state.statesDef && state.statesDef.length) ? state.statesDef : STATE_FALLBACK;
  }
  function stateDef(code) {
    return statesDefList().find(s => Number(s.code) === Number(code)) || {code: code, name: "—", color: "#94a3b8"};
  }
  function shortStateName(code) {
    const k = (statesDefList().find(s => Number(s.code) === Number(code)) || {}).key;
    if (k === "bare") return "Голая почва";
    if (k === "winter") return "Озимые";
    if (k === "spring") return "Яровые";
    if (k === "row") return "Пропашные";
    if (k === "harvested") return "Убранные";
    const nm = stateDef(code).name || "";
    return nm.replace("(вегетация)", "").replace("(после уборки)", "").trim() || ("Класс " + code);
  }
  function fieldStyle(feature, meta) {
    const props = feature.properties || {};
    if (state.mapMode === "state") {
      const mo = state.stateMonth;
      const st = Number(props["state_" + mo]);
      const color = (st >= 0 && isFinite(st)) ? stateDef(st).color : "#94a3b8";
      return {
        color: "rgba(15,23,42,0.55)", weight: 0.45,
        fillColor: color, fillOpacity: (st >= 0 && isFinite(st)) ? 0.58 : 0.12,
      };
    }
    const c = Number(props.cluster);
    const color = c >= 0 ? profileColor(meta.profiles, c) : "#94a3b8";
    return {
      color: "rgba(15,23,42,0.55)", weight: 0.45,
      fillColor: color, fillOpacity: c >= 0 ? 0.30 : 0.12,
    };
  }

  function addStateOverlay(meta) {
    const did = String(meta.district_id);
    const key = state.currentYear + ":" + did;
    const old = state.stateOverlayByDistrict[key];
    if (old) state.stateOverlayGroup.removeLayer(old);
    const layer = meta.state_layers && meta.state_layers[String(state.stateMonth)];
    if (!layer || !layer.bounds_wgs84) return;
    const b = layer.bounds_wgs84;
    const bounds = L.latLngBounds([b[1], b[0]], [b[3], b[2]]);
    const ov = L.imageOverlay(layer.url + "?v=" + encodeURIComponent(String(meta.generated_at || "") + "_" + state.stateMonth),
      bounds, {opacity: 0.9, interactive: false, className: "cluster-overlay state-overlay"});
    ov.addTo(state.stateOverlayGroup);
    state.stateOverlayByDistrict[key] = ov;
  }

  function rebuildStateOverlays() {
    state.stateOverlayGroup.clearLayers();
    state.stateOverlayByDistrict = {};
    if (state.data && state.data.districts) {
      state.data.districts.forEach(m => addStateOverlay(m));
    }
  }

  function restyleFields() {
    Object.keys(state.fieldLayerCache).forEach(k => {
      const layer = state.fieldLayerCache[k];
      const meta = state.fieldMetaCache[k];
      if (layer && meta) {
        try { layer.setStyle(f => fieldStyle(f, meta)); } catch (e) { /* ignore */ }
      }
    });
  }

  function addDistrictToMap(meta) {
    const did = String(meta.district_id);
    const key = state.currentYear + ":" + did;
    const stateKeys = meta.state_layers ? Object.keys(meta.state_layers).sort().join(",") : "";
    const stamp = String(meta.generated_at || meta.year || "") + "|" + stateKeys;
    state.districtMetaByDid[did] = meta;
    if (state.districtLayers[key] === stamp) return;
    if (state.districtLayers[key] !== undefined) {
      const oldOv = state.overlayByDistrict[key];
      if (oldOv) state.overlayGroup.removeLayer(oldOv);
      const oldF = state.fieldLayerCache[key];
      if (oldF) {
        state.fieldsGroup.removeLayer(oldF);
        delete state.fieldLayerCache[key];
        delete state.fieldMetaCache[key];
      }
      state.fieldsByDistrict[did] = false;
    }
    state.districtLayers[key] = stamp;
    state.processedIds.add(did);

    // растровый слой кластеров (PNG в EPSG:3857)
    if (meta.overlay_exists !== false && meta.overlay_url && meta.overlay_bounds_wgs84) {
      const b = meta.overlay_bounds_wgs84;
      const bounds = L.latLngBounds([b[1], b[0]], [b[3], b[2]]);
      const ov = L.imageOverlay(meta.overlay_url + "?v=" + encodeURIComponent(stamp), bounds, {
        opacity: 0.9, interactive: false, className: "cluster-overlay",
      });
      ov.addTo(state.overlayGroup);
      state.overlayByDistrict[key] = ov;
    }
    // слой состояний (в т.ч. «Убранные») — показывается в режиме «Состояние на месяц»
    addStateOverlay(meta);
    // вектор полей (по кнопке/флагу)
    if (state.fieldsByDistrict[did] !== "loading") state.fieldsByDistrict[did] = false;
    if ($("fieldsToggle").checked) ensureFieldsLayer(meta);
  }

  function ensureFieldsLayer(meta) {
    const did = String(meta.district_id);
    const cacheKey = state.currentYear + ":" + did;
    if (state.fieldLayerCache[cacheKey]) {
      if (!state.fieldsGroup.hasLayer(state.fieldLayerCache[cacheKey])) {
        state.fieldsGroup.addLayer(state.fieldLayerCache[cacheKey]);
      }
      return;
    }
    if (state.fieldsByDistrict[did] === "loading") return;
    state.fieldsByDistrict[did] = "loading";
    fetch(meta.fields_url, { cache: "no-store" })
      .then(r => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
      .then(geo => {
        const layer = L.geoJSON(geo, {
          renderer: canvasRenderer,
          style: feature => fieldStyle(feature, meta),
          onEachFeature: (feature, flayer) => {
            flayer.on("click", e => {
              L.DomEvent.stopPropagation(e);
              selectField(meta, feature.properties || {}, flayer);
            });
          },
        });
        state.fieldLayerCache[cacheKey] = layer;
        state.fieldMetaCache[cacheKey] = meta;
        state.fieldsByDistrict[did] = true;
        if ($("fieldsToggle").checked) {
          state.fieldsGroup.addLayer(layer);
          restyleFields();
        }
      })
      .catch(() => { state.fieldsByDistrict[did] = false; });
  }

  function refreshFieldsGroup() {
    const on = $("fieldsToggle").checked;
    if (on) {
      if (!map.hasLayer(state.fieldsGroup)) map.addLayer(state.fieldsGroup);
      if (state.data && state.data.districts) state.data.districts.forEach(m => {
        if (state.fieldsByDistrict[String(m.district_id)] !== true) ensureFieldsLayer(m);
      });
    } else if (map.hasLayer(state.fieldsGroup)) {
      map.removeLayer(state.fieldsGroup);
    }
  }

  // ------------------------------------------------------------------ rendering panels
  function renderLegend(profiles, d) {
    const legend = $("legend");
    const mapLegend = $("mapLegend");
    const wrap = $("profileTableWrap");
    const table = $("profileTable");
    const statesMode = state.mapMode === "state";
    let items = [];
    if (statesMode) {
      const stats = ((d && d.global_states) || state.globalStates || []);
      const ms = stats.find(x => Number(x.month) === Number(state.stateMonth));
      if (ms && ms.states && ms.states.length) {
        items = ms.states.map(st => {
          const def = stateDef(st.code);
          return {code: st.code, key: def.key, name: st.name || def.name, color: st.color || def.color,
                  fields: st.fields, area_ha: st.area_ha, share_pct: st.share_pct};
        });
      } else {
        items = statesDefList().map(def => ({code: def.code, key: def.key, name: def.name,
          color: def.color, fields: 0, area_ha: 0, share_pct: 0}));
      }
    } else {
      items = profiles || [];
    }
    $("legendYear").textContent = state.currentYear + " г." + (statesMode ? " · " + monthName(state.stateMonth) + " (состояние)" : "");
    if (!items.length) {
      legend.innerHTML = "";
      mapLegend.innerHTML = "";
      table.innerHTML = "";
      wrap.style.display = "none";
      $("legendHint").style.display = "block";
      return;
    }
    $("legendHint").style.display = "none";
    wrap.style.display = "block";
    if ((state.algorithm === "robust" || state.algorithm === "max") && !statesMode) {
      legend.innerHTML = items.map(p => {
        const color = p.color || "#94a3b8";
        return '<div class="legend-row"><span class="swatch" style="background:' + esc(color) + '"></span>' +
          '<span class="lname" title="' + esc(p.name) + '">' + esc(shortClusterName(p.name, p.cluster)) + "</span>" +
          '<span class="share">' + fmt(p.share_pct, 1) + "%</span></div>";
      }).join("");
      mapLegend.innerHTML = items.map(p => {
        const color = p.color || "#94a3b8";
        return '<span class="ml"><span class="swatch" style="background:' + esc(color) + '"></span>' +
          esc(shortClusterName(p.name, p.cluster)) + " " + fmt(p.share_pct, 0) + "%</span>";
      }).join("");
      table.innerHTML = "<thead><tr><th>Агрогруппа</th><th>Полей</th><th>Доля</th></tr></thead><tbody>" +
        items.map(p => '<tr><td><span class="sw" style="background:' + esc(p.color || "#94a3b8") + '"></span>' +
          esc(shortClusterName(p.name, p.cluster)) + "</td><td>" + fmt(p.pixels != null ? p.pixels : p.fields, 0) +
          "</td><td><b>" + fmt(p.share_pct, 1) + "%</b></td></tr>").join("") + "</tbody>";
      return;
    }
    if (statesMode) {
      legend.innerHTML = items.map(p => {
        return '<div class="legend-row"><span class="swatch" style="background:' + esc(p.color) + '"></span>' +
          '<span class="lname" title="' + esc(p.name) + '">' + esc(shortStateName(p.code)) + "</span>" +
          '<span class="share">' + fmt(p.share_pct, 1) + "%</span></div>";
      }).join("");
      mapLegend.innerHTML = items.map(p => {
        return '<span class="ml"><span class="swatch" style="background:' + esc(p.color) + '"></span>' +
          esc(shortStateName(p.code)) + " " + fmt(p.share_pct, 0) + "%</span>";
      }).join("");
      table.innerHTML = "<thead><tr><th>Состояние</th><th>Полей</th><th>Площадь, га</th><th>Доля</th></tr></thead><tbody>" +
        items.map(p => "<tr><td><span class=\"sw\" style=\"background:" + esc(p.color) + "\"></span>" +
          esc(shortStateName(p.code)) + "</td><td>" + fmt(p.fields, 0) + "</td><td>" + fmt(p.area_ha, 0) +
          "</td><td><b>" + fmt(p.share_pct, 1) + "%</b></td></tr>").join("") + "</tbody>";
      return;
    }
    legend.innerHTML = items.map((p, i) => {
      const color = p.color || profileColor(items, p.cluster);
      return '<div class="legend-row"><span class="swatch" style="background:' + esc(color) + '"></span>' +
        '<span class="lname" title="' + esc(p.name) + '">' + esc(shortClusterName(p.name, p.cluster)) + "</span>" +
        '<span class="share">' + fmt(p.share_pct, 1) + "%</span></div>";
    }).join("");
    mapLegend.innerHTML = items.map((p, i) => {
      const color = p.color || profileColor(items, p.cluster);
      return '<span class="ml"><span class="swatch" style="background:' + esc(color) + '"></span>' +
        esc(shortClusterName(p.name, p.cluster)) + " " + fmt(p.share_pct, 0) + "%</span>";
    }).join("");

    // таблица профилей: доля, средние NDVI по месяцам
    const months = [5, 6, 7, 8, 9];
    const header = "<thead><tr><th>Кластер</th>" + months.map(m => "<th>" + monthShort(m) + "</th>").join("") +
      "<th>Июн–авг</th></tr></thead>";
    const rows = items.map((p, i) => {
      const color = p.color || profileColor(items, p.cluster);
      return "<tr><td><span class=\"sw\" style=\"background:" + esc(color) + "\"></span>" +
        esc(shortClusterName(p.name, p.cluster)) + " · " + fmt(p.share_pct, 1) + "%</td>" +
        months.map(m => "<td>" + fmt(p["ndvi_" + m], 2) + "</td>").join("") +
        "<td><b>" + fmt(p.ndvi_jja, 2) + "</b></td></tr>";
    }).join("");
    table.innerHTML = header + "<tbody>" + rows + "</tbody>";
  }

  function monthShort(m) { return ({ 5: "Май", 6: "Июн", 7: "Июл", 8: "Авг", 9: "Сен" })[m] || m; }

  function monthName(m) {
    return ({ 5: "Май", 6: "Июнь", 7: "Июль", 8: "Август", 9: "Сентябрь" })[Number(m)] || (m + "-й месяц");
  }

  function renderActiveWorkers(active) {
    const root = $("workersActive");
    $("activeCount").textContent = String(active.length);
    if (!active.length) {
      root.innerHTML = '<div class="empty">Активных процессов нет</div>';
      return;
    }
    root.innerHTML = active.map((w, i) => {
      const pct = Math.max(0, Math.min(100, Number(w.percent) || 0));
      const title = "Процесс " + (i + 1) + " · " + esc(w.district_name || w.district_id || "");
      return '<div class="worker"><div class="worker-head"><div class="worker-title">' + title +
        '</div><div class="worker-pct">' + fmt(pct, 0) + "%</div></div>" +
        '<div class="worker-msg">' + esc(w.message || "") + "</div>" +
        '<div class="track"><div class="fill blue" style="width:' + pct + '%"></div></div></div>';
    }).join("");
  }

  function renderProcesses(d, run) {
    const workers = d.workers || [];
    const active = workers.filter(w => (w.status || "running") === "running");
    renderActiveWorkers(active);

    const items = [];
    const seenDid = new Set();
    (d.districts || []).forEach(m => {
      const did = String(m.district_id);
      seenDid.add(did);
      const key = String(m.year || state.currentYear) + ":" + did + ":" + String(m.generated_at || "");
      items.push({type: "district", key: key, did: did, meta: m,
                  sort: String(m.generated_at || "")});
    });
    workers.forEach(w => {
      const st = w.status || "";
      if (st !== "done" && st !== "error" && st !== "stopped") return;
      const did = String(w.district_id || "");
      if (st === "done" && seenDid.has(did)) return;
      if (!did) return;
      const key = "w:" + did + ":" + String(w.pid || "") + ":" + String(w.updated || "") + ":" + st;
      const ts = Number(w.updated || 0);
      items.push({type: "worker", key: key, did: did, worker: w, isError: st === "error",
                  sort: ts ? new Date(ts * 1000).toISOString() : ""});
    });
    items.sort((a, b) => String(b.sort).localeCompare(String(a.sort)));
    $("doneProcCount").textContent = String(items.length);

    state.doneMetaByKey = {};
    items.forEach(it => { if (it.type === "district") state.doneMetaByKey[it.key] = it.meta; });

    const root = $("workersDone");
    const sig = items.map(it => it.key).join("|");
    if (sig === state.doneSig) return;
    state.doneSig = sig;
    if (!items.length) {
      root.innerHTML = '<div class="empty">Завершённых процессов пока нет</div>';
      return;
    }
    root.innerHTML = items.map(it => {
      if (it.type === "district") {
        const m = it.meta;
        const when = m.generated_at ? String(m.generated_at).slice(0, 16).replace("T", " ") : "";
        return '<div class="worker done clickable proc-card" data-key="' + esc(it.key) + '" data-did="' + esc(it.did) +
          '" data-year="' + esc(m.year || state.currentYear) + '">' +
          '<div class="proc-head worker-head"><div class="worker-headline"><span class="chevron">▸</span>' +
          '<span class="worker-title">' + esc(m.name || it.did) + '</span></div>' +
          '<span class="worker-pct">готово</span></div>' +
          '<div class="worker-sub">' + fmt(m.n_fields, 0) + " полей · " + esc(m.n_clusters || "") +
          " кластера · покрытие " + fmt(m.coverage_pct, 1) + "%" + (when ? " · " + esc(when) : "") + "</div>" +
          '<div class="track"><div class="fill" style="width:100%"></div></div>' +
          '<div class="proc-detail" style="display:none"></div></div>';
      }
      const w = it.worker;
      const pct = Math.max(0, Math.min(100, Number(w.percent) || 0));
      return '<div class="worker ' + (it.isError ? "error" : "done") + '">' +
        '<div class="worker-head"><div class="worker-title">' + esc(w.district_name || w.district_id || "") +
        '</div><span class="worker-pct">' + (it.isError ? "ошибка" : "завершено") + "</span></div>" +
        '<div class="worker-msg">' + esc(w.message || "") + "</div>" +
        '<div class="track"><div class="fill" style="width:' + pct + '%"></div></div></div>';
    }).join("");

    if (state.expandedDoneKey) {
      const cards = Array.from(root.querySelectorAll(".proc-card"));
      const card = cards.find(c => c.dataset.key === state.expandedDoneKey);
      if (card) openCompletedCard(card);
      else state.expandedDoneKey = null;
    }
  }

  function clearDetailLayer() {
    if (state.detailLayerGroup) state.detailLayerGroup.clearLayers();
    state.activeDetailLayer = null;
    document.querySelectorAll("#workersDone .layer-btn.active").forEach(b => b.classList.remove("active"));
    document.querySelectorAll("#workersDone .detail-layer-status").forEach(el => {
      el.textContent = "Нажмите кнопку — слой появится на карте.";
    });
  }

  function layerStatusHtml(kind, layer) {
    const label = kind === "ndvi" ? "NDVI" : (kind === "ndwi" ? "NDWI" : "RGB-снимок");
    const mono = layer && layer.month ? monthName(layer.month) : "";
    const date = layer && layer.date ? layer.date : "";
    let html = "Показан слой: <b>" + esc(label) + " · " + esc(mono) + " " + esc(date) + "</b>";
    if (kind === "ndvi") {
      html += '<div class="gradient-legend grad-ndvi"></div><div class="grad-labels"><span>−0,2</span><span>0,9</span></div>';
    } else if (kind === "ndwi") {
      html += '<div class="gradient-legend grad-ndwi"></div><div class="grad-labels"><span>−0,7</span><span>0,3</span></div>';
    }
    return html;
  }

  function showDetailLayer(card, btn) {
    const key = card.dataset.key;
    const det = state.detailCache[key];
    if (!det) return;
    const kind = btn.dataset.kind;
    const date = btn.dataset.date;
    let layer = null;
    if (kind === "rgb") layer = det.layers && det.layers.rgb;
    else layer = ((det.layers && det.layers[kind]) || []).find(x => x.date === date);
    if (!layer) return;
    const actKey = key + "|" + kind + "|" + date;
    if (state.activeDetailLayer && state.activeDetailLayer.actKey === actKey) {
      clearDetailLayer();
      return;
    }
    clearDetailLayer();
    const b = layer.bounds_wgs84;
    if (!b) return;
    const bounds = L.latLngBounds([b[1], b[0]], [b[3], b[2]]);
    const ov = L.imageOverlay(layer.url, bounds, {
      opacity: 0.92, interactive: false, pane: "detailPane", className: "detail-overlay",
    });
    ov.addTo(state.detailLayerGroup);
    state.activeDetailLayer = {actKey: actKey, cardKey: key, kind: kind, date: date, layer: layer};
    card.querySelectorAll(".layer-btn").forEach(x => x.classList.remove("active"));
    btn.classList.add("active");
    const st = card.querySelector(".detail-layer-status");
    if (st) st.innerHTML = layerStatusHtml(kind, layer);
    try { map.fitBounds(bounds, {padding: [25, 25], maxZoom: 11}); } catch (e) { /* ignore */ }
  }

  function applyActiveLayerHighlight(card) {
    const ad = state.activeDetailLayer;
    if (!ad || ad.cardKey !== card.dataset.key) return;
    const detail = card.querySelector(".proc-detail");
    if (!detail) return;
    detail.querySelectorAll(".layer-btn").forEach(b => {
      if (b.dataset.kind === ad.kind && b.dataset.date === ad.date) b.classList.add("active");
    });
    const st = detail.querySelector(".detail-layer-status");
    if (st) st.innerHTML = layerStatusHtml(ad.kind, ad.layer);
  }

  function renderDetailInto(card, det) {
    const rootEl = card.querySelector(".proc-detail");
    if (!rootEl) return;
    const meta = det.meta || {};
    const profiles = meta.profiles || [];
    const fieldsByCluster = {};
    (meta.cluster_field_counts || []).forEach(x => { fieldsByCluster[Number(x.cluster)] = x; });
    const algName = String(det.algorithm || meta.algorithm_name || "");
    const isMax = algName === "max";
    const isRobust = algName === "robust" || isMax;
    const scenes = det.scenes || [];
    const layers = det.layers || {ndvi: [], ndwi: [], rgb: null};
    const stats = det.index_stats || [];
    let h = "";

    h += '<div class="detail-stats">' + [
      ["Полей", fmt(meta.n_fields, 0)],
      ["С кластером", fmt(meta.n_fields_clustered, 0)],
      ["Покрытие", fmt(meta.coverage_pct, 1) + "%"],
      ["Валидных пикселей", fmt(meta.n_valid_pixels, 0)],
      ["Через базовый год", fmt(meta.n_fields_fallback_base || 0, 0)],
      ["Без данных", fmt(meta.n_fields_no_data || 0, 0)],
    ].map(x => '<div class="detail-kpi">' + esc(x[0]) + "<b>" + esc(x[1]) + "</b></div>").join("") + "</div>";

    h += '<div class="detail-section"><h4>Подобранные сцены Sentinel-2 · ' + esc(det.year) + " г.</h4>";
    if (scenes.length) {
      h += '<table class="detail-table"><thead><tr><th>Месяц</th><th>Дата</th><th>Тайлы</th><th>Облач.</th><th>Валид</th></tr></thead><tbody>';
      h += scenes.map(s => {
        const m = Number(s.month || String(s.date || "").slice(5, 7));
        const main = m === 8;
        const item = (s.item_ids && s.item_ids.length) ? s.item_ids[0] : "";
        return '<tr><td class="wrap">' + esc(monthName(m)) + (main ? '<span class="badge">осн.</span>' : "") +
          '<div class="scene-id" title="' + esc((s.item_ids || []).join(", ")) + '">' + esc(item) + "</div></td>" +
          "<td>" + esc(s.date || "") + "</td><td>" + esc(s.tiles || "") + "</td>" +
          "<td>" + fmt(s.cloud_pct, 2) + "%</td>" +
          "<td>" + fmt(s.actual_valid_pct != null ? s.actual_valid_pct : s.valid_pct_estimate, 1) + "%</td></tr>";
      }).join("") + "</tbody></table>";
    } else {
      h += '<div class="hint">Сцены за этот год не сохранены в таблицах индексов.</div>';
    }
    h += "</div>";

    h += '<div class="detail-section"><h4>Слои NDVI / NDWI и снимок</h4>';
    if (layers.rgb) {
      h += '<div class="layer-group"><span class="layer-label">Снимок RGB</span>' +
        '<button class="layer-btn" data-kind="rgb" data-date="' + esc(layers.rgb.date) + '" title="' + esc(layers.rgb.date) + '">' +
        esc(monthName(layers.rgb.month || 8)) + ", " + esc(String(layers.rgb.date || "").slice(5)) + "</button></div>";
    } else {
      h += '<div class="layer-group"><span class="layer-label">Снимок RGB</span><span class="layer-hint">стек снимка не найден</span></div>';
    }
    ["ndvi", "ndwi"].forEach(kind => {
      const arr = layers[kind] || [];
      h += '<div class="layer-group"><span class="layer-label">' + kind.toUpperCase() + "</span>";
      if (arr.length) {
        h += arr.map(L => '<button class="layer-btn" data-kind="' + kind + '" data-date="' + esc(L.date) +
          '" title="' + esc(L.date) + '">' + esc(monthShort(Number(L.month))) + "</button>").join("");
      } else {
        h += '<span class="layer-hint">слои не рассчитаны</span>';
      }
      h += "</div>";
    });
    h += '<div class="row" style="gap:6px;margin-top:3px"><div style="flex:1"><div class="gradient-legend grad-ndvi"></div>' +
      '<div class="grad-labels"><span>NDVI −0,2</span><span>0,9</span></div></div>' +
      '<div style="flex:1"><div class="gradient-legend grad-ndwi"></div><div class="grad-labels"><span>NDWI −0,7</span><span>0,3</span></div></div></div>';
    h += '<div class="detail-layer-status hint" style="margin-top:4px">Нажмите кнопку — слой появится на карте.</div></div>';

    h += '<div class="detail-section"><h4>NDVI / NDWI по месяцам</h4>';
    const byDate = {};
    stats.forEach(r => {
      const d = r.date;
      if (!d) return;
      if (!byDate[d]) byDate[d] = {date: d, month: Number(r.month || String(d).slice(5, 7))};
      byDate[d][r.index] = r;
    });
    const rows = Object.values(byDate).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (rows.length) {
      h += '<table class="detail-table"><thead><tr><th>Мес.</th><th>NDVI ср.</th><th>min…max</th><th>NDWI ср.</th><th>min…max</th></tr></thead><tbody>';
      h += rows.map(r => {
        const nv = r.NDVI || {};
        const nw = r.NDWI || {};
        return "<tr><td>" + esc(monthShort(r.month)) + "</td><td><b>" + fmt(nv.mean, 3) + "</b></td><td>" +
          fmt(nv.min, 2) + "…" + fmt(nv.max, 2) + "</td><td><b>" + fmt(nw.mean, 3) + "</b></td><td>" +
          fmt(nw.min, 2) + "…" + fmt(nw.max, 2) + "</td></tr>";
      }).join("") + "</tbody></table>";
    } else {
      h += '<div class="hint">Таблица индексов за год отсутствует.</div>';
    }
    h += "</div>";

    h += '<div class="detail-section"><h4>' + (isRobust ? "Предсказанные агрогруппы" : "Профили кластеров") + "</h4>";
    if (profiles.length && isRobust) {
      h += '<table class="detail-table"><thead><tr><th>Агрогруппа</th><th>Доля</th><th>Полей</th><th>Площадь, га</th></tr></thead><tbody>';
      h += profiles.map(p => {
        const c = Number(p.cluster);
        const color = p.color || profileColor(profiles, c);
        return '<tr><td class="wrap"><span class="sw" style="background:' + esc(color) + '"></span>' +
          esc(shortClusterName(p.name, c)) + "</td><td>" + fmt(p.share_pct, 1) + "%</td><td>" + fmt(p.fields, 0) +
          "</td><td>" + fmt(p.area_ha, 1) + "</td></tr>";
      }).join("") + "</tbody></table>";
    } else if (profiles.length) {
      h += '<table class="detail-table"><thead><tr><th>Кластер</th><th>Доля</th><th>Полей</th><th>Май</th><th>Июн</th><th>Июл</th><th>Авг</th><th>Сен</th><th>JJA</th></tr></thead><tbody>';
      h += profiles.map(p => {
        const c = Number(p.cluster);
        const fc = fieldsByCluster[c] || {};
        const color = p.color || profileColor(profiles, c);
        return '<tr><td class="wrap"><span class="sw" style="background:' + esc(color) + '"></span>' +
          esc(shortClusterName(p.name, c)) + "</td><td>" + fmt(p.share_pct, 1) + "%</td><td>" + fmt(fc.fields, 0) + "</td>" +
          [5, 6, 7, 8, 9].map(m => "<td>" + fmt(p["ndvi_" + m], 2) + "</td>").join("") +
          "<td><b>" + fmt(p.ndvi_jja, 2) + "</b></td></tr>";
      }).join("") + "</tbody></table>";
    } else {
      h += '<div class="hint">Профили не найдены.</div>';
    }
    h += "</div>";

    if (det.crops_by_cluster && det.crops_by_cluster.length) {
      h += '<div class="detail-section"><h4>Культуры по кластерам</h4>';
      det.crops_by_cluster.forEach(rc => {
        const prof = profiles.find(p => Number(p.cluster) === Number(rc.cluster));
        const color = prof ? (prof.color || profileColor(profiles, prof.cluster)) : "#94a3b8";
        const name = prof ? prof.name : ("Кластер " + (Number(rc.cluster) + 1));
        const crops = (rc.top_crops || []).map(t => esc(t.crop) + " (" + fmt(t.fields, 0) + " пол.)").join(", ");
        h += '<div class="crop-line"><span class="sw" style="background:' + esc(color) + '"></span><b>' +
          esc(shortClusterName(name, rc.cluster)) + "</b> — " + esc(crops || "нет данных") + "</div>";
      });
      h += "</div>";
    }

    const sms = meta.state_month_stats || [];
    if (sms.length) {
      const codes = statesDefList().map(s => Number(s.code));
      h += '<div class="detail-section"><h4>Состояния полей по месяцам (с «Убранными»)</h4>';
      h += '<table class="detail-table"><thead><tr><th>Мес.</th>' +
        codes.map(code => '<th title="' + esc(stateDef(code).name) + '">' + esc(shortStateName(code)) + "</th>").join("") +
        "</tr></thead><tbody>";
      sms.forEach(ms => {
        const byCode = {};
        (ms.states || []).forEach(st => { byCode[Number(st.code)] = st; });
        h += "<tr><td>" + esc(monthShort(Number(ms.month))) + (ms.date ? '<div class="scene-id">' + esc(String(ms.date).slice(5)) + "</div>" : "") + "</td>" +
          codes.map(code => {
            const st = byCode[code] || {};
            const val = Number(st.share_pct) || 0;
            return '<td title="' + esc(fmt(val, 1) + "% · " + fmt(st.fields, 0) + " полей") + '"' +
              (code === 4 && val > 0 ? ' style="color:#b45309;font-weight:700"' : "") + ">" + fmt(val, 1) + "%</td>";
          }).join("") + "</tr>";
      });
      h += "</tbody></table>";
      h += '<div class="detail-algo">Класс «Убранные»: после пика NDVI поле переходит в него при падении NDVI ниже 0,40 и не менее чем на 15% от пика (порог 0,15); состояние определяется по фактическим датам сцен месяца.</div>';
      h += "</div>";
    }

    const al = meta.algorithm || {};
    if (isRobust) {
      const val = (meta.algorithm || {}).validation || {};
      h += '<div class="detail-algo">' + esc(al.method || "Иерархический ансамбль") +
        ": агрогрупп " + esc(al.n_groups || meta.n_clusters || 5) + ", признаков " + esc(al.features || "—") +
        ", обучение на ЕФИС " + esc(al.trained_on || meta.base_year || "2018") + " г." +
        (val.oa != null ? " Валидация GroupKFold: OA=" + fmt(val.oa * 100, 1) + "%, κ=" + fmt(val.kappa, 2) + "." : "") + "</div>";
    } else {
      h += '<div class="detail-algo">' + esc(al.method || "MiniBatchKMeans") + ": кластеров " + esc(meta.n_clusters || "") +
        ", выборка " + esc(al.actual_samples != null ? al.actual_samples : (al.max_samples != null ? al.max_samples : "—")) +
        " пикселей; признаки: " + esc(((state.config && state.config.features) || []).join(", ")) +
        " за май–сентябрь; база полей — " + esc(meta.base_year || (state.config && state.config.base_year) || "2018") + " г.</div>";
    }

    rootEl.innerHTML = h;
    applyActiveLayerHighlight(card);
  }

  async function loadDetailInto(card) {
    const rootEl = card.querySelector(".proc-detail");
    if (!rootEl) return;
    if (rootEl.dataset.loading === "1") return;
    rootEl.dataset.loading = "1";
    rootEl.innerHTML = '<div class="hint">Загрузка подробной статистики…</div>';
    const did = card.dataset.did;
    const year = Number(card.dataset.year || state.currentYear);
    try {
      const det = await api("/api/district_detail?year=" + encodeURIComponent(year) +
        "&district_id=" + encodeURIComponent(did) + "&algorithm=" + encodeURIComponent(state.algorithm || "kmeans"));
      state.detailCache[card.dataset.key] = det;
      renderDetailInto(card, det);
    } catch (e) {
      rootEl.innerHTML = '<div class="hint">Не удалось загрузить подробности: ' + esc(e.message) + "</div>";
    } finally {
      rootEl.dataset.loading = "";
    }
  }

  function openCompletedCard(card) {
    const key = card.dataset.key;
    const root = $("workersDone");
    root.querySelectorAll(".worker.open").forEach(el => {
      if (el === card) return;
      el.classList.remove("open");
      const dd = el.querySelector(".proc-detail");
      if (dd) dd.style.display = "none";
    });
    if (state.activeDetailLayer && state.activeDetailLayer.cardKey !== key) clearDetailLayer();
    card.classList.add("open");
    state.expandedDoneKey = key;
    const did = card.dataset.did;
    if (did) selectDistrict(did);
    const detail = card.querySelector(".proc-detail");
    if (detail) detail.style.display = "block";
    if (state.detailCache[key]) {
      renderDetailInto(card, state.detailCache[key]);
    } else {
      loadDetailInto(card);
    }
  }

  function toggleCompletedCard(card) {
    if (card.classList.contains("open")) {
      card.classList.remove("open");
      const detail = card.querySelector(".proc-detail");
      if (detail) detail.style.display = "none";
      if (state.expandedDoneKey === card.dataset.key) state.expandedDoneKey = null;
      if (state.activeDetailLayer && state.activeDetailLayer.cardKey === card.dataset.key) clearDetailLayer();
      return;
    }
    openCompletedCard(card);
  }

  function onDoneListClick(e) {
    const lb = e.target.closest(".layer-btn");
    if (lb) {
      e.stopPropagation();
      const card = lb.closest(".proc-card");
      if (card) showDetailLayer(card, lb);
      return;
    }
    const card = e.target.closest(".proc-card");
    if (!card) return;
    if (e.target.closest(".proc-detail")) return;
    toggleCompletedCard(card);
  }

  function renderProgress(d) {
    const run = d.run || {};
    const total = Number(d.total_districts) || 0;
    const done = Number(d.done_count) || 0;
    const pct = d.progress_pct != null ? Number(d.progress_pct) : (total ? done / total * 100 : 0);
    $("overallPct").textContent = fmt(pct, 0) + "%";
    $("overallFill").style.width = Math.max(0, Math.min(100, pct)) + "%";
    $("kpiDone").textContent = done + " / " + total;
    let text = "Готово " + done + " из " + total + " районов";
    if (d.errors) text += " · ошибок: " + d.errors;
    if (run.status === "running") text += " · идёт обработка за " + run.year + " г. (" + (run.jobs || 1) + " проц.)";
    else if (run.status === "finished") text += " · запуск завершён" + (run.year ? " (" + run.year + " г.)" : "");
    else if (run.status === "stopped") text += " · остановлено пользователем";
    else if (run.status === "error") text += " · завершено с ошибкой";
    $("overallText").textContent = text;
    const running = run.status === "running";
    $("runBtn").disabled = running;
    $("stopBtn").disabled = !running;
    $("jobsInput").disabled = running;
    $("overwriteChk").disabled = running;
    const msg = $("runMsg");
    if (running) {
      msg.className = "run-msg ok";
      msg.textContent = "Идёт кластеризация за " + run.year + " г.: результаты появляются на карте по мере готовности районов.";
    } else if (run.status === "finished") {
      msg.className = "run-msg ok";
      msg.textContent = "Запуск завершён" + (run.year ? " за " + run.year + " г." : "") + ".";
    } else if (run.status === "error") {
      msg.className = "run-msg";
      msg.textContent = "Запуск завершён с ошибкой. Подробности — в логе этапа.";
    } else if (run.status === "stopped") {
      msg.className = "run-msg";
      msg.textContent = "Запуск остановлен.";
    } else {
      msg.className = "run-msg";
      msg.textContent = "";
    }
  }

  function profileTableHtml(profiles) {
    if (!profiles || !profiles.length) return "";
    const months = [5, 6, 7, 8, 9];
    return '<div class="table-wrap"><table class="profile-table"><thead><tr><th>Кластер</th>' +
      months.map(m => "<th>" + monthShort(m) + "</th>").join("") + "</tr></thead><tbody>" +
      profiles.map(p => {
        const color = p.color || profileColor(profiles, p.cluster);
        return "<tr><td><span class=\"sw\" style=\"background:" + esc(color) + "\"></span>" +
          esc(shortClusterName(p.name, p.cluster)) + " · " + fmt(p.share_pct, 1) + "%</td>" +
          months.map(m => "<td>" + fmt(p["ndvi_" + m], 2) + "</td>").join("") + "</tr>";
      }).join("") + "</tbody></table></div>";
  }

  function selectDistrict(did) {
    did = String(did);
    const meta = state.data && (state.data.districts || []).find(x => String(x.district_id) === did);
    const info = $("districtInfo");
    const cfgDistrict = ((state.config && state.config.districts) || []).find(x => String(x.district_id) === did) || {};
    const name = meta ? meta.name : (cfgDistrict.name || did);
    if (!meta) {
      info.innerHTML = '<div class="district-title">' + esc(name) + "</div>" +
        '<div class="district-sub">ID ' + esc(did) + "</div>" +
        '<div class="hint">Район ещё не обработан за ' + esc(state.currentYear) + " г. Запустите кластеризацию — слой появится на карте автоматически.</div>";
      return;
    }
    const stat = [
      ["Полей всего", meta.n_fields],
      ["С кластером", meta.n_fields_clustered],
      ["Через базовый год", meta.n_fields_fallback_base || 0],
      ["Без полных данных", meta.n_fields_no_data || 0],
      ["Валидных пикселей", meta.n_valid_pixels],
      ["Покрытие полей", fmt(meta.coverage_pct, 1) + "%"],
    ];
    info.innerHTML =
      '<div class="district-title">' + esc(meta.name) + "</div>" +
      '<div class="district-sub">ID ' + esc(meta.district_id) + " · год кластеризации " + esc(meta.year) +
      " · база полей " + esc(meta.base_year) + "</div>" +
      '<div class="district-stats">' + stat.map(s => '<div class="mini-kpi">' + esc(s[0]) + "<b>" + esc(s[1]) + "</b></div>").join("") + "</div>" +
      profileTableHtml(meta.profiles) +
      '<div class="hint">Алгоритм: ' + esc((meta.algorithm || {}).method || "MiniBatchKMeans") +
      ", кластеров " + esc(meta.n_clusters) + ", выборка " + esc((meta.algorithm || {}).actual_samples || "—") +
      ", признаки: " + esc(((state.config && state.config.features) || []).join(", ")) + " за май–сентябрь.</div>";
    state.selectedDistrict = did;
  }

  function selectField(meta, props, flayer) {
    if (state.selectedFieldLayer && state.selectedFieldLayer.setStyle) {
      try { state.selectedFieldLayer.setStyle({ weight: 0.45, color: "rgba(15,23,42,0.55)" }); } catch (e) {}
    }
    state.selectedField = props;
    state.selectedFieldLayer = flayer;
    if (flayer && flayer.setStyle) {
      try { flayer.setStyle({ weight: 2.2, color: "#0f172a" }); flayer.bringToFront(); } catch (e) {}
    }
    const c = Number(props.cluster);
    const color = c >= 0 ? profileColor(meta.profiles, c) : "#94a3b8";
    const card = document.createElement("div");
    card.className = "field-card";
    card.innerHTML =
      "<b>Поле " + esc(props.id_sub || ("fid " + props.fid)) + "</b>" +
      (props.crop_name ? " · " + esc(props.crop_name) : "") +
      (props.area != null ? " · " + fmt(props.area, 1) + " га" : "") +
      '<div style="margin-top:5px;display:flex;align-items:center;gap:6px">' +
      '<span style="width:12px;height:12px;border-radius:3px;background:' + esc(color) + ';display:inline-block;border:1px solid rgba(0,0,0,.2)"></span>' +
      "<b>" + esc(shortClusterName(props.cluster_name, c)) + "</b>" +
      (isFinite(Number(props.cluster_share)) ? " · доля " + fmt(Number(props.cluster_share) * 100, 0) + "%" : "") +
      (props.cluster_source && String(props.cluster_source).indexOf("base_") === 0 ? " · по базовому году" : "") +
      "</div>" +
      (props.pred_crop ? '<div style="margin-top:4px">Предсказанная культура: <b>' + esc(props.pred_crop) +
        "</b> (уверенность " + fmt(Number(props.crop_conf) * 100, 0) + "%)</div>" : "");
    const info = $("districtInfo");
    // убрать прошлую карточку поля
    const old = info.querySelector(".field-card");
    if (old) old.remove();
    info.appendChild(card);
    const infoWrap = document.querySelector(".district-card");
    if (infoWrap && infoWrap.scrollIntoView) infoWrap.scrollIntoView({ block: "nearest" });
  }

  function updateStateMonthLabel() {
    const lbl = $("stateMonthLabel");
    if (lbl) lbl.textContent = monthName(state.stateMonth);
  }

  function populateStateMonths(d) {
    const months = ((d && d.months) || (state.config && state.config.months) || [5, 6, 7, 8, 9]).map(Number);
    const slider = $("stateMonthSlider");
    if (!slider) return;
    slider.min = String(Math.min.apply(null, months));
    slider.max = String(Math.max.apply(null, months));
    slider.step = "1";
    const ticks = $("stateMonthTicks");
    if (ticks) ticks.innerHTML = months.map(m => "<span>" + esc(monthShort(m)) + "</span>").join("");
    if (months.indexOf(Number(state.stateMonth)) < 0) {
      state.stateMonth = months.indexOf(8) >= 0 ? 8 : months[months.length - 1];
    }
    slider.value = String(state.stateMonth);
    updateStateMonthLabel();
  }

  function stopStatePlay() {
    if (state.playTimer) {
      clearInterval(state.playTimer);
      state.playTimer = null;
    }
    const btn = $("statePlayBtn");
    if (btn) btn.textContent = "▶ Динамика";
  }

  function toggleStatePlay() {
    if (state.playTimer) {
      stopStatePlay();
      return;
    }
    if (state.mapMode !== "state") {
      state.mapMode = "state";
      const ms = $("mapModeSelect");
      if (ms) ms.value = "state";
      updateMapModeUI();
    }
    const months = ((state.data && state.data.months) || (state.config && state.config.months) || [5, 6, 7, 8, 9]).map(Number);
    if (!months.length) return;
    const btn = $("statePlayBtn");
    if (btn) btn.textContent = "⏸ Пауза";
    state.playTimer = setInterval(() => {
      const idx = months.indexOf(Number(state.stateMonth));
      const next = months[(idx + 1) % months.length];
      state.stateMonth = next;
      const slider = $("stateMonthSlider");
      if (slider) slider.value = String(next);
      updateStateMonthLabel();
      rebuildStateOverlays();
      restyleFields();
      if (state.data) renderLegend(state.data.global_profiles || [], state.data);
    }, 1500);
  }

  function setStateMonthFromSlider(value) {
    state.stateMonth = Number(value);
    updateStateMonthLabel();
    if (state.mapMode !== "state") {
      state.mapMode = "state";
      const ms = $("mapModeSelect");
      if (ms) ms.value = "state";
      updateMapModeUI();
    }
    rebuildStateOverlays();
    restyleFields();
    if (state.data) renderLegend(state.data.global_profiles || [], state.data);
  }

  function updateAlgorithmUI() {
    const alg = state.algorithm || "kmeans";
    const robust = alg === "robust";
    const maxm = alg === "max";
    const hier = robust || maxm;
    const sel = $("algorithmSelect");
    if (sel) sel.value = alg;
    const btn = $("runBtn");
    if (btn) { btn.textContent = "Демо-режим: готовые результаты"; btn.disabled = true; btn.title = "Пересчёт доступен в локальной версии пайплайна"; }
    const title = $("legendTitle");
    if (title) title.textContent = hier ? "Легенда: предсказанные агрогруппы" : "Легенда: кластеры (профили)";
    const block = document.querySelector(".map-mode-block");
    if (block) block.style.display = hier ? "none" : "block";
    const hint = $("algorithmHint");
    if (hint) {
      if (robust) {
        let s = "Предложенный режим: иерархический ансамбль HistGB+ExtraTrees+RF (обучение на ЕФИС 2018): сначала 5 агрогрупп, затем культура внутри группы. Нужны признаки за выбранный год (2018 уже посчитан).";
        const v = state.config && state.config.robust_validation;
        if (v && v.oa != null) s += " GroupKFold OA=" + fmt(v.oa * 100, 1) + "%, κ=" + fmt(v.kappa, 2) + ".";
        hint.textContent = s;
      } else if (maxm) {
        let s = "Максимальная модель: плотный Sentinel-2 апрель–октябрь (10 каналов, фенология, гармоники) + Sentinel-1 VV/VH; LightGBM, иерархия «агрогруппа → культура», обучение на ЕФИС 2018+2019 (392 признака). Погода, почвы и рельеф проверялись, но по проверке на новых районах оставлены только S2+S1. Доступные годы — 2018–2019.";
        const v = state.config && state.config.max_validation;
        if (v && v.oa != null) s += " GroupKFold OA=" + fmt(v.oa * 100, 1) + "%, κ=" + fmt(v.kappa, 2) + ".";
        hint.textContent = s;
      } else {
        hint.textContent = "Классический KMeans без учителя: 4 сезонных кластера по 40 спектральным признакам (как в минимальной курсовой).";
      }
    }
    if (hier && state.mapMode !== "cluster") {
      state.mapMode = "cluster";
      updateMapModeUI();
    }
  }

  function updateMapModeUI() {
    const sm = state.mapMode === "state";
    const sel = $("mapModeSelect");
    if (sel) sel.value = state.mapMode;
    if (sm) {
      if (map.hasLayer(state.overlayGroup)) map.removeLayer(state.overlayGroup);
      if (!map.hasLayer(state.stateOverlayGroup)) map.addLayer(state.stateOverlayGroup);
      if (!$("fieldsToggle").checked) {
        $("fieldsToggle").checked = true;
        refreshFieldsGroup();
      } else {
        restyleFields();
      }
    } else {
      if (!map.hasLayer(state.overlayGroup)) map.addLayer(state.overlayGroup);
      if (map.hasLayer(state.stateOverlayGroup)) map.removeLayer(state.stateOverlayGroup);
      restyleFields();
    }
    if (state.data) renderLegend(state.data.global_profiles || [], state.data);
  }

  // ------------------------------------------------------------------ state refresh
  function applyState(d) {
    state.data = d;
    const meta = d.run || {};
    if (d.algorithm && d.algorithm !== state.algorithm) state.algorithm = d.algorithm;
    const hierNow = state.algorithm === "robust" || state.algorithm === "max";
    if (hierNow && state.mapMode !== "cluster") state.mapMode = "cluster";
    state.statesDef = d.states_def && d.states_def.length ? d.states_def : (state.statesDef || STATE_FALLBACK);
    state.globalStates = d.global_states || [];
    populateStateMonths(d);
    updateAlgorithmUI();
    // авто-переключение на год запуска, если пользователь ещё не смотрел другой
    const processedIds = new Set((d.districts || []).map(x => String(x.district_id)));
    (d.districts || []).forEach(m => {
      addDistrictToMap(m);
      state.processedIds.add(String(m.district_id));
    });
    styleBoundaries();
    renderProgress(d);
    renderProcesses(d, meta);
    $("kpiFields").textContent = (d.total_fields_clustered != null ? d.total_fields_clustered : 0);
    renderYearChips();
    renderLegend(d.global_profiles || [], d);
    if (state.mapMode === "state") updateMapModeUI();
    $("mapLoading").classList.add("hidden");

    // обновить карточку выбранного района, если он уже готов
    if (state.selectedDistrict && state.processedIds.has(String(state.selectedDistrict))) {
      const curMeta = (d.districts || []).find(x => String(x.district_id) === String(state.selectedDistrict));
      if (curMeta) {
        const info = $("districtInfo");
        if (!info.querySelector(".field-card")) selectDistrict(state.selectedDistrict);
      }
    }
    refreshFieldsGroup();
    updateLabelsVisibility();
    state.pollDelay = (meta.status === "running") ? 800 : 2500;
  }

  async function refreshState() {
    try {
      const year = state.currentYear || ((state.config && (state.config.default_year || state.config.base_year)) || 2018);
      const d = await api("/api/state?year=" + encodeURIComponent(year) + "&algorithm=" + encodeURIComponent(state.algorithm || "kmeans"));
      applyState(d);
    } catch (e) {
      $("runMsg").className = "run-msg";
      $("runMsg").textContent = "Нет связи с сервером: " + e.message;
    } finally {
      clearTimeout(state.pollTimer);
      state.pollTimer = setTimeout(refreshState, state.pollDelay || 2000);
    }
  }

  // ------------------------------------------------------------------ run controls
  async function startRun() {
    if (!state.currentYear) return;
    const jobs = Math.max(1, Math.min(4, parseInt($("jobsInput").value || "2", 10) || 2));
    $("jobsInput").value = jobs;
    $("runBtn").disabled = true;
    $("runMsg").className = "run-msg ok";
    const runAct = state.algorithm === "robust" ? "Запуск обучения ансамбля" :
      (state.algorithm === "max" ? "Запуск выгрузки модели Max" : "Запуск кластеризации");
    $("runMsg").textContent = runAct + " за " + state.currentYear + " г.…";
    try {
      const res = await api("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          year: Number(state.currentYear), jobs: jobs, algorithm: state.algorithm,
          overwrite: !!$("overwriteChk").checked,
        }),
      });
      state.data = res.state || state.data;
      state.pollDelay = 700;
      clearTimeout(state.pollTimer);
      state.pollTimer = setTimeout(refreshState, 500);
    } catch (e) {
      $("runBtn").disabled = false;
      $("runMsg").className = "run-msg";
      $("runMsg").textContent = e.message;
    }
  }

  async function stopRun() {
    try {
      await api("/api/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      $("runMsg").className = "run-msg";
      $("runMsg").textContent = "Остановка…";
      state.pollDelay = 800;
    } catch (e) {
      $("runMsg").textContent = e.message;
    }
  }

  // ------------------------------------------------------------------ init
  async function init() {
    bindControls();
    try {
      const cfg = await api("/api/config");
      state.config = cfg;
      state.algorithm = cfg.default_algorithm || "kmeans";
      let params = new URLSearchParams(location.search);
      const algParam = params.get("algorithm");
      if (algParam === "kmeans" || algParam === "robust" || algParam === "max") state.algorithm = algParam;
      if ($("algorithmSelect")) $("algorithmSelect").value = state.algorithm;
      updateAlgorithmUI();
      $("jobsInput").value = Math.min(4, Math.max(1, Number(cfg.default_jobs) || 2));
      loadDistrictBoundaries();
      let wanted = params.get("year") ? Number(params.get("year")) : null;
      const initState = await api("/api/state?" + (wanted ? "year=" + wanted + "&" : "") +
        "algorithm=" + encodeURIComponent(state.algorithm));
      state.data = initState;
      const yearsWithData = (initState.years_with_data || []).map(Number);
      let initial = wanted;
      if (!initial) {
        const def = Number(cfg.default_year || cfg.base_year);
        if (yearsWithData.length) initial = yearsWithData.indexOf(def) >= 0 ? def : yearsWithData[yearsWithData.length - 1];
        else initial = def;
      }
      state.currentYear = initial;
      renderYearChips();
      applyState(initState);
      refreshState();
    } catch (e) {
      $("mapLoading").textContent = "Ошибка загрузки: " + e.message;
    }
  }

  function bindControls() {
    $("runBtn").addEventListener("click", startRun);
    $("stopBtn").addEventListener("click", stopRun);
    $("fieldsToggle").addEventListener("change", refreshFieldsGroup);
    $("labelsToggle").addEventListener("change", updateLabelsVisibility);
    $("workersDone").addEventListener("click", onDoneListClick);
    const algoSel = $("algorithmSelect");
    if (algoSel) algoSel.addEventListener("change", e => {
      state.algorithm = (e.target.value === "robust" || e.target.value === "max") ? e.target.value : "kmeans";
      stopStatePlay();
      state.mapMode = "cluster";
      state.detailCache = {};
      state.expandedDoneKey = null;
      state.doneSig = null;
      clearYearMapLayers();
      updateAlgorithmUI();
      refreshState();
    });
    const modeSel = $("mapModeSelect");
    if (modeSel) modeSel.addEventListener("change", e => {
      state.mapMode = e.target.value === "state" ? "state" : "cluster";
      updateMapModeUI();
    });
    const monthSlider = $("stateMonthSlider");
    if (monthSlider) monthSlider.addEventListener("input", e => {
      setStateMonthFromSlider(e.target.value);
    });
    const playBtn = $("statePlayBtn");
    if (playBtn) playBtn.addEventListener("click", toggleStatePlay);
    map.on("zoomend", updateLabelsVisibility);
    $("osmToggle").addEventListener("change", e => {
      if (e.target.checked) {
        if (!osmLayer) {
          osmLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19, opacity: 0.65,
            attribution: "© OpenStreetMap",
          });
        }
        osmLayer.addTo(map);
        if (osmLayer.bringToBack) osmLayer.bringToBack();
      } else if (osmLayer) {
        map.removeLayer(osmLayer);
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
