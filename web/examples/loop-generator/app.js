import { env } from './env.js';
import { Marker, mountMarkers, pixelRatio } from './markers.js';
import { GRADE_BINS, byRank, generateLoops, generateServerLoops, haversine, makeApi, rerouteCandidate, resample } from './loop.js';
import { activityOf, gradeBinsOf } from './activity.js';
import { COLORS, GRADE_COLORS, SECTION_HEX, createProfile, gradeBin, locate, pointAt, surfaceClass } from './profile.js';
import { GROUPS, PROFILE_DEFAULTS, SCHEMA, configFor, distanceRange, loadSettings, resetAll, resetProfile, saveSettings } from './settings.js';

const { map, router, canvas, massifStyle, vectorTiles, demTiles, osmTiles } = env;
const api = makeApi(router);
const $ = (id) => document.getElementById(id);

let settings = loadSettings();
const persist = () => saveSettings(settings);

const SURFACE_COLORS = { paved_smooth: '#2b6cb0', paved: '#4f8fcf', paved_rough: '#8aa0b8', compacted: '#e8b04a', gravel: '#e07b00', dirt: '#a0522d', path: '#7b2cbf', impassable: '#000' };
const overlays = { grade: true, rough: true, colorBy: 'surface', ...JSON.parse(localStorage.getItem('loopdemo.overlays') ?? '{}') };
const TERM_LABELS = { distance: 'Distance', surface: 'Surface', exposure: 'Road exposure', overlap: 'No re-travel', uturn: 'No U-turns', detour: 'No small loops', smooth: 'Few sharp turns', gain: 'Elevation gain' };
const schemaByKey = Object.fromEntries(SCHEMA.map((item) => [item.key, item]));

// ---------------------------------------------------------------- map

const START = [5.8815, 45.2866];
const COMPOSITE_HILLSHADE = 1;
const COMPOSITE_VECTOR = 2;
const camera = map.camera();
let basemap = null;
let relief = { hillshade: false, contour: false };
let reliefSources = null;

/** Below this width the panel is a drawer over the map, not beside it. */
const narrow = matchMedia('(max-width: 799px)');

/** The map area, in the camera's pixels: the canvas runs under the side panel. */
function mapRect(padding = {}) {
    const { left, right, top, bottom } = { left: 0, right: 0, top: 0, bottom: 0, ...padding };
    const ratio = pixelRatio();
    const panel = narrow.matches ? 0 : document.querySelector('#loopdemo aside').getBoundingClientRect().right;
    return { min: { x: (panel + left) * ratio, y: top * ratio }, max: { x: (canvas.clientWidth - right) * ratio, y: (canvas.clientHeight - bottom) * ratio } };
}

/** The room the details panel takes at the bottom of the map. */
const detailHeight = () => ($('detail').hidden ? 0 : canvas.clientHeight - $('detail').getBoundingClientRect().top);

function fitView(points, padding, duration) {
    const lons = points.map((point) => point[0]);
    const lats = points.map((point) => point[1]);
    camera.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { screen: mapRect(padding), duration });
}

async function applyBasemap() {
    if (basemap) {
        map.removeLayer(basemap);
        basemap.destroy();
        basemap = null;
        relief = { hillshade: false, contour: false };
    }
    if (settings.global.basemap === 'osm') {
        basemap = map.add(map.buildLayer('basemap', { type: 'raster', source: osmTiles() }), 0);
        return;
    }
    if (!reliefSources) {
        map.style('massif', await massifStyle(map, 'outdoor'));
        const dem = map.source('dem', demTiles());
        reliefSources = { dem, contours: map.source('contours', { type: 'contour', source: 'dem', baseInterval: 20 }) };
    }
    basemap = map.add(map.buildLayer('basemap', { type: 'composite-vector', source: vectorTiles(), style: 'massif' }), 0);
    applyOverlayVisibility();
}

// the hillshade and the contours are the style's own slots, filled with the page's elevation tiles
function applyOverlayVisibility() {
    if (settings.global.basemap === 'osm') {
        return;
    }
    for (const [slot, wanted, source, type] of [['hillshade', settings.global.hillshade, reliefSources.dem, COMPOSITE_HILLSHADE], ['contour', settings.global.contours, reliefSources.contours, COMPOSITE_VECTOR]]) {
        if (wanted && !relief[slot]) {
            basemap.call('addExternalDataSource', slot, source.handle, type);
        } else if (!wanted && relief[slot]) {
            basemap.call('removeExternalDataSource', slot);
        }
        relief[slot] = wanted;
    }
}

// the page's own overlays: one GeoJSON source and one CartoCSS layer each, drawn in this order
const OVERLAYS = {
    others: '#others { line-color: #555; line-width: 3; line-opacity: 0.45; }',
    detours: '#detours { line-color: #e91e8c; line-width: 13; line-opacity: 0.5; line-cap: round; }',
    'sections-grade': '#sections-grade { line-color: [color]; line-width: 17; line-opacity: 0.55; line-cap: round; }',
    'sections-surface': '#sections-surface { line-color: [color]; line-width: 11; line-opacity: 0.6; line-cap: round; }',
    selected: '#selected::casing { line-color: #fff; line-width: 8; }\n#selected { line-color: [color]; line-width: 5; line-cap: round; line-join: round; }',
    issues: '#issues { marker-width: 12; marker-fill: [color]; marker-line-color: [stroke]; marker-line-width: 2; marker-allow-overlap: true; }',
    focus: '#focus { line-color: #00e5ff; line-width: 10; line-opacity: 0.8; line-cap: round; }',
    cursor: '#cursor { marker-width: 14; marker-fill: #00e5ff; marker-line-color: #222; marker-line-width: 2; marker-allow-overlap: true; }',
    'sections-label': "#sections-label { text-name: [label]; text-face-name: 'Roboto Bold'; text-size: 12; text-fill: #222; text-halo-fill: #fff; text-halo-radius: 2; text-placement: line; text-allow-overlap: true; }"
};
const empty = { type: 'FeatureCollection', features: [] };
const layersByName = {};

function addOverlays() {
    for (const [name, css] of Object.entries(OVERLAYS)) {
        const source = map.source(name, { type: 'geojson', maxZoom: 16 });
        const layer = map.addLayer(name, { type: 'vector', source: name, style: { type: 'mbvt', cartocss: { type: 'cartocss', css } } });
        layersByName[name] = { source, id: source.createLayer(name), layer, data: null };
    }
    applyOverlayState();
}

/** What maplibre's `getSource(name).setData(...)` was. */
function setData(name, data) {
    const overlay = layersByName[name];
    if (overlay && overlay.data !== data) {
        overlay.data = data;
        overlay.source.setGeoJSON(overlay.id, data);
    }
}

