/**
 * Offline 32x32 crispEdges pixel avatar SVG renderer for Team Chat panel.
 * Adapted from yly6518/herdr-lead (mods/team-board/pixel-avatars.js).
 * MIT License — Copyright (c) 2026 herdr-lead contributors.
 * See ../THIRD_PARTY_NOTICES.md for the full license notice.
 */

export const MODEL_FAMILIES = Object.freeze([
  'claude',
  'gpt',
  'gemini',
  'deepseek',
  'qwen',
  'glm',
  'kimi',
  'grok',
  'minimax',
  'default',
]);

export const AVATAR_STATES = Object.freeze([
  'idle',
  'working',
  'blocked',
  'done',
]);

function makeProfile(name, hair, iris, ribbon) {
  return Object.freeze({
    name,
    hair: Object.freeze(hair.split(' ')),
    iris: Object.freeze(iris.split(' ')),
    ribbon,
  });
}

export const MODEL_PROFILES = Object.freeze({
  claude: makeProfile('Claude', '#6b3c34 #b56c50 #e6a97e #fbd5b0 #fff2df', '#704637 #bb7840 #f3bf77', '#b86149'),
  gpt: makeProfile('GPT', '#2f3342 #6a7085 #aeb5c7 #dfe4ef #ffffff', '#394b5d #648792 #a4c9c5', '#434557'),
  gemini: makeProfile('Gemini', '#1e306e #3e68c9 #7bb4fa #bee0ff #f0f8ff', '#253f79 #416dc5 #90d4f6', '#427bbd'),
  deepseek: makeProfile('DeepSeek', '#101b47 #1c388c #2d64d4 #5b98f5 #b0d8ff', '#193c68 #337ba6 #8cd8ea', '#4063a0'),
  qwen: makeProfile('Qwen', '#341f61 #6440ad #9b72e3 #cca8ff #f5eaff', '#573960 #9166ac #e4bde7', '#755488'),
  glm: makeProfile('GLM', '#1b1240 #342378 #5a42b3 #8c72e0 #cfc2ff', '#45335d #8461ae #d0b5f0', '#645087'),
  kimi: makeProfile('Kimi', '#0b1024 #172245 #293d73 #4868a8 #84c2ff', '#244661 #3c86b3 #a3e0fa', '#34476b'),
  grok: makeProfile('Grok', '#11121c #232536 #3c4057 #6d738f #dbe2f0', '#5a324a #aa4665 #f4a1ae', '#484456'),
  minimax: makeProfile('MiniMax', '#7a3140 #c9586a #f58c7e #ffba9e #ffe6d4', '#6e2130 #cf4656 #ffb3b8', '#eb8ca4'),
  default: makeProfile('AI', '#1c333d #376270 #69a3ad #a6d6d6 #e6f7f5', '#315461 #5596a5 #abe4df', '#658e94'),
});

const FAMILY_PATTERNS = [
  ['gemini', /(?:^|[\s/_:-])gemini/i],
  ['gpt', /(?:^|[\s/_:-])(?:gpt|o[134](?:$|[-._\s])|chatgpt)/i],
  ['claude', /(?:^|[\s/_:-])(?:claude|opus|sonnet|haiku)/i],
  ['deepseek', /(?:^|[\s/_:-])(?:deepseek|(?:r1|v3|v4)(?:$|[-._:\s]))/i],
  ['qwen', /(?:^|[\s/_:-])(?:qwen|qwq|tongyi)/i],
  ['glm', /(?:^|[\s/_:-])(?:glm|chatglm|zhipu)/i],
  ['kimi', /(?:^|[\s/_:-])(?:kimi|moonshot)/i],
  ['grok', /(?:^|[\s/_:-])(?:grok|xai)/i],
  ['minimax', /(?:^|[\s/_:-])(?:minimax|abab)/i],
];

const CLI_FALLBACK_FAMILY = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'gpt',
  antigravity: 'gemini',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  qwen: 'qwen',
  'qwen-code': 'qwen',
  kimi: 'kimi',
  'kimi-cli': 'kimi',
  grok: 'grok',
  deepseek: 'deepseek',
  glm: 'glm',
  minimax: 'minimax',
};

