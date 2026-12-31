import { useQuery } from "@tanstack/react-query";
import { Button } from "antd";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Download, Paperclip } from "lucide-react";
import { useAppState } from "../../app/app-state";
import { useLeaveGuard } from "../../app/useLeaveGuard";
import { usePlace } from "../../app/usePlace";
import { LoadError } from "../../components/LoadError";
import { Notice } from "../../components/Notice";
import { invoke } from "../../lib/ipc";
import { saveErrorKey } from "../../lib/saveError";
import { useDraftSaver } from "../study/draftSaver";
import { BarTool, StudyLayout } from "../study/StudyBar";
import { toolLine } from "./toolLine";
import { boardPoint, SAME_SIZE, strokeHits, viewOf, type BoardStroke as Stroke, type BoardView } from "./strokes";
import "./WhiteboardPage.css";

/** The eraser's radius on screen. */
const ERASER = 18;

export function WhiteboardPage() {
  const { t } = useTranslation();
  const { appearance } = useAppState();
  // The chat the board was opened from, which Attach returns to with the picture.
  const back = usePlace({});
  const [tool, setTool] = useState<"pen" | "erase">("pen");
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  // The kept drawing is read once per visit. Until it is on the board, nothing draws over it or saves in its place.
  const kept = useQuery({
    queryKey: ["board"],
    queryFn: () => invoke("tools.board", {}),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [ready, setReady] = useState(false);
  const [notKept, setNotKept] = useState(false);
  // Every change goes to core as it is made, also while an earlier one is being saved, so a quit or a crash loses nothing.
  // Core saves them in order.
  const saver = useDraftSaver<Stroke[]>(
    async (next) => {
      await invoke("tools.saveBoard", { drawing: next.length ? JSON.stringify(next) : null });
      setNotKept(false);
    },
    () => setNotKept(true),
    0,
  );
  const save = (next: Stroke[]) => {
    saver.schedule(next);
    void saver.flush(true);
  };
  const [width, setWidth] = useState(4);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const baseline = useRef(strokes);
  const dirty = useRef(false);
  const current = useRef<Stroke | null>(null);
  // While the eraser is held down: the strokes left so far. One drag is one undo step.
  const erasing = useRef<Stroke[] | null>(null);
  const past = useRef<Stroke[][]>([]);
  const future = useRef<Stroke[][]>([]);
  const board = useRef<HTMLCanvasElement>(null);
  // The screen density the canvas was last sized for, which its drawing scale follows.
  const fitted = useRef(window.devicePixelRatio || 1);
  // How the strokes are drawn in this window (`viewOf`). They are stored where they were drawn, whatever this is.
  const view = useRef<BoardView>(SAME_SIZE);
  const toolbar = useRef<HTMLDivElement>(null);
  // Set when the student leaves, with or without saving: a save still running then hands nothing on and moves nowhere.
  // A board with nothing to lose leaves without a question, so unmounting sets it too; the next save starts it over.
  const left = useRef(false);
  useEffect(() => () => void (left.current = true), []);
  useEffect(() => {
    if (ready || !kept.data) return;
    const saved = JSON.parse(kept.data.drawing ?? "[]") as Stroke[];
    baseline.current = saved;
    setStrokes(saved);
    setReady(true);
  }, [kept.data, ready]);
  useLeaveGuard({
    dirty: () => dirty.current,
    body: t("tools.leaveBody"),
    onLeave: () => {
      left.current = true;
      save(baseline.current);
      dirty.current = false;
    },
  });

  // Strokes live in the board's own pixels: a window big enough for them shows them where they were drawn, at the size
  // they were drawn, and a smaller one draws them all smaller. The canvas is as big as the board on screen (times the
  // screen's density, for sharp lines).
  function draw(canvas: HTMLCanvasElement, next: Stroke[], density: number, { scale, top }: BoardView) {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const colors = getComputedStyle(document.documentElement);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = colors.getPropertyValue("--surface").trim();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(density * scale, 0, 0, density * scale, 0, density * top);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = colors.getPropertyValue("--ink").trim();
    for (const stroke of next) {
      ctx.lineWidth = stroke.width;
      ctx.beginPath();
      stroke.points.forEach((point, index) => {
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
      });
      if (stroke.points.length === 1) {
        const point = stroke.points[0]!;
        ctx.lineTo(point.x + 0.01, point.y);
      }
      ctx.stroke();
    }
  }
  function neededView(next: Stroke[]) {
    const canvas = board.current;
    if (!canvas) return SAME_SIZE;
    const bar = toolbar.current;
    return viewOf(next, canvas.getBoundingClientRect(), bar ? bar.offsetTop + bar.offsetHeight : 0);
  }
  function paint(next: Stroke[]) {
    // Drawing and erasing keep the size everything is drawn at, so nothing moves under the pen. It changes only when a
    // stroke would be out of sight, as after undoing Clear, and when the board is empty.
    const needed = neededView(next);
    if (needed.scale < view.current.scale || next.length === 0) view.current = needed;
    // The density the canvas was sized for: the screen's can change without the canvas changing size.
    if (board.current) draw(board.current, next, fitted.current, view.current);
  }
  /** The board as a picture. One drawn smaller to fit the window is drawn again at its own size. */
  function picture() {
    const canvas = board.current;
    if (!canvas || view.current.scale === 1) return canvas?.toDataURL("image/png");
    const full = document.createElement("canvas");
    const { scale, top } = view.current;
    full.width = Math.round(canvas.width / scale);
    full.height = Math.round((canvas.height - top * fitted.current) / scale);
    draw(full, strokes, fitted.current, SAME_SIZE);
    return full.toDataURL("image/png");
  }
  function point(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return boardPoint({ x: event.clientX - rect.left, y: event.clientY - rect.top }, rect, view.current, width / 2);
  }
  const latest = useRef(strokes);
  latest.current = strokes;
  useEffect(() => {
    paint(strokes);
  }, [strokes, appearance.resolved]);
  // The canvas takes the board's size and the screen's density, and draws again whenever either changes.
  useEffect(() => {
    const canvas = board.current;
    if (!canvas) return;
    const fit = () => {
      const density = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width * density));
      const height = Math.max(1, Math.round(rect.height * density));
      // The same number of pixels at another density (the screen's doubled as the board's box halved) is still a new scale.
      if (canvas.width === width && canvas.height === height && fitted.current === density) return;
      canvas.width = width;
      canvas.height = height;
      fitted.current = density;
      view.current = neededView(latest.current);
      paint(latest.current);
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(canvas);
    // A context the browser lost (a graphics reset, a window moved to another display) comes back empty and with the default
    // transform, and nothing else draws the board until the next stroke: it is drawn again here, from the strokes.
    const restored = () => paint(latest.current);
    canvas.addEventListener("contextrestored", restored);
    // A window moved to a display of another density keeps the board's size in CSS pixels, so the observer hears nothing:
    // a query for the current density tells when it stops being true, and is made again for the new one.
    let stopDensity = () => {};
    const watchDensity = () => {
      const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const changed = () => {
        fit();
        watchDensity();
      };
      query.addEventListener("change", changed, { once: true });
      stopDensity = () => query.removeEventListener("change", changed);
    };
    watchDensity();
    return () => {
      watch.disconnect();
      canvas.removeEventListener("contextrestored", restored);
      stopDensity();
    };
  }, []);

  function apply(next: Stroke[]) {
    dirty.current = JSON.stringify(next) !== JSON.stringify(baseline.current);
    setStrokes(next);
    save(next);
    paint(next);
  }
  function remember(next: Stroke[]) {
    if (JSON.stringify(next) === JSON.stringify(strokes)) return;
    past.current.push(strokes);
    future.current = [];
    apply(next);
  }
  function undo() {
    if (busy || current.current || erasing.current) return;
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(strokes);
    apply(prev);
  }
  function redo() {
    if (busy || current.current || erasing.current) return;
    const next = future.current.pop();
    if (!next) return;
    past.current.push(strokes);
    apply(next);
  }
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (
        busy ||
        (event.target instanceof HTMLElement &&
          event.target.closest(
            "input,textarea,select,[contenteditable='true'],[role='dialog']",
          ))
      )
        return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        (key === "p" || key === "e")
      ) {
        event.preventDefault();
        setTool(key === "p" ? "pen" : "erase");
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, [strokes, busy]);

  async function keep(attach: boolean) {
    if (busy || current.current || erasing.current || strokes.length === 0)
      return;
    const url = picture();
    if (!url) return;
    setBusy(true);
    setError(null);
    left.current = false;
    try {
      if (attach) {
        const staged = await invoke("tools.stagePng", { dataUrl: url, from: "whiteboard" });
        // Left meanwhile: the staged file is not handed on, or the next chat would attach it.
        if (left.current) return;
        sessionStorage.setItem("pyxis-board-file", staged.path);
      } else {
        const saved = await window.pyxis.saveArtifact({
          filename: `${t("tools.boardFile")}.png`,
          base64: url.split(",")[1]!,
        });
        if (saved === "cancelled") return;
      }
      if (left.current) return;
      baseline.current = strokes;
      dirty.current = false;
      // Only Attach hands the image to Ask, and Ask takes it together with the staged file.
      if (attach) {
        sessionStorage.setItem("pyxis-board-png", url);
        // Back to the chat the student came from, where their draft and picked files wait.
        back?.go();
      }
    } catch (failure) {
      setError(saveErrorKey(failure, "tools.boardFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <StudyLayout
      stage
      back={back}
      title={t("tools.whiteboardTitle")}
      subtitle={toolLine(back)}
      tools={
        <>
          <BarTool
            icon={<Download size={16} strokeWidth={1.75} aria-hidden />}
            label={t("tools.save")}
            loading={busy}
            disabled={busy || strokes.length === 0}
            onClick={() => void keep(false)}
          />
          <BarTool
            icon={<Paperclip size={16} strokeWidth={1.75} aria-hidden />}
            label={t("tools.attach")}
            disabled={busy || strokes.length === 0}
            onClick={() => void keep(true)}
          />
        </>
      }
    >
      <div className="px-whiteboard">
        <div
          ref={toolbar}
          className="px-whiteboard-toolbar"
          role="toolbar"
          aria-label={t("tools.boardTools")}
        >
          {[2, 4, 8].map((size) => (
            <Button
              key={size}
              shape="circle"
              aria-label={t("tools.penWidth", { size })}
              aria-pressed={width === size}
              disabled={busy}
              type={width === size ? "primary" : "default"}
              onClick={() => setWidth(size)}
            >
              <span
                className="px-whiteboard-width"
                aria-hidden="true"
                style={{ width: size, height: size }}
              />
            </Button>
          ))}
          <Button
            shape="round"
            disabled={busy}
            aria-pressed={tool === "pen"}
            type={tool === "pen" ? "primary" : "default"}
            onClick={() => setTool("pen")}
          >
            {t("tools.pen")}
          </Button>
          <Button
            shape="round"
            disabled={busy}
            aria-pressed={tool === "erase"}
            type={tool === "erase" ? "primary" : "default"}
            onClick={() => setTool("erase")}
          >
            {t("tools.erase")}
          </Button>
          <Button
            shape="round"
            disabled={busy || past.current.length === 0}
            onClick={undo}
          >
            {t("map.undo")}
          </Button>
          <Button
            shape="round"
            disabled={busy || future.current.length === 0}
            onClick={redo}
          >
            {t("tools.redo")}
          </Button>
          <Button
            shape="round"
            disabled={busy || strokes.length === 0}
            onClick={() => remember([])}
          >
            {t("tools.clear")}
          </Button>
        </div>
        <canvas
          ref={board}
          aria-label={t("tools.whiteboardTitle")}
          // Nothing can be drawn until the drawing kept from before is there.
          aria-busy={(!ready && !kept.isError) || undefined}
          onPointerDown={(event) => {
            if (busy || !ready) return;
            const at = point(event);
            event.currentTarget.setPointerCapture(event.pointerId);
            if (tool === "erase") {
              erasing.current = strokes.filter(
                (stroke) => !strokeHits(stroke, at, ERASER / view.current.scale),
              );
              paint(erasing.current);
              return;
            }
            current.current = { width, points: [at] };
          }}
          onPointerMove={(event) => {
            if (erasing.current) {
              const at = point(event);
              const left = erasing.current.filter(
                (stroke) => !strokeHits(stroke, at, ERASER / view.current.scale),
              );
              if (left.length !== erasing.current.length) {
                erasing.current = left;
                paint(left);
              }
              return;
            }
            if (!current.current) return;
            current.current.points.push(point(event));
            paint([...strokes, current.current]);
          }}
          onPointerUp={() => {
            if (erasing.current) {
              const left = erasing.current;
              erasing.current = null;
              remember(left);
              return;
            }
            if (!current.current) return;
            const next = [...strokes, current.current];
            current.current = null;
            remember(next);
          }}
          onPointerCancel={() => {
            current.current = null;
            erasing.current = null;
            paint(strokes);
          }}
        />
        {kept.isError && !ready ? (
          <div className="px-whiteboard-notice">
            <LoadError onRetry={() => void kept.refetch()}>{t("tools.boardLoadFailed")}</LoadError>
          </div>
        ) : error ? (
          <div className="px-whiteboard-notice">
            <Notice tone="danger">{t(error)}</Notice>
          </div>
        ) : notKept ? (
          <div className="px-whiteboard-notice">
            <Notice tone="warning">{t("tools.boardNotKept")}</Notice>
          </div>
        ) : kept.data?.unreadable && strokes.length === 0 ? (
          <div className="px-whiteboard-notice">
            <Notice tone="warning">{t("tools.boardLoadFailed")}</Notice>
          </div>
        ) : null}
      </div>
    </StudyLayout>
  );
}