function applyOverlayState() {
    for (const [names, visible] of [[['sections-grade', 'sections-label'], overlays.grade], [['sections-surface'], overlays.rough]]) {
        for (const name of names) {
            layersByName[name]?.layer.set('visible', visible);
        }
    }
    $('mapLegend').dataset.mode = overlays.colorBy;
    localStorage.setItem('loopdemo.overlays', JSON.stringify(overlays));
}

// the map is not a DOM tree: the page asks it where a pointer is and what is under it
const pointOf = (event) => {
    const box = canvas.getBoundingClientRect();
    return [(event.clientX - box.left) * pixelRatio(), (event.clientY - box.top) * pixelRatio()];
};
const lngLatOf = (event) => camera.screenToMap(...pointOf(event)).slice(0, 2);

/** Whether the pointer is within 10 px of the selected loop. */
function onSelectedRoute(event) {
    if (!selected || !track) {
        return null;
    }
    const [x, y] = pointOf(event);
    const lngLat = camera.screenToMap(x, y);
    const metersPerPixel = haversine(lngLat, camera.screenToMap(x + 1, y));
    const near = locate(track, lngLat);
    return near.distance <= 10 * pixelRatio() * metersPerPixel ? near : null;
}

const flatTracks = new WeakMap();

/** The other loop within 10 px of the pointer, the nearest first. */
function candidateAt(event) {
    const [x, y] = pointOf(event);
    const lngLat = camera.screenToMap(x, y);
    const reach = 10 * pixelRatio() * haversine(lngLat, camera.screenToMap(x + 1, y));
    let best = null;
    for (const candidate of candidates) {
        if (candidate === selected) {
            continue;
        }
        if (!flatTracks.has(candidate)) {
            flatTracks.set(candidate, { shape: candidate.shape, cumulative: new Float64Array(candidate.shape.length) });
        }
        const { distance } = locate(flatTracks.get(candidate), lngLat);
        if (distance <= reach && (!best || distance < best.distance)) {
            best = { candidate, distance };
        }
    }
    return best?.candidate ?? null;
}

const marker = new Marker({ draggable: true, color: '#d62828' });
let pressed = null;
canvas.addEventListener('pointerdown', (event) => (pressed = [event.clientX, event.clientY]));
canvas.addEventListener('pointerup', (event) => {
    // a drag pans the map and is not a click
    if (!pressed || Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) > 4) {
        return;
    }
    pressed = null;
    onMapClick(event);
});

function onMapClick(event) {
    const point = lngLatOf(event);
    // shift+click: edits the selected loop, or sets a must-pass point when there is none
    const mode = addMode ?? (event.shiftKey ? (selected && track ? 'waypoint' : 'via') : null);
    if (mode === 'via') {
        addViaPoint(point);
        return;
    }
    if (mode === 'approach') {
        setApproach(point);
        setAddMode(null);
        return;
    }
    if (mode === 'waypoint') {
        if (selected && track) {
            addWaypoint(point);
        } else {
            $('status').textContent = 'select a loop first';
        }
        return;
    }
    const near = onSelectedRoute(event);
    if (near) {
        pinAt(near.meters);
        return;
    }
    const other = candidateAt(event);
    if (other) {
        autoSelected = false;
        select(other, false);
        return;
    }
    marker.setLngLat(point);
}
canvas.addEventListener('pointermove', (event) => {
    const near = onSelectedRoute(event);
    if (near) {
        canvas.style.cursor = addMode ? 'crosshair' : 'pointer';
        hoverMeters = near.meters;
    } else if (hoverMeters !== null && !pressed) {
        canvas.style.cursor = addMode ? 'crosshair' : '';
        hoverMeters = null;
    } else {
        canvas.style.cursor = addMode ? 'crosshair' : candidateAt(event) ? 'pointer' : '';
        return;
    }
    profile.setHover(hoverMeters);
    updateMapCursor();
});
canvas.addEventListener('pointerleave', () => {
    canvas.style.cursor = addMode ? 'crosshair' : '';
    hoverMeters = null;
    profile.setHover(null);
    updateMapCursor();
});

// ---------------------------------------------------------------- profiles and settings

function renderProfiles() {
    $('profiles').replaceChildren(
        ...Object.entries(settings.profiles).map(([name, profile]) => {
            const button = document.createElement('button');
            button.textContent = profile.label;
            button.className = name === settings.active ? 'on' : '';
            button.onclick = () => {
                settings.active = name;
                persist();
                renderProfiles();
                renderSettings();
                renderTrip();
            };
            return button;
        })
    );
}

const formatValue = (item, value) => (item.format === 'percent' ? `${Math.round(value * 100)}%` : String(value));

function renderSetting(item, holder, set) {
    const row = document.createElement('div');
    row.className = 'setting';
    row.dataset.key = item.key;
    const head = document.createElement('div');
    head.className = 'head';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.label;
    head.append(name);
    if (item.scope === 'global') {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'all profiles';
        head.append(tag);
    }
    const output = document.createElement('output');
    head.append(output);
    const info = document.createElement('button');
    info.className = 'info';
    info.textContent = '?';
    info.title = 'what happens when I raise or lower it';
    head.append(info);
    row.append(head);

    if (item.type === 'bool') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = holder[item.key];
        output.textContent = input.checked ? 'on' : 'off';
        input.onchange = () => {
            output.textContent = input.checked ? 'on' : 'off';
            set(input.checked);
        };
        row.append(input);
    } else if (item.type === 'select') {
        const select = document.createElement('select');
        for (const option of item.options) {
            select.append(new Option(option, option, false, option === holder[item.key]));
        }
        output.textContent = holder[item.key];
        select.onchange = () => {
            output.textContent = select.value;
            set(select.value);
        };
        row.append(select);
    } else {
        output.textContent = formatValue(item, holder[item.key]);
        const input = document.createElement('input');
        input.type = 'range';
        input.min = item.min;
        input.max = item.max;
        input.step = item.step;
        input.value = holder[item.key];
        input.oninput = () => {
            output.textContent = formatValue(item, Number(input.value));
            set(Number(input.value));
        };
        row.append(input);
    }

    const what = document.createElement('div');
    what.className = 'what';
    what.textContent = item.what;
    row.append(what);

    const explain = document.createElement('div');
    explain.className = 'explain';
    explain.hidden = true;
    for (const [arrow, text] of [['raise', item.raise], ['lower', item.lower]]) {
        if (text) {
            const line = document.createElement('div');
            line.innerHTML = `<b>${arrow === 'raise' ? '↑ raise' : '↓ lower'}</b> `;
            line.append(text);
            explain.append(line);
        }
    }
    if (item.affects?.length) {
        const watch = document.createElement('div');
        watch.className = 'watch';
        watch.textContent = `watch in the results: ${item.affects.join(', ')}`;
        explain.append(watch);
    }
    row.append(explain);
    info.onclick = () => {
        explain.hidden = !explain.hidden;
    };
    return row;
}

