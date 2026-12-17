/**
 * USGS リアルタイム地震波可視化 Webアプリ
 *
 * 【物理モデルの解説】
 * 1. 震源距離 (Hypocentral Distance):
 *    地表の震央距離 r (km) と震源の深さ h (km) から、
 *    震源から地表の点までの直線距離は d = sqrt(r^2 + h^2) で計算します。
 *
 * 2. P波・S波の地表到達時間と波面半径:
 *    一様媒質（初期値: Vp=6.0 km/s, Vs=3.5 km/s）を仮定すると、
 *    震央直上への到達時刻は t_0 = h / V です。
 *    地震発生からの経過時間 t が t >= t_0 のとき、地表での等時間到達線（波面）の半径は
 *    r(t) = sqrt((V * t)^2 - h^2) となります。
 *    （t < t_0 の間は地中を伝播中で、地表には未到達として扱います。）
 *
 * 3. 地表の揺れの強さ（推定MMI: 改正メルカリ震度階級近似）:
 *    実測データがない地域における視覚化のため、マグニチュード M と震源距離 d (km) から
 *    簡易的な距離減衰式（GMPE風の近似モデル）で推定値を算出します。
 *    I(d) = 1.5 * M - 3.5 * log10(d + 10) + 3.0
 *    ※これは物理モデルに基づく「推定値」であり、USGS公式ShakeMapや実測値とは明確に区別して表示します。
 */

