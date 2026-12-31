import { describe, expect, it } from "vitest";
import { boardPoint, SAME_SIZE, strokeHits, viewOf } from "./strokes";

describe("strokeHits", () => {
  it("hits the middle of a segment, not only the endpoints", () => {
    const stroke = {
      width: 4,
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
    };
    expect(strokeHits(stroke, { x: 50, y: 0 })).toBe(true);
    expect(strokeHits(stroke, { x: 50, y: 40 })).toBe(false);
  });
});

describe("viewOf", () => {
  const line = (...points: Array<[number, number]>) => ({ width: 4, points: points.map(([x, y]) => ({ x, y })) });
  /** Where a point of the board is drawn on the canvas. */
  const drawn = (x: number, y: number, view: { scale: number; top: number }) => [x * view.scale, y * view.scale + view.top];

  it("draws at the board's own size whatever fits, and never bigger", () => {
    expect(viewOf([], { width: 600, height: 500 }, 60)).toEqual(SAME_SIZE);
    // A line 4 wide whose points are 2 inside the canvas reaches its edges exactly.
    expect(viewOf([line([100, 200], [598, 498])], { width: 600, height: 500 }, 60)).toEqual(SAME_SIZE);
    expect(viewOf([line([10, 20])], { width: 1200, height: 900 }, 60)).toEqual(SAME_SIZE);
  });

  it("draws every stroke of a wider and taller board inside the canvas, clear of the toolbar", () => {
    const strokes = [line([0, 60], [1200, 80]), line([300, 900])];
    for (const size of [{ width: 600, height: 700 }, { width: 1100, height: 400 }, { width: 300, height: 300 }]) {
      const view = viewOf(strokes, size, 60);
      expect(view.scale).toBeLessThan(1);
      for (const { x, y } of strokes.flatMap((stroke) => stroke.points)) {
        const [left, top] = drawn(x, y, view);
        expect(left).toBeLessThanOrEqual(size.width + 0.001);
        expect(top).toBeLessThanOrEqual(size.height + 0.001);
        expect(top).toBeGreaterThanOrEqual(59.999);
      }
    }
  });

  it("keeps the whole width of the outermost strokes in sight", () => {
    const stroke = line([100, 200], [1200, 900]);
    const size = { width: 600, height: 700 };
    const view = viewOf([stroke], size, 60);
    const half = (stroke.width / 2) * view.scale;
    const [left, top] = drawn(1200, 900, view);
    expect(left! + half).toBeLessThanOrEqual(size.width + 0.001);
    expect(top! + half).toBeLessThanOrEqual(size.height + 0.001);
  });

  it("says nothing about the size before the canvas has one", () => {
    expect(viewOf([line([300, 900])], { width: 0, height: 0 }, 60)).toEqual(SAME_SIZE);
  });

  it("turns the pointer's place back into the board's, and stops at the canvas's edges", () => {
    const size = { width: 600, height: 700 };
    // The line is 4 wide, so its right edge is at 1200.
    const view = viewOf([line([1198, 700])], size, 60);
    expect(view.scale).toBe(0.5);
    const at = boardPoint({ x: 300, y: 330 }, size, view);
    expect(at).toEqual({ x: 600, y: 600 });
    expect(drawn(at.x, at.y, view)).toEqual([300, 330]);
    expect(boardPoint({ x: 900, y: -40 }, size, view)).toEqual({ x: 1200, y: 0 });
  });

  it("does not shrink a scaled board again while the pen is dragged past its edges", () => {
    const size = { width: 600, height: 700 };
    const old = line([1198, 1300]);
    const drawing = { width: 12, points: [{ x: 500, y: 500 }] };
    let view = viewOf([old, drawing], size, 60);
    const first = view.scale;
    for (let i = 0; i < 50; i += 1) {
      drawing.points.push(boardPoint({ x: 900, y: 900 }, size, view, drawing.width / 2));
      view = viewOf([old, drawing], size, 60);
    }
    expect(view.scale).toBeCloseTo(first, 9);
  });

  it("leaves room for half a line at the bottom and right edges, so a window resized around a stroke cuts none of it", () => {
    const stroke = line([100, 498], [598, 200]);
    const size = { width: 599, height: 499 };
    const view = viewOf([stroke], size, 60);
    expect(view.scale).toBeLessThan(1);
    const half = (stroke.width / 2) * view.scale;
    for (const { x, y } of stroke.points) {
      const [left, top] = drawn(x, y, view);
      expect(left! + half).toBeLessThanOrEqual(size.width + 0.001);
      expect(top! + half).toBeLessThanOrEqual(size.height + 0.001);
    }
  });

  it("keeps the pen half a line inside every edge, so no stroke is drawn cut or shrinks its own board", () => {
    const size = { width: 600, height: 700 };
    for (const at of [{ x: 900, y: 900 }, { x: -20, y: -20 }]) {
      const point = boardPoint(at, size, SAME_SIZE, 4);
      expect(point.x).toBeGreaterThanOrEqual(4);
      expect(point.y).toBeGreaterThanOrEqual(4);
      expect(point.x).toBeLessThanOrEqual(596);
      expect(point.y).toBeLessThanOrEqual(696);
      expect(viewOf([{ width: 8, points: [point] }], size, 60)).toEqual(SAME_SIZE);
    }
  });

  it("measures each stroke with its own width, so picking a thicker pen moves nothing already drawn", () => {
    const size = { width: 600, height: 700 };
    const thin = line([300, 698]);
    const thick = { width: 8, points: [{ x: 100, y: 100 }] };
    expect(viewOf([thin, thick], size, 60)).toEqual(SAME_SIZE);
  });
});