function renderSettings() {
    const profile = settings.profiles[settings.active];
    const sections = Object.entries(GROUPS).map(([group, title]) => {
        const details = document.createElement('details');
        details.dataset.group = group;
        const summary = document.createElement('summary');
        summary.textContent = title;
        const body = document.createElement('div');
        for (const item of SCHEMA.filter((candidate) => candidate.group === group && (!candidate.costing || candidate.costing === profile.costing))) {
            const holder = item.scope === 'global' ? settings.global : profile;
            body.append(
                renderSetting(item, holder, (value) => {
                    holder[item.key] = value;
                    persist();
                    if (item.key === 'basemap') {
                        applyBasemap();
                    } else if (item.key === 'hillshade' || item.key === 'contours') {
                        applyOverlayVisibility();
                    }
                })
            );
        }
        details.append(summary, body);
        return body.children.length ? details : null;
    });
    // the groups a profile has no setting in are left out, the first two that are left are open
    const shown = sections.filter(Boolean);
    shown.forEach((details, position) => {
        details.open = position < 2;
    });
    $('settingsProfile').textContent = profile.label;
    $('settings').replaceChildren(...shown);
}

/** Open the settings tab on one setting and flash it. */
function focusSetting(key) {
    showTab('settings');
    const row = $('settings').querySelector(`.setting[data-key="${key}"]`);
    if (!row) {
        return;
    }
    row.closest('details').open = true;
    row.querySelector('.explain').hidden = false;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 2500);
}

$('resetProfile').onclick = () => {
    resetProfile(settings, settings.active);
    persist();
    renderSettings();
};
$('resetAll').onclick = () => {
    settings = resetAll();
    renderProfiles();
    renderSettings();
    renderTrip();
    applyBasemap();
};
$('copySettings').onclick = async () => {
    await navigator.clipboard.writeText(JSON.stringify({ profile: settings.active, ...configFor(settings) }, null, 2));
    $('copySettings').textContent = 'Copied';
    setTimeout(() => ($('copySettings').textContent = 'Copy JSON'), 1500);
};
$('applyGenerate').onclick = () => {
    showTab('generate');
    generate();
};

function showTab(name) {
    $('generateTab').hidden = name !== 'generate';
    $('settingsTab').hidden = name !== 'settings';
    $('tabGenerate').className = name === 'generate' ? 'on' : '';
    $('tabSettings').className = name === 'settings' ? 'on' : '';
}
$('tabGenerate').onclick = () => showTab('generate');
$('tabSettings').onclick = () => showTab('settings');

// ---------------------------------------------------------------- trip controls

const sliders = {
    distance: () => `${$('distance').value} km`,
    gain: () => ($('gain').value === '0' ? 'any' : `${$('gain').value} m`)
};

// the legend says what the rules mean for the activity of the profile: grades, rough surface, sharp turns
function renderLegend() {
    const activity = activityOf(configFor(settings));
    const bins = gradeBinsOf(activity);
    const names = ['Steep descent', 'Descent', 'Flat', 'Gentle climb', 'Climb', 'Steep climb', 'Very steep climb'];
    $('legendGrade').replaceChildren(
        ...bins.map((bin, index) => {
            const row = document.createElement('div');
            row.className = 'mode-grade';
            const swatch = document.createElement('i');
            swatch.className = 'line';
            swatch.style.background = GRADE_COLORS[index];
            row.append(swatch, `${names[index]} (${bin.label})`);
            return row;
        })
    );
    const { enter, very, cuts } = activity.grade;
    $('haloClimb').lastChild.textContent = `Steep climb, ${enter}% and more, with its average grade`;
    $('haloVery').lastChild.textContent = `Very steep climb, ${very}% and more`;
    $('haloDescent').lastChild.textContent = `Steep descent, below −${Math.abs(cuts[0])}%`;
    $('haloRough').lastChild.textContent = activity.sharpTurns ? 'Very rough: path or technical trail' : `Technical trail (SAC T${activity.rough.technical} and more)`;
    $('haloLoose').hidden = !activity.rough.loose;
    $('haloBumpy').hidden = !activity.rough.bumpy;
    $('markerSharp').hidden = !activity.sharpTurns;
    $('markerUturn').hidden = $('markerLoop').hidden = $('lineLoop').hidden = !activity.defects;
    $('panelUturn').lastChild.textContent = activity.defects ? 'U-turn and waypoint on the curve' : 'Waypoint on the curve';
    $('panelBand').hidden = !activity.defects;
    $('roughToggleText').textContent = activity.sharpTurns ? 'Rough surface sections' : 'Technical trail sections';
    $('panelStrip').lastChild.textContent = activity.sharpTurns ? 'Strips under it: surface (blue, orange, purple), then rough sections' : 'Strips under it: surface (blue, orange, purple), then technical trail';
    $('panelBand').lastChild.textContent = activity.sharpTurns ? 'Pink band: small loop; yellow tick on top: sharp turn' : 'Pink band: small loop';
}

function renderTrip() {
    renderLegend();
    // a run and a bike ride are not the same length
    const { min, max, step } = distanceRange(settings.profiles[settings.active].costing);
    Object.assign($('distance'), { min, max, step });
    settings.trip.distance = Math.min(max, Math.max(min, settings.trip.distance));
    $('heading').value = settings.trip.heading ?? '';
    for (const key of ['distance', 'gain', 'count', 'seed']) {
        $(key).value = settings.trip[key];
    }
    for (const [name, format] of Object.entries(sliders)) {
        $(`${name}Out`).textContent = format();
    }
}
$('heading').oninput = () => {
    settings.trip.heading = $('heading').value === '' ? null : Number($('heading').value);
    persist();
};
for (const key of ['distance', 'gain', 'count', 'seed']) {
    $(key).oninput = () => {
        settings.trip[key] = Number($(key).value);
        persist();
        if (sliders[key]) {
            $(`${key}Out`).textContent = sliders[key]();
        }
    };
}

// ---------------------------------------------------------------- results

let candidates = [];
let selected = null;
let abort = null;
// request and config the candidates were generated with: edits re-route with the same ones
let current = null;
let waypointMarkers = [];

const scoreColor = (total) => `hsl(${Math.round((Math.max(0, total) / 100) * 120)} 55% 42%)`;
const percent = (value) => (value === null ? '–' : `${Math.round(value * 100)}%`);