export function resolveModelFamily(model, agentCli) {
  const modelText = typeof model === 'string' ? model.trim() : '';
  if (modelText) {
    for (const [family, rx] of FAMILY_PATTERNS) {
      if (rx.test(modelText)) {
        return { family, label: MODEL_PROFILES[family].name, source: 'model' };
      }
    }
    return { family: 'default', label: MODEL_PROFILES.default.name, source: 'default' };
  }

  const cliKey = typeof agentCli === 'string' ? agentCli.trim().toLowerCase() : '';
  if (cliKey && Object.hasOwn(CLI_FALLBACK_FAMILY, cliKey)) {
    const family = CLI_FALLBACK_FAMILY[cliKey];
    return { family, label: MODEL_PROFILES[family].name, source: 'cli-fallback' };
  }

  return { family: 'default', label: MODEL_PROFILES.default.name, source: 'default' };
}

export function resolveMemberAvatarFamily(member) {
  const explicit = typeof member?.modelFamily === 'string' ? member.modelFamily.trim().toLowerCase() : '';
  if (explicit && Object.hasOwn(MODEL_PROFILES, explicit)) {
    const hasModel = typeof member?.model === 'string' && member.model.trim().length > 0;
    const source = explicit === 'default'
      ? 'default'
      : (hasModel ? 'model' : (member?.agentCli ? 'cli-fallback' : 'default'));
    return {
      family: explicit,
      label: MODEL_PROFILES[explicit].name,
      source,
    };
  }
  return resolveModelFamily(member?.model ?? null, member?.agentCli ?? null);
}

export function normalizeAvatarState(state, isRetired = false) {
  const raw = typeof state === 'string'
    ? state
    : (state && typeof state === 'object' && typeof state.state === 'string' ? state.state : '');
  const lowered = raw.trim().toLowerCase();
  const retired = Boolean(isRetired || lowered === 'retired');

  if (lowered === 'working' || lowered === 'active') {
    return { state: 'working', retired };
  }
  if (lowered === 'blocked' || lowered === 'waiting' || lowered === 'permission') {
    return { state: 'blocked', retired };
  }
  if (lowered === 'done') {
    return { state: 'done', retired };
  }
  return { state: 'idle', retired };
}

const NIGHT_BG = '#0d1018';
const GRID_SIZE = 32;

const CROWNS = {
  parted: `
..........BBBCCBA
.......BBCCCCDDCCBBA
.....ABCCDDDDDDCCCCCB
....BCCDDDDEEDDDCCCCCCBA
...BCCDDDEEDDDDDDDCCCCCCB
..BCCDDDEDDDDCCCCCDDEDDDCB
..BCDDDDDDCCCCCBCDDEEDDCCCB
.BCDDDCDDCCCDDCBCDDEDDCCCCB
.BCDCCDDCCCDDCCBCDDDCCCBCCB
.BCCCDDCCCDDDCBBCCDDCCBCCCB
ABCBCDCCCDDCCBB.CCDCCBBCCBA
ABBCDCCDDCCCBBs.CDCCBBCCBA
.BBCDCCCCCBBs..sCCCBs.BCBA
..BCCBCCBBs....CCBs...BCA
..BCBBBs......CBs.....BA
...BB........Bs`,
  swept: `
.........ABBBCCB
.......BBCCCDDDCCBA
.....ABCCCCDDDDDDCCBA
....BCCCDDDDDCCCCDDCCBA
...BCCDDDDEEDCCCDDDDDCCB
..BCCDDDEEDCCCDDEEEEDCCCB
.BCCDDDEDCCCDDEEEDDDCCCCBA
.BCDDDDDCCCDDDDDCCCCDDCCCB
ABCDDDDCCCDDDCCCBCDDDCCCCBA
ABCDDDCCCDDDCCBBCDDCCBCCCB
.BCDCCCDDDCCBBDDDCCBBCCCB
.BCCCCDCCCBBCDDCCBB.CCCBA
.BCCCDCCBBBCDCCBBs..CCBA
..BCCCBs.BCCBBs....CCBs
..BCBs..BCBs......CBs
..BB...Bs`,
  silk: `
........AABBBBBBA
......ABBCCCCCCCCBA
.....BCCCDDDCDDDDCCBA
....BCCDDDDCCDDDDDCCCB
...BCCDDDDECCDDDDDDCCCB
..BCDCDDEEDCCDDDEEDDCCCB
..BCCDEEDDCCCDDEEEEDDCCCB
.BCCDEDDDCCCDDDDDDDCCCCCB
.BCDDCDDCCBCDCDDCDDDCCCCB
ABCDDCDCCDBCDCDCCDDCCBCCBA
ABCDCCDCCDBCDCCBCDCCCBCCBA
.BCDCCBCCCBCCCCBCCCBCCCCCBA
.BCCBCBCCB.CCCBCCCBsBCCCB
.BCCB.BCBs.CCB.CCBs.BCCB
..BCs.Bs...CBs.Bs...BCB
..Bs.......Bs........B`,
  feather: `
..........BBCB...BB
.......ABCCCCCCBBCB
.....ABCCDDDDCCCCCBA
....BCCDDDEDDDCCCDCCBA
..ABCCDDDEDDDCCDDDDDCCB
..BCCCDDEDDCCCDDDEEDDCCBA
.BCCDDDEDDCCCDDEEDDCCCCB
ABCCDEDDDCCCDDDEDCCCCCCBBA
.BCCDCDDCCCDDDDCCBCDDCCCBA
.BCDCCCDDCDDDCCBBCDDDCCCB
ABCDCCDDCCDDCCB.CDDCCBCCBA
.BCCCBDCCCDCCBs.CDCB.BCCB
.BCCBBCCBCCBs..CCCBs.BCCBA
..BCB.CBBCBs...CBs....BCB
.ABB..Bs.Bs...Bs.......BB`,
};

