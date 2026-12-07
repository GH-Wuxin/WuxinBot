export interface ParsedScoreArgs {
  username: string;
  scoreBeatmapId?: number;
  /** Undefined means unrestricted; NM is an explicit no-mod filter. */
  scoreMods?: string[];
  error?: string;
}

/** Shared by parser errors, quick help, the command catalog and KB examples. */
export const SCORE_ARGUMENT_HELP = '玩家名可放在 BID 前；含空格或纯数字时请加双引号。省略玩家名时使用 @ 目标或自己的绑定，显式玩家名优先。+Mods 放在末尾；省略时不限 Mod，+NM 仅查无 Mod。';

export function scoreCommandSyntax(command = '!score'): string {
  return `${command} <谱面BID> [玩家名] [+Mods]`;
}

export function scoreCommandExample(command = '!score'): string {
  return `${command} 3648544 +HDDA`;
}

/** Decode the same two-character osu! Mod codes for QQ commands and score cards. */
export function parseScoreMods(value: string): string[] {
  const raw = value.trim().toUpperCase();
  if (!/^(?:[A-Z0-9]{2})+$/.test(raw)) {
    throw new Error('Mod 格式无效，请在指令末尾使用 +HDDA、+DC 或 +NM 这样的写法。');
  }
  const mods = [...new Set(raw.match(/.{2}/g)!)];
  if (mods.includes('NM') && mods.length > 1) {
    throw new Error('NM 表示无 Mod，不能与其他 Mod 一起筛选。');
  }
  return mods;
}

/** Parse the score forms shared by !score, !s and /score before resolving a player. */
export function parseScoreArgs(args: string, command = '!score'): ParsedScoreArgs {
  const usage = `用法：${scoreCommandSyntax(command)}，例如 ${scoreCommandExample(command)}。${SCORE_ARGUMENT_HELP}`;
  let value = String(args || '').trim().replace(/＋/g, '+').replace(/＃/g, '#');
  const result: ParsedScoreArgs = { username: '' };
  if (!value) return { ...result, error: usage };

  const plus = value.indexOf('+');
  if (plus >= 0) {
    try {
      result.scoreMods = parseScoreMods(value.slice(plus + 1));
    } catch (error) {
      return { ...result, error: (error as Error).message };
    }
    value = value.slice(0, plus).trim();
  }

  // A quoted numeric name remains a name. Otherwise preserve BID-first
  // precedence while also accepting the original bot's username-first form.
  const tokens = value.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  const explicit = tokens.map((token, index) => token.startsWith('#') ? index : -1).filter((index) => index >= 0);
  let bidIndex = -1;
  if (explicit.length === 1) bidIndex = explicit[0];
  else if (explicit.length === 0 && /^\d+$/.test(tokens[0] || '')) bidIndex = 0;
  else if (explicit.length === 0 && /^\d+$/.test(tokens.at(-1) || '')) bidIndex = tokens.length - 1;
  if (bidIndex < 0) return { ...result, error: `请提供有效的谱面 BID。${usage}` };

  const rawBid = tokens.splice(bidIndex, 1)[0].replace(/^#/, '');
  const bid = Number(rawBid);
  if (!/^\d+$/.test(rawBid) || !Number.isSafeInteger(bid) || bid <= 0 || bid > 2_147_483_647) {
    return { ...result, error: `谱面 BID 无效：${rawBid}。${usage}` };
  }
  let username = tokens.join(' ').trim();
  if (/^"[^"]*"$|^'[^']*'$/.test(username)) username = username.slice(1, -1).trim();
  // Do not silently treat unsupported selectors or incomplete quotes as names.
  if (/["':#&]/.test(username)) return { ...result, error: `玩家名或参数格式无效。${usage}` };
  return { ...result, username, scoreBeatmapId: bid };
}

/** #BID prevents a numeric/trailing-number username from becoming the beatmap ID. */
export function buildKanonScoreCommand(parsed: ParsedScoreArgs, username: string): string {
  return `!score ${username} #${parsed.scoreBeatmapId}${parsed.scoreMods ? ` +${parsed.scoreMods.join('')}` : ''}`;
}