function drawCandidates() {
    setData('others', {
        type: 'FeatureCollection',
        features: candidates.filter((candidate) => candidate !== selected).map((candidate) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: candidate.shape } }))
    });
    if (selected) {
        const point = (coordinates, color, stroke = '#fff') => ({ type: 'Feature', properties: { color, stroke }, geometry: { type: 'Point', coordinates } });
        setData('selected', { type: 'FeatureCollection', features: routeSegments(selected, overlays.colorBy) });
        const sectionFeatures = (sections) => ({
            type: 'FeatureCollection',
            features: sections.map((section) => ({
                type: 'Feature',
                properties: { color: SECTION_HEX[section.kind], label: section.label },
                geometry: { type: 'LineString', coordinates: section.coordinates }
            }))
        });
        setData('sections-grade', sectionFeatures(selected.stats.sections.filter((section) => section.group === 'grade')));
        setData('sections-surface', sectionFeatures(selected.stats.sections.filter((section) => section.group === 'surface')));
        setData('sections-label', sectionFeatures(selected.stats.sections.filter((section) => section.group === 'grade' && section.lengthM >= 150)));
        setData('detours', {
            type: 'FeatureCollection',
            features: selected.stats.detours.map((detour) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: detour.coordinates } }))
        });
        setData('issues', {
            type: 'FeatureCollection',
            features: [
                ...selected.stats.uturnPoints.map((coordinates) => point(coordinates, '#d62828')),
                ...selected.stats.detours.map((detour) => point(detour.apex, '#e91e8c')),
                ...selected.stats.sharpTurnPoints.map((coordinates) => point(coordinates, '#ffd60a', '#222'))
            ]
        });
    }
}

function renderResults() {
    const sorted = [...candidates].sort(byRank);
    $('results').replaceChildren(
        ...sorted.map((candidate, rank) => {
            const { stats } = candidate;
            const card = document.createElement('div');
            card.className = `card${candidate === selected ? ' selected' : ''}`;
            card.innerHTML = `
                <header><span>#${rank + 1} · ${stats.distanceKm.toFixed(1)} km${candidate.edited ? ' <em>edited</em>' : ''}</span><span class="score" style="background:${scoreColor(candidate.score.total)}">${candidate.score.total}</span></header>
                <dl>
                    <div><dt>gain</dt><dd${candidate.score.gainOk ? '' : ' style="color:#d62828;font-weight:700" title="outside the gain tolerance"'}>${stats.gain} m</dd></div>
                    <div><dt>${stats.activity.unpavedLabel}</dt><dd>${percent(stats.unpavedShare)}</dd></div>
                    <div><dt>exposed</dt><dd>${percent(stats.exposure)}</dd></div>
                    <div><dt>overlap</dt><dd>${percent(stats.overlap)}</dd></div>
                    <div><dt>${stats.activity.infraLabel}</dt><dd>${percent(stats.infraShare)}</dd></div>
                    ${stats.activity.defects ? `<div class="${stats.uturns ? 'bad' : ''}"><dt>u-turns</dt><dd>${stats.uturns}</dd></div>
                    <div class="${stats.detours.length ? 'bad' : ''}"><dt>loops</dt><dd>${stats.detours.length}</dd></div>` : ''}
                    ${stats.activity.sharpTurns ? `<div><dt>sharp</dt><dd>${stats.sharpTurns}</dd></div>` : ''}
                    <div><dt>steep</dt><dd>${stats.steepKm.toFixed(1)} km</dd></div>
                    <div><dt>${stats.activity.roughLabel}</dt><dd>${stats.veryRoughKm.toFixed(1)} km</dd></div>
                </dl>`;
            card.onclick = () => {
                autoSelected = false;
                select(candidate);
            };
            return card;
        })
    );
    drawCandidates();
}

// consecutive edges of one class (surface or grade bin) become one line, so the map stays light
function routeSegments(candidate, mode) {
    const classOf = (edge) => (mode === 'grade' ? gradeBin(edge.weighted_grade ?? 0, candidate.stats.gradeBins) : surfaceClass(edge.surface));
    const colorOf = (kind) => (mode === 'grade' ? GRADE_COLORS[kind] : COLORS[kind]);
    const features = [];
    let currentSegment = null;
    for (const edge of candidate.edges) {
        const kind = classOf(edge);
        const points = candidate.shape.slice(edge.begin_shape_index, edge.end_shape_index + 1);
        if (currentSegment && currentSegment.kind === kind) {
            currentSegment.coordinates.push(...points.slice(1));
        } else {
            currentSegment = { kind, coordinates: [...points] };
            features.push(currentSegment);
        }
    }
    return features.map(({ kind, coordinates }) => ({ type: 'Feature', properties: { color: colorOf(kind) }, geometry: { type: 'LineString', coordinates } }));
}

function renderBreakdown(candidate) {
    const rows = Object.entries(candidate.score.terms)
        .filter(([, term]) => term.weight > 0)
        .map(([name, term]) => {
            const satisfaction = Math.round((1 - term.penalty) * 100);
            return `<div class="term" title="weight ${term.weight}"><span>${TERM_LABELS[name]}</span><div class="bar"><i style="width:${satisfaction}%;background:${scoreColor(satisfaction)}"></i></div><span>${satisfaction}</span></div>`;
        });
    $('breakdown').innerHTML = `<b>Quality ${candidate.score.total}</b>${rows.join('')}`;
}

// ---------------------------------------------------------------- diagnosis: what is wrong, which setting to change