const LOCKS = {
  curl: `
..ABCCB
.BCCDCCB
.BCDDCCB
ABCDDCBA
ABCDCCBA
.BCCCCBA
..BCCBBA
..BCCCB
..BCDDCB
.BCDDDCB
.BCDCCBA
.BCCBBA
..BCBA
...BCCB
...BBDCB
..ABBCCB
.ABCBBBA
.BCBA.B
..B`,
  wave: `
...BCCB
..BCDCCB
.BCDDCCB
.BCDDCBA
ABCDCCBA
ABCCCBA
.BCCCBA
..BCCCB
..BCCDCB
..BCDDCB
.BCDDDCB
.BCDDCCBA
.BCCDCBA
..BCCBA
...BCCB
....BCCB
....BCDCBA
...BCCDCB
..BCCCBBA
.BCCBBA
.BB`,
  long: `
...BCCB
..BCDCCB
..BCDDCB
.BCDDDCBA
.BCDDDCBA
.BCDDCCBA
.BCDCDCBA
.BCDCDCBA
.BCDCDCBA
.BCDCCCBA
.BCCDCCBA
.BCCDCCBA
..BCDCCBA
..BCDDCBA
..BCDDDCB
..ABCDDCCB
...BCDDCCBA
...BCCDCBA
....BCCBBA
....ABCCBA
.....ABCCBA`,
  waterfall: `
..ABCCB
.BCCDDCB
.BCDDDCBA
ABCDDDCBA
ABCDCCCBA
.BCCDCCBA
.BCCDCCBA
.BCCDCCBA
.BCCDCCBA
.BCCDCCBA
ABCDCDCBA
ABCDCCBA
ABCDCCBA
ABCDCCB
.BCDCCB
.BCCDCCB
..BCDCCB
..BCCDBBA
...BCCDBBA
....BCCBCB
.....BCB.B`,
  bob: `
..ABCCB
.BCCDDCB
.BCDDCCB
ABCDDDCB
ABCDDCBA
.BCDDCCA
.BCDCCBA
.BCDCCBA
.BCDCCCBA
..BCDCCBBA
..ABCDCCBA
...ABCCDCB
....ABCCCB
....ABCCBA
...ABCCBA
...BBA`,
  blade: `
...BCCB
..BCCDCB
..BCDCCB
.BCDDCCB
.BCDDCCB
ABCDCCBA
.BCDCCBA
.BCCCCBA
..BCCBBA
..BCCBA
...BCBA
...BCBA
...BBA
...BA
...A`,
  tail: `
...BB
..BCCBA
.BCDDCCB
.BCDDDCCB
ABCDDDCBA
ABCDCCBBA
.BCCCB.B
.BCDCCB
..BCDDCB
..BCDDDCB
..BCDCCBA
..BCCBBA
.BCCCB
.BCDDCB
.BCDDCCB
..BCDCCB
..BCCDCBA
...BCCDCB
....BCCDCB
.....BCCBA
......BBA`,
};

