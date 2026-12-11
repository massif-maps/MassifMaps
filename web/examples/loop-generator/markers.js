// The pins are HTML (numbered, styled by the page's CSS), so they sit in a layer over the canvas and
// follow the camera. The API is the part of maplibregl.Marker the page used.

let camera = null;
let layer = null;
let canvas = null;
const markers = new Set();

export function mountMarkers(map, markerLayer, mapCanvas) {
    camera = map.camera();
    layer = markerLayer;
    canvas = mapCanvas;
    map.onMove(placeAll);
    addEventListener('resize', placeAll);
}

export const placeAll = () => markers.forEach((marker) => marker.place());

/** The camera works in device pixels, the page in CSS ones. */
export const pixelRatio = () => canvas.width / canvas.clientWidth;

const PIN = `<svg width="27" height="41" viewBox="0 0 12 16"><path d="M6 0C2.7 0 0 2.6 0 5.8 0 10 6 16 6 16s6-6 6-10.2C12 2.6 9.3 0 6 0z" fill="COLOR" /><circle cx="6" cy="5.8" r="2.2" fill="#fff" /></svg>`;

const onCanvas = (event) => {
    const box = canvas.getBoundingClientRect();
    const ratio = pixelRatio();
    return [(event.clientX - box.left) * ratio, (event.clientY - box.top) * ratio];
};

export class Marker {
    constructor({ element, draggable = false, color = '#d62828' } = {}) {
        this.pin = !element;
        this.element = element ?? Object.assign(document.createElement('div'), { innerHTML: PIN.replace('COLOR', color) });
        this.element.style.cursor = draggable ? 'grab' : '';
        this.listeners = {};
        this.lngLat = null;
        if (draggable) {
            this.element.addEventListener('pointerdown', (event) => this.startDrag(event));
        }
    }

    setLngLat(lngLat) {
        this.lngLat = lngLat;
        this.place();
        return this;
    }

    getLngLat() {
        return { lng: this.lngLat[0], lat: this.lngLat[1] };
    }

    addTo() {
        layer.append(this.element);
        markers.add(this);
        this.place();
        return this;
    }

    remove() {
        this.element.remove();
        markers.delete(this);
    }

    on(name, listener) {
        this.listeners[name] = listener;
        return this;
    }

    place() {
        if (!this.lngLat || !this.element.isConnected) {
            return;
        }
        const ratio = pixelRatio();
        const { x, y } = camera.mapToScreen(this.lngLat);
        const box = layer.getBoundingClientRect();
        const origin = canvas.getBoundingClientRect();
        this.element.style.transform = `translate(${x / ratio + origin.left - box.left}px, ${y / ratio + origin.top - box.top}px) translate(-50%, ${this.pin ? '-100%' : '-50%'})`;
        this.element.style.left = '0';
        this.element.style.top = '0';
    }

    startDrag(event) {
        event.preventDefault();
        const from = [event.clientX, event.clientY];
        let moved = false;
        const element = this.element;
        element.setPointerCapture(event.pointerId);
        const move = (next) => {
            if (!moved && Math.hypot(next.clientX - from[0], next.clientY - from[1]) < 4) {
                return;
            }
            if (!moved) {
                moved = true;
                this.listeners.dragstart?.();
            }
            this.setLngLat(camera.screenToMap(...onCanvas(next)).slice(0, 2));
        };
        const end = () => {
            element.removeEventListener('pointermove', move);
            element.removeEventListener('pointerup', end);
            if (moved) {
                this.listeners.dragend?.();
            }
        };
        element.addEventListener('pointermove', move);
        element.addEventListener('pointerup', end);
    }
}
