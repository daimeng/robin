import type { Player } from '../types.ts';

export interface AvatarIconDef {
  id: string;
  label: string;
  /** SVG inner markup inside a 24x24 viewBox */
  paths: string;
}

export interface AvatarColorDef {
  id: string;
  label: string;
  bg: string;
  fg: string;
  border: string;
}

export const AVATAR_ICONS: AvatarIconDef[] = [
  {
    id: 'hat',
    label: 'Top Hat',
    paths:
      '<path d="M7 15V7.5C7 6.7 7.7 6 8.5 6h7c.8 0 1.5.7 1.5 1.5V15" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M4 15.5h16M7 12.5h10" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    id: 'car',
    label: 'Car',
    paths:
      '<path d="M4.5 14.5l1.5-4.5c.3-.9 1.1-1.5 2-1.5h8c.9 0 1.7.6 2 1.5l1.5 4.5v3h-2v-1.2h-11v1.2h-2v-3Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="7.5" cy="14" r="1" fill="currentColor"/><circle cx="16.5" cy="14" r="1" fill="currentColor"/>',
  },
  {
    id: 'cat',
    label: 'Cat',
    paths:
      '<path d="M5.5 13.5V7l3.3 2.5h6.4L18.5 7v6.5c0 3.3-2.9 5.5-6.5 5.5s-6.5-2.2-6.5-5.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="9.5" cy="13" r="1" fill="currentColor"/><circle cx="14.5" cy="13" r="1" fill="currentColor"/><path d="M11 15.5l1 .8 1-.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  },
  {
    id: 'rocket',
    label: 'Rocket',
    paths:
      '<path d="M12 4c3 2 4.5 5.2 4.5 9.2l-2 2.3H9.5l-2-2.3C7.5 9.2 9 6 12 4Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="10.5" r="1.4" fill="currentColor"/><path d="M7.5 12.5L5 15v2l3.2-1.2M16.5 12.5L19 15v2l-3.2-1.2M10.5 18.5L12 20.5l1.5-2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    id: 'crown',
    label: 'Crown',
    paths:
      '<path d="M4.5 17.5L3.5 8.5l4.7 3.5L12 6.5l3.8 5.5 4.7-3.5-1 9H4.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    id: 'anchor',
    label: 'Anchor',
    paths:
      '<circle cx="12" cy="6.5" r="2" stroke="currentColor" stroke-width="1.8"/><path d="M12 8.5v10.5M8.5 11.5h7M6 14.5c0 3 2.7 4.8 6 4.8s6-1.8 6-4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    id: 'diamond',
    label: 'Gem',
    paths:
      '<path d="M7 6h10l3.5 4.5L12 19.5 3.5 10.5 7 6Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M3.8 10.5h16.4M9 6l3 13.2L15 6" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  },
  {
    id: 'cactus',
    label: 'Cactus',
    paths:
      '<path d="M12 19.5v-14a1.8 1.8 0 0 1 0 0M12 5.5v14M12 13.5H8.8A1.8 1.8 0 0 1 7 11.7V9.5M12 11.5h3.2A1.8 1.8 0 0 0 17 9.7V8M8 19.5h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    id: 'coffee',
    label: 'Mug',
    paths:
      '<path d="M5.5 9.5h10v6a4 4 0 0 1-4 4h-2a4 4 0 0 1-4-4v-6Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M15.5 11h2a2 2 0 0 1 0 4h-2M8.5 6.5c0-.9.8-1.4.8-2.2M12 6.5c0-.9.8-1.4.8-2.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  },
  {
    id: 'umbrella',
    label: 'Umbrella',
    paths:
      '<path d="M4 13a8 8 0 0 1 16 0H4Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 5v12.5a2 2 0 0 1-4 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    id: 'bolt',
    label: 'Lightning',
    paths:
      '<path d="M13.2 4L6 13.2h5.2L10.8 20l7.2-9.2h-5.2L13.2 4Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    id: 'star',
    label: 'Star',
    paths:
      '<path d="M12 4.5l2.3 4.7 5.2.8-3.8 3.6.9 5.2L12 16.3l-4.6 2.5.9-5.2-3.8-3.6 5.2-.8L12 4.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    id: 'duck',
    label: 'Bird',
    paths:
      '<path d="M6.5 14.5c0 2.8 2.2 4.5 5.8 4.5 3.4 0 5.7-1.6 5.7-4.2 0-1.4-.9-2.3-2.3-2.5-.6-.1-1.2-.5-1.4-1.2-.4-1.4-.2-3.1-1.8-4.1-1.5-.9-3.6-.2-4.2 1.4-.3.8-.1 1.6.3 2.2l-2.1 1.1c.6.8 0 1.8 0 2.8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M17.5 11.2l2-.6-1.3 1.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="10.8" cy="8.8" r="0.9" fill="currentColor"/>',
  },
  {
    id: 'bell',
    label: 'Bell',
    paths:
      '<path d="M18 15.5H6l1.5-2.2V10a4.5 4.5 0 0 1 9 0v3.3l1.5 2.2Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M10.2 18a2 2 0 0 0 3.6 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    id: 'leaf',
    label: 'Leaf',
    paths:
      '<path d="M18.5 5.5C11 5.5 6.5 9.5 6.5 16.5c0 .7.1 1.3.2 2 7 0 11.8-4.2 11.8-13Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M6.5 18.5L14 11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    id: 'moon',
    label: 'Moon',
    paths:
      '<path d="M18.2 14.5A6.8 6.8 0 0 1 9.5 5.8a6.8 6.8 0 1 0 8.7 8.7Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    id: 'music',
    label: 'Music',
    paths:
      '<path d="M9.5 17V7l9-1.8V15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="7.5" cy="17" r="2.2" stroke="currentColor" stroke-width="1.8"/><circle cx="16.5" cy="15" r="2.2" stroke="currentColor" stroke-width="1.8"/>',
  },
  {
    id: 'flame',
    label: 'Flame',
    paths:
      '<path d="M12.5 4.2c1.2 3 4.8 4.6 4.8 9.1a5.3 5.3 0 0 1-10.6 0c0-2.1 1.1-3.9 2.2-5 .2 1.2.9 1.9 1.6 2-.2-2.2.8-4.5 2-6.1Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    id: 'ghost',
    label: 'Ghost',
    paths:
      '<path d="M6.5 18.5V11a5.5 5.5 0 0 1 11 0v7.5l-2.2-1.8-1.8 1.8-1.5-1.8-1.5 1.8-1.8-1.8-2.2 1.8Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="10" cy="11.5" r="1" fill="currentColor"/><circle cx="14" cy="11.5" r="1" fill="currentColor"/>',
  },
  {
    id: 'heart',
    label: 'Heart',
    paths:
      '<path d="M12 19s-6.8-4.2-6.8-9a3.9 3.9 0 0 1 6.8-2.6A3.9 3.9 0 0 1 18.8 10c0 4.8-6.8 9-6.8 9Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
];

export const AVATAR_COLORS: AvatarColorDef[] = [
  { id: 'sky', label: 'Sky', bg: '#d9eeff', fg: '#2368ad', border: '#9cc8f2' },
  { id: 'coral', label: 'Coral', bg: '#fde2e7', fg: '#b83b54', border: '#f4aebc' },
  { id: 'mint', label: 'Mint', bg: '#d9f5e8', fg: '#1e7853', border: '#97dbbd' },
  { id: 'lavender', label: 'Lavender', bg: '#ece4fd', fg: '#5b4299', border: '#c5b2f2' },
  { id: 'peach', label: 'Peach', bg: '#ffe9d6', fg: '#b5561c', border: '#f5be8e' },
  { id: 'gold', label: 'Gold', bg: '#fff3c4', fg: '#96680a', border: '#ecd074' },
  { id: 'teal', label: 'Teal', bg: '#d6f4f4', fg: '#197278', border: '#93d8db' },
  { id: 'berry', label: 'Berry', bg: '#f9dff3', fg: '#9c2f83', border: '#e5a8d7' },
  { id: 'indigo', label: 'Indigo', bg: '#e1e7ff', fg: '#394ca8', border: '#aebcf5' },
  { id: 'lime', label: 'Sage', bg: '#e6f5d6', fg: '#4b7a1f', border: '#b7db91' },
  { id: 'tangerine', label: 'Amber', bg: '#ffebd1', fg: '#a6540d', border: '#f2c185' },
  { id: 'rose', label: 'Rose', bg: '#ffe3ef', fg: '#ad3467', border: '#f2adc9' },
];

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function getAvatarIconById(id?: string): AvatarIconDef {
  return AVATAR_ICONS.find((i) => i.id === id) ?? AVATAR_ICONS[0];
}

export function getAvatarColorById(id?: string): AvatarColorDef {
  return AVATAR_COLORS.find((c) => c.id === id) ?? AVATAR_COLORS[0];
}

/**
 * Resolves a player's icon and color, falling back deterministically from their ID
 * so existing/legacy players without saved avatar fields still get distinct badges.
 */
export function getPlayerAvatar(player?: Pick<Player, 'id' | 'avatarIcon' | 'avatarColor'>): {
  icon: AvatarIconDef;
  color: AvatarColorDef;
} {
  if (!player) {
    return { icon: AVATAR_ICONS[0], color: AVATAR_COLORS[0] };
  }
  const h = hashString(player.id);
  const icon = player.avatarIcon
    ? getAvatarIconById(player.avatarIcon)
    : AVATAR_ICONS[h % AVATAR_ICONS.length];
  const color = player.avatarColor
    ? getAvatarColorById(player.avatarColor)
    : AVATAR_COLORS[Math.floor(h / 7) % AVATAR_COLORS.length];
  return { icon, color };
}

/**
 * Picks an icon and color that are least-used (preferring completely unused ones)
 * among `existingPlayers`, so every new player gets a distinct badge by default.
 */
export function pickDistinctAvatar(
  existingPlayers: Array<Pick<Player, 'id' | 'avatarIcon' | 'avatarColor'>>
): { avatarIcon: string; avatarColor: string } {
  const iconCounts = new Map<string, number>();
  const colorCounts = new Map<string, number>();
  for (const icon of AVATAR_ICONS) iconCounts.set(icon.id, 0);
  for (const color of AVATAR_COLORS) colorCounts.set(color.id, 0);

  for (const p of existingPlayers) {
    const resolved = getPlayerAvatar(p);
    iconCounts.set(resolved.icon.id, (iconCounts.get(resolved.icon.id) ?? 0) + 1);
    colorCounts.set(resolved.color.id, (colorCounts.get(resolved.color.id) ?? 0) + 1);
  }

  let bestIcon = AVATAR_ICONS[0].id;
  let minIconCount = Infinity;
  for (const icon of AVATAR_ICONS) {
    const c = iconCounts.get(icon.id) ?? 0;
    if (c < minIconCount) {
      minIconCount = c;
      bestIcon = icon.id;
    }
  }

  let bestColor = AVATAR_COLORS[0].id;
  let minColorCount = Infinity;
  for (const color of AVATAR_COLORS) {
    const c = colorCounts.get(color.id) ?? 0;
    if (c < minColorCount) {
      minColorCount = c;
      bestColor = color.id;
    }
  }

  return { avatarIcon: bestIcon, avatarColor: bestColor };
}