function diagnose(candidate) {
    const { stats } = candidate;
    const config = current?.config ?? configFor(settings);
    const request = current?.request ?? { distanceKm: settings.trip.distance, gainTarget: settings.trip.gain };
    const issues = [];
    // the settings of the other costing are not on the panel of this profile
    const available = (fix) => !fix.key || !schemaByKey[fix.key]?.costing || schemaByKey[fix.key].costing === config.costing;
    const add = (level, text, fixes) => issues.push({ level, text, fixes: fixes?.filter(available) });

    if (stats.uturns) {
        add('bad', `${stats.uturns} U-turn${stats.uturns > 1 ? 's' : ''} (red dots): the route goes into a dead end and straight back.`, [
            { text: 'click the numbered waypoint nearest to the dot to remove it' },
            { key: 'repairs', dir: 'raise', text: 'the generator removes the offending waypoint itself' },
            { key: 'through', dir: 'on', text: 'no U-turns on waypoints' },
            { key: 'snapRadius', dir: 'raise', text: 'waypoints stop snapping onto dead ends' },
            { key: 'wUturn', dir: 'raise', text: 'push such candidates down the ranking' }
        ]);
    }
    if (stats.detours.length) {
        add('bad', `${stats.detours.length} small loop${stats.detours.length > 1 ? 's' : ''}, ${Math.round(stats.detourLengthM)} m in total (pink): the route leaves a junction and comes back to it.`, [
            { text: 'click the numbered waypoint nearest to the pink part to remove it' },
            { key: 'repairs', dir: 'raise', text: 'the generator drops the waypoint that causes it' },
            { key: 'waypointsMax', dir: 'lower', text: 'fewer waypoints, fewer forced stops' },
            { key: 'distanceTolerance', dir: 'raise', text: 'no need to pad the distance' },
            { key: 'wDetour', dir: 'raise', text: 'push such candidates down the ranking' },
            { key: 'useRoads', dir: 'raise', text: 'avoiding every road can force a detour' }
        ]);
    }
    if (stats.overlap > config.overlapLimit * 0.4) {
        add('warn', `${Math.round(stats.overlap * 100)}% of the route rides the same road twice.`, [
            { key: 'wOverlap', dir: 'raise', text: 'push out-and-back candidates down' },
            { key: 'waypointsMin', dir: 'raise', text: 'more waypoints spread the loop out' },
            { key: 'aspectMin', dir: 'raise', text: 'rounder loops come back on a different road' }
        ]);
    }
    if (stats.exposure > config.exposureLimit * 0.7) {
        add('warn', `Road exposure ${Math.round(stats.exposure * 100)}%: much of the route is on motor roads ${stats.activity.sidewalk ? 'without a sidewalk' : 'outside bike infrastructure'}.`, [
            { key: 'nonNetworkPenalty', dir: 'raise', text: 'prefer bicycle networks' },
            { key: 'useRoads', dir: 'lower', text: 'prefer tracks and cycleways' },
            { key: 'unpavedPreference', dir: 'raise', text: 'tracks become attractive' },
            { key: 'sidewalkFactor', dir: 'raise', text: 'leave the roadside for paths' },
            { key: 'trailPreference', dir: 'raise', text: 'trails become cheaper, town dearer' },
            { key: 'wExposure', dir: 'raise', text: 'push busy candidates down' }
        ]);
    }
    const unpavedGap = stats.unpavedShare - config.targetUnpaved;
    if (unpavedGap < -0.15) {
        add('warn', `Only ${Math.round(stats.unpavedShare * 100)}% gravel / dirt, target ${Math.round(config.targetUnpaved * 100)}%.`, [
            { key: 'unpavedPreference', dir: 'raise', text: 'the main lever for more gravel' },
            { key: 'avoidBadSurfaces', dir: 'lower', text: 'stop penalising rough surfaces' },
            { key: 'bicycleType', dir: 'Mountain', text: 'barely slowed by dirt' }
        ]);
    } else if (unpavedGap > 0.15) {
        add('info', `${Math.round(stats.unpavedShare * 100)}% gravel / dirt, above the ${Math.round(config.targetUnpaved * 100)}% target.`, [{ key: 'unpavedPreference', dir: 'lower', text: 'less dirt' }]);
    }
    const distanceError = stats.distanceKm / request.distanceKm - 1;
    if (Math.abs(distanceError) > config.distanceTolerance) {
        add('info', `Distance is ${distanceError > 0 ? '+' : ''}${(distanceError * 100).toFixed(0)}% off the target, outside the ±${Math.round(config.distanceTolerance * 100)}% tolerance.`, [
            { key: 'maxIterations', dir: 'raise', text: 'more rescaling attempts' },
            { key: 'distanceTolerance', dir: 'raise', text: 'accept a wider band' }
        ]);
    }
    if (request.gainTarget) {
        const gainError = (stats.gain - request.gainTarget) / Math.max(request.gainTarget, 200);
        if (Math.abs(gainError) > config.gainTolerance) {
            add('info', `Gain ${stats.gain} m, ${gainError > 0 ? 'above' : 'below'} the ${request.gainTarget} m target (±${Math.round(config.gainTolerance * 100)}%).`, [
                { key: 'useHills', dir: gainError > 0 ? 'lower' : 'raise', text: gainError > 0 ? 'flatter routes' : 'hillier routes' },
                { key: 'gainTolerance', dir: 'raise', text: 'accept a wider band' }
            ]);
        }
    }
    if (stats.sharpTurnsPerKm > config.sharpTurnsPerKm * 0.6) {
        add('info', `${stats.sharpTurns} sharp turns (yellow dots).`, [{ key: 'maneuverPenalty', dir: 'raise', text: 'straighter routes' }]);
    }
    return issues;
}

function renderIssues(candidate) {
    const issues = diagnose(candidate);
    const holder = $('issues');
    holder.replaceChildren();
    if (!issues.length) {
        holder.innerHTML = '<div class="issue ok">No defect found on this candidate.</div>';
        return;
    }
    for (const issue of issues) {
        const block = document.createElement('div');
        block.className = `issue ${issue.level}`;
        const title = document.createElement('div');
        title.textContent = issue.text;
        block.append(title);
        const list = document.createElement('ul');
        for (const fix of issue.fixes) {
            const entry = document.createElement('li');
            if (fix.key) {
                const link = document.createElement('a');
                link.textContent = `${schemaByKey[fix.key].label} ${fix.dir === 'raise' ? '↑' : fix.dir === 'lower' ? '↓' : `→ ${fix.dir}`}`;
                link.onclick = () => focusSetting(fix.key);
                entry.append(link, ` ${fix.text}`);
            } else {
                entry.textContent = fix.text;
            }
            list.append(entry);
        }
        block.append(list);
        holder.append(block);
    }
}

// ---------------------------------------------------------------- waypoints: remove / move

function clearWaypointMarkers() {
    for (const waypointMarker of waypointMarkers) {
        waypointMarker.remove();
    }
    waypointMarkers = [];
}

function showWaypoints(candidate) {
    clearWaypointMarkers();
    const points = resample(candidate.shape, 20);
    candidate.waypoints.forEach((waypoint, index) => {
        // shown where the route actually passes the waypoint
        let nearest = points[0];
        let nearestDistance = Infinity;
        for (const point of points) {
            const distance = (point[0] - waypoint[0]) ** 2 + ((point[1] - waypoint[1]) * 1.4) ** 2;
            if (distance < nearestDistance) {
                nearestDistance = distance;
                nearest = point;
            }
        }
        const element = document.createElement('div');
        element.className = 'wp';
        element.textContent = String(index + 1);
        element.title = 'click: remove this waypoint · drag: move it';
        let dragged = false;
        const waypointMarker = new Marker({ element, draggable: true }).setLngLat(nearest).addTo();
        waypointMarker.on('dragstart', () => (dragged = true));
        waypointMarker.on('dragend', () => {
            const { lng, lat } = waypointMarker.getLngLat();
            editWaypoints(candidate.waypoints.map((existing, position) => (position === index ? [lng, lat] : existing)));
        });
        element.addEventListener('click', (event) => {
            event.stopPropagation();
            if (!dragged) {
                editWaypoints(candidate.waypoints.filter((_, position) => position !== index));
            }
            dragged = false;
        });
        waypointMarkers.push(waypointMarker);
    });
}

// null | 'waypoint' (edit the selected loop) | 'via' (must-pass point for the next Generate) | 'approach' (where the loop starts)
let addMode = null;

