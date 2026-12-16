import sharp from 'sharp';
import type { OwnerHandlerContext } from './types.js';
import { sendForwardText } from '../reply.js';

function fit(value: string, max: number) {
  let used = 0,
    ret = '';
  for (const c of String(value).replace(/[\u0000-\u001f]/g, ' ')) {
    used += c.codePointAt(0) > 127 ? 1 : 0.58;
    if (used > max) return ret + '…';
    ret += c;
  }
  return ret;
}
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function renderCommandCard(title: string, tag: string, rows: string[][], footer: string) {
  const height = 232 + rows.length * 74;
  const label = (
    text: string,
    x: number,
    y: number,
    size: number,
    color: string,
    weight = 500,
    anchor = 'start'
  ) =>
    `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${escape(text)}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif">
    <defs><linearGradient id="header"><stop stop-color="#713255"/><stop offset="1" stop-color="#39284e"/></linearGradient></defs>
    <rect width="960" height="${height}" rx="32" fill="#181922"/>
    <path d="M0 32Q0 0 32 0H928Q960 0 960 32V141H0Z" fill="url(#header)"/>
    <circle cx="850" cy="69" r="51" fill="none" stroke="#ffc1dd" stroke-width="3"/>
    <circle cx="850" cy="69" r="42" fill="#ff66a6"/>
    ${label('w!', 850, 84, 43, 'white', 800, 'middle')}
    ${label('PIPPI   /   ' + tag, 46, 46, 22, '#ffb6d4', 700)}
    ${label(fit(title, 15), 44, 107, 44, 'white', 700)}
    ${rows
      .map(([a, b, kind], i) => {
        const y = 163 + i * 74;
        if (kind === 'section')
          return (
            label(a, 48, y + 45, 30, '#ffffff', 700) +
            '<path d="M153 ' +
            (y + 35) +
            'H930" stroke="#504055" stroke-width="2"/>'
          );
        return `<rect x="28" y="${y}" width="904" height="66" rx="16" fill="${i % 2 ? '#22232f' : '#292937'}"/>
        ${label(fit(a, 13), 51, y + 44, 29, '#ff94bf', 700)}
        ${label(fit(b, 17), 905, y + 44, 27, '#f1effa', 500, 'end')}`;
      })
      .join('')}
    ${label(fit(footer, 37), 46, height - 28, 22, '#bbb9d0')}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export async function sendCommandCard(
  ctx: OwnerHandlerContext,
  title: string,
  tag: string,
  rows: string[][],
  footer = '输入 /w help 查看当前可用指令'
) {
  if (!ctx.sendMessage) return;
  let image: Buffer;
  try {
    image = await renderCommandCard(title, tag, rows, footer);
  } catch {
    // Plain text is only a render fallback. Never resend after an uncertain QQ receipt.
    const text = rows
      .map((row) => row.join('  '))
      .concat(footer)
      .join('\n')
      .replaceAll('[', '［');
    return sendForwardText(ctx.sendMessage, ctx.event, title, text);
  }
  return ctx.sendMessage(ctx.event, '[CQ:image,file=base64://' + image.toString('base64') + ']');
}
