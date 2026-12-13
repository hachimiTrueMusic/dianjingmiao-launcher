'use strict';

// 线性图标（currentColor），统一 24×24 视框。
(function () {
  const svg = (body, extra = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" ${extra}>${body}</svg>`;
  const stroke = (body) => svg(body, 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"');
  window.Icons = {
    palette: stroke('<path d="M12 3a9 9 0 1 0 0 18c3 0 1-3 1-4.5s1-2 2.5-2H18c5 0 4-11.5-6-11.5Z"/><path stroke-width="2.7" d="M7 12h.1M9 8h.1M14 7h.1M17 10h.1"/>'),
    info: stroke('<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.4"/>'),
    picture: stroke('<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.5"/><path d="m4 17 5-4 3 2 4-5 5 6"/>'),
    gear: stroke('<circle cx="12" cy="12" r="3"/><path d="M10.26 5.01L10.5 2.52L13.5 2.52L13.74 5.01A7.2 7.2 0 0 1 15.71 5.83L17.64 4.23L19.77 6.36L18.17 8.29A7.2 7.2 0 0 1 18.99 10.26L21.48 10.5L21.48 13.5L18.99 13.74A7.2 7.2 0 0 1 18.17 15.71L19.77 17.64L17.64 19.77L15.71 18.17A7.2 7.2 0 0 1 13.74 18.99L13.5 21.48L10.5 21.48L10.26 18.99A7.2 7.2 0 0 1 8.29 18.17L6.36 19.77L4.23 17.64L5.83 15.71A7.2 7.2 0 0 1 5.01 13.74L2.52 13.5L2.52 10.5L5.01 10.26A7.2 7.2 0 0 1 5.83 8.29L4.23 6.36L6.36 4.23L8.29 5.83A7.2 7.2 0 0 1 10.26 5.01Z"/>'),
    minimize: stroke('<path d="M5 12h14"/>'),
    close: stroke('<path d="M6 6l12 12M18 6L6 18"/>'),
    play: svg('<path d="M9 7.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L9.9 6.7a.6.6 0 0 0-.9.5z" fill="currentColor"/>'),
    pause: svg('<rect x="7.5" y="6.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="13.5" y="6.5" width="3" height="11" rx="1" fill="currentColor"/>'),
    menu: stroke('<path d="M6 7.5h12M6 12h12M6 16.5h12"/>'),
    grid: svg('<rect x="4" y="4" width="7" height="7" rx="2" fill="currentColor"/><rect x="13" y="13" width="7" height="7" rx="2" fill="currentColor"/><rect x="4" y="13" width="7" height="7" rx="2" fill="currentColor"/><path d="M16.5 3.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" fill="currentColor"/>'),
    users: stroke('<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><circle cx="16.5" cy="9.5" r="2.5"/><path d="M15.5 14.2c2.6-.3 4.6 1.3 5 4.3"/>'),
    user: stroke('<circle cx="12" cy="8.5" r="3.6"/><path d="M5 19.5c.8-3.6 3.6-5.6 7-5.6s6.2 2 7 5.6"/>'),
    folder: stroke('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
    refresh: stroke('<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>'),
    download: stroke('<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>'),
    check: stroke('<path d="M5.5 12.5l4.2 4L18.5 7.5"/>'),
    plus: stroke('<path d="M12 5v14M5 12h14"/>'),
    copy: stroke('<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>'),
    wifi: stroke('<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.6 16a5 5 0 0 1 6.8 0"/><path stroke-width="2.6" d="M12 19.5h.01"/>'),
    shield: stroke('<path d="M12 3.5l7 2.8v5.2c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6.3z"/><path d="M8.8 12l2.2 2.2 4.2-4.4"/>'),
    trash: stroke('<path d="M4.5 7h15M9.5 7V5h5v2M6.5 7l1 12.5h9l1-12.5"/>'),
    bell: stroke('<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5h4"/>'),
    calendar: stroke('<rect x="4" y="5.5" width="16" height="14" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>'),
    chevron: stroke('<path d="M9.5 6l6 6-6 6"/>'),
    cloud: stroke('<path d="M7.2 18.5h10.3a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.6 9.2a4.7 4.7 0 0 0 .6 9.3z"/>'),
    cloudUp: stroke('<path d="M7.2 18.5h10.3a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.6 9.2a4.7 4.7 0 0 0 .6 9.3z"/><path d="M12 16.2v-5.4M9.7 12.9l2.3-2.3 2.3 2.3"/>'),
    arrowLeft: stroke('<path d="M14.5 6l-6 6 6 6"/>'),
  };
})();