const FACE = `
..sssssssss
.sssfffffsssss
.sttfffffffttts
.stffffffffftts
.stffffffffftts
.stffffffffftts
.stffffffffftts
.stffffffffftts
.stffffffffftts
..tfffffnfftts
...tffffffffs
....tfffffts
.....tfffts
......ttts`;

const COLLARS = {
  bow: `
........sttts
.......wstffsw
......wwltftlww
....llwwwltlwwwll
..lllwwwllvllwwwlll
.llwwwwlvvVvvllwwwll
llwwwwwllvvvllwwwwwll`,
  blazer: `
........sttts
.......wstffsw
......VwwtftwwV
....VVvvwwtwwvvVV
..VVvvvvlwvwlvvvvVV
.VvvvvvVlvwvwlvvvvV
VvvvvvVvlwVwlvvVvvvvV`,
  sailor: `
........sttts
.......lstffsl
.....vvwwtftwwvv
....vvvlwwtwwlvvv
..wwvlvvlwwwlvvlvww
.lwwwvlvvvVvvvlvwwwl
lwwwwwllvvVvvllwwwwwl`,
  standing: `
........sttts
.......vstffsv
......lvvtttvvl
.....vvvvlwlvvv
...VvvlllwlwllvvV
..VvvvvlvwGwvllvvV
.VvvvvvlvwlwvlvvvVV`,
};

const CUTS = {
  claude: {
    crown: 'feather',
    left: ['curl', 2, 11],
    right: ['wave', 21, 10],
    collar: 'bow',
    strand: [3, 6, '....BCC\n..BCDCC\n.BCDDB\n.BCDB\nBCCB\n.BB'],
    pin: [5, 8, '..o.O.\no.oO..\n.OYGoO\noOGYO.\n..Oo.O\n.O.o..'],
  },
  gpt: {
    crown: 'parted',
    left: ['bob', 3, 11],
    right: ['curl', 20, 11],
    collar: 'blazer',
    strand: [18, 5, '..CCBB\n.CDDCCB\nDDCCBCC\nCCB..BC\nB.....B'],
    pin: [21, 9, '..kkk.\n.kwwlk\nkwkklk\nklwkwk\n.kwwwk\n..kkk.'],
  },
  gemini: {
    crown: 'swept',
    left: ['blade', 3, 12],
    right: ['bob', 20, 11],
    collar: 'sailor',
    strand: [9, 1, '..CDD\n.CB..C\nCB\nB'],
    pin: [21, 8, '..c..\n..u..\ncuWuc\n..u..\n..c..'],
  },
  deepseek: {
    crown: 'parted',
    left: ['long', 1, 11],
    right: ['waterfall', 21, 11],
    collar: 'sailor',
    strand: [4, 16, '..D\n..D\n.DC\n.DC\n.C\n.C\nC'],
    pin: [20, 8, '..u....\n...W..uw\n.wWWW.w.\nwWkWWWw.\n.uuwww..\n..cc....'],
  },
  glm: {
    crown: 'silk',
    left: ['wave', 2, 11],
    right: ['wave', 22, 11],
    collar: 'standing',
    strand: [21, 22, '.CCB\n..DCB\n..DDB\n.CDC\nCCB\nCB\n.B'],
    pin: [22, 8, '.PP.\npWPP\npWPp\npPpp\n.pp.'],
  },
  qwen: {
    crown: 'feather',
    left: ['tail', 0, 11],
    right: ['tail', 23, 11],
    collar: 'standing',
    strand: [5, 10, '.pG\npPG\n.Gp'],
    pin: [21, 8, '..w.P.\n.pP.Pp\nP.WPW.\n.PPW.P\n..p.P.'],
  },
  kimi: {
    crown: 'silk',
    left: ['long', 1, 11],
    right: ['waterfall', 21, 11],
    collar: 'sailor',
    strand: [6, 13, '..j\n..j\n.jj\n.j\n.j\n.j\n.j\n.j\n..j\n..j\n..j\n...j\n...j'],
    pin: [22, 8, 'w..W\nw.W.\nww..\nw.W.\nw..w'],
  },
  grok: {
    crown: 'swept',
    left: ['blade', 3, 10],
    right: ['long', 21, 10],
    collar: 'blazer',
    strand: [10, 5, '.......DD\n......DE\n....DDE\n...DEC\n..DDC\n.CDC\n.CB\nCB'],
    pin: [21, 8, '...kwW\n.kkwW.\nk.wW.k\nkwW..k\nWW.kk.\n..kk..'],
  },
  minimax: {
    crown: 'parted',
    left: ['wave', 1, 11],
    right: ['curl', 21, 11],
    collar: 'bow',
    strand: [6, 6, '..DD\n.DEC\n.DC\nCB'],
    pin: [21, 8, 'vv...vv\nvav.vaE\n.vvavv.\n..v.v..\n.v...v.'],
  },
  default: {
    crown: 'feather',
    left: ['bob', 2, 11],
    right: ['curl', 21, 10],
    collar: 'bow',
    strand: [8, 2, '.....CDC\n...CD..C\n.BDC\nBC'],
    pin: [22, 8, '..G.\n.GYG\nGYWG\n.GG.\n.G..'],
  },
};

