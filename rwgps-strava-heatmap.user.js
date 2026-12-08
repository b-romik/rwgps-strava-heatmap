// ==UserScript==
// @name         Strava Heatmaps for RideWithGPS
// @namespace    local.rwgps.strava.heatmap
// @version      1.0.4
// @description  Two independently configurable Strava heatmap layers on RWGPS
// @match        https://ridewithgps.com/*
// @run-at       document-start
// @sandbox      raw
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      content-a.strava.com
// ==/UserScript==

(() => {
    'use strict';

    const VERSION = '1.0.4';
    const BASE = 'https://content-a.strava.com/identified/globalheat';
    const TILE_SIZE = 256;
    const NATIVE_ZOOM = 15;
    const CACHE_LIMIT = 1600;
    const MAX_CONCURRENT_REQUESTS = 20;
    const MAP_RENDER_DEBOUNCE = 160;
    const ZOOM_POLL_INTERVAL = 250;

    const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    const ACTIVITY_OPTIONS = {
        cycling: [
            ['all', 'All activities'],
            ['ride', 'All cycling'],
            ['sport_MountainBikeRide', 'Mountain biking'],
            ['sport_GravelRide', 'Gravel riding'],
            ['sport_Ride', 'Road cycling']
        ],
        running: [
            ['all', 'All activities'],
            ['run', 'All running'],
            ['sport_TrailRun', 'Trail running']
        ]
    };

    const COLOR_OPTIONS = [
        ['purple', 'Purple'],
        ['orange', 'Orange'],
        ['bluered', 'Blue / Red'],
        ['blue', 'Blue'],
        ['hot', 'Hot'],
        ['gray', 'Gray']
    ];

    const HEATMAPS = [
        {
            id: 'cycling',
            name: 'Cycling heatmap',
            activityOptions: ACTIVITY_OPTIONS.cycling,
            activity: 'ride',
            color: 'purple',
            enabled: false
        },
        {
            id: 'running',
            name: 'Running heatmap',
            activityOptions: ACTIVITY_OPTIONS.running,
            activity: 'run',
            color: 'hot',
            enabled: false
        }
    ];

    const layerOrder = ['running', 'cycling'];

    const state = {
        map: null,
        layers: [],
        googleTileImages: new Set(),

        mapLibreMap: null,
        mapLibreTiles: new Map(),
        mapLibreFrame: 0,
        mapLibreRenderTimer: 0,
        mapLibreOrderFrame: 0,
        mapLibreGeneration: 0,
        mapLibreRenderSequence: 0,
        mapLibreLastSignature: '',
        mapLibreLastObservedZoom: null,
        mapLibreLastObservedTileZoom: null,
        mapLibreLastObservedViewport: '',

        opacity: 0.75,
        minimized: true,

        cache: new Map(),
        pending: new Map(),
        requestQueue: [],
        activeRequests: 0,
        queueSequence: 0,
        queuePumpScheduled: false,
        missing: new Set(),

        loaded: 0,
        failed: 0,
        requested: 0,
        fallbacks: 0,

        panel: null,
        statusEl: null,
        statsEl: null
    };

    const getConfig = id => HEATMAPS.find(h => h.id === id);
    const isEnabled = () => HEATMAPS.some(h => h.enabled);

    function status(message) {
        if (state.statusEl) state.statusEl.textContent = message;
    }

    function stats() {
        if (!state.statsEl) return;

        state.statsEl.textContent =
            `Tiles: ${state.loaded} loaded, ${state.failed} failed | ` +
            `Fallbacks: ${state.fallbacks} | Cache: ${state.cache.size}`;
    }

    function colorSwatch(color) {
        return ({
            purple: '#a855f7',
            orange: '#ff8a24',
            bluered: '#397dce',
            blue: '#3288dc',
            hot: '#ff3d65',
            gray: '#aaa'
        })[color] || '#aaa';
    }

    function optionsHTML(options, selected) {
        return options.map(([value, label]) =>
            `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`
        ).join('');
    }

    // ------------------------------------------------------------
    // CONTROL PANEL
    // ------------------------------------------------------------

    function makePanel() {
        if (state.panel || !document.body) return;

        const p = document.createElement('div');
        p.id = 'rwgps-strava-heatmap-panel';

        p.style.cssText = `
            position:fixed;bottom:90px;left:5px;top:auto;right:auto;
            z-index:999999;width:270px;box-sizing:border-box;padding:0;
            background:rgba(25,29,35,.97);color:white;
            font:13px Arial,sans-serif;border:1px solid #555;
            border-radius:8px;box-shadow:0 3px 14px #0006;overflow:hidden;
        `;

        p.innerHTML = `
            <div id="sh-header" style="
                display:flex;align-items:center;justify-content:space-between;
                gap:8px;padding:10px;cursor:move;user-select:none;
                background:rgba(255,255,255,.06);touch-action:none
            ">
                <span style="font-weight:bold;white-space:nowrap">
                    Strava Heatmaps
                    <span style="color:#aaa;font-size:10px;font-weight:normal">
                        v${VERSION}
                    </span>
                </span>

                <label title="Enable or disable both heatmaps"
                    style="display:flex;align-items:center;gap:4px;
                    white-space:nowrap;cursor:pointer;font-size:11px">
                    <input id="sh-enabled" type="checkbox"
                        style="margin:0;cursor:pointer">
                    <span>All</span>
                </label>

                <button id="sh-minimize" type="button"
                    title="Restore panel" aria-label="Restore panel"
                    style="flex:0 0 25px;width:25px;height:23px;padding:0;
                    border:1px solid #666;border-radius:4px;
                    background:#383e46;color:white;font-size:17px;
                    line-height:18px;cursor:pointer">+</button>
            </div>

            <div id="sh-panel-content" style="display:none;padding:10px 12px 12px">
                ${HEATMAPS.map(h => `
                    <div class="sh-layer" data-layer="${h.id}" style="
                        padding:9px 9px 10px;margin-bottom:9px;
                        border:1px solid #505761;border-radius:6px;
                        background:rgba(255,255,255,.035)
                    ">
                        <div style="display:flex;align-items:center;
                            justify-content:space-between;gap:8px;margin-bottom:9px">
                            <label style="display:flex;align-items:center;
                                gap:7px;cursor:pointer;font-weight:bold">
                                <input class="sh-layer-enabled"
                                    data-layer="${h.id}" type="checkbox"
                                    style="margin:0;cursor:pointer">
                                <span>${h.name}</span>
                                <span class="sh-top-note" data-layer="${h.id}"
                                    style="display:none;color:#ffc66d;
                                    font-size:10px;font-weight:normal">(on top)</span>
                            </label>
                            <span class="sh-layer-swatch" data-layer="${h.id}"
                                style="width:13px;height:13px;border-radius:50%;
                                background:${colorSwatch(h.color)}"></span>
                        </div>

                        <label style="display:block;font-size:11px;
                            color:#bbb;margin-bottom:4px">Sport type</label>
                        <select class="sh-activity" data-layer="${h.id}"
                            style="width:100%;box-sizing:border-box;padding:5px 6px;
                            margin-bottom:8px;background:#343a43;color:white;
                            border:1px solid #626a75;border-radius:4px;font-size:12px">
                            ${optionsHTML(h.activityOptions, h.activity)}
                        </select>

                        <label style="display:block;font-size:11px;
                            color:#bbb;margin-bottom:4px">Heatmap colour</label>
                        <select class="sh-color" data-layer="${h.id}"
                            style="width:100%;box-sizing:border-box;padding:5px 6px;
                            background:#343a43;color:white;
                            border:1px solid #626a75;border-radius:4px;font-size:12px">
                            ${optionsHTML(COLOR_OPTIONS, h.color)}
                        </select>
                    </div>
                `).join('')}

                <label for="sh-opacity" style="display:block;margin:10px 0 5px">
                    Opacity: <span id="sh-opacity-value">75%</span>
                </label>
                <input id="sh-opacity" type="range" min="10" max="100" value="75"
                    style="width:100%;margin:0 0 10px">

                <div id="sh-status" style="font-size:11px;color:#ffc66d;
                    line-height:1.5;overflow-wrap:anywhere">Heatmaps are off</div>
                <div id="sh-stats" style="margin-top:6px;color:#aaa;font-size:10px"></div>
            </div>
        `;

        document.body.appendChild(p);

        state.panel = p;
        state.statusEl = p.querySelector('#sh-status');
        state.statsEl = p.querySelector('#sh-stats');

        const master = p.querySelector('#sh-enabled');

        function syncMaster() {
            const count = HEATMAPS.filter(h => h.enabled).length;
            master.checked = count === HEATMAPS.length;
            master.indeterminate = count > 0 && count < HEATMAPS.length;
        }

        function refreshStatus() {
            const active = HEATMAPS.filter(h => h.enabled);

            status(active.length
                ? 'Active: ' + active.map(h =>
                    `${h.name} (${h.activity} / ${h.color})`
                ).join(' + ')
                : 'All heatmaps are off');
        }

        function updateTopNote() {
            const both = HEATMAPS.every(h => h.enabled);
            const topId = [...layerOrder].reverse()
                .find(id => getConfig(id)?.enabled);

            p.querySelectorAll('.sh-top-note').forEach(note => {
                note.style.display =
                    both && note.dataset.layer === topId ? 'inline' : 'none';
            });
        }

        function updateSwatch(id) {
            const config = getConfig(id);
            const swatch = p.querySelector(
                `.sh-layer-swatch[data-layer="${id}"]`
            );

            if (swatch && config) {
                swatch.style.background = colorSwatch(config.color);
            }
        }

        function setLayerEnabled(id, enabled) {
            const config = getConfig(id);
            if (!config) return;

            const wasEnabled = config.enabled;
            config.enabled = enabled;

            if (enabled && !wasEnabled) {
                const index = layerOrder.indexOf(id);
                if (index !== -1) layerOrder.splice(index, 1);
                layerOrder.push(id);
            }

            const checkbox = p.querySelector(
                `.sh-layer-enabled[data-layer="${id}"]`
            );

            if (checkbox) checkbox.checked = enabled;

            state.mapLibreLastSignature = '';

            if (!enabled) removeMapLibreLayerTiles(id);

            if (state.map && isEnabled()) attachLayers();

            if (state.mapLibreMap && isEnabled()) {
                scheduleMapLibreRender(true);
            }

            if (!isEnabled()) removeLayers();

            updateGoogleLayerOrder();
            scheduleMapLibreLayerOrder();
            syncMaster();
            updateTopNote();
            refreshStatus();
        }

        function setAllLayersEnabled(enabled) {
            HEATMAPS.forEach(config => {
                config.enabled = enabled;

                const checkbox = p.querySelector(
                    `.sh-layer-enabled[data-layer="${config.id}"]`
                );

                if (checkbox) checkbox.checked = enabled;
            });

            state.mapLibreLastSignature = '';

            if (enabled) {
                if (state.map) attachLayers();
                if (state.mapLibreMap) scheduleMapLibreRender(true);
            } else {
                removeLayers();
            }

            updateGoogleLayerOrder();
            scheduleMapLibreLayerOrder();
            syncMaster();
            updateTopNote();
            refreshStatus();
        }

        master.addEventListener('change', e => {
            setAllLayersEnabled(e.target.checked);
        });

        p.querySelectorAll('.sh-layer-enabled').forEach(el => {
            el.addEventListener('change', e => {
                setLayerEnabled(e.target.dataset.layer, e.target.checked);
            });
        });

        p.querySelectorAll('.sh-activity').forEach(el => {
            el.addEventListener('change', e => {
                const id = e.target.dataset.layer;
                const config = getConfig(id);
                if (!config) return;

                config.activity = e.target.value;
                refreshLayer(id);
                refreshStatus();
            });
        });

        p.querySelectorAll('.sh-color').forEach(el => {
            el.addEventListener('change', e => {
                const id = e.target.dataset.layer;
                const config = getConfig(id);
                if (!config) return;

                config.color = e.target.value;
                updateSwatch(id);
                refreshLayer(id);
                refreshStatus();
            });
        });

        p.querySelector('#sh-opacity').addEventListener('input', e => {
            state.opacity = Number(e.target.value) / 100;

            p.querySelector('#sh-opacity-value').textContent =
                e.target.value + '%';

            applyOpacity();
        });

        const content = p.querySelector('#sh-panel-content');
        const minimize = p.querySelector('#sh-minimize');

        minimize.addEventListener('click', () => {
            const bottom = p.getBoundingClientRect().bottom;

            state.minimized = !state.minimized;
            content.style.display = state.minimized ? 'none' : 'block';

            minimize.textContent = state.minimized ? '+' : '−';
            minimize.title = state.minimized ? 'Restore panel' : 'Minimize panel';
            minimize.setAttribute('aria-label', minimize.title);

            p.style.setProperty(
                'top', `${bottom - p.offsetHeight}px`, 'important'
            );

            p.style.setProperty('bottom', 'auto', 'important');
        });

        const header = p.querySelector('#sh-header');
        let drag = null;

        header.addEventListener('pointerdown', e => {
            if (e.target.closest('button, input, label')) return;
            if (e.button !== undefined && e.button !== 0) return;

            const rect = p.getBoundingClientRect();

            p.style.setProperty('left', `${rect.left}px`, 'important');
            p.style.setProperty('top', `${rect.top}px`, 'important');
            p.style.setProperty('bottom', 'auto', 'important');

            drag = {
                pointerId: e.pointerId,
                x: e.clientX - rect.left,
                y: e.clientY - rect.top
            };

            header.style.cursor = 'grabbing';

            try {
                header.setPointerCapture(e.pointerId);
            } catch (_) {}

            e.preventDefault();
        });

        header.addEventListener('pointermove', e => {
            if (!drag || e.pointerId !== drag.pointerId) return;

            const left = Math.max(0, Math.min(
                window.innerWidth - p.offsetWidth,
                e.clientX - drag.x
            ));

            const top = Math.max(0, Math.min(
                window.innerHeight - p.offsetHeight,
                e.clientY - drag.y
            ));

            p.style.setProperty('left', `${left}px`, 'important');
            p.style.setProperty('top', `${top}px`, 'important');
        });

        const stopDrag = e => {
            if (!drag || (e.pointerId !== undefined &&
                e.pointerId !== drag.pointerId)) return;

            drag = null;
            header.style.cursor = 'move';
        };

        header.addEventListener('pointerup', stopDrag);
        header.addEventListener('pointercancel', stopDrag);

        window.addEventListener('resize', () => {
            const rect = p.getBoundingClientRect();

            p.style.setProperty(
                'left',
                `${Math.max(0, Math.min(
                    window.innerWidth - p.offsetWidth, rect.left
                ))}px`,
                'important'
            );

            p.style.setProperty(
                'top',
                `${Math.max(0, Math.min(
                    window.innerHeight - p.offsetHeight, rect.top
                ))}px`,
                'important'
            );

            p.style.setProperty('bottom', 'auto', 'important');
        });

        syncMaster();
        updateTopNote();
        stats();
    }

    function ensurePanel() {
        if (document.body) {
            makePanel();
            return;
        }

        const observer = new MutationObserver(() => {
            if (!document.body) return;
            makePanel();
            observer.disconnect();
        });

        observer.observe(document.documentElement, {
            childList: true,
            subtree: true
        });
    }

    // ------------------------------------------------------------
    // TILE CACHE AND REQUEST QUEUE
    // ------------------------------------------------------------

    function tileURL(activity, color, z, x, y) {
        return `${BASE}/${activity}/${color}/${z}/${x}/${y}.png?v=19`;
    }

    function tileKey(activity, color, z, x, y) {
        return `${activity}/${color}/${z}/${x}/${y}`;
    }

    function isMapLibreUrlInUse(url) {
        for (const tile of state.mapLibreTiles.values()) {
            if (tile.url === url) return true;
        }
        return false;
    }

    function revokeIfUnused(url) {
        if (!url) return;
        if (state.cacheHasUrl?.(url)) return;
        if (isMapLibreUrlInUse(url)) return;

        try {
            URL.revokeObjectURL(url);
        } catch (_) {}
    }

    function cachePut(key, url) {
        if (state.cache.has(key)) {
            const oldUrl = state.cache.get(key);
            state.cache.delete(key);
            revokeIfUnused(oldUrl);
        }

        state.cache.set(key, url);

        while (state.cache.size > CACHE_LIMIT) {
            const oldest = state.cache.keys().next().value;
            const oldUrl = state.cache.get(oldest);

            state.cache.delete(oldest);
            revokeIfUnused(oldUrl);
        }
    }

    state.cacheHasUrl = url => {
        for (const cachedUrl of state.cache.values()) {
            if (cachedUrl === url) return true;
        }
        return false;
    };

    /*
     * Remove obsolete queued MapLibre-only requests.
     *
     * A request is kept if it has any non-MapLibre subscriber (for example,
     * a Google Maps tile) or a subscriber belonging to the current render.
     * In-flight requests are deliberately not cancelled.
     */
    function pruneStaleMapLibreQueue(currentRenderSequence) {
        const retainedQueue = [];

        for (const task of state.requestQueue) {
            const callbacks = state.pending.get(task.key);

            if (!callbacks || !callbacks.length) {
                state.pending.delete(task.key);
                continue;
            }

            const retainedCallbacks = callbacks.filter(callback => {
                const sequence = callback.__shMapLibreRenderSequence;

                if (sequence === undefined) return true;

                return sequence === currentRenderSequence;
            });

            if (!retainedCallbacks.length) {
                state.pending.delete(task.key);
                continue;
            }

            if (retainedCallbacks.length !== callbacks.length) {
                state.pending.set(task.key, retainedCallbacks);
            }

            retainedQueue.push(task);
        }

        state.requestQueue = retainedQueue;
    }

    function fetchExact(activity, color, z, x, y, callback, priority = 1000) {
        const key = tileKey(activity, color, z, x, y);

        if (state.cache.has(key)) {
            const cached = state.cache.get(key);
            state.cache.delete(key);
            state.cache.set(key, cached);
            callback(cached, false);
            return;
        }

        if (state.missing.has(key)) {
            callback(null, true);
            return;
        }

        if (state.pending.has(key)) {
            const callbacks = state.pending.get(key);
            callbacks.push(callback);

            const queued = state.requestQueue.find(task => task.key === key);

            if (queued) {
                const mapLibreOnly = callbacks.every(
                    fn => fn.__shMapLibreRenderSequence !== undefined
                );

                queued.priority = mapLibreOnly
                    ? priority
                    : Math.min(queued.priority, priority);
            }

            return;
        }

        state.pending.set(key, [callback]);

        state.requestQueue.push({
            key,
            activity,
            color,
            z,
            x,
            y,
            priority,
            sequence: state.queueSequence++
        });

        state.requested++;
        stats();
        scheduleRequestPump();
    }

    function scheduleRequestPump() {
        if (state.queuePumpScheduled) return;

        state.queuePumpScheduled = true;

        Promise.resolve().then(() => {
            state.queuePumpScheduled = false;
            pumpRequestQueue();
        });
    }

    function pumpRequestQueue() {
        while (
            state.activeRequests < MAX_CONCURRENT_REQUESTS &&
            state.requestQueue.length
        ) {
            state.requestQueue.sort((a, b) =>
                a.priority - b.priority || a.sequence - b.sequence
            );

            const task = state.requestQueue.shift();
            if (!state.pending.has(task.key)) continue;

            state.activeRequests++;

            let finished = false;

            const finish = (url, missing, errorMessage = '') => {
                if (finished) {
                    if (url) revokeIfUnused(url);
                    return;
                }

                finished = true;

                const callbacks = state.pending.get(task.key) || [];
                state.pending.delete(task.key);

                if (url) {
                    cachePut(task.key, url);
                    state.loaded++;
                } else if (missing) {
                    state.missing.add(task.key);
                } else {
                    state.failed++;
                }

                callbacks.forEach(fn => {
                    try {
                        fn(url, missing);
                    } catch (error) {
                        console.error('[Strava Heatmap] Tile callback error', error);
                    }
                });

                if (errorMessage) status(errorMessage);

                stats();

                state.activeRequests = Math.max(0, state.activeRequests - 1);
                pumpRequestQueue();
            };

            try {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: tileURL(
                        task.activity,
                        task.color,
                        task.z,
                        task.x,
                        task.y
                    ),
                    responseType: 'blob',
                    timeout: 20000,
                    anonymous: false,

                    onload(response) {
                        const blob = response.response;
                        const valid = blob &&
                            typeof blob.size === 'number' &&
                            blob.size > 0;

                        if (response.status === 200 && valid) {
                            finish(URL.createObjectURL(blob), false);
                        } else if (response.status === 404) {
                            finish(null, true);
                        } else {
                            finish(
                                null,
                                false,
                                `Tile request failed: HTTP ${response.status}`
                            );
                        }
                    },

                    onerror() {
                        finish(null, false, 'Tile network error');
                    },

                    ontimeout() {
                        finish(null, false, 'Tile request timed out');
                    }
                });
            } catch (error) {
                finish(
                    null,
                    false,
                    `Tile request error: ${error?.message || error}`
                );
            }
        }
    }

    function fetchWithFallback(
        activity, color, z, x, y, callback, priority = 1000
    ) {
        function attempt(currentZ, currentX, currentY) {
            fetchExact(
                activity,
                color,
                currentZ,
                currentX,
                currentY,
                (url, missing) => {
                    if (url) {
                        if (currentZ < z) state.fallbacks++;

                        callback({
                            url,
                            z: currentZ
                        });

                        stats();
                    } else if (missing && currentZ > 0) {
                        attempt(
                            currentZ - 1,
                            Math.floor(currentX / 2),
                            Math.floor(currentY / 2)
                        );
                    } else {
                        callback(null);
                    }
                },
                priority + (z - currentZ) * 0.01
            );
        }

        attempt(z, x, y);
    }

    // ------------------------------------------------------------
    // TILE COORDINATES
    // ------------------------------------------------------------

    function lonToTileX(lon, zoom) {
        return (lon + 180) / 360 * Math.pow(2, zoom);
    }

    function latToTileY(lat, zoom) {
        const limited = Math.max(
            -85.05112878,
            Math.min(85.05112878, lat)
        );

        const rad = limited * Math.PI / 180;

        return (1 - Math.asinh(Math.tan(rad)) / Math.PI) /
            2 * Math.pow(2, zoom);
    }

    function tileXToLon(x, zoom) {
        return x / Math.pow(2, zoom) * 360 - 180;
    }

    function tileYToLat(y, zoom) {
        const n = Math.PI - 2 * Math.PI * y / Math.pow(2, zoom);
        return Math.atan(Math.sinh(n)) * 180 / Math.PI;
    }

    // ------------------------------------------------------------
    // GOOGLE MAPS — UNCHANGED
    // ------------------------------------------------------------

    function googleTilePriority(x, y, zoom) {
        try {
            const center = state.map?.getCenter();
            if (!center) return 1000;

            const world = Math.pow(2, zoom);
            const cx = lonToTileX(center.lng(), zoom);
            const cy = latToTileY(center.lat(), zoom);

            let dx = x - cx;

            dx = Math.min(
                Math.abs(dx),
                Math.abs(dx + world),
                Math.abs(dx - world)
            );

            const dy = y - cy;

            return dx * dx + dy * dy;
        } catch (_) {
            return 1000;
        }
    }

    function createGoogleLayer(config) {
        return {
            name: `Strava ${config.name}`,
            alt: `Strava ${config.name}`,
            tileSize: new page.google.maps.Size(TILE_SIZE, TILE_SIZE),
            minZoom: 0,
            maxZoom: 22,

            getTile(coord, zoom, ownerDocument) {
                const container = ownerDocument.createElement('div');

                container.style.cssText = `
                    width:${TILE_SIZE}px;height:${TILE_SIZE}px;
                    overflow:hidden;position:relative;background:transparent;
                `;

                if (!config.enabled) return container;

                const world = Math.pow(2, zoom);

                if (coord.y < 0 || coord.y >= world) {
                    return container;
                }

                const x = ((coord.x % world) + world) % world;
                const y = coord.y;

                const requestZoom = Math.min(zoom, NATIVE_ZOOM);
                const requestScale = Math.pow(2, zoom - requestZoom);
                const requestX = Math.floor(x / requestScale);
                const requestY = Math.floor(y / requestScale);

                const img = ownerDocument.createElement('img');

                img.draggable = false;
                img.alt = '';

                img.style.cssText = `
                    position:absolute;display:block;max-width:none;
                    pointer-events:none;opacity:${state.opacity};
                `;

                container.appendChild(img);
                state.googleTileImages.add(img);

                fetchWithFallback(
                    config.activity,
                    config.color,
                    requestZoom,
                    requestX,
                    requestY,
                    result => {
                        if (!result || !config.enabled) return;

                        const scale = Math.pow(2, zoom - result.z);
                        const cropX = x % scale;
                        const cropY = y % scale;

                        img.style.width = `${TILE_SIZE * scale}px`;
                        img.style.height = `${TILE_SIZE * scale}px`;
                        img.style.left = `${-cropX * TILE_SIZE}px`;
                        img.style.top = `${-cropY * TILE_SIZE}px`;
                        img.src = result.url;
                    },
                    googleTilePriority(requestX, requestY, requestZoom)
                );

                return container;
            }
        };
    }

    function googleDesiredLayers() {
        return layerOrder
            .map(id => {
                const config = getConfig(id);

                return state.layers.find(layer =>
                    config &&
                    layer.name === `Strava ${config.name}`
                );
            })
            .filter((layer, index) =>
                layer && getConfig(layerOrder[index])?.enabled
            );
    }

    function reorderGoogleLayers() {
        const overlays = state.map?.overlayMapTypes;

        if (!overlays || !state.layers.length) return;

        const desired = googleDesiredLayers();
        const current = [];

        for (let i = 0; i < overlays.getLength(); i++) {
            const item = overlays.getAt(i);

            if (state.layers.includes(item)) current.push(item);
        }

        if (
            current.length === desired.length &&
            current.every((item, index) => item === desired[index])
        ) return;

        for (let i = overlays.getLength() - 1; i >= 0; i--) {
            if (state.layers.includes(overlays.getAt(i))) {
                overlays.removeAt(i);
            }
        }

        desired.forEach(layer => overlays.push(layer));
    }

    function updateGoogleLayerOrder() {
        if (state.map && state.layers.length) reorderGoogleLayers();
    }

    function attachLayers() {
        if (!state.map || !isEnabled()) return;

        const maps = page.google?.maps;
        if (!maps) return;

        if (!state.layers.length) {
            state.layers = HEATMAPS.map(createGoogleLayer);
        }

        if (!state.map.overlayMapTypes) {
            status('Google map captured, but overlayMapTypes unavailable');
            return;
        }

        reorderGoogleLayers();
    }

    function removeGoogleLayers() {
        const overlays = state.map?.overlayMapTypes;

        if (!overlays || !state.layers.length) return;

        for (let i = overlays.getLength() - 1; i >= 0; i--) {
            if (state.layers.includes(overlays.getAt(i))) {
                overlays.removeAt(i);
            }
        }
    }

    // ------------------------------------------------------------
    // MAPLIBRE / MAPBOX GL / OSM
    // ------------------------------------------------------------

    function mapLibreIds(key) {
        const safe = key.replace(/[^a-zA-Z0-9_-]/g, '-');

        return {
            sourceId: `sh-source-${safe}`,
            layerId: `sh-layer-${safe}`
        };
    }

    function mapLibreKeyParts(key) {
        const parts = key.split('/');

        return {
            id: parts[0],
            activity: parts[1],
            color: parts[2],
            zoom: Number(parts[3]),
            x: Number(parts[4]),
            y: Number(parts[5])
        };
    }

    function removeMapLibreTile(key) {
        const map = state.mapLibreMap;
        const tile = state.mapLibreTiles.get(key);

        if (!tile) return;

        if (map) {
            try {
                if (map.getLayer(tile.layerId)) map.removeLayer(tile.layerId);
            } catch (_) {}

            try {
                if (map.getSource(tile.sourceId)) map.removeSource(tile.sourceId);
            } catch (_) {}
        }

        state.mapLibreTiles.delete(key);
        revokeIfUnused(tile.url);
    }

    function removeMapLibreLayerTiles(id) {
        for (const key of [...state.mapLibreTiles.keys()]) {
            if (mapLibreKeyParts(key).id === id) {
                removeMapLibreTile(key);
            }
        }
    }

    function removeAllMapLibreTiles() {
        for (const key of [...state.mapLibreTiles.keys()]) {
            removeMapLibreTile(key);
        }
    }

    // ------------------------------------------------------------
    // MAP STYLE HELPERS
    // ------------------------------------------------------------

    function mapLibreTileDefinition(key, tile) {
        const parts = mapLibreKeyParts(key);
        const config = getConfig(parts.id);

        if (!config?.enabled || !tile?.url) return null;

        const zoom = tile.zoom ?? parts.zoom;
        const x = tile.unwrappedX ?? parts.x;
        const y = tile.y ?? parts.y;

        const west = tileXToLon(x, zoom);
        const east = tileXToLon(x + 1, zoom);
        const north = tileYToLat(y, zoom);
        const south = tileYToLat(y + 1, zoom);

        const ids = mapLibreIds(key);

        return {
            sourceId: ids.sourceId,
            layerId: ids.layerId,

            source: {
                type: 'image',
                url: tile.url,
                coordinates: [
                    [west, north],
                    [east, north],
                    [east, south],
                    [west, south]
                ]
            },

            layer: {
                id: ids.layerId,
                type: 'raster',
                source: ids.sourceId,
                paint: {
                    'raster-opacity': state.opacity,
                    'raster-fade-duration': 0,
                    'raster-resampling': 'linear'
                }
            }
        };
    }

    function isRoadLayer(layer) {
        const text = `${layer?.id || ''} ${layer?.['source-layer'] || ''}`
            .toLowerCase();

        return /road|street|highway|transportation|motorway|trunk|primary|secondary|tertiary|path|track|bridge|tunnel/.test(text);
    }

    function getMapLibreInsertionPoint(map) {
        try {
            const layers = map.getStyle()?.layers || [];

            const roadLine = layers.find(layer =>
                layer.type === 'line' && isRoadLayer(layer)
            );

            if (roadLine) return roadLine.id;

            const roadSymbol = layers.find(layer =>
                layer.type === 'symbol' && isRoadLayer(layer)
            );

            if (roadSymbol) return roadSymbol.id;

            const fallback = layers.find(layer =>
                layer.type === 'line' ||
                layer.type === 'symbol' ||
                layer.type === 'circle' ||
                layer.type === 'fill-extrusion'
            );

            return fallback?.id;
        } catch (_) {
            return undefined;
        }
    }

    function injectHeatmapsIntoStyle(nextStyle) {
        if (!nextStyle || typeof nextStyle !== 'object') return nextStyle;
        if (!isEnabled() || !state.mapLibreTiles.size) return nextStyle;

        try {
            const style = {
                ...nextStyle,
                sources: { ...(nextStyle.sources || {}) },
                layers: [...(nextStyle.layers || [])]
            };

            const additions = [];

            const orderedKeys = [...state.mapLibreTiles.keys()]
                .filter(key => {
                    const parts = mapLibreKeyParts(key);
                    return getConfig(parts.id)?.enabled;
                })
                .sort((a, b) => {
                    const pa = mapLibreKeyParts(a);
                    const pb = mapLibreKeyParts(b);
                    const ia = layerOrder.indexOf(pa.id);
                    const ib = layerOrder.indexOf(pb.id);

                    if (ia !== ib) return ia - ib;
                    return a.localeCompare(b);
                });

            for (const key of orderedKeys) {
                const tile = state.mapLibreTiles.get(key);
                const definition = mapLibreTileDefinition(key, tile);

                if (!definition) continue;

                if (!style.sources[definition.sourceId]) {
                    style.sources[definition.sourceId] = definition.source;
                }

                if (!style.layers.some(layer =>
                    layer.id === definition.layerId
                )) {
                    additions.push(definition.layer);
                }
            }

            if (!additions.length) return style;

            const roadLineIndex = style.layers.findIndex(layer =>
                layer.type === 'line' && isRoadLayer(layer)
            );

            const roadSymbolIndex = style.layers.findIndex(layer =>
                layer.type === 'symbol' && isRoadLayer(layer)
            );

            const genericIndex = style.layers.findIndex(layer =>
                layer.type === 'line' ||
                layer.type === 'symbol' ||
                layer.type === 'circle' ||
                layer.type === 'fill-extrusion'
            );

            const candidates = [
                roadLineIndex,
                roadSymbolIndex,
                genericIndex
            ].filter(index => index >= 0);

            const insertAt = candidates.length
                ? Math.min(...candidates)
                : style.layers.length;

            style.layers.splice(insertAt, 0, ...additions);
            return style;
        } catch (error) {
            console.warn(
                '[Strava Heatmap] Could not inject heatmaps into style:',
                error
            );
            return nextStyle;
        }
    }

    // ------------------------------------------------------------
    // PATCH SETSTYLE
    // ------------------------------------------------------------

    const patchedMapLibreMaps = new WeakSet();

    function patchMapLibreSetStyle(map) {
        if (!map || patchedMapLibreMaps.has(map)) return;
        if (typeof map.setStyle !== 'function') return;

        const originalSetStyle = map.setStyle;

        function wrappedSetStyle(style, options) {
            const originalOptions = options || {};
            const previousTransform = originalOptions.transformStyle;

            const patchedOptions = {
                ...originalOptions,

                transformStyle(previousStyle, nextStyle) {
                    let transformed = nextStyle;

                    if (typeof previousTransform === 'function') {
                        try {
                            transformed = previousTransform(
                                previousStyle,
                                nextStyle
                            ) || nextStyle;
                        } catch (error) {
                            console.warn(
                                '[Strava Heatmap] Existing style transform failed:',
                                error
                            );
                            transformed = nextStyle;
                        }
                    }

                    return injectHeatmapsIntoStyle(transformed);
                }
            };

            return originalSetStyle.call(this, style, patchedOptions);
        }

        wrappedSetStyle.__shPatched = true;

        try {
            map.setStyle = wrappedSetStyle;

            if (map.setStyle === wrappedSetStyle) {
                patchedMapLibreMaps.add(map);
            }
        } catch (error) {
            console.warn(
                '[Strava Heatmap] Could not patch setStyle:',
                error
            );
        }
    }

    // ------------------------------------------------------------
    // RESTORE EXISTING TILES AFTER STYLE RELOAD
    // ------------------------------------------------------------

    function restoreMapLibreTiles(map) {
        if (!map || !map.isStyleLoaded?.()) return;

        for (const [key, tile] of [...state.mapLibreTiles.entries()]) {
            const parts = mapLibreKeyParts(key);
            const config = getConfig(parts.id);

            if (!config?.enabled || !tile.url) {
                removeMapLibreTile(key);
                continue;
            }

            const ids = mapLibreIds(key);
            const sourceId = ids.sourceId;
            const layerId = ids.layerId;

            try {
                const sourceExists = !!map.getSource(sourceId);
                const layerExists = !!map.getLayer(layerId);

                if (sourceExists && layerExists) {
                    tile.sourceId = sourceId;
                    tile.layerId = layerId;
                    continue;
                }

                if (layerExists) map.removeLayer(layerId);
                if (sourceExists) map.removeSource(sourceId);

                const definition = mapLibreTileDefinition(key, tile);
                if (!definition) continue;

                map.addSource(sourceId, definition.source);

                try {
                    map.addLayer(
                        definition.layer,
                        getMapLibreInsertionPoint(map)
                    );
                } catch (error) {
                    try {
                        if (map.getSource(sourceId)) map.removeSource(sourceId);
                    } catch (_) {}
                    throw error;
                }

                tile.sourceId = sourceId;
                tile.layerId = layerId;
            } catch (error) {
                console.warn(
                    '[Strava Heatmap] Could not restore tile:',
                    key,
                    error
                );
            }
        }

        scheduleMapLibreLayerOrder();
    }

    function enforceMapLibreLayerOrder() {
        const map = state.mapLibreMap;

        if (!map || !map.isStyleLoaded?.()) return;

        try {
            const beforeId = getMapLibreInsertionPoint(map);

            const orderedKeys = [...state.mapLibreTiles.keys()]
                .filter(key => {
                    const tile = state.mapLibreTiles.get(key);
                    return tile && map.getLayer(tile.layerId);
                })
                .sort((a, b) => {
                    const pa = mapLibreKeyParts(a);
                    const pb = mapLibreKeyParts(b);
                    const ia = layerOrder.indexOf(pa.id);
                    const ib = layerOrder.indexOf(pb.id);

                    if (ia !== ib) return ia - ib;
                    return a.localeCompare(b);
                });

            for (const key of orderedKeys) {
                const tile = state.mapLibreTiles.get(key);
                if (!tile || !map.getLayer(tile.layerId)) continue;

                if (beforeId && map.getLayer(beforeId)) {
                    map.moveLayer(tile.layerId, beforeId);
                } else {
                    map.moveLayer(tile.layerId);
                }
            }
        } catch (_) {}
    }

    function scheduleMapLibreLayerOrder() {
        if (state.mapLibreOrderFrame) return;

        state.mapLibreOrderFrame = requestAnimationFrame(() => {
            state.mapLibreOrderFrame = 0;
            enforceMapLibreLayerOrder();
        });
    }

    function addMapLibreTile(
        config,
        key,
        zoom,
        unwrappedX,
        y,
        url,
        ownedUrl
    ) {
        const map = state.mapLibreMap;

        if (!map || !map.isStyleLoaded?.()) {
            if (ownedUrl) revokeIfUnused(url);
            return false;
        }

        const ids = mapLibreIds(key);
        const existing = state.mapLibreTiles.get(key);

        if (
            existing &&
            map.getSource(existing.sourceId) &&
            map.getLayer(existing.layerId)
        ) {
            if (ownedUrl && existing.url !== url) revokeIfUnused(url);
            return true;
        }

        if (existing) removeMapLibreTile(key);

        try {
            if (map.getLayer(ids.layerId)) map.removeLayer(ids.layerId);
        } catch (_) {}

        try {
            if (map.getSource(ids.sourceId)) map.removeSource(ids.sourceId);
        } catch (_) {}

        const definition = mapLibreTileDefinition(key, {
            url,
            zoom,
            unwrappedX,
            y
        });

        if (!definition) {
            if (ownedUrl) revokeIfUnused(url);
            return false;
        }

        try {
            map.addSource(ids.sourceId, definition.source);

            map.addLayer(
                definition.layer,
                getMapLibreInsertionPoint(map)
            );

            state.mapLibreTiles.set(key, {
                sourceId: ids.sourceId,
                layerId: ids.layerId,
                url,
                ownedUrl: !!ownedUrl,
                configId: config.id,
                zoom,
                unwrappedX,
                y
            });

            scheduleMapLibreLayerOrder();
            return true;
        } catch (error) {
            try {
                if (map.getLayer(ids.layerId)) map.removeLayer(ids.layerId);
            } catch (_) {}

            try {
                if (map.getSource(ids.sourceId)) map.removeSource(ids.sourceId);
            } catch (_) {}

            if (ownedUrl) revokeIfUnused(url);

            console.warn(
                '[Strava Heatmap] Could not add tile:',
                key,
                error
            );

            return false;
        }
    }

    // ------------------------------------------------------------
    // DEBOUNCED MAPLIBRE RENDER SCHEDULER
    // ------------------------------------------------------------

    function scheduleMapLibreRender(immediate = false) {
        if (!state.mapLibreMap) return;

        if (state.mapLibreRenderTimer) {
            clearTimeout(state.mapLibreRenderTimer);
            state.mapLibreRenderTimer = 0;
        }

        if (state.mapLibreFrame) {
            cancelAnimationFrame(state.mapLibreFrame);
            state.mapLibreFrame = 0;
        }

        state.mapLibreRenderTimer = setTimeout(() => {
            state.mapLibreRenderTimer = 0;

            state.mapLibreFrame = requestAnimationFrame(() => {
                state.mapLibreFrame = 0;
                renderMapLibreTiles();
            });
        }, immediate ? 0 : MAP_RENDER_DEBOUNCE);
    }

    // ------------------------------------------------------------
    // RENDER MAPLIBRE TILES
    // ------------------------------------------------------------

    function renderMapLibreTiles() {
        const map = state.mapLibreMap;

        if (!map || !isEnabled()) return;
        if (!map.isStyleLoaded?.()) return;

        try {
            const bounds = map.getBounds();

            const zoom = Math.max(
                0,
                Math.min(NATIVE_ZOOM, Math.floor(map.getZoom()))
            );

            const world = Math.pow(2, zoom);
            const west = bounds.getWest();

            let east = bounds.getEast();
            if (east < west) east += 360;

            const xMin = Math.floor(lonToTileX(west, zoom));
            const xMax = Math.floor(lonToTileX(east, zoom));

            const yMin = Math.max(
                0,
                Math.floor(latToTileY(bounds.getNorth(), zoom))
            );

            const yMax = Math.min(
                world - 1,
                Math.floor(latToTileY(bounds.getSouth(), zoom))
            );

            const center = map.getCenter();
            const centerX = lonToTileX(center.lng, zoom);
            const centerY = latToTileY(center.lat, zoom);

            const generation = state.mapLibreGeneration;
            const renderSequence = ++state.mapLibreRenderSequence;

            pruneStaleMapLibreQueue(renderSequence);

            const visibleByLayer = new Map();
            const requests = [];

            for (const id of layerOrder) {
                const config = getConfig(id);
                if (!config?.enabled) continue;

                const visible = new Set();
                visibleByLayer.set(id, visible);

                for (
                    let unwrappedX = xMin;
                    unwrappedX <= xMax;
                    unwrappedX++
                ) {
                    const x = ((unwrappedX % world) + world) % world;

                    for (let y = yMin; y <= yMax; y++) {
                        const key =
                            `${id}/${config.activity}/${config.color}/` +
                            `${zoom}/${x}/${y}`;

                        visible.add(key);

                        const existing = state.mapLibreTiles.get(key);

                        if (
                            existing &&
                            map.getSource(existing.sourceId) &&
                            map.getLayer(existing.layerId)
                        ) {
                            continue;
                        }

                        const dx = unwrappedX + 0.5 - centerX;
                        const dy = y + 0.5 - centerY;

                        requests.push({
                            config,
                            id,
                            key,
                            zoom,
                            x,
                            y,
                            unwrappedX,
                            activity: config.activity,
                            color: config.color,
                            priority: dx * dx + dy * dy
                        });
                    }
                }
            }

            const signature = [
                zoom,
                bounds.getWest().toFixed(5),
                bounds.getEast().toFixed(5),
                bounds.getNorth().toFixed(5),
                bounds.getSouth().toFixed(5),
                ...layerOrder.map(id => {
                    const config = getConfig(id);
                    return config?.enabled
                        ? `${id}:${config.activity}:${config.color}`
                        : `${id}:off`;
                })
            ].join('|');

            const allReady = requests.length === 0;

            if (
                signature === state.mapLibreLastSignature &&
                allReady
            ) {
                scheduleMapLibreLayerOrder();
                return;
            }

            state.mapLibreLastSignature = signature;

            let pendingCurrent = requests.length;
            let renderFinished = false;

            function finalizeRender() {
                if (renderFinished || pendingCurrent !== 0) return;
                renderFinished = true;

                if (
                    renderSequence !== state.mapLibreRenderSequence ||
                    generation !== state.mapLibreGeneration ||
                    state.mapLibreMap !== map
                ) return;

                for (const key of [...state.mapLibreTiles.keys()]) {
                    const old = mapLibreKeyParts(key);
                    const visible = visibleByLayer.get(old.id);

                    if (!visible || !visible.has(key)) {
                        removeMapLibreTile(key);
                    }
                }

                scheduleMapLibreLayerOrder();
            }

            function finishOne() {
                pendingCurrent = Math.max(0, pendingCurrent - 1);
                if (pendingCurrent === 0) finalizeRender();
            }

            if (!requests.length) finalizeRender();

            for (const request of requests) {
                const {
                    config,
                    key,
                    zoom: requestedZoom,
                    x,
                    y,
                    unwrappedX,
                    activity,
                    color,
                    priority
                } = request;

                const tileCallback = url => {
                    try {
                        if (
                            renderSequence !== state.mapLibreRenderSequence ||
                            generation !== state.mapLibreGeneration ||
                            !url ||
                            !config.enabled ||
                            config.activity !== activity ||
                            config.color !== color ||
                            state.mapLibreMap !== map
                        ) return;

                        addMapLibreTile(
                            config,
                            key,
                            requestedZoom,
                            unwrappedX,
                            y,
                            url,
                            false
                        );
                    } finally {
                        finishOne();
                    }
                };

                tileCallback.__shMapLibreRenderSequence = renderSequence;

                fetchExact(
                    activity,
                    color,
                    requestedZoom,
                    x,
                    y,
                    tileCallback,
                    priority
                );
            }

            status(
                'Active layers: ' +
                HEATMAPS.filter(h => h.enabled)
                    .map(h => `${h.name} (${h.activity}/${h.color})`)
                    .join(' + ') +
                ` — zoom ${zoom} — ${requests.length} tiles pending`
            );
        } catch (error) {
            status(`MapLibre heatmap error: ${error?.message || error}`);
            console.error('[Strava Heatmap] MapLibre render error:', error);
        }
    }

    // ------------------------------------------------------------
    // OPACITY
    // ------------------------------------------------------------

    function applyOpacity() {
        for (const img of [...state.googleTileImages]) {
            if (!img.isConnected) {
                state.googleTileImages.delete(img);
                continue;
            }

            img.style.opacity = String(state.opacity);
        }

        const map = state.mapLibreMap;

        if (map) {
            for (const tile of state.mapLibreTiles.values()) {
                try {
                    if (map.getLayer(tile.layerId)) {
                        map.setPaintProperty(
                            tile.layerId,
                            'raster-opacity',
                            state.opacity
                        );
                    }
                } catch (_) {}
            }
        }
    }

    // ------------------------------------------------------------
    // REFRESH
    // ------------------------------------------------------------

    function refreshLayer(id) {
        const config = getConfig(id);
        if (!config) return;

        state.mapLibreLastSignature = '';

        if (state.map && state.layers.length) {
            const layer = state.layers.find(l =>
                l.name === `Strava ${config.name}`
            );

            if (layer && state.map.overlayMapTypes) {
                const overlays = state.map.overlayMapTypes;

                for (let i = overlays.getLength() - 1; i >= 0; i--) {
                    if (overlays.getAt(i) === layer) {
                        overlays.removeAt(i);
                    }
                }

                if (config.enabled) overlays.push(layer);
                reorderGoogleLayers();
            }
        }

        if (state.mapLibreMap) {
            if (config.enabled) {
                removeMapLibreLayerTiles(id);
                scheduleMapLibreRender(true);
            } else {
                removeMapLibreLayerTiles(id);
            }
        }
    }

    function removeLayers() {
        removeGoogleLayers();
        removeAllMapLibreTiles();
        state.mapLibreLastSignature = '';
    }

    // ------------------------------------------------------------
    // MAPLIBRE / MAPBOX GL DETECTION
    // ------------------------------------------------------------

    function isMapLibreInstance(obj) {
        try {
            if (
                !obj ||
                typeof obj.getContainer !== 'function' ||
                typeof obj.getBounds !== 'function' ||
                typeof obj.project !== 'function' ||
                typeof obj.getZoom !== 'function' ||
                typeof obj.getStyle !== 'function' ||
                typeof obj.addLayer !== 'function'
            ) return false;

            const el = obj.getContainer();

            return !!(
                el?.classList &&
                (
                    el.classList.contains('maplibregl-map') ||
                    el.classList.contains('mapboxgl-map')
                )
            );
        } catch (_) {
            return false;
        }
    }

    function findMapLibreInstance() {
        const container = document.querySelector(
            '.maplibregl-map, .mapboxgl-map'
        );

        if (!container) return null;

        const fiberKey = Object.keys(container).find(
            key => key.startsWith('__reactFiber$')
        );

        if (!fiberKey) return null;

        const seen = new WeakSet();
        let inspected = 0;
        let found = null;

        function inspect(root, depth) {
            if (!root || found || depth > 9 || inspected > 9000) return;

            const type = typeof root;

            if (
                (type !== 'object' && type !== 'function') ||
                root === window ||
                root === document
            ) return;

            if (root.nodeType || seen.has(root)) return;

            seen.add(root);
            inspected++;

            if (isMapLibreInstance(root)) {
                found = root;
                return;
            }

            if (Array.isArray(root)) {
                for (
                    let i = 0;
                    i < Math.min(root.length, 40) && !found;
                    i++
                ) {
                    inspect(root[i], depth + 1);
                }
                return;
            }

            let keys;

            try {
                keys = Object.keys(root).slice(0, 90);
            } catch (_) {
                return;
            }

            for (const key of keys) {
                if ([
                    'return',
                    'parent',
                    '_parent',
                    'alternate'
                ].includes(key)) continue;

                try {
                    inspect(root[key], depth + 1);
                } catch (_) {}

                if (found) return;
            }
        }

        let fiber = container[fiberKey];
        let levels = 0;

        while (fiber && levels++ < 100 && !found) {
            inspect(fiber.memoizedProps, 0);
            inspect(fiber.memoizedState, 0);
            inspect(fiber.stateNode, 0);
            fiber = fiber.return;
        }

        return found;
    }

    // ------------------------------------------------------------
    // MAP CAPTURE
    // ------------------------------------------------------------

    function getMapLibreTileZoom(map) {
        try {
            return Math.max(
                0,
                Math.min(NATIVE_ZOOM, Math.floor(map.getZoom()))
            );
        } catch (_) {
            return null;
        }
    }

    // A stable viewport signature is needed because map movement can occur
    // without changing the integer tile zoom or reliably firing moveend.
    function getMapLibreViewportSignature(map) {
        try {
            const zoom = map.getZoom();
            const bounds = map.getBounds();

            if (
                !Number.isFinite(zoom) ||
                !bounds
            ) return '';

            return [
                zoom.toFixed(3),
                bounds.getWest().toFixed(5),
                bounds.getEast().toFixed(5),
                bounds.getNorth().toFixed(5),
                bounds.getSouth().toFixed(5)
            ].join('|');
        } catch (_) {
            return '';
        }
    }

    function captureMapLibre(map) {
        if (!map || state.mapLibreMap === map) return;

        if (state.mapLibreRenderTimer) {
            clearTimeout(state.mapLibreRenderTimer);
            state.mapLibreRenderTimer = 0;
        }

        if (state.mapLibreFrame) {
            cancelAnimationFrame(state.mapLibreFrame);
            state.mapLibreFrame = 0;
        }

        state.mapLibreMap = map;
        state.mapLibreGeneration++;
        state.mapLibreRenderSequence++;
        state.mapLibreLastSignature = '';

        try {
            state.mapLibreLastObservedZoom = map.getZoom();
        } catch (_) {
            state.mapLibreLastObservedZoom = null;
        }

        state.mapLibreLastObservedTileZoom = getMapLibreTileZoom(map);
        state.mapLibreLastObservedViewport =
            getMapLibreViewportSignature(map);

        patchMapLibreSetStyle(map);

        try {
            map.on('zoom', () => {
                if (state.mapLibreMap !== map) return;
                scheduleMapLibreRender();
            });
        } catch (_) {}

        try {
            map.on('zoomend', () => {
                if (state.mapLibreMap !== map) return;

                state.mapLibreLastObservedZoom = map.getZoom();
                state.mapLibreLastObservedTileZoom =
                    getMapLibreTileZoom(map);
                state.mapLibreLastObservedViewport =
                    getMapLibreViewportSignature(map);

                state.mapLibreLastSignature = '';
                scheduleMapLibreRender(true);
            });
        } catch (_) {}

        ['moveend', 'resize', 'idle', 'load'].forEach(eventName => {
            try {
                map.on(eventName, () => {
                    if (state.mapLibreMap !== map) return;

                    state.mapLibreLastObservedZoom = map.getZoom();
                    state.mapLibreLastObservedTileZoom =
                        getMapLibreTileZoom(map);
                    state.mapLibreLastObservedViewport =
                        getMapLibreViewportSignature(map);

                    state.mapLibreLastSignature = '';
                    scheduleMapLibreRender(
                        eventName === 'idle' || eventName === 'load'
                    );
                });
            } catch (error) {
                console.warn(
                    `[Strava Heatmap] Could not attach ${eventName} listener:`,
                    error
                );
            }
        });

        try {
            map.on('style.load', () => {
                if (state.mapLibreMap !== map) return;

                state.mapLibreGeneration++;
                state.mapLibreRenderSequence++;
                state.mapLibreLastSignature = '';

                if (!isEnabled()) {
                    removeAllMapLibreTiles();
                    return;
                }

                restoreMapLibreTiles(map);
                scheduleMapLibreRender(true);
            });
        } catch (_) {}

        status(isEnabled()
            ? 'MapLibre / Mapbox map captured — preserving heatmaps'
            : 'MapLibre / Mapbox map captured — heatmaps are off');

        if (isEnabled()) {
            if (map.isStyleLoaded?.()) restoreMapLibreTiles(map);
            scheduleMapLibreRender(true);
        }
    }

    // ------------------------------------------------------------
    // GOOGLE MAPS DETECTION — UNCHANGED
    // ------------------------------------------------------------

    function isMap(obj, maps) {
        try {
            return !!(
                obj &&
                maps?.Map &&
                obj instanceof maps.Map
            );
        } catch (_) {
            return false;
        }
    }

    function captureMap(map) {
        if (
            !map ||
            state.map === map ||
            !page.google?.maps
        ) return;

        state.map = map;

        status('RWGPS Google Maps instance captured');

        if (isEnabled()) attachLayers();

        try {
            map.addListener('idle', () => {
                if (isEnabled()) attachLayers();
            });
        } catch (_) {}
    }

    function patch(proto, name, maps) {
        if (!proto || typeof proto[name] !== 'function') return;

        const original = proto[name];
        if (original.__shPatched) return;

        function wrapped(...args) {
            if (isMap(this, maps)) captureMap(this);
            return original.apply(this, args);
        }

        wrapped.__shPatched = true;

        try {
            proto[name] = wrapped;
        } catch (_) {}
    }

    function hookGoogleMaps() {
        const maps = page.google?.maps;
        if (!maps?.Map?.prototype) return false;

        const proto = maps.Map.prototype;

        [
            'getDiv',
            'setCenter',
            'setZoom',
            'setOptions',
            'fitBounds',
            'panTo',
            'panBy',
            'setMapTypeId'
        ].forEach(name => patch(proto, name, maps));

        if (maps.MVCObject?.prototype) {
            [
                'addListener',
                'bindTo',
                'set',
                'setValues'
            ].forEach(name =>
                patch(maps.MVCObject.prototype, name, maps)
            );
        }

        if (maps.event) {
            ['addListener', 'addListenerOnce'].forEach(name => {
                const original = maps.event[name];

                if (
                    typeof original !== 'function' ||
                    original.__shPatched
                ) return;

                function wrapped(instance, ...args) {
                    if (isMap(instance, maps)) captureMap(instance);
                    return original.call(this, instance, ...args);
                }

                wrapped.__shPatched = true;

                try {
                    maps.event[name] = wrapped;
                } catch (_) {}
            });
        }

        return true;
    }

    // ------------------------------------------------------------
    // STARTUP / MONITOR
    // ------------------------------------------------------------

    ensurePanel();

    let lastAttempt = 0;
    let lastMapLibreScan = 0;
    let lastZoomPoll = 0;

    function monitorMapLibreZoom(now) {
        const map = state.mapLibreMap;

        if (!map || now - lastZoomPoll < ZOOM_POLL_INTERVAL) return;

        lastZoomPoll = now;

        try {
            const currentZoom = map.getZoom();

            if (!Number.isFinite(currentZoom)) return;

            state.mapLibreLastObservedZoom = currentZoom;

            const currentTileZoom = getMapLibreTileZoom(map);
            if (currentTileZoom === null) return;

            const currentViewport =
                getMapLibreViewportSignature(map);

            if (!currentViewport) return;

            const zoomChanged =
                currentTileZoom !== state.mapLibreLastObservedTileZoom;

            const viewportChanged =
                currentViewport !== state.mapLibreLastObservedViewport;

            if (zoomChanged || viewportChanged) {
                state.mapLibreLastObservedTileZoom = currentTileZoom;
                state.mapLibreLastObservedViewport = currentViewport;

                state.mapLibreLastSignature = '';

                scheduleMapLibreRender(true);
            }
        } catch (error) {
            console.warn(
                '[Strava Heatmap] Viewport monitoring error:',
                error
            );
        }
    }

    function monitor() {
        const now = Date.now();

        if (now - lastAttempt > 250) {
            lastAttempt = now;

            if (hookGoogleMaps() && !state.map) {
                status('Google Maps detected — waiting for RWGPS map');
            }
        }

        if (now - lastMapLibreScan > 1000) {
            lastMapLibreScan = now;

            const found = findMapLibreInstance();

            if (found && found !== state.mapLibreMap) {
                captureMapLibre(found);
            }
        }

        monitorMapLibreZoom(now);

        if (state.map && isEnabled() && !state.layers.length) {
            attachLayers();
        }
    }

    monitor();
    setInterval(monitor, 250);

})();