function setAddMode(mode) {
    addMode = mode;
    $('addWaypoint').classList.toggle('active', mode === 'waypoint');
    $('addWaypoint').textContent = mode === 'waypoint' ? 'Click the map… (Esc)' : '+ Waypoint';
    $('addVia').classList.toggle('active', mode === 'via');
    $('addVia').textContent = mode === 'via' ? 'Click the map… (Esc)' : '+ Must-pass point';
    $('addApproach').classList.toggle('active', mode === 'approach');
    $('addApproach').textContent = mode === 'approach' ? 'Click the map… (Esc)' : '+ Approach (where you start)';
    canvas.style.cursor = mode ? 'crosshair' : '';
}

$('addWaypoint').onclick = () => setAddMode(addMode === 'waypoint' ? null : 'waypoint');
$('addVia').onclick = () => setAddMode(addMode === 'via' ? null : 'via');
$('addApproach').onclick = () => setAddMode(addMode === 'approach' ? null : 'approach');

// ---------------------------------------------------------------- must-pass points (before generating)

let viaPoints = [];
let viaMarkers = [];

function showViaPoints() {
    for (const viaMarker of viaMarkers) {
        viaMarker.remove();
    }
    viaMarkers = viaPoints.map((point, index) => {
        const element = document.createElement('div');
        element.className = 'wp via';
        element.textContent = String(index + 1);
        element.title = 'must-pass point: click to remove, drag to move';
        let dragged = false;
        const viaMarker = new Marker({ element, draggable: true }).setLngLat(point).addTo();
        viaMarker.on('dragstart', () => (dragged = true));
        viaMarker.on('dragend', () => {
            const { lng, lat } = viaMarker.getLngLat();
            viaPoints[index] = [lng, lat];
        });
        element.addEventListener('click', (event) => {
            event.stopPropagation();
            if (!dragged) {
                viaPoints.splice(index, 1);
                showViaPoints();
            }
            dragged = false;
        });
        return viaMarker;
    });
    $('clearVia').hidden = !viaPoints.length;
    $('viaHint').textContent = viaPoints.length ? `${viaPoints.length} must-pass point${viaPoints.length > 1 ? 's' : ''}: every loop goes through ${viaPoints.length > 1 ? 'them' : 'it'}. Click Generate to apply.` : '';
}

// where you start when the loop is around the red pin: the way to the pin and back counts in the loop
let approachPoint = null;
let approachMarker = null;

function setApproach(point) {
    approachPoint = point;
    approachMarker?.remove();
    approachMarker = null;
    if (point) {
        const element = document.createElement('div');
        element.className = 'wp via approach';
        element.textContent = 'A';
        element.title = 'where you start (approach): click to remove, drag to move';
        let dragged = false;
        approachMarker = new Marker({ element, draggable: true }).setLngLat(point).addTo();
        approachMarker.on('dragstart', () => (dragged = true));
        approachMarker.on('dragend', () => {
            const { lng, lat } = approachMarker.getLngLat();
            approachPoint = [lng, lat];
        });
        element.addEventListener('click', (event) => {
            event.stopPropagation();
            if (!dragged) {
                setApproach(null);
            }
            dragged = false;
        });
    }
    $('clearApproach').hidden = !point;
    $('addApproach').hidden = false;
}
$('clearApproach').onclick = () => setApproach(null);

function addViaPoint(point) {
    viaPoints.push(point);
    showViaPoints();
}

$('clearVia').onclick = () => {
    viaPoints = [];
    showViaPoints();
};

// inserted in loop order: before the first waypoint that the route reaches after the new point
function addWaypoint(point) {
    const { meters } = locate(track, point);
    const waypoints = selected.waypoints;
    const next = waypoints.findIndex((waypoint) => locate(track, waypoint).meters > meters);
    const index = next === -1 ? waypoints.length : next;
    editWaypoints([...waypoints.slice(0, index), point, ...waypoints.slice(index)]);
}

async function editWaypoints(waypoints, restore = false) {
    if (!selected || !current) {
        return;
    }
    if (!waypoints.length) {
        $('status').textContent = 'a loop needs at least one waypoint';
        showWaypoints(selected);
        return;
    }
    $('status').textContent = 'rerouting…';
    try {
        const updated = await rerouteCandidate(selected, waypoints, current.request, current.config, api);
        if (restore) {
            updated.edited = false;
            updated.originalWaypoints = undefined;
        }
        candidates = candidates.map((candidate) => (candidate === selected ? updated : candidate));
        $('status').textContent = `rerouted through ${waypoints.length} waypoint${waypoints.length > 1 ? 's' : ''}`;
        select(updated, false);
    } catch (error) {
        $('status').textContent = `reroute failed: ${error.message}`;
        showWaypoints(selected);
    }
}

$('detailToggle').onclick = () => {
    const collapsed = $('detail').classList.toggle('collapsed');
    $('detailToggle').textContent = collapsed ? 'Details ▴' : 'Details ▾';
};

const legendClosed = localStorage.getItem('loopdemo.legend') === 'closed';
$('mapLegend').classList.toggle('closed', legendClosed);
$('legendToggle').textContent = legendClosed ? 'Legend ▸' : 'Legend ▾';
$('legendToggle').onclick = () => {
    const closed = $('mapLegend').classList.toggle('closed');
    $('legendToggle').textContent = closed ? 'Legend ▸' : 'Legend ▾';
    localStorage.setItem('loopdemo.legend', closed ? 'closed' : 'open');
};

$('restoreWaypoints').onclick = () => {
    if (selected?.originalWaypoints) {
        editWaypoints(selected.originalWaypoints, true);
    }
};

const km = (value) => `${value.toFixed(1)} km`;

function stack(items) {
    const shown = items.filter((item) => item.value > 0.005);
    const total = shown.reduce((sum, item) => sum + item.value, 0) || 1;
    return `<div class="stack">${shown.map((item) => `<i style="width:${(item.value / total) * 100}%;background:${item.color}" title="${item.label}"></i>`).join('')}</div>
        <div class="stackkey">${shown.map((item) => `<span><i style="background:${item.color}"></i>${item.label}</span><span>${km(item.value)} · ${Math.round((item.value / total) * 100)}%</span>`).join('')}</div>`;
}