const EXPRESSIONS = {
  idle: {
    leftBrow: 'bb..',
    rightBrow: '.bb.',
    left: '.ee.\neWii\nhiiI\n.IIr\n.aa.',
    right: '.ee.\niWie\niIIh\nIIr.\n.aa.',
    cheek: 'gg',
    mouth: '..m\nmm.',
  },
  working: {
    leftBrow: 'b...\n.bb.',
    rightBrow: '...b\n.bb.',
    left: 'e...\n.eee\n.hWi\n.Iia\n..r.',
    right: '...e\neee.\niWih\naiI.\n.r..',
    cheek: 'gg',
    mouth: 'mmm',
  },
  blocked: {
    leftBrow: '..bb\n.b..',
    rightBrow: 'bb..\n..b.',
    left: '.ee.\neWii\nhiII\n.IaW\n..u.',
    right: '.ee.\niWie\nIIih\nuWI.\n.u..',
    cheek: 'gg',
    mouth: '.m.\nm.m',
  },
  done: {
    leftBrow: '..bb',
    rightBrow: 'bb..',
    left: '....\n....\n.ee.\ne..b\n....',
    right: '....\n....\n.ee.\nb..e\n....',
    cheek: 'RgR',
    mouth: 'mRm\n.m.',
  },
};

const BASE_PALETTE = {
  s: '#b87868',
  t: '#edb59d',
  f: '#ffdfc9',
  n: '#f2beaa',
  b: '#ae766d',
  e: '#544153',
  g: '#efb3a4',
  R: '#df9080',
  m: '#cf746c',
  h: '#fff1dc',
  W: '#ffffff',
  w: '#f6f0df',
  l: '#adbac8',
  V: '#333646',
  o: '#bd5a3d',
  O: '#e28751',
  G: '#e9bb70',
  Y: '#fff0bd',
  k: '#343341',
  u: '#9edee9',
  c: '#65a9d0',
  p: '#8269b3',
  P: '#cbb7f4',
  j: '#49a5ec',
};

const BACK_HAIR = `..BBBBBBBBBBBBBBBA
.BBBCCCCCCCCCBBBBBA
ABBCCCCBBBBBBBBBBBBA
ABBCCCBBBBBBBBBBBBBA
ABBCCBBBBBBBBBBBBBBA
ABBCBBBBAAAAABBBBBBA
ABCCBBBAAAAAAABBBBBA
ABCCBBAAAAAAAABBBBBA
ABCCBBAAAAAAAABBBBBA
ABCCBBAAAAAAAABBBBBA
ABCCBBAAAAAAAABBBBBA
ABBCCBAAAAAAAABBBBBA
ABBCCBAAAAAAAABBBBBA
.BBCCBAAAAAAAABBBBA
.BBCCBAAAAAAAABBBBA
..BBCBAAAAAAABBBBA
...ABBA.....ABBBA`;

