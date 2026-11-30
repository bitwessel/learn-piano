const FILLED = 'fill="currentColor" stroke="none"';

const PATHS = {
  back: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  play: `<path ${FILLED} d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l11-6.8a.8.8 0 0 0 0-1.4l-11-6.8A.8.8 0 0 0 8 5.2z"/>`,
  pause: `<rect ${FILLED} x="6.5" y="5" width="4" height="14" rx="1"/><rect ${FILLED} x="13.5" y="5" width="4" height="14" rx="1"/>`,
  skip: `<path ${FILLED} d="M5.5 5.7v12.6a.8.8 0 0 0 1.25.66l9.2-6.3a.8.8 0 0 0 0-1.32l-9.2-6.3a.8.8 0 0 0-1.25.66z"/><path d="M18.5 5.5v13"/>`,
  restart: '<path d="M3.5 12a8.5 8.5 0 1 0 2.8-6.3L3.5 8"/><path d="M3.5 3.5V8H8"/>',
  loop: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  settings:
    '<path d="M4 6h8"/><path d="M18 6h2"/><circle cx="15" cy="6" r="2.2"/><path d="M4 12h2"/><path d="M12 12h8"/><circle cx="9" cy="12" r="2.2"/><path d="M4 18h10"/><path d="M20 18h0"/><circle cx="17" cy="18" r="2.2"/>',
  mic: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3"/>',
  micOff:
    '<path d="M9 9.5V12a3 3 0 0 0 4.7 2.5"/><path d="M15 11V6a3 3 0 0 0-5.6-1.5"/><path d="M5.5 11.5a6.5 6.5 0 0 0 10.4 5.2"/><path d="M18.5 11.5a6.5 6.5 0 0 1-.4 2.2"/><path d="M12 18v3"/><path d="m4 4 16 16"/>',
  midi: `<circle cx="12" cy="12" r="9"/><circle ${FILLED} cx="7.3" cy="12.5" r="1.1"/><circle ${FILLED} cx="8.8" cy="8.6" r="1.1"/><circle ${FILLED} cx="12" cy="7" r="1.1"/><circle ${FILLED} cx="15.2" cy="8.6" r="1.1"/><circle ${FILLED} cx="16.7" cy="12.5" r="1.1"/><path d="M10.5 20.8v-2h3v2"/>`,
  upload: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="m6 7 1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12"/><path d="M9 7V4h6v3"/>',
  close: '<path d="m6 6 12 12"/><path d="M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  speed: '<path d="M5.2 18a8.5 8.5 0 1 1 13.6 0"/><path d="m12 14 3.5-5"/>',
  alert: '<path d="M12 8v5"/><path d="M12 16.5h0"/><circle cx="12" cy="12" r="9"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName, size = 20): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML =
    `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
    `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${PATHS[name]}</svg>`;
  return tpl.content.firstElementChild as SVGSVGElement;
}

/** The app mark: three piano keys, the middle one "next". Also used as the favicon. */
export function logo(size = 32): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML =
    `<svg class="logo" viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true" focusable="false">` +
    '<rect width="32" height="32" rx="8" fill="#1c1b18"/>' +
    '<rect x="6" y="8" width="6" height="16" rx="1.5" fill="#fbfaf7"/>' +
    '<rect x="13" y="8" width="6" height="16" rx="1.5" fill="#3b82f6"/>' +
    '<rect x="20" y="8" width="6" height="16" rx="1.5" fill="#fbfaf7"/>' +
    '<rect x="10.5" y="8" width="4" height="9" rx="1" fill="#1c1b18"/>' +
    '<rect x="17.5" y="8" width="4" height="9" rx="1" fill="#1c1b18"/>' +
    '</svg>';
  return tpl.content.firstElementChild as SVGSVGElement;
}
