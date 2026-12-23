export type BoardPoint = { x: number; y: number };
export type BoardStroke = { width: number; points: BoardPoint[] };

/** Whether the eraser at `at` touches the stroke. `reach` is the eraser's radius in the board's own pixels. */
export function strokeHits(stroke: BoardStroke, at: BoardPoint, reach = 18): boolean {
  for (let index = 0; index < stroke.points.length; index += 1) {
    const start = stroke.points[index];
    const end = stroke.points[index + 1] ?? start;
    if (!start || !end) continue;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = dx * dx + dy * dy;
    const t =
      length === 0
        ? 0
        : Math.max(0, Math.min(1, ((at.x - start.x) * dx + (at.y - start.y) * dy) / length));
    const distance = Math.hypot(at.x - (start.x + t * dx), at.y - (start.y + t * dy));
    if (distance <= reach) return true;
  }
  return false;
}

/** How the board's own pixels are drawn on the canvas: `scale` times their size, `top` px further down. */
export type BoardView = { scale: number; top: number };
type BoardSize = { width: number; height: number };
export const SAME_SIZE: BoardView = { scale: 1, top: 0 };

/**
 * The view that shows every stroke in a canvas of `size`. Strokes stay stored where they were drawn: a window smaller
 * than the one they were drawn in draws the board smaller, never bigger than it is. It shrinks towards the bottom edge of
 * the toolbar (`toolbar`), so a stroke that was clear of the toolbar still is.
 */
export function viewOf(strokes: BoardStroke[], size: BoardSize, toolbar: number): BoardView {
  let right = 0;
  let bottom = 0;
  let half = 0;
  for (const stroke of strokes) {
    half = Math.max(half, stroke.width / 2);
    for (const point of stroke.points) {
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
    }
  }
  // A board that fits keeps its size, also with a stroke right on the edge. One drawn smaller leaves room for its lines' width.
  if (right > size.width || bottom > size.height) {
    right += half;
    bottom += half;
  }
  const scale = Math.min(
    1,
    right > 0 ? size.width / right : 1,
    bottom > toolbar ? Math.max(0, size.height - toolbar) / (bottom - toolbar) : 1,
  );
  // A canvas with no room at all, as before the page is laid out, says nothing about the size to draw at.
  return scale > 0 && scale < 1 ? { scale, top: toolbar * (1 - scale) } : SAME_SIZE;
}

/**
 * The board's point under a pointer at `at` on the canvas. A pointer dragged past the canvas's edge, or above the
 * board's, stops there, so no part of a stroke is ever out of sight. On a board drawn smaller it stops `half` a line
 * before the right and bottom edges: `viewOf` leaves that room, and a point in it would shrink the board again and again.
 */
export function boardPoint(at: BoardPoint, size: BoardSize, view: BoardView, half = 0): BoardPoint {
  const within = (value: number, most: number) => Math.max(0, Math.min(most, value));
  const edge = view.scale < 1 ? half : 0;
  return {
    x: within(at.x / view.scale, size.width / view.scale - edge),
    y: within((at.y - view.top) / view.scale, (size.height - view.top) / view.scale - edge),
  };
}