function glaze(under, over, opacity) {
  const ch = [1, 3, 5].map((idx) => {
    const base = parseInt(under.slice(idx, idx + 2), 16);
    const tint = parseInt(over.slice(idx, idx + 2), 16);
    return Math.round(base + (tint - base) * opacity).toString(16).padStart(2, '0');
  });
  return `#${ch.join('')}`;
}

function stamp(grid, x, y, pattern, palette, mirrorWidth = 0, opacity = 1) {
  const rows = pattern.trim().split('\n');
  for (let dy = 0; dy < rows.length; dy++) {
    const row = rows[dy];
    for (let dx = 0; dx < row.length; dx++) {
      if (row[dx] === '.') continue;
      const px = x + (mirrorWidth ? mirrorWidth - 1 - dx : dx);
      if (y + dy < 0 || y + dy >= GRID_SIZE || px < 0 || px >= GRID_SIZE) continue;
      const color = palette[row[dx]];
      if (!color) continue;
      grid[y + dy][px] = opacity === 1 ? color : glaze(grid[y + dy][px], color, opacity);
    }
  }
}

const innerCache = new Map();
const svgCache = new Map();
const symbolCache = new Map();
const useCache = new Map();

export function normalizeAvatarCacheKey(modelFamily, state = 'idle') {
  const key = typeof modelFamily === 'string' && Object.hasOwn(MODEL_PROFILES, modelFamily)
    ? modelFamily
    : 'default';
  const expr = typeof state === 'string' && Object.hasOwn(EXPRESSIONS, state)
    ? state
    : normalizeAvatarState(state).state;
  return { key, expr, cacheKey: `${key}:${expr}`, symbolId: `tc-av-${key}-${expr}` };
}

function buildAvatarInnerMarkup(key, expr, cacheKey) {
  const cached = innerCache.get(cacheKey);
  if (cached) return cached;

  const { hair, iris, ribbon } = MODEL_PROFILES[key];
  const [A, B, C, D, E] = hair;
  const [i, I, a] = iris;
  const palette = { ...BASE_PALETTE, A, B, C, D, E, i, I, a, r: '#e2ece5', v: ribbon };
  const grid = Array.from({ length: GRID_SIZE }, () => Array(GRID_SIZE).fill(NIGHT_BG));
  const cut = CUTS[key];
  const mood = EXPRESSIONS[expr];

  stamp(grid, 6, 10, BACK_HAIR, palette);
  stamp(grid, 6, 25, COLLARS[cut.collar], palette);
  stamp(grid, 8, 11, FACE, palette);
  stamp(grid, 4, 1, CROWNS[cut.crown], palette);
  const [left, lx, ly] = cut.left;
  const [right, rx, ry] = cut.right;
  stamp(grid, lx, ly, LOCKS[left], palette);
  stamp(grid, rx, ry, LOCKS[right], palette, 9);
  stamp(grid, ...cut.strand, palette);

  if (key === 'claude' || key === 'default') {
    stamp(grid, 3, 18, '.BC\nCD.\nD..\nC..\n.CB\n..BB\n...A', palette);
  } else if (key === 'gemini' || key === 'gpt') {
    stamp(grid, 21, 22, '.C..\n.D..\n.C..\n..CB\n...C\n...B\n..B.', palette);
  }

  stamp(grid, 10, 13, mood.leftBrow, palette);
  stamp(grid, 18, 13, mood.rightBrow, palette);
  stamp(grid, 10, 15, mood.left, palette);
  stamp(grid, 18, 15, mood.right, palette);
  stamp(grid, 10, 20, mood.cheek, palette);
  stamp(grid, 19, 20, mood.cheek, palette);
  stamp(grid, 14, 22, mood.mouth, palette);
  stamp(grid, ...cut.pin, palette);

  if (expr === 'working') {
    stamp(grid, 27, 3, '.u.\nuYu\n.u.', palette);
  } else if (expr === 'blocked') {
    stamp(grid, 24, 15, '.u\ncW\n.u', palette, 0, 0.78);
  } else if (expr === 'done') {
    stamp(grid, 2, 7, '.G.\nGYG\n.G.', palette);
    stamp(grid, 27, 4, '.G.\nGYG\n.G.', palette);
    stamp(grid, 28, 24, '.G.\nGYG\n.G.', palette);
  }

  // Paint full background once with a single <rect>, merge stacked identical horizontal runs into
  // maximal vertical rectangles, then emit one <path> per fill color (100% pixel-identical).
  const colorSegments = new Map();
  let activeRuns = new Map();
  const flushRun = (run) => {
    let segs = colorSegments.get(run.color);
    if (!segs) {
      segs = [];
      colorSegments.set(run.color, segs);
    }
    segs.push(`M${run.start} ${run.y}h${run.w}v${run.h}H${run.start}z`);
  };
  for (let y = 0; y < GRID_SIZE; y++) {
    const row = grid[y];
    const nextActive = new Map();
    for (let start = 0; start < GRID_SIZE;) {
      let end = start + 1;
      while (end < GRID_SIZE && row[end] === row[start]) end++;
      const color = row[start];
      if (color !== NIGHT_BG) {
        const w = end - start;
        const runKey = `${color}:${start}:${w}`;
        const prev = activeRuns.get(runKey);
        if (prev) {
          prev.h++;
          nextActive.set(runKey, prev);
          activeRuns.delete(runKey);
        } else {
          nextActive.set(runKey, { start, y, w, h: 1, color });
        }
      }
      start = end;
    }
    for (const finished of activeRuns.values()) flushRun(finished);
    activeRuns = nextActive;
  }
  for (const finished of activeRuns.values()) flushRun(finished);

  const parts = [`<rect width="32" height="32" fill="${NIGHT_BG}"/>`];
  for (const [color, segs] of colorSegments) {
    parts.push(`<path fill="${color}" d="${segs.join('')}"/>`);
  }
  const inner = parts.join('');
  innerCache.set(cacheKey, inner);
  return inner;
}

