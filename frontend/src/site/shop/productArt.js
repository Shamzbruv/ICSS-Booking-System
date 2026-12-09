/**
 * Studio-style product illustrations for the template demos and the landing
 * page. Rendered as SVG data URIs, so they work offline, load instantly and
 * match each template's colours. Real businesses upload their own photos.
 */

function shade(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const r = clamp(((n >> 16) & 255) + amount);
  const g = clamp(((n >> 8) & 255) + amount);
  const b = clamp((n & 255) + amount);
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

const esc = (text) => String(text || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function label(x, y, w, h, text, sub, color, rx = 6) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#ffffff" opacity="0.94"/>
    <text x="${x + w / 2}" y="${y + h / 2 + (sub ? -2 : 5)}" text-anchor="middle" font-family="Georgia, serif" font-size="${Math.min(15, (w / Math.max(4, text.length)) * 1.7)}" font-weight="700" fill="${color}">${esc(text)}</text>
    ${sub ? `<text x="${x + w / 2}" y="${y + h / 2 + 15}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${Math.min(8, (w - 10) / (sub.length * 0.82))}" letter-spacing="1" fill="${color}" opacity="0.7">${esc(sub.toUpperCase())}</text>` : ''}`;
}

const SHAPES = {
  dropper: (c, t, s) => `
    <rect x="182" y="70" width="36" height="46" rx="8" fill="${shade(c, -60)}"/>
    <rect x="190" y="52" width="20" height="24" rx="10" fill="#2b2b2b"/>
    <rect x="150" y="112" width="100" height="190" rx="22" fill="${c}"/>
    <rect x="160" y="122" width="14" height="160" rx="7" fill="#ffffff" opacity="0.28"/>
    ${label(160, 170, 80, 64, t, s, shade(c, -80))}`,
  pump: (c, t, s) => `
    <rect x="186" y="56" width="58" height="12" rx="6" fill="#2b2b2b"/>
    <rect x="190" y="62" width="12" height="40" fill="#2b2b2b"/>
    <rect x="176" y="96" width="40" height="22" rx="6" fill="${shade(c, -50)}"/>
    <rect x="140" y="114" width="112" height="190" rx="26" fill="${c}"/>
    <rect x="152" y="126" width="16" height="160" rx="8" fill="#ffffff" opacity="0.25"/>
    ${label(152, 172, 88, 70, t, s, shade(c, -80))}`,
  jar: (c, t, s) => `
    <rect x="128" y="138" width="144" height="40" rx="10" fill="${shade(c, -70)}"/>
    <rect x="120" y="172" width="160" height="124" rx="28" fill="${c}"/>
    <rect x="134" y="184" width="16" height="96" rx="8" fill="#ffffff" opacity="0.25"/>
    ${label(150, 204, 100, 60, t, s, shade(c, -80))}`,
  bundle: (c, t, s) => `
    ${[0, 1, 2, 3, 4, 5].map((i) => `<path d="M${150 + i * 18} 70 C ${120 + i * 18} 120, ${185 + i * 18} 160, ${150 + i * 18} 210 S ${175 + i * 18} 280, ${155 + i * 18} 310" stroke="${shade(c, i % 2 ? -25 : 10)}" stroke-width="16" fill="none" stroke-linecap="round"/>`).join('')}
    <rect x="140" y="88" width="122" height="26" rx="8" fill="${shade(c, -70)}"/>
    ${label(150, 240, 100, 52, t, s, shade(c, -90))}`,
  card: (c, t, s) => `
    <g transform="rotate(-8 200 200)">
      <rect x="92" y="122" width="216" height="140" rx="16" fill="${c}"/>
      <rect x="92" y="122" width="216" height="140" rx="16" fill="url(#shine)"/>
      <circle cx="270" cy="158" r="18" fill="#ffffff" opacity="0.35"/>
      <text x="112" y="158" font-family="Georgia, serif" font-size="18" font-weight="700" fill="#ffffff">${esc(t)}</text>
      <text x="112" y="244" font-family="Arial, sans-serif" font-size="11" letter-spacing="3" fill="#ffffff" opacity="0.85">${esc((s || 'Gift card').toUpperCase())}</text>
    </g>`,
  tee: (c, t, s) => `
    <path d="M150 90 L118 104 L86 150 L120 170 L138 146 L138 300 L262 300 L262 146 L280 170 L314 150 L282 104 L250 90 C 240 112, 160 112, 150 90 Z" fill="${c}"/>
    <path d="M150 90 C 160 112, 240 112, 250 90" stroke="${shade(c, -50)}" stroke-width="6" fill="none"/>
    <text x="200" y="200" text-anchor="middle" font-family="Georgia, serif" font-size="20" font-weight="700" fill="#ffffff">${esc(t)}</text>
    <text x="200" y="222" text-anchor="middle" font-family="Arial, sans-serif" font-size="9" letter-spacing="3" fill="#ffffff" opacity="0.8">${esc((s || '').toUpperCase())}</text>`,
  candle: (c, t, s) => `
    <path d="M200 86 C 188 104, 192 118, 200 124 C 208 118, 212 104, 200 86 Z" fill="#ffb547"/>
    <rect x="198" y="122" width="4" height="22" fill="#333"/>
    <rect x="140" y="140" width="120" height="160" rx="18" fill="${c}" opacity="0.92"/>
    <rect x="140" y="140" width="120" height="26" rx="13" fill="${shade(c, 40)}"/>
    ${label(152, 200, 96, 58, t, s, shade(c, -80))}`,
  box: (c, t) => `
    <path d="M110 150 L200 112 L290 150 L200 188 Z" fill="${shade(c, 35)}"/>
    <path d="M110 150 L200 188 L200 302 L110 262 Z" fill="${c}"/>
    <path d="M290 150 L200 188 L200 302 L290 262 Z" fill="${shade(c, -35)}"/>
    <path d="M150 133 L240 171 L240 205" stroke="#ffffff" stroke-width="10" fill="none" opacity="0.7"/>
    <text x="150" y="240" text-anchor="middle" font-family="Georgia, serif" font-size="14" font-weight="700" fill="#ffffff" transform="skewY(24) translate(0 -66)">${esc(t)}</text>`,
  polish: (c, t, s) => `
    <rect x="178" y="64" width="44" height="96" rx="8" fill="#1f1f1f"/>
    <rect x="186" y="72" width="8" height="80" rx="4" fill="#ffffff" opacity="0.2"/>
    <path d="M150 168 Q 150 150 168 150 L 232 150 Q 250 150 250 168 L 256 290 Q 256 304 242 304 L 158 304 Q 144 304 144 290 Z" fill="${c}"/>
    <rect x="160" y="160" width="14" height="130" rx="7" fill="#ffffff" opacity="0.3"/>
    ${label(162, 222, 76, 46, t, s, shade(c, -80))}`,
  spray: (c, t, s) => `
    <rect x="186" y="58" width="44" height="26" rx="6" fill="#2b2b2b"/>
    <rect x="222" y="64" width="34" height="10" rx="5" fill="#2b2b2b"/>
    <rect x="178" y="82" width="48" height="34" rx="10" fill="${shade(c, -60)}"/>
    <rect x="150" y="112" width="104" height="194" rx="20" fill="${c}"/>
    <rect x="162" y="124" width="14" height="164" rx="7" fill="#ffffff" opacity="0.25"/>
    ${label(160, 176, 84, 66, t, s, shade(c, -80))}`,
  book: (c, t, s) => `
    <rect x="124" y="84" width="160" height="224" rx="10" fill="${shade(c, -45)}"/>
    <rect x="116" y="78" width="160" height="224" rx="10" fill="${c}"/>
    <rect x="116" y="78" width="16" height="224" fill="${shade(c, -30)}"/>
    <text x="204" y="160" text-anchor="middle" font-family="Georgia, serif" font-size="19" font-weight="700" fill="#ffffff">${esc(t)}</text>
    <rect x="160" y="178" width="88" height="3" fill="#ffffff" opacity="0.7"/>
    <text x="204" y="206" text-anchor="middle" font-family="Arial, sans-serif" font-size="9" letter-spacing="3" fill="#ffffff" opacity="0.85">${esc((s || '').toUpperCase())}</text>`,
  bottle: (c, t, s) => `
    <rect x="182" y="60" width="36" height="34" rx="6" fill="${shade(c, -70)}"/>
    <path d="M182 92 L218 92 L226 128 Q 262 140 262 176 L262 290 Q 262 306 246 306 L154 306 Q 138 306 138 290 L138 176 Q 138 140 174 128 Z" fill="${c}"/>
    <rect x="150" y="150" width="14" height="140" rx="7" fill="#ffffff" opacity="0.25"/>
    ${label(156, 196, 88, 64, t, s, shade(c, -80))}`
};

/**
 * productArt('jar', '#b3546a', 'Edge Control', 'Hold & shine', '#fdf1f3')
 */
export function productArt(shape, color, title, subtitle = '', background = null) {
  const draw = SHAPES[shape] || SHAPES.box;
  const bg = background || shade(color, 150);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="800" height="800">
    <defs>
      <radialGradient id="bg" cx="50%" cy="38%" r="75%"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="${bg}"/></radialGradient>
      <linearGradient id="shine" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.35"/><stop offset="0.5" stop-color="#ffffff" stop-opacity="0"/></linearGradient>
    </defs>
    <rect width="400" height="400" fill="url(#bg)"/>
    <ellipse cx="200" cy="318" rx="104" ry="14" fill="#000000" opacity="0.10"/>
    ${draw(color, title, subtitle)}
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.replace(/\s{2,}/g, ' '))}`;
}
