import { useViewport, useViewportStore } from "@xyflow/react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { LEVELS_LINE, chipHeight, outOfView, stepToward, type MapPlacing, type Side } from "./mapLayout";

type View = { x: number; y: number; zoom: number };
const arrows = { up: ArrowUp, down: ArrowDown, left: ArrowLeft, right: ArrowRight };

/**
 * How many concepts are out of view, on a chip at each side they leave by. A press moves the view toward them. Drawn
 * inside the flow, where it follows the view as the student drags, scrolls or pinches.
 */
export function OutOfView({
  placing,
  line,
  rest,
  onMove,
  onLast,
}: {
  placing: Pick<MapPlacing<unknown>, "concepts" | "boxes">;
  /** The levels line is on the canvas. */
  line: boolean;
  /** The view the map last came to rest in, or is moving to: the chips at the sides keep their height while it moves. */
  rest: View | undefined;
  onMove: (view: View) => void;
  /** The chip that was pressed is gone, and the focus with it. */
  onLast: () => void;
}) {
  const { t } = useTranslation();
  const { x, y, zoom } = useViewport();
  const width = useViewportStore((state) => state.width);
  const height = useViewportStore((state) => state.height);
  const view = { x, y, zoom };
  const size = { width, height };
  const cuts = width ? outOfView(placing.concepts, view, size, line) : [];
  const count = (side: Side) => cuts.filter((cut) => cut.side === side).length;
  const sides = (["up", "left", "right", "down"] as const).filter((side) => count(side) > 0);
  const heights = useMemo(
    () =>
      rest && width
        ? {
            left: chipHeight("left", placing.boxes, rest, { width, height }, line),
            right: chipHeight("right", placing.boxes, rest, { width, height }, line),
          }
        : undefined,
    [placing, rest, width, height, line],
  );
  const chips = useRef(new Map<Side, HTMLButtonElement>());
  const pressed = useRef<Side | undefined>(undefined);
  // The chips above and below stand in the middle of the canvas, or of what the levels line and the tools leave free. With
  // no room beside the line, the one above goes under it.
  useLayoutEffect(() => {
    const canvas = [...chips.current.values()][0]?.closest(".px-map-canvas");
    const words = canvas?.querySelector<HTMLElement>(".px-map-levels")?.lastElementChild;
    const tools = canvas?.querySelector<HTMLElement>(".px-map-strip");
    const EDGE = 12;
    const place = (chip: HTMLElement | undefined, from: number, to: number) => {
      if (!chip) return true;
      const half = chip.offsetWidth / 2;
      const middle = width / 2 - half < from || width / 2 + half > to ? (from + to) / 2 : width / 2;
      chip.style.left = `${Math.round(middle)}px`;
      return to - from >= chip.offsetWidth;
    };
    const up = chips.current.get("up");
    const start = words instanceof HTMLElement ? words.offsetLeft + words.offsetWidth + 14 : EDGE;
    const beside = place(up, start, width - EDGE);
    if (!beside) place(up, EDGE, width - EDGE);
    if (up) up.style.top = beside ? "" : `${LEVELS_LINE}px`;
    place(chips.current.get("down"), EDGE, (tools?.offsetLeft ?? width) - 10);
  });
  useLayoutEffect(() => {
    if (!pressed.current || sides.includes(pressed.current as (typeof sides)[number])) return;
    pressed.current = undefined;
    if (document.activeElement === document.body) onLast();
  });
  return (
    <>
      {count("down") > 0 ? <div className="px-map-low" aria-hidden /> : null}
      {sides.map((side) => {
        const Arrow = arrows[side];
        const concepts =
          side === "left" || side === "right"
            ? t("map.concepts", { count: count(side) })
            : t("map.outOfView.more", { count: count(side) });
        return (
          <button
            key={side}
            ref={(chip) => {
              if (chip) chips.current.set(side, chip);
              else chips.current.delete(side);
            }}
            type="button"
            className={`px-map-chip is-${side}`}
            style={side === "left" || side === "right" ? { top: heights?.[side] ?? height / 2 } : undefined}
            aria-label={t(`map.outOfView.${side}`, { concepts })}
            onClick={() => {
              pressed.current = side;
              onMove(stepToward(side, cuts, placing.boxes, view, size, line));
            }}
          >
            <Arrow size={14} strokeWidth={2} aria-hidden />
            <span>{concepts}</span>
          </button>
        );
      })}
    </>
  );
}