export function renderPixelAvatarSvg(modelFamily, state = 'idle') {
  const { key, expr, cacheKey } = normalizeAvatarCacheKey(modelFamily, state);
  const cached = svgCache.get(cacheKey);
  if (cached) return cached;
  const inner = buildAvatarInnerMarkup(key, expr, cacheKey);
  const svg = `<svg viewBox="0 0 32 32" shape-rendering="crispEdges" aria-hidden="true">${inner}</svg>`;
  svgCache.set(cacheKey, svg);
  return svg;
}

export function renderPixelAvatarSymbol(modelFamily, state = 'idle') {
  const { key, expr, cacheKey, symbolId } = normalizeAvatarCacheKey(modelFamily, state);
  const cached = symbolCache.get(cacheKey);
  if (cached) return cached;
  const inner = buildAvatarInnerMarkup(key, expr, cacheKey);
  const symbol = `<symbol id="${symbolId}" viewBox="0 0 32 32" shape-rendering="crispEdges">${inner}</symbol>`;
  symbolCache.set(cacheKey, symbol);
  return symbol;
}

export function renderPixelAvatarUse(modelFamily, state = 'idle', usedAvatars = null) {
  if (!usedAvatars) {
    return renderPixelAvatarSvg(modelFamily, state);
  }
  const { key, expr, cacheKey, symbolId } = normalizeAvatarCacheKey(modelFamily, state);
  usedAvatars.add(cacheKey);
  let cached = useCache.get(cacheKey);
  if (!cached) {
    cached = `<svg viewBox="0 0 32 32" shape-rendering="crispEdges" aria-hidden="true"><use href="#${symbolId}"/></svg>`;
    useCache.set(cacheKey, cached);
  }
  return cached;
}

export function renderAvatarSpriteDefs(usedAvatars) {
  if (!usedAvatars || usedAvatars.size === 0) {
    return '<svg class="tc-avatar-sprite" data-region="avatar-sprite" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none" aria-hidden="true"><defs></defs></svg>';
  }
  const symbols = [];
  for (const cacheKey of usedAvatars) {
    const sep = cacheKey.indexOf(':');
    const key = sep >= 0 ? cacheKey.slice(0, sep) : 'default';
    const expr = sep >= 0 ? cacheKey.slice(sep + 1) : 'idle';
    symbols.push(renderPixelAvatarSymbol(key, expr));
  }
  return `<svg class="tc-avatar-sprite" data-region="avatar-sprite" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none" aria-hidden="true"><defs>${symbols.join('')}</defs></svg>`;
}
