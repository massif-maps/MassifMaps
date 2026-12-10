/**
 * @title Loop generator
 * @section search
 * @order 70
 * Loops of a given length and climb from a start you move, found in the page: Valhalla's round_trip
 * action over a routing package of the Chartreuse, then each loop broken down by surface, grade and
 * road. Run, hike or ride; the settings explain what they change.
 */
import { cached, demTiles, massifStyle, vectorTiles } from './shared.mjs';
import { env } from './loop-generator/env.js';

/** Routing is in the `full` module only; run.html loads the module an example names. */
export const variant = 'full';

/** Level 2 tile 743, 541 of the Rhone-Alpes graph: lon 5.75 to 6, lat 45.25 to 45.5. */
const ROUTING_PACKAGE = new URL('./loop-generator/chartreuse.vtiles', import.meta.url);

const osmTiles = () => cached('osm', 40, { type: 'http', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maxZoom: 19 });

export default async function start(host) {
  const map = host.map;
  const fs = map.module.FS;

  // The package is a file in the module's virtual filesystem, which is where the router reads it.
  fs.mkdirTree('/routing');
  fs.writeFile('/routing/chartreuse.vtiles', new Uint8Array(await (await fetch(ROUTING_PACKAGE)).arrayBuffer()));
  const router = map.object('routing', 'loops', { type: 'multi-valhalla-offline' });
  router.call('add', '/routing/chartreuse.vtiles');
  // the generator rules out every edge of an outbound path
  router.call('setConfigurationParameter', 'service_limits.max_exclude_locations', 5000);

  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = new URL('./loop-generator/style.css', import.meta.url).href;
  const loaded = new Promise((resolve) => style.addEventListener('load', resolve));
  document.head.append(style);
  const page = Object.assign(document.createElement('div'), { id: 'loopdemo' });
  page.innerHTML = await (await fetch(new URL('./loop-generator/panel.html', import.meta.url))).text();
  host.root.append(page);
  // a pinch or ctrl+wheel is the map's zoom, never the page's
  addEventListener('wheel', (event) => event.ctrlKey && event.preventDefault(), { passive: false });
  addEventListener('gesturestart', (event) => event.preventDefault());
  page.style.touchAction = 'pan-x pan-y';
  document.getElementById('map').style.touchAction = 'none';
  page.querySelector('#panelToggle').onclick = () => page.classList.toggle('closed');
  await loaded;
  // a small frame is mostly legend otherwise
  if (innerWidth < 800 && !localStorage.getItem('loopdemo.legend')) {
    localStorage.setItem('loopdemo.legend', 'closed');
  }

  Object.assign(env, { map, router, canvas: document.getElementById('map'), massifStyle, vectorTiles, demTiles, osmTiles });
  await import('./loop-generator/app.js');
}