// Valhalla `use` + road class folded into what a rider cares about
function roadTypes(stats) {
    const groups = { cycleway: ['Cycleway', '#2e8b57'], track: ['Track', '#a0522d'], trail: ['Path / trail', '#7b2cbf'], quiet: ['Quiet road', '#7aa6c2'], tertiary: ['Tertiary road', '#e0a030'], busy: ['Busy road', '#d62828'], other: ['Other', '#999'] };
    const totals = {};
    const add = (key, length) => (totals[key] = (totals[key] ?? 0) + length);
    for (const [use, length] of Object.entries(stats.uses)) {
        if (use === 'cycleway' || use === 'mountain_bike') add('cycleway', length);
        else if (use === 'track') add('track', length);
        else if (['path', 'footway', 'pedestrian', 'bridleway', 'steps'].includes(use)) add('trail', length);
        else if (use !== 'road') add(['service_road', 'driveway', 'living_street', 'alley'].includes(use) ? 'quiet' : 'other', length);
    }
    for (const [roadClass, length] of Object.entries(stats.roadClasses)) {
        add(['motorway', 'trunk', 'primary', 'secondary'].includes(roadClass) ? 'busy' : roadClass === 'tertiary' ? 'tertiary' : 'quiet', length);
    }
    return Object.entries(groups).map(([key, [label, color]]) => ({ label, color, value: totals[key] ?? 0 }));
}

function sectionRow(section, index) {
    const grade = section.group === 'grade';
    const detail = grade ? `max ${Math.abs(section.maxGrade)}%` : '';
    const color = SECTION_HEX[section.kind];
    const name = section.names.length ? ` · ${section.names[0]}` : '';
    return `<button class="section" style="border-left-color:${color}" data-index="${index}" title="Show on the map"><b>${section.label}</b> ${section.lengthM >= 1000 ? km(section.lengthM / 1000) : `${Math.round(section.lengthM)} m`} <small>at km ${section.startKm.toFixed(1)} ${detail}${name}</small></button>`;
}

function renderStats(candidate) {
    const { stats } = candidate;
    const hours = candidate.timeSeconds / 3600;
    const time = `${Math.floor(hours)} h ${String(Math.round((hours % 1) * 60)).padStart(2, '0')}`;
    const steep = stats.sections.filter((section) => section.group === 'grade' && section.kind !== 'descent').sort((first, second) => second.lengthM * second.avgGrade - first.lengthM * first.avgGrade);
    const descents = stats.sections.filter((section) => section.kind === 'descent').sort((first, second) => second.lengthM - first.lengthM);
    const rough = stats.sections.filter((section) => section.kind === 'veryRough').sort((first, second) => second.lengthM - first.lengthM);
    const key = (label, value) => `<div><span>${label}</span><b>${value}</b></div>`;
    $('stats').innerHTML = `
        <h5>Route</h5>
        <div class="keynums">
            ${key('distance', km(stats.distanceKm))}
            ${key('time', candidate.timeSeconds ? time : '–')}
            ${key('avg speed', candidate.timeSeconds ? `${(stats.distanceKm / hours).toFixed(1)} km/h` : '–')}
            ${key('gain', `${stats.gain} m`)}
            ${key('loss', `${stats.loss} m`)}
            ${key('m / km', Math.round(stats.gain / stats.distanceKm))}
            ${key('lowest', stats.minElevation === null ? '–' : `${Math.round(stats.minElevation)} m`)}
            ${key('highest', stats.maxElevation === null ? '–' : `${Math.round(stats.maxElevation)} m`)}
            ${key('max slope', `+${stats.maxUp}% / ${stats.maxDown}%`)}
            ${key('steep climbs', km(stats.steepKm))}
            ${key(stats.activity.sharpTurns ? 'very rough' : 'technical trail', km(stats.veryRoughKm))}
            ${key(stats.activity.infraLabel, percent(stats.infraShare))}
        </div>
        <h5>Surface</h5>
        ${stack(Object.entries(stats.surfaces).map(([surface, value]) => ({ label: surface.replace('_', ' '), color: SURFACE_COLORS[surface] ?? '#999', value })).sort((first, second) => second.value - first.value))}
        <h5>Grade</h5>
        ${stack(stats.gradeBins.map((bin, index) => ({ label: bin.label, color: GRADE_COLORS[index], value: stats.gradeKm[index] })))}
        <h5>Road type</h5>
        ${stack(roadTypes(stats))}
        <h5>Steepest climbs (${steep.length})</h5>
        ${steep.slice(0, 5).map((section) => sectionRow(section, stats.sections.indexOf(section))).join('') || '<small>none</small>'}
        <h5>Steep descents (${descents.length})</h5>
        ${descents.slice(0, 3).map((section) => sectionRow(section, stats.sections.indexOf(section))).join('') || '<small>none</small>'}
        <h5>Very rough surface (${rough.length})</h5>
        ${rough.slice(0, 5).map((section) => sectionRow(section, stats.sections.indexOf(section))).join('') || '<small>none</small>'}`;
    $('stats').querySelectorAll('.section').forEach((button) => {
        button.onclick = () => focusSection(stats.sections[Number(button.dataset.index)]);
    });
}

// ---------------------------------------------------------------- map <-> profile link

const profile = createProfile({
    canvas: $('profile'),
    tip: $('profileTip'),
    onHover: (meters) => {
        hoverMeters = meters;
        updateMapCursor();
    },
    onSelect: (meters) => pinAt(meters, { center: true })
});
let track = null;
let hoverMeters = null;
let pinnedMeters = null;

function updateMapCursor() {
    const meters = hoverMeters ?? pinnedMeters;
    setData('cursor', meters === null || !track ? empty : { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: pointAt(track, meters) } });
}

function clearPin() {
    pinnedMeters = null;
    profile.setPinned(null);
    setData('focus', empty);
    updateMapCursor();
}

/** Pin a position (and the section it is in) on both the map and the profile. */
function pinAt(meters, { center = false, section = profile.sectionAt(meters), fit = false } = {}) {
    pinnedMeters = meters;
    profile.setPinned(meters, section);
    setData('focus', section ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: section.coordinates } } : empty);
    updateMapCursor();
    if (fit && section) {
        fitView(section.coordinates, { top: 80, left: 80, right: 80, bottom: detailHeight() + 40 }, 0.6);
    } else if (center && !inView(pointAt(track, meters))) {
        camera.moveTo(pointAt(track, meters), { duration: 0.4 });
    }
}

function inView(point) {
    const { x, y } = camera.mapToScreen(point);
    const { min, max } = mapRect();
    return x >= min.x && x <= max.x && y >= min.y && y <= max.y;
}

function focusSection(section) {
    pinAt((track.cumulative[section.from] + track.cumulative[section.to]) / 2, { section, fit: true });
}

addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        setAddMode(null);
        clearPin();
    }
});

for (const [name, other] of [['tabQuality', 'tabStats'], ['tabStats', 'tabQuality']]) {
    $(name).onclick = () => {
        $(name).classList.add('on');
        $(other).classList.remove('on');
        $('breakdown').hidden = name !== 'tabQuality';
        $('stats').hidden = name !== 'tabStats';
    };
}