document.addEventListener("DOMContentLoaded", () => {
  // 二重初期化の防止
  if (window.__seismicMapInitialized) {
    console.warn("地図アプリはすでに初期化されています。");
    return;
  }

  const mapContainer = document.getElementById("map");
  if (!mapContainer) {
    console.error("ID='map' の地図コンテナが見つかりません。");
    return;
  }

  if (typeof L === "undefined") {
    console.error("Leaflet.js が読み込まれていません。ネットワーク接続またはCDN URLを確認してください。");
    return;
  }

  window.__seismicMapInitialized = true;

  const state = {
    quakes: new Map(),           // key: earthquake ID, value: normalized quake object
    selectedId: null,
    feedUrl: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_hour.geojson",
    pSpeed: 6.0,                 // km/s
    sSpeed: 3.5,                 // km/s
    refreshIntervalSec: 60,      // 秒
    historyWindowMin: 60,        // タイムラインの過去遡り幅（分）
    minMag: 0,
    maxMag: 10,
    showPWave: true,
    showSWave: true,
    showIntensity: true,
    showShakeMap: true,
    isPlaying: true,
    playbackSpeed: 10,           // 実時間の何倍速で進めるか
    simTimeMs: Date.now(),       // 現在のシミュレーション時刻 (Unix ms)
    lastFrameTime: performance.now(),
    refreshTimer: null,
    shakeMapCache: new Map(),    // key: quake ID, value: { status, mmi, url, layer? }
    activeTileKey: "osm-dark",
    cartoErrorCount: 0,
  };

  // DOM要素参照
  const el = {
    statusDot: document.getElementById("statusDot"),
    simClock: document.getElementById("simClock"),
    tileLayerSelect: document.getElementById("tileLayerSelect"),
    feedSelect: document.getElementById("feedSelect"),
    refreshBtn: document.getElementById("refreshBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    toggleLeftBtn: document.getElementById("toggleLeftBtn"),
    toggleRightBtn: document.getElementById("toggleRightBtn"),
    leftPanel: document.getElementById("leftPanel"),
    rightPanel: document.getElementById("rightPanel"),
    errorBanner: document.getElementById("errorBanner"),
    errorMessage: document.getElementById("errorMessage"),
    closeErrorBtn: document.getElementById("closeErrorBtn"),
    quakeCount: document.getElementById("quakeCount"),
    lastUpdated: document.getElementById("lastUpdated"),
    minMagInput: document.getElementById("minMagInput"),
    maxMagInput: document.getElementById("maxMagInput"),
    minMagVal: document.getElementById("minMagVal"),
    maxMagVal: document.getElementById("maxMagVal"),
    showPWave: document.getElementById("showPWave"),
    showSWave: document.getElementById("showSWave"),
    showIntensity: document.getElementById("showIntensity"),
    showShakeMap: document.getElementById("showShakeMap"),
    quakeList: document.getElementById("quakeList"),
    detailContent: document.getElementById("detailContent"),
    waveModeBadge: document.getElementById("waveModeBadge"),
    playPauseBtn: document.getElementById("playPauseBtn"),
    resetBtn: document.getElementById("resetBtn"),
    speedSelect: document.getElementById("speedSelect"),
    timeSlider: document.getElementById("timeSlider"),
    timelineMin: document.getElementById("timelineMin"),
    timelineCurrent: document.getElementById("timelineCurrent"),
    settingsModal: document.getElementById("settingsModal"),
    closeSettingsBtn: document.getElementById("closeSettingsBtn"),
    saveSettingsBtn: document.getElementById("saveSettingsBtn"),
    pSpeedInput: document.getElementById("pSpeedInput"),
    sSpeedInput: document.getElementById("sSpeedInput"),
    refreshIntervalInput: document.getElementById("refreshIntervalInput"),
    historyWindowInput: document.getElementById("historyWindowInput"),
  };

  // ==========================================
  // Leaflet 地図初期化 & タイルレイヤー管理
  // ==========================================

  const map = L.map("map", {
    center: [20, 0],
    zoom: 2,
    worldCopyJump: true,
    zoomControl: true,
  });

  // タイルレイヤー定義
  const tileLayers = {
    "osm-dark": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors | Data: USGS',
      maxZoom: 19,
      className: "osm-dark-tiles",
    }),
    osm: L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors | Data: USGS',
      maxZoom: 19,
    }),
    "carto-dark": L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a> | Data: USGS',
      subdomains: "abcd",
      maxZoom: 18,
    }),
  };

  let currentTileLayer = null;

  function showError(msg) {
    el.errorMessage.textContent = msg;
    el.errorBanner.classList.remove("hidden");
    el.statusDot.classList.add("error");
  }

  function clearError() {
    el.errorBanner.classList.add("hidden");
    el.statusDot.classList.remove("error");
  }

  function switchTileLayer(key, isAutoFallback = false) {
    const nextLayer = tileLayers[key];
    if (!nextLayer) return;

    if (currentTileLayer) {
      map.removeLayer(currentTileLayer);
    }
    currentTileLayer = nextLayer;
    currentTileLayer.addTo(map);
    state.activeTileKey = key;

    if (el.tileLayerSelect && el.tileLayerSelect.value !== key) {
      el.tileLayerSelect.value = key;
    }
    if (key === "carto-dark") {
      state.cartoErrorCount = 0;
    }
    if (isAutoFallback) {
      showError("CARTO Dark Matter の地図タイル読み込みに失敗したため、OpenStreetMap（ダーク調）に自動切り替えしました。");
    }
  }

  // タイル読み込みエラー監視
  tileLayers["osm-dark"].on("tileerror", (err) => {
    console.error("OpenStreetMap (ダーク調) タイル読み込みエラー:", err);
  });

  tileLayers["osm"].on("tileerror", (err) => {
    console.error("OpenStreetMap (標準) タイル読み込みエラー:", err);
  });

  tileLayers["carto-dark"].on("tileerror", (err) => {
    console.error("CARTO Dark Matter タイル読み込みエラー:", err);
    if (state.activeTileKey !== "carto-dark") return;
    state.cartoErrorCount += 1;
    // 連続してエラーが発生したら OpenStreetMap（ダーク調）へ自動フォールバック
    if (state.cartoErrorCount >= 2) {
      console.warn("CARTO タイルの読み込みに失敗したため OpenStreetMap へフォールバックします。");
      switchTileLayer("osm-dark", true);
    }
  });

  // 初期表示は APIキー不要の OpenStreetMap（ダーク調）
  switchTileLayer("osm-dark");

  // 初期レイアウト確定後とウィンドウリサイズ時に地図サイズを再計算
  setTimeout(() => map.invalidateSize(), 150);
  window.addEventListener("resize", () => {
    map.invalidateSize();
  });

  // 地震データ描画用レイヤーグループ（ベースタイルの上に配置）
  const intensityLayerGroup = L.layerGroup().addTo(map);
  const waveLayerGroup = L.layerGroup().addTo(map);
  const shakeMapLayerGroup = L.layerGroup().addTo(map);
  const markerLayerGroup = L.layerGroup().addTo(map);

  // 各地震のLeafletオブジェクトを保持（再生成コストを抑えて滑らかに描画）
  const quakeLayers = new Map();

  // ==========================================
  // 物理計算ユーティリティ
  // ==========================================

  /**
   * 経過時間 t (秒) における地震波の地表半径 r (km) を計算
   * r(t) = sqrt((V * t)^2 - h^2)
   */
  function calcSurfaceWaveRadiusKm(elapsedSec, depthKm, velocityKmPerSec) {
    if (elapsedSec <= 0) return 0;
    const hypocentralDist = velocityKmPerSec * elapsedSec;
    if (hypocentralDist <= depthKm) return 0; // まだ地表に未到達
    return Math.sqrt(hypocentralDist * hypocentralDist - depthKm * depthKm);
  }

  /**
   * 震央距離 r (km) へのP波/S波の到達時間 (秒)
   * t = sqrt(r^2 + h^2) / V
   */
  function calcArrivalTimeSec(epicentralKm, depthKm, velocityKmPerSec) {
    const d = Math.sqrt(epicentralKm * epicentralKm + depthKm * depthKm);
    return d / velocityKmPerSec;
  }

  /**
   * 簡易距離減衰モデルによる推定揺れ強度（MMI近似値）
   */
  function estimateMMI(mag, hypocentralDistKm) {
    return 1.5 * mag - 3.5 * Math.log10(hypocentralDistKm + 10) + 3.0;
  }

  /**
   * 指定された目標推定MMIレベルとなる地表半径 (km) を逆算
   * I = 1.5*M - 3.5*log10(d + 10) + 3.0 より
   * d = 10^((1.5*M + 3.0 - I) / 3.5) - 10
   */
  function calcRadiusForTargetMMIKm(mag, depthKm, targetMMI) {
    const exponent = (1.5 * mag + 3.0 - targetMMI) / 3.5;
    const hypocentralDist = Math.pow(10, exponent) - 10;
    if (hypocentralDist <= depthKm) return 0;
    return Math.sqrt(hypocentralDist * hypocentralDist - depthKm * depthKm);
  }

  /**
   * マグニチュードに対応する色
   */
  function getMagColor(mag) {
    if (mag >= 6.5) return "#ef4444";
    if (mag >= 5.0) return "#f97316";
    if (mag >= 3.5) return "#eab308";
    if (mag >= 2.0) return "#06b6d4";
    return "#3b82f6";
  }

  /**
   * 推定揺れの強さの階層定義（色・ラベル・閾値MMI）
   */
  const INTENSITY_BANDS = [
    { label: "弱い揺れ", mmi: 2.0, color: "#3b82f6", opacity: 0.14 },
    { label: "やや弱い揺れ", mmi: 3.5, color: "#06b6d4", opacity: 0.18 },
    { label: "中程度の揺れ", mmi: 5.0, color: "#eab308", opacity: 0.24 },
    { label: "強い揺れ", mmi: 6.5, color: "#f97316", opacity: 0.30 },
    { label: "非常に強い揺れ", mmi: 8.0, color: "#ef4444", opacity: 0.36 },
  ];

  // ==========================================
  // フォーマット
  // ==========================================

  function formatTimeUTC(ms) {
    const d = new Date(ms);
    return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
  }

  function formatTimeLocal(ms) {
    return new Date(ms).toLocaleTimeString("ja-JP", { hour12: false });
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (s) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[s]
    ));
  }

  // ==========================================
  // USGS データ取得 & ShakeMap 連携
  // ==========================================

  async function fetchEarthquakes() {
    try {
      const res = await fetch(state.feedUrl, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} (${res.statusText})`);
      const data = await res.json();
      clearError();

      const features = Array.isArray(data.features) ? data.features : [];

      for (const f of features) {
        if (!f || !f.id || !f.geometry || !Array.isArray(f.geometry.coordinates)) continue;
        const [lon, lat, depth] = f.geometry.coordinates;
        const props = f.properties || {};

        // 重複防止・最新情報で更新
        const quakeObj = {
          id: f.id,
          time: props.time || Date.now(),
          lat: Number(lat),
          lon: Number(lon),
          depth: Math.max(0, Number(depth) || 0),
          mag: props.mag !== null && props.mag !== undefined ? Number(props.mag) : 0,
          place: props.place || "震源地不明",
          type: props.type || "earthquake",
          mmi: props.mmi ?? null, // USGS報告の最大推定震度（ShakeMap等がない場合はnull）
          cdi: props.cdi ?? null, // 体感報告に基づく最大震度（実測・ユーザー報告）
          alert: props.alert || null,
          tsunami: props.tsunami || 0,
          detailUrl: props.detail || null,
          url: props.url || null,
        };
        state.quakes.set(f.id, quakeObj);
      }

      el.lastUpdated.textContent = formatTimeLocal(Date.now());
      renderQuakeList();
      syncMapLayers();

      if (state.selectedId && state.quakes.has(state.selectedId)) {
        renderDetailPanel(state.quakes.get(state.selectedId));
      }
    } catch (err) {
      console.error("USGS fetch error:", err);
      showError(`USGSデータの取得に失敗しました: ${err.message}。既存データで動作を継続します。`);
    }
  }

  /**
   * 選択地震の detail API から ShakeMap の有無を確認し、
   * 利用可能であれば cont_mmi.json 等を安全に取得・表示する。
   */
  async function fetchShakeMapForQuake(quake) {
    if (!quake.detailUrl) return;
    if (state.shakeMapCache.has(quake.id)) {
      const cached = state.shakeMapCache.get(quake.id);
      if (cached.layer) renderActiveShakeMapLayer();
      return;
    }

    state.shakeMapCache.set(quake.id, { status: "loading", layer: null, info: null });

    try {
      const res = await fetch(quake.detailUrl);
      if (!res.ok) throw new Error(`detail HTTP ${res.status}`);
      const detail = await res.json();
      const shakeProducts = detail?.properties?.products?.shakemap;

      if (!shakeProducts || shakeProducts.length === 0) {
        state.shakeMapCache.set(quake.id, { status: "none", layer: null, info: null });
        if (state.selectedId === quake.id) renderDetailPanel(quake);
        return;
      }

      const latestShake = shakeProducts[0];
      const contents = latestShake.contents || {};
      const contEntry =
        contents["download/cont_mmi.json"] ||
        Object.values(contents).find((c) => c.url && c.url.endsWith("cont_mmi.json"));

      let layer = null;
      if (contEntry && contEntry.url) {
        const smRes = await fetch(contEntry.url);
        if (smRes.ok) {
          const geojson = await smRes.json();
          layer = L.geoJSON(geojson, {
            style: (feature) => {
              const val = Number(feature?.properties?.value || 0);
              let color = "#3b82f6";
              if (val >= 7.5) color = "#ef4444";
              else if (val >= 6.0) color = "#f97316";
              else if (val >= 4.5) color = "#eab308";
              else if (val >= 3.0) color = "#06b6d4";
              return { color, weight: 2, opacity: 0.9, dashArray: "5, 4" };
            },
            onEachFeature: (feature, lyr) => {
              const val = feature?.properties?.value;
              lyr.bindTooltip(`ShakeMap 公式MMI等値線: ${val ?? "-"}`);
            },
          });
        }
      }

      state.shakeMapCache.set(quake.id, {
        status: layer ? "available" : "metadata_only",
        layer,
        info: {
          maxMmi: latestShake.properties?.maxmmi ?? quake.mmi,
          source: latestShake.source || "USGS ShakeMap",
        },
      });

      renderActiveShakeMapLayer();
      if (state.selectedId === quake.id) renderDetailPanel(quake);
    } catch (err) {
      console.warn("ShakeMap fetch failed:", err);
      state.shakeMapCache.set(quake.id, { status: "error", layer: null, info: null });
      if (state.selectedId === quake.id) renderDetailPanel(quake);
    }
  }

  function renderActiveShakeMapLayer() {
    shakeMapLayerGroup.clearLayers();
    if (!state.showShakeMap || !state.selectedId) return;
    const cached = state.shakeMapCache.get(state.selectedId);
    if (cached && cached.layer) {
      shakeMapLayerGroup.addLayer(cached.layer);
    }
  }

  // ==========================================
  // UI レンダリング（一覧・詳細）
  // ==========================================

  function getFilteredQuakes() {
    return Array.from(state.quakes.values())
      .filter((q) => q.mag >= state.minMag && q.mag <= state.maxMag)
      .sort((a, b) => b.time - a.time);
  }

  function renderQuakeList() {
    const list = getFilteredQuakes();
    el.quakeCount.textContent = String(list.length);

    if (list.length === 0) {
      el.quakeList.innerHTML = `<li class="empty-state">条件に一致する地震はありません。</li>`;
      return;
    }

    el.quakeList.innerHTML = "";
    for (const q of list) {
      const li = document.createElement("li");
      li.className = "quake-item" + (q.id === state.selectedId ? " selected" : "");
      li.innerHTML = `
        <div class="mag-badge" style="background:${getMagColor(q.mag)}">M${q.mag.toFixed(1)}</div>
        <div class="quake-meta">
          <div class="quake-place" title="${escapeHtml(q.place)}">${escapeHtml(q.place)}</div>
          <div class="quake-sub">${formatTimeLocal(q.time)} | 深さ ${q.depth.toFixed(1)} km</div>
        </div>
      `;
      li.addEventListener("click", () => selectQuake(q.id, true));
      el.quakeList.appendChild(li);
    }
  }

  function selectQuake(id, panToMap = false) {
    state.selectedId = id;
    const quake = state.quakes.get(id);
    if (!quake) return;

    renderQuakeList();
    renderDetailPanel(quake);
    fetchShakeMapForQuake(quake);
    renderActiveShakeMapLayer();

    if (panToMap) {
      map.setView([quake.lat, quake.lon], Math.max(map.getZoom(), 5), { animate: true });
      el.leftPanel.classList.remove("open");
      setTimeout(() => map.invalidateSize(), 260);
    }
  }

  function renderDetailPanel(q) {
    const elapsedSec = Math.max(0, (state.simTimeMs - q.time) / 1000);
    const pRadKm = calcSurfaceWaveRadiusKm(elapsedSec, q.depth, state.pSpeed);
    const sRadKm = calcSurfaceWaveRadiusKm(elapsedSec, q.depth, state.sSpeed);

    const shake = state.shakeMapCache.get(q.id);
    let shakeBadgeHtml = `<span class="data-tag tag-missing">確認中</span>`;
    if (shake?.status === "available") {
      shakeBadgeHtml = `<span class="data-tag tag-measured">ShakeMap等値線あり</span>`;
    } else if (shake?.status === "metadata_only") {
      shakeBadgeHtml = `<span class="data-tag tag-measured">ShakeMap情報あり(等値線なし)</span>`;
    } else if (shake?.status === "none") {
      shakeBadgeHtml = `<span class="data-tag tag-missing">ShakeMapなし</span>`;
    } else if (shake?.status === "error") {
      shakeBadgeHtml = `<span class="data-tag tag-missing">取得失敗</span>`;
    }

    const distSamples = [50, 100, 200, 500, 1000];
    const arrivalRows = distSamples
      .map((km) => {
        const tp = calcArrivalTimeSec(km, q.depth, state.pSpeed);
        const ts = calcArrivalTimeSec(km, q.depth, state.sSpeed);
        const estI = Math.max(1, estimateMMI(q.mag, Math.sqrt(km * km + q.depth * q.depth)));
        return `
          <tr>
            <td>${km} km</td>
            <td>${tp.toFixed(1)}s</td>
            <td>${ts.toFixed(1)}s</td>
            <td>${estI.toFixed(1)}</td>
          </tr>
        `;
      })
      .join("");

    el.detailContent.innerHTML = `
      <div class="detail-card">
        <div class="detail-title">${escapeHtml(q.place)}</div>
        <div class="kv-grid">
          <div class="kv-item">
            <span class="kv-label">マグニチュード</span>
            <span class="kv-value" style="color:${getMagColor(q.mag)}">M ${q.mag.toFixed(1)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">震源の深さ</span>
            <span class="kv-value">${q.depth.toFixed(1)} km</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">緯度 / 経度</span>
            <span class="kv-value">${q.lat.toFixed(3)}, ${q.lon.toFixed(3)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">種類 / ID</span>
            <span class="kv-value">${escapeHtml(q.type)} / ${escapeHtml(q.id)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">発生時刻 (UTC)</span>
            <span class="kv-value">${formatTimeUTC(q.time)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">シミュレーション経過時間</span>
            <span class="kv-value">${elapsedSec.toFixed(1)} 秒</span>
          </div>
        </div>
      </div>

      <div class="detail-card">
        <h3>観測値・ShakeMap 状況</h3>
        <div class="kv-grid">
          <div class="kv-item">
            <span class="kv-label">最大震度 (ShakeMap MMI)</span>
            <span class="kv-value">${q.mmi !== null ? q.mmi.toFixed(1) : "データなし"}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">体感最大震度 (CDI)</span>
            <span class="kv-value">${q.cdi !== null ? q.cdi.toFixed(1) : "データなし"}</span>
          </div>
        </div>
        <div style="margin-top:8px; font-size:11px;">
          状態: ${shakeBadgeHtml}
          <br/><span style="color:var(--text-muted)">※ データが存在しない地域は実測値ではなく、物理モデル推定値のみ表示します。</span>
        </div>
      </div>

      <div class="detail-card">
        <h3>現在の波面半径 <span class="data-tag tag-estimated">推定</span></h3>
        <div class="kv-grid">
          <div class="kv-item">
            <span class="kv-label">P波地表半径 (${state.pSpeed} km/s)</span>
            <span class="kv-value" style="color:var(--p-wave)">${pRadKm.toFixed(1)} km</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">S波地表半径 (${state.sSpeed} km/s)</span>
            <span class="kv-value" style="color:var(--s-wave)">${sRadKm.toFixed(1)} km</span>
          </div>
        </div>
      </div>

      <div class="detail-card">
        <h3>距離別 到達予測・推定揺れ <span class="data-tag tag-estimated">推定</span></h3>
        <table class="arrival-table">
          <thead>
            <tr>
              <th>震央距離</th>
              <th>P波到達</th>
              <th>S波到達</th>
              <th>推定MMI</th>
            </tr>
          </thead>
          <tbody>${arrivalRows}</tbody>
        </table>
      </div>
    `;
  }

  // ==========================================
  // 地図上の地震マーカー & 波面アニメーション
  // ==========================================

  function syncMapLayers() {
    const filteredIds = new Set(getFilteredQuakes().map((q) => q.id));

    for (const [id, layers] of quakeLayers.entries()) {
      if (!filteredIds.has(id)) {
        markerLayerGroup.removeLayer(layers.marker);
        waveLayerGroup.removeLayer(layers.pCircle);
        waveLayerGroup.removeLayer(layers.sCircle);
        layers.intensityCircles.forEach((c) => intensityLayerGroup.removeLayer(c));
        quakeLayers.delete(id);
      }
    }

    for (const q of getFilteredQuakes()) {
      if (quakeLayers.has(q.id)) continue;

      const marker = L.circleMarker([q.lat, q.lon], {
        radius: Math.max(4, Math.min(18, q.mag * 2.4)),
        fillColor: getMagColor(q.mag),
        color: "#ffffff",
        weight: 1.2,
        fillOpacity: 0.88,
      }).bindTooltip(`M${q.mag.toFixed(1)} - ${q.place}<br>深さ: ${q.depth.toFixed(1)} km`, {
        direction: "top",
      });

      marker.on("click", () => selectQuake(q.id, false));
      markerLayerGroup.addLayer(marker);

      const pCircle = L.circle([q.lat, q.lon], {
        radius: 0,
        color: "#38bdf8",
        weight: 2,
        fill: false,
        opacity: 0.85,
        interactive: false,
      });
      const sCircle = L.circle([q.lat, q.lon], {
        radius: 0,
        color: "#fb7185",
        weight: 2.5,
        fillColor: "#fb7185",
        fillOpacity: 0.08,
        opacity: 0.95,
        interactive: false,
      });

      waveLayerGroup.addLayer(pCircle);
      waveLayerGroup.addLayer(sCircle);

      const intensityCircles = INTENSITY_BANDS.map((band) => {
        const c = L.circle([q.lat, q.lon], {
          radius: 0,
          color: band.color,
          weight: 0.8,
          fillColor: band.color,
          fillOpacity: band.opacity,
          interactive: false,
        });
        intensityLayerGroup.addLayer(c);
        return c;
      });

      quakeLayers.set(q.id, { marker, pCircle, sCircle, intensityCircles });
    }
  }

  function updateWaveAnimation() {
    const nowSim = state.simTimeMs;

    for (const [id, layers] of quakeLayers.entries()) {
      const q = state.quakes.get(id);
      if (!q) continue;

      const elapsedSec = (nowSim - q.time) / 1000;
      const isSelected = id === state.selectedId;

      layers.marker.setStyle({
        weight: isSelected ? 3 : 1.2,
        color: isSelected ? "#58a6ff" : "#ffffff",
        opacity: elapsedSec >= 0 ? 1 : 0.25,
        fillOpacity: elapsedSec >= 0 ? 0.88 : 0.15,
      });

      if (elapsedSec < 0) {
        layers.pCircle.setRadius(0);
        layers.sCircle.setRadius(0);
        layers.intensityCircles.forEach((c) => c.setRadius(0));
        continue;
      }

      const isRecentWave = elapsedSec <= 1200 || isSelected;
      const pRadiusM =
        state.showPWave && isRecentWave
          ? calcSurfaceWaveRadiusKm(elapsedSec, q.depth, state.pSpeed) * 1000
          : 0;
      const sRadiusM =
        state.showSWave && isRecentWave
          ? calcSurfaceWaveRadiusKm(elapsedSec, q.depth, state.sSpeed) * 1000
          : 0;

      layers.pCircle.setRadius(Math.min(pRadiusM, 20000000));
      layers.sCircle.setRadius(Math.min(sRadiusM, 20000000));

      if (state.showIntensity && sRadiusM > 0) {
        INTENSITY_BANDS.forEach((band, idx) => {
          const maxBandRadiusM = calcRadiusForTargetMMIKm(q.mag, q.depth, band.mmi) * 1000;
          const currentBandRadiusM = Math.min(maxBandRadiusM, sRadiusM);
          layers.intensityCircles[idx].setRadius(currentBandRadiusM);
        });
      } else {
        layers.intensityCircles.forEach((c) => c.setRadius(0));
      }
    }
  }

  // ==========================================
  // タイムライン & アニメーションループ
  // ==========================================

  function updateTimelineUI() {
    const maxSec = state.historyWindowMin * 60;
    const nowMs = Date.now();
    const offsetSec = Math.max(0, Math.min(maxSec, maxSec - (nowMs - state.simTimeMs) / 1000));

    el.timeSlider.max = String(maxSec);
    el.timeSlider.value = String(Math.round(offsetSec));
    el.timelineMin.textContent = `-${state.historyWindowMin}分`;

    const behindSec = Math.max(0, Math.round((nowMs - state.simTimeMs) / 1000));
    el.timelineCurrent.textContent = behindSec <= 2 ? "現在" : `-${behindSec}s`;
    el.simClock.textContent = formatTimeUTC(state.simTimeMs);
  }

  let detailRefreshCounter = 0;

  function animationLoop(nowPerf) {
    const dtSec = (nowPerf - state.lastFrameTime) / 1000;
    state.lastFrameTime = nowPerf;

    if (state.isPlaying) {
      state.simTimeMs += dtSec * state.playbackSpeed * 1000;
      const realNow = Date.now();
      if (state.simTimeMs > realNow) {
        state.simTimeMs = realNow;
      }
    }

    updateWaveAnimation();
    updateTimelineUI();

    detailRefreshCounter++;
    if (detailRefreshCounter % 10 === 0 && state.selectedId && state.quakes.has(state.selectedId)) {
      renderDetailPanel(state.quakes.get(state.selectedId));
    }

    requestAnimationFrame(animationLoop);
  }

  // ==========================================
  // イベントリスナー
  // ==========================================

  function restartAutoRefresh() {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(fetchEarthquakes, state.refreshIntervalSec * 1000);
  }

  el.tileLayerSelect.addEventListener("change", () => {
    clearError();
    switchTileLayer(el.tileLayerSelect.value, false);
  });

  el.feedSelect.addEventListener("change", () => {
    state.feedUrl = el.feedSelect.value;
    state.quakes.clear();
    syncMapLayers();
    fetchEarthquakes();
  });

  el.refreshBtn.addEventListener("click", () => {
    fetchEarthquakes();
  });

  el.closeErrorBtn.addEventListener("click", clearError);

  el.minMagInput.addEventListener("input", () => {
    state.minMag = Number(el.minMagInput.value);
    el.minMagVal.textContent = state.minMag.toFixed(1);
    renderQuakeList();
    syncMapLayers();
  });

  el.maxMagInput.addEventListener("input", () => {
    state.maxMag = Number(el.maxMagInput.value);
    el.maxMagVal.textContent = state.maxMag.toFixed(1);
    renderQuakeList();
    syncMapLayers();
  });

  el.showPWave.addEventListener("change", () => (state.showPWave = el.showPWave.checked));
  el.showSWave.addEventListener("change", () => (state.showSWave = el.showSWave.checked));
  el.showIntensity.addEventListener("change", () => (state.showIntensity = el.showIntensity.checked));
  el.showShakeMap.addEventListener("change", () => {
    state.showShakeMap = el.showShakeMap.checked;
    renderActiveShakeMapLayer();
  });

  el.playPauseBtn.addEventListener("click", () => {
    state.isPlaying = !state.isPlaying;
    el.playPauseBtn.textContent = state.isPlaying ? "一時停止" : "再生";
  });

  el.resetBtn.addEventListener("click", () => {
    if (state.selectedId && state.quakes.has(state.selectedId)) {
      state.simTimeMs = state.quakes.get(state.selectedId).time;
    } else {
      state.simTimeMs = Date.now() - state.historyWindowMin * 60 * 1000;
    }
    state.isPlaying = true;
    el.playPauseBtn.textContent = "一時停止";
  });

  el.speedSelect.addEventListener("change", () => {
    state.playbackSpeed = Number(el.speedSelect.value);
  });

  el.timeSlider.addEventListener("input", () => {
    const maxSec = state.historyWindowMin * 60;
    const valSec = Number(el.timeSlider.value);
    state.simTimeMs = Date.now() - (maxSec - valSec) * 1000;
    updateWaveAnimation();
  });

  // 設定モーダル
  el.settingsBtn.addEventListener("click", () => {
    el.pSpeedInput.value = state.pSpeed;
    el.sSpeedInput.value = state.sSpeed;
    el.refreshIntervalInput.value = state.refreshIntervalSec;
    el.historyWindowInput.value = state.historyWindowMin;
    el.settingsModal.classList.remove("hidden");
  });

  el.closeSettingsBtn.addEventListener("click", () => el.settingsModal.classList.add("hidden"));

  el.saveSettingsBtn.addEventListener("click", () => {
    const p = Number(el.pSpeedInput.value);
    const s = Number(el.sSpeedInput.value);
    const interval = Number(el.refreshIntervalInput.value);
    const history = Number(el.historyWindowInput.value);

    if (p > s && s > 0) {
      state.pSpeed = p;
      state.sSpeed = s;
    } else {
      showError("P波速度はS波速度より大きい値を指定してください。");
    }
    if (interval >= 15) {
      state.refreshIntervalSec = interval;
      restartAutoRefresh();
    }
    if (history >= 10) {
      state.historyWindowMin = history;
    }

    el.waveModeBadge.textContent = `P波: ${state.pSpeed.toFixed(1)} km/s | S波: ${state.sSpeed.toFixed(1)} km/s`;
    el.settingsModal.classList.add("hidden");
    if (state.selectedId && state.quakes.has(state.selectedId)) {
      renderDetailPanel(state.quakes.get(state.selectedId));
    }
  });

  // モバイルドロワー切替
  el.toggleLeftBtn.addEventListener("click", () => {
    el.leftPanel.classList.toggle("open");
    el.rightPanel.classList.remove("open");
    setTimeout(() => map.invalidateSize(), 260);
  });

  el.toggleRightBtn.addEventListener("click", () => {
    el.rightPanel.classList.toggle("open");
    el.leftPanel.classList.remove("open");
    setTimeout(() => map.invalidateSize(), 260);
  });

  // ==========================================
  // 起動処理
  // ==========================================
  fetchEarthquakes();
  restartAutoRefresh();
  requestAnimationFrame(animationLoop);
});