/** A box over the chart's pane, in its pixels. */
export interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** What else is on the pane where a name of the highest or lowest price may go. */
export interface Room {
  /** The left edge of the tags at the price axis in the name's rows, if one is there: the name must not run under it. */
  tag?: number;
  /** The chart library's logo, with room around it: it stays in view. */
  logo: Rect;
}

/** Where such a name goes: on the right of its candle or on the left, and where its leader ends. Its text begins (or ends, on the left) 5 px further. */
export interface Placed {
  right: boolean;
  to: number;
}

/** Length of the leader from the candle to the name, and the room kept to a tag. */
export const LEADER = 18;
const PAD = 5;
const ROOM = 4;

/**
 * Places the name of the highest or lowest price in view, `width` wide, at
 * height `y`, beside its candle at `x`: on the side with more of the chart
 * (`right` for a candle in its left half), on the left instead where it would
 * run under a tag and fits there, and right of the logo where it would cover
 * that. The logo goes first: the library asks that it be seen.
 */
export function placeName(x: number, y: number, width: number, right: boolean, room: Room): Placed {
  let to = x + (right ? LEADER : -LEADER);
  const start = () => (right ? to + PAD : to - PAD - width);
  if (right && room.tag !== undefined && start() + width > room.tag - ROOM && x - LEADER - PAD - width >= 0) {
    right = false;
    to = x - LEADER;
  }
  const { logo } = room;
  if (y + 8 > logo.top && y - 8 < logo.bottom && start() < logo.right && start() + width > logo.left) {
    right = true;
    to = Math.max(x + LEADER, logo.right - PAD);
  }
  return { right, to };
}