$('showGrade').checked = overlays.grade;
$('showRough').checked = overlays.rough;
$('colorBy').value = overlays.colorBy;
$('showGrade').onchange = () => {
    overlays.grade = $('showGrade').checked;
    applyOverlayState();
};
$('showRough').onchange = () => {
    overlays.rough = $('showRough').checked;
    applyOverlayState();
};
$('colorBy').onchange = () => {
    overlays.colorBy = $('colorBy').value;
    applyOverlayState();
    drawCandidates();
};

function select(candidate, fit = true) {
    selected = candidate;
    $('detail').hidden = false;
    track = profile.setRoute(candidate);
    hoverMeters = null;
    clearPin();
    renderBreakdown(candidate);
    renderStats(candidate);
    renderIssues(candidate);
    $('restoreWaypoints').hidden = !candidate.edited;
    $('addWaypoint').hidden = false;
    $('request').textContent =
        `costing_options ${JSON.stringify(candidate.options)}\n` +
        `${candidate.waypoints.length} waypoints · ${candidate.attempts} route calls · ${candidate.repairs} repairs · length error ${(candidate.lengthError * 100).toFixed(1)}%`;
    renderResults();
    showWaypoints(candidate);
    if (fit) {
        fitView(candidate.shape, { top: 50, left: 40, right: 40, bottom: detailHeight() + 20 }, 0.6);
    }
}

let autoSelected = true;

function selectBest() {
    const best = [...candidates].sort(byRank)[0];
    if (best) {
        autoSelected = true;
        select(best);
    }
}

// the server builds loops in batches: a few come back fast and the best ones are the cleanest
const SERVER_BATCH = 4;
// the most loops the server gives in one request (service_limits.round_trip.max_candidates)
const SERVER_MAX = 10;
let serverBatches = 0;

function sameLoop(first, second) {
    const step = Math.max(1, Math.floor(first.shape.length / 40));
    let near = 0;
    let sampled = 0;
    for (let index = 0; index < first.shape.length; index += step) {
        sampled++;
        near += second.shape.some((point) => haversine(first.shape[index], point) < 30) ? 1 : 0;
    }
    return near / sampled > 0.9;
}

async function moreLoops() {
    if (!current || !abort) {
        return;
    }
    $('moreLoops').disabled = true;
    serverBatches++;
    const request = { ...current.request, count: SERVER_BATCH, seed: current.request.seed + serverBatches * 1000 };
    const before = candidates.length;
    try {
        await generateServerLoops(request, current.config, api, {
            signal: abort.signal,
            onCandidate: (candidate) => {
                if (!candidates.some((existing) => sameLoop(candidate, existing))) {
                    candidates.push(candidate);
                    renderResults();
                }
            }
        });
        $('status').textContent = `${candidates.length - before} more loops`;
    } catch (error) {
        $('status').textContent = `more loops failed: ${error.message}`;
    }
    $('moreLoops').disabled = false;
}

$('moreLoops').onclick = moreLoops;

async function generate() {
    if (narrow.matches) {
        $('loopdemo').classList.add('closed');
    }
    abort?.abort();
    abort = new AbortController();
    candidates = [];
    selected = null;
    clearWaypointMarkers();
    $('detail').hidden = true;
    for (const name of ['selected', 'issues', 'detours']) {
        setData(name, empty);
    }
    renderResults();
    $('generate').disabled = true;
    const { lng, lat } = marker.getLngLat();
    const started = performance.now();
    const request = {
        start: [lng, lat],
        distanceKm: settings.trip.distance,
        gainTarget: settings.trip.gain,
        count: settings.trip.count,
        seed: settings.trip.seed,
        heading: settings.trip.heading,
        approach: approachPoint ? [...approachPoint] : null,
        via: viaPoints.map((point) => [...point])
    };
    const config = { ...configFor(settings) };
    if (request.approach && !config.serverEngine) {
        request.approach = null;
        $('status').textContent = 'the approach needs the server engine: ignored';
    }
    serverBatches = 0;
    $('moreLoops').hidden = !config.serverEngine;
    if (config.serverEngine) {
        request.count = Math.min(request.count, SERVER_MAX);
    }
    current = { request, config };
    autoSelected = true;
    $('status').textContent = 'generating…';
    let lastError = '';
    let serverWarnings = [];
    // a request the router refuses (no loop from here) must not leave the page waiting
    try {
        await (config.serverEngine ? generateServerLoops : generateLoops)(request, config, api, {
            signal: abort.signal,
            onWarnings: (warnings) => {
                serverWarnings = warnings;
            },
            onCandidate: (candidate, replaced) => {
                if (replaced) {
                    candidates = candidates.map((existing) => (existing === replaced ? candidate : existing));
                    if (selected === replaced && autoSelected) {
                        select(candidate, false);
                    }
                } else {
                    candidates.push(candidate);
                }
                renderResults();
            },
            onFirstPass: () => {
                if (request.gainTarget && config.gainRetries) {
                    $('status').textContent = 'looking for better gain…';
                }
                if (autoSelected) {
                    selectBest();
                }
            },
            onProgress: ({ done, total, error }) => {
                lastError = error ?? lastError;
                $('status').textContent = `${done}/${total} candidates${lastError ? ` · last error: ${lastError}` : ''}`;
            }
        });
    } catch (error) {
        lastError = error.message;
    }
    $('generate').disabled = false;
    $('status').textContent = `${candidates.length} loops in ${((performance.now() - started) / 1000).toFixed(1)} s · ${PROFILE_DEFAULTS[settings.active].label} profile${lastError ? ` · last error: ${lastError}` : ''}`;
    const best = [...candidates].sort(byRank)[0];
    if (best) {
        // the server says it for itself, in the same measure as the loops it returned
        const gainMissed = config.serverEngine ? serverWarnings.some(({ code }) => code === 406) : !best.score.gainOk;
        for (const { code, text } of serverWarnings) {
            if (code !== 406) {
                $('status').textContent += ` · ${text}`;
            }
        }
        if (gainMissed) {
            const tolerance = Math.round(config.gainTolerance * 100);
            const closest = candidates.reduce((nearest, candidate) => (Math.abs(candidate.stats.gain - request.gainTarget) < Math.abs(nearest.stats.gain - request.gainTarget) ? candidate : nearest));
            $('status').textContent += ` · none within the gain target: closest has ${closest.stats.gain} m, wanted ${request.gainTarget} m ±${tolerance}%${request.via.length && !config.serverEngine ? ' (the must-pass points may force the climb)' : ''}`;
        }
        if (autoSelected && best !== selected) {
            select(best);
        }
    }
}

$('generate').onclick = generate;
$('reroll').onclick = () => {
    settings.trip.seed += 1;
    persist();
    renderTrip();
    generate();
};

mountMarkers(map, $('markers'), canvas);
marker.setLngLat(START).addTo();
addOverlays();
renderProfiles();
renderSettings();
renderTrip();
await applyBasemap();
fitView([[5.78, 45.25], [5.98, 45.40]], {}, 0);
