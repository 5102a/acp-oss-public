import type { SubtitleStyle } from './mv-subtitles.ts';

/** ASS vector glyph layers: no image model, substituted lyrics or invented word timing. */
export function subtitleArtLayers(style: SubtitleStyle, text: string, size: { width: number; height: number }): Array<{ layer: number; tags: string; text: string }> {
  const accent = style.accent ?? '&H0000DFFF', ink = '&H00171220';
  const colored = (color: string) => `\\1c${color}&\\3c${color}&`;
  const x = style.position_x === undefined ? size.width / 2 : Math.round(size.width * style.position_x / 100 * 1e6) / 1e6;
  const y = style.position_y === undefined ? size.height - style.margin_v : Math.round(size.height * style.position_y / 100 * 1e6) / 1e6;
  const position = style.position_x !== undefined || style.position_y !== undefined ? `\\pos(${x},${y})` : '';
  const weight = style.font_bold !== undefined ? `\\b${style.font_bold ? 1 : 0}` : style.font_id === 'yahei' ? '\\b0' : style.font_id === 'yahei-bold' ? '\\b1' : '';
  const layer = (n: number, tags: string, content = text) => ({ layer: n, tags: `{${tags.includes('\\pos(') ? '' : position}${tags}${weight}}`, text: content });
  const offset = (dx: number, dy: number, color: string) => `\\pos(${x + dx},${y + dy})${colored(color)}\\1a&H00&\\shad0`;
  const cut = Math.round(y - style.font_size * .5), left = x - size.width / 2, right = left + size.width;
  const step = Math.round(style.font_size * .6), points = Array.from({ length: Math.ceil(size.width / step) + 1 }, (_, i) => `${left + i * step} ${cut + Math.round(style.font_size * (i % 2 ? .3 : -.3))}`).reverse().join(' ');
  const split = (tags: string) => [layer(0, `${tags}\\bord.8\\shad0`), layer(1, `${tags}${colored(accent)}\\clip(m ${left} 0 l ${right} 0 ${right} ${cut} ${points} ${left} 0)\\bord0\\shad0`)];
  const letterColors = (step: number) => text.split(/(\\N)/).map(part => part === '\\N' ? part : [...part].map((char, i) => `{${colored(i % step ? style.primary : accent)}}${char}`).join('')).join('');
  switch (style.style_id) {
    case 'letter-blade': return [layer(0, '\\b0\\fax-.08\\bord.7\\shad0')];
    case 'letter-dry': return [layer(0, `\\b0\\bord1.5\\3c${style.primary}&\\shad0`)];
    case 'letter-paper': return split('\\b0');
    case 'letter-ribbon': return [
      layer(0, `${offset(3, 2, accent)}\\b0\\bord.6`),
      layer(1, '\\b0\\bord.35\\shad0'),
    ];
    case 'letter-carved': {
      const y = Math.round(cut + style.font_size * .2), tilt = Math.round(style.font_size * .2);
      return [layer(0, `\\b0\\bord.4\\shad0\\iclip(m ${left} ${y} l ${right} ${y - tilt} ${right} ${y - tilt + 2} ${left} ${y + 2})`, letterColors(3))];
    }
    case 'letter-ink': return [layer(0, '\\b0\\bord.2\\shad0', letterColors(4))];
    case 'letter-bands': return [layer(0, `${offset(4, 3, accent)}\\b0\\bord.8`), ...split('\\b0\\fax.06').map(item => ({ ...item, layer: item.layer + 1 }))];
    case 'letter-script': return [layer(0, '\\b0\\fax-.04\\bord.3\\shad0')];
    case 'letter-soft': return [layer(0, '\\b0\\bord1\\shad0')];
    case 'letter-silk': return [layer(0, `${offset(-2, 2, accent)}\\b0\\bord.3`), layer(1, '\\b0\\bord.3\\shad0', letterColors(3))];
    case 'art-comic': return [
      layer(0, `${offset(12, 12, accent)}\\b1\\fscx108\\fax-.12\\frz-2\\bord10`),
      layer(1, '\\b1\\fscx108\\fax-.12\\frz-2\\bord11\\3c&H00FFFFFF&\\shad0'),
      layer(2, `\\b1\\fscx108\\fax-.12\\frz-2\\bord7\\3c${ink}&\\shad0`),
      layer(3, '\\b1\\fscx108\\fax-.12\\frz-2\\bord0\\shad0'),
    ];
    case 'art-neon': return [
      layer(0, `${colored(accent)}\\1a&HFF&\\blur14\\bord7\\shad0`),
      layer(1, `${colored(accent)}\\1a&HFF&\\blur5\\bord4\\shad0`),
      layer(2, `\\1a&HFF&\\3c${style.primary}&\\bord1.4\\blur.2\\shad0`),
    ];
    case 'art-brush': return [
      layer(0, `${offset(6, 6, accent)}\\b1\\fscx112\\fscy120\\fax-.22\\frz4\\bord1`),
      layer(1, '\\b1\\fscx112\\fscy120\\fax-.22\\frz4\\bord.5\\3c&H00101010&\\shad0'),
    ];
    case 'art-metal': return [
      ...Array.from({ length: 8 }, (_, i) => layer(i, `${offset(16 - i * 2, 16 - i * 2, accent)}\\b1\\fscx112\\fscy90\\bord1`)),
      layer(9, '\\b1\\fscx112\\fscy90\\bord1.4\\3c&H00452B12&\\shad0'),
    ];
    case 'art-collage': return [layer(0, `\\b1\\frz-3\\fax.10\\bord3\\3c&H00202020&\\shad6\\4c&H00FFFFFF&`,
      text.split(/(\\N)/).map(part => part === '\\N' ? part : [...part].map((char, i) => `{${colored(i % 2 ? accent : style.primary)}\\fscx${i % 2 ? 86 : 110}\\fscy${i % 2 ? 112 : 92}}${char}`).join('')).join(''))];
    case 'art-glitch': return [
      layer(0, `${offset(-10, 3, '&H006244FF')}\\b1\\fscx112\\fscy88\\fax.16\\bord0`),
      layer(1, `${offset(10, -3, accent)}\\b1\\fscx112\\fscy88\\fax.16\\bord0`),
      layer(2, '\\b1\\fscx112\\fscy88\\fax.16\\bord1\\3c&H00171220&\\shad0'),
    ];
    default: return [{ layer: 0, tags: position || style.font_bold !== undefined ? `{${position}${style.font_bold !== undefined ? weight : ''}}` : '', text }];
  }
}
