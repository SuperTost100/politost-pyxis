/**
 * The label check of the drawings that matplotlib makes, plots and circuits alike. It runs in the sandbox around
 * `plt.show()`: the picture is saved as the model's code drew it, and then the labels are measured. When one touches
 * another label, a line or an arrow, or is cut by the picture's edge, it is moved by the shortest step that frees it,
 * inside the picture, its letters get a thin border in the colour under them, and a second picture is saved.
 *
 * A drawing with nothing to fix has its first picture only, so it is what it was before there was a check. The first
 * picture is out before the check starts, and the check stops by itself after `BUDGET` seconds, so an error in it or a
 * run that ends on its time limit leaves the drawing as it was. `LABELS_STARTED` on the output says the first picture is
 * complete (`drawOne` in `figures.ts`).
 */
export const LABELS_STARTED = "pyxis-labels-started";

/**
 * How it measures. A label is the rectangle its letters fill, turned as the text is, and is kept as its reach in `K`
 * directions. Two shapes are apart by the widest gap found along those directions, which also works for a line's
 * segments, so every place a label could go is tried with a few array operations. A line that a filled shape hides, or a
 * faint grid, does not count as touched: the picture without its labels says what can be seen under them.
 */
const PYTHON = String.raw`
import base64, io, math, time
import numpy as np
import matplotlib.pyplot as plt
from matplotlib.backends.backend_agg import RendererAgg
from matplotlib.collections import LineCollection, PathCollection, PolyCollection
from matplotlib.colors import to_rgba
from matplotlib.contour import ContourSet
from matplotlib.patches import FancyArrow, FancyArrowPatch
from matplotlib.path import Path
from matplotlib.patheffects import withStroke
from matplotlib.quiver import Quiver
from matplotlib.text import Annotation
from matplotlib.transforms import Affine2D

DPI = 120       # what the sandbox saves a figure at
BUDGET = 2.0    # seconds for the whole check
AIR = 4.0       # pixels between a moved label and a line
NEAR = 2.0      # pixels under which a label and a line read as touching
FAR = 72        # pixels, the longest move
EDGE = 3.0      # pixels between a moved label and the picture's edge
SEEN = 40       # how much a pixel differs from the colour around it when a line can be seen there
K = 24          # directions a shape is measured in
DIRS = np.array([(math.cos(2 * math.pi * k / K), math.sin(2 * math.pi * k / K)) for k in range(K)])
BACK = (np.arange(K) + K // 2) % K
# Where a label can go, the nearest places first.
STEPS = np.array([(0.0, 0.0)] + [(r * x, r * y) for r in range(2, FAR + 1, 2) for x, y in DIRS])
REACH = STEPS @ DIRS.T
SIZE = np.abs(DIRS)


class Late(Exception):
    pass


class Recorder(RendererAgg):
    """Notes where each line of a text is drawn, as the four corners of the rectangle its letters fill."""

    def __init__(self, *size):
        super().__init__(*size)
        self.corners = []

    def draw_text(self, gc, x, y, s, prop, angle, ismath=False, mtext=None):
        w, h, d = self.get_text_width_height_descent(s, prop, ismath)
        a = math.radians(angle)
        turn = np.array([(math.cos(a), math.sin(a)), (-math.sin(a), math.cos(a))])
        self.corners.append(np.array([(0, -d), (w, -d), (w, h - d), (0, h - d)]) @ turn + (x, self.height - y))


def corners_of(box):
    return np.array([(box.x0, box.y0), (box.x1, box.y0), (box.x1, box.y1), (box.x0, box.y1)])


def reach(points):
    return (points @ DIRS.T).max(axis=0)


def seen(colour):
    return colour is not None and to_rgba(colour)[3] > 0.2


class Label:
    def __init__(self, text, ax):
        self.text, self.ax = text, ax
        self.moved = self.settled = False
        # What was found out about the label. The first is kept until a label near it moves, the second until it moves.
        self.ways, self.clear = {}, {}

    def measure(self, recorder):
        t = self.text
        effects, recorder.corners = t.get_path_effects(), []
        t.set_path_effects([])
        try:
            t.draw(recorder)
        finally:
            t.set_path_effects(effects)
        if not recorder.corners:
            return False
        patch = t.get_bbox_patch()
        points = np.concatenate(recorder.corners)
        # A label in a box of its own colour covers what is behind it, and is as large as its box.
        self.boxed = patch is not None and patch.get_visible() and (
            (patch.get_fill() and to_rgba(patch.get_facecolor())[3] > 0.5) or (patch.get_linewidth() > 0 and seen(patch.get_edgecolor())))
        if self.boxed:
            points = np.concatenate([points, corners_of(patch.get_window_extent(recorder))])
        self.points, self.reach = points, reach(points)
        self.centre = (points.min(axis=0) + points.max(axis=0)) / 2
        self.size = np.ptp(points, axis=0)
        # The height of a capital letter.
        self.letter = 0.73 * t.get_fontsize() * DPI / 72
        return True

    def shift(self, step, recorder):
        t = self.text
        if isinstance(t, Annotation):
            to = t._get_xy_transform(recorder, t.anncoords)
            t.xyann = to.inverted().transform(to.transform(t.xyann) + step)
        else:
            t.set_transform(t.get_transform() + Affine2D().translate(*step))
        self.points = self.points + step
        self.reach = self.reach + DIRS @ step
        self.centre = self.centre + step
        self.moved = True


class Check:
    def __init__(self, fig, deadline):
        self.fig, self.deadline = fig, deadline

    def tick(self):
        if time.perf_counter() > self.deadline:
            raise Late()

    # What is in the picture

    def add(self, path, transform, half, owner, clip=None, closed=False):
        """Keeps a path as segments: (start, end, half the line's width, whose it is)."""
        for poly in path.transformed(transform).to_polygons(closed_only=False):
            a, b = poly[:-1], poly[1:]
            keep = np.isfinite(a).all(axis=1) & np.isfinite(b).all(axis=1)
            a, b = a[keep], b[keep]
            if clip is not None and len(a):
                a, b = clipped(a, b, clip)
            if len(a):
                self.segments.append((reach_each(a), reach_each(b), half, owner))
        if closed:
            self.shapes.append((path.transformed(transform), owner))

    def read_strokes(self):
        self.segments, self.shapes = [], []
        px = DPI / 72
        for ax in self.fig.axes:
            if not ax.get_visible():
                continue
            frame = ax.bbox.extents
            for line in ax.lines:
                if not line.get_visible() or (line.get_alpha() or 1) <= 0.2:
                    continue
                clip = frame if line.get_clip_on() else None
                if line.get_linestyle() not in ("None", "", " ") and line.get_linewidth() > 0:
                    self.add(line.get_path(), line.get_transform(), line.get_linewidth() * px / 2, line, clip)
                if line.get_marker() not in ("None", "", " ", None):
                    points = line.get_transform().transform(line.get_path().vertices)
                    if len(points) <= 200:
                        self.dots(points, line.get_markersize() * px / 2, line, frame)
            for p in ax.patches:
                if not p.get_visible() or (p.get_alpha() or 1) <= 0.2:
                    continue
                arrow = isinstance(p, (FancyArrow, FancyArrowPatch))
                edge = p.get_linewidth() > 0 and seen(p.get_edgecolor())
                if arrow or edge:
                    self.add(p.get_path(), p.get_transform(), p.get_linewidth() * px / 2 if edge else 0, p, frame if p.get_clip_on() else None, not arrow)
                elif p.get_fill():
                    self.shapes.append((p.get_path().transformed(p.get_transform()), p))
            for t in ax.texts:
                if isinstance(t, Annotation) and t.arrow_patch is not None and t.get_visible():
                    a = t.arrow_patch
                    self.add(a.get_path(), a.get_transform(), a.get_linewidth() * px / 2, t)
            for c in ax.collections:
                self.tick()
                if c.get_visible() and (c.get_alpha() is None or np.max(c.get_alpha()) > 0.2):
                    self.collection(c, frame, px)
            if ax.axison and ax.name != "3d":
                for s in ax.spines.values():
                    if s.get_visible() and seen(s.get_edgecolor()):
                        self.add(s.get_path(), s.get_transform(), s.get_linewidth() * px / 2, s)

    def collection(self, c, frame, px):
        outline = isinstance(c, (LineCollection, ContourSet))
        if not (outline or isinstance(c, (Quiver, PathCollection, PolyCollection))):
            return
        if isinstance(c, ContourSet) and c.filled:
            return
        edges = c.get_edgecolor()
        if isinstance(c, PolyCollection) and not isinstance(c, Quiver) and not (len(edges) and edges[0][3] > 0.2):
            return
        transform, offset_to, offsets, paths = c._prepare_points()
        if not len(paths):
            return
        widths = c.get_linewidth()
        half = (float(np.max(widths)) if len(widths) else 1) * px / 2
        if isinstance(c, PathCollection):
            points = offset_to.transform(offsets)
            if len(points) > 200:
                return
            sizes = np.sqrt(np.resize(c.get_sizes(), len(points))) * px / 2
            for size in np.unique(sizes):
                self.dots(points[sizes == size], size, c, frame)
            return
        moves = offset_to.transform(offsets) if len(offsets) else np.zeros((1, 2))
        for i in range(min(400, max(len(paths), len(moves)))):
            move = moves[i % len(moves)]
            self.add(paths[i % len(paths)], transform.frozen() + Affine2D().translate(*move) if move.any() else transform, half, c, frame)

    def dots(self, points, size, owner, frame):
        """A small mark is in a label's way like a short line. A large one is a shape that can hold a label."""
        inside = np.isfinite(points).all(axis=1) & (points >= np.array(frame[:2]) - 1).all(axis=1) & (points <= np.array(frame[2:]) + 1).all(axis=1)
        for point in points[inside]:
            if size < 9:
                at = reach_each(point[None])
                self.segments.append((at, at, size, owner))
            else:
                ring = point + size * np.concatenate([DIRS, DIRS[:1]])
                self.segments.append((reach_each(ring[:-1]), reach_each(ring[1:]), 0.5, (owner, *point)))
                self.shapes.append((Path(ring), (owner, *point)))

    def read_fixed(self, recorder):
        """The words that stay where they are: titles, axis names, the numbers on the axes, legends and tables."""
        out = []
        for ax in self.fig.axes:
            if not ax.get_visible():
                continue
            if ax.get_legend():
                out.append(ax.get_legend())
            out += [*ax.tables, ax.title, ax._left_title, ax._right_title]
            for c in ax.collections:
                out += getattr(c, "labelTexts", None) or []
            solid = ax.name == "3d"
            if ax._axis3don if solid else ax.axison:
                for axis in (ax.xaxis, ax.yaxis, ax.zaxis) if solid else (ax.xaxis, ax.yaxis):
                    out += [axis.label, axis.offsetText]
                    # Asking a 3D axis for its ticks puts their numbers back where a flat plot has them.
                    for tick in axis.get_major_ticks() if solid else axis._update_ticks():
                        out += [tick.label1, tick.label2]
        out += [*self.fig.legends, *self.fig.texts]
        self.words = {id(a) for a in out}
        boxes = [a.get_window_extent(recorder) for a in out if a.get_visible() and (not hasattr(a, "get_text") or a.get_text().strip())]
        return [reach(corners_of(b)) for b in boxes if b.width > 0 and b.height > 0]

    # Whether a label is free

    def gap(self, one, other):
        """How far apart two shapes are, along the direction in which they are most apart, given what each reaches."""
        return (-other[..., BACK] - one).max(axis=-1)

    def beside(self, a, b, x, y):
        """Do two labels come closer than x letters side by side, or y letters one above the other?"""
        letter = min(a.letter, b.letter)
        return (-b.reach[BACK] - a.at - SIZE @ (x * letter, y * letter)).max(axis=-1) < 0

    def strokes_of(self, label):
        """The segments near a label that can be in its way: not its own arrow, and not the shape it is the name of."""
        keep = [s for s in self.segments if s[3] is not label.text and s[3] not in label.home and drawn_at(s[3]) >= label.behind]
        if not keep:
            return np.zeros((0, K))
        lines = np.concatenate([np.maximum(a, b) + half for a, b, half, _ in keep])
        return lines[self.gap(label.reach, lines) < FAR + AIR]

    def find_home(self, label):
        """The shapes a label is written in the middle of, such as a node of a graph, whose outline it may touch."""
        label.home, label.behind = [], -math.inf
        for path, owner in self.shapes:
            box = path.get_extents()
            size = np.array([box.width, box.height])
            middle = np.array([(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2])
            off = np.abs(label.centre - middle)
            # A long name in a small shape is still its name when it is centred on it.
            fits = (label.size <= 1.7 * size).all() or (off <= 0.05 * size + 2).all()
            if fits and (off <= 0.2 * size + 1).all() and path.contains_point(label.centre):
                label.home.append(owner)
                # A filled shape covers the lines drawn before it, such as the edges that end in a node.
                filled = (owner[0] if isinstance(owner, tuple) else owner).get_facecolor()
                if len(np.atleast_2d(filled)) and np.atleast_2d(filled)[0][-1] > 0.5:
                    label.behind = max(label.behind, drawn_at(owner))

    def visible_under(self, label):
        """Is there anything to see under the letters, such as a line? A faint grid or a hidden line is not."""
        h, w = self.ground.shape[:2]
        x0, y0 = np.floor(label.centre - label.size / 2 - NEAR).astype(int)
        x1, y1 = np.ceil(label.centre + label.size / 2 + NEAR).astype(int)
        if x0 < 0 or y0 < 0 or x1 > w or y1 > h:
            return True
        part = self.ground[h - y1:h - y0, x0:x1, :3].astype(int)
        ys, xs = np.mgrid[h - y1:h - y0, x0:x1]
        points = np.stack([xs + 0.5, h - ys - 0.5], axis=-1)
        under = part[(points @ DIRS.T <= label.reach + NEAR).all(axis=-1)]
        return len(under) > 0 and bool((np.abs(under - common(under)).max(axis=1) > SEEN).any())

    def touches_line(self, label):
        if "line" not in label.clear:
            lines = self.strokes_of(label)
            label.clear["line"] = not label.boxed and len(lines) > 0 and bool((self.gap(label.reach, lines) < NEAR).any()) and self.visible_under(label)
        return label.clear["line"]

    def touches_words(self, label):
        if "words" not in label.ways:
            label.at = label.reach[None]
            label.ways["words"] = any(self.beside(label, o, 0.5, 0.1)[0] for o in self.near(label)) or any(self.gap(label.reach, f) < -1.5 for f in self.fixed)
        return label.ways["words"]

    def room(self, label):
        """The picture, or the box in it that a clipped label shows in."""
        box = label.text.get_clip_box() if label.text.get_clip_on() else None
        return self.frame if box is None else np.minimum(self.frame, (box.x1, box.y1, -box.x0, -box.y0))

    def clip(self, label):
        """The shape a label is clipped to, such as a polar plot's disc, or None."""
        path, move = label.text.get_transformed_clip_path_and_affine() if label.text.get_clip_on() else (None, None)
        return None if path is None else path.transformed(move)

    def corners_inside(self, label, steps):
        """Which of a label's corners are inside the shape it is clipped to, after each step."""
        points, clip = label.points + steps[:, None], self.clip(label)
        if clip is None:
            return np.ones(points.shape[:2], dtype=bool)
        return clip.contains_points(points.reshape(-1, 2)).reshape(points.shape[:2])

    def cut(self, label):
        over = label.reach[[0, K // 4, K // 2, 3 * K // 4]] - self.room(label)
        if (over > 0.5).any() and (over < label.size[[0, 1, 0, 1]]).all():
            return True
        # A long label can cross the shape with every corner out of it.
        return not self.corners_inside(label, STEPS[:1]).all() and any(
            self.clip(label).intersects_path(Path(line[[0, 1, 2, 3, 0]]), filled=True) for line in label.points.reshape(-1, 4, 2))

    def place(self, label, scale, lines):
        """The shortest move that frees the label, or None."""
        key = (scale, lines)
        if key not in label.ways:
            self.tick()
            if key not in label.clear:
                label.clear[key] = self.clear_places(label, scale, lines)
            free = label.clear[key].copy()
            label.at = label.reach + REACH
            for other in self.near(label):
                if free.any():
                    free &= ~self.beside(label, other, scale, scale / 2)
            places = np.flatnonzero(free)
            # Of the nearest places, the first where the letters are as easy to read as they were.
            label.ways[key] = next((int(i) for i in places[:60] if self.readable(label, STEPS[i])), None)
        return label.ways[key]

    def readable(self, label, step):
        colour = luminance(to_rgba(label.text.get_color())[:3])
        ratios = []
        for move in (np.zeros(2), step):
            ground = luminance(self.colour_under(label, move))
            ratios.append((max(colour, ground) + 0.05) / (min(colour, ground) + 0.05))
        return ratios[1] >= min(4.5, ratios[0])

    def near(self, label):
        """The labels that a move of this one could meet."""
        for other in self.labels:
            if other is not label and (np.abs(other.centre - label.centre) < (other.size + label.size) / 2 + FAR + 2 * label.letter).all():
                yield other

    def clear_places(self, label, scale, lines):
        """Which places keep the label where it shows and clear of all that never moves."""
        label.at = label.reach + REACH
        sides = label.at[:, [0, K // 4, K // 2, 3 * K // 4]]
        free = (sides <= self.room(label) - EDGE).all(axis=1) & self.corners_inside(label, STEPS).all(axis=1)
        air = 0.5 * scale * label.letter
        for words in self.fixed:
            free &= (-words[BACK] - label.at - SIZE @ (2 * air, air)).max(axis=1) >= 0
        for plot in self.elsewhere(label):
            free &= (-plot[BACK] - label.at).max(axis=1) >= air
        if lines and not label.boxed:
            strokes = self.strokes_of(label)[:, BACK]
            for i in range(0, len(strokes), 32):
                self.tick()
                left = np.flatnonzero(free)
                if not len(left):
                    break
                gaps = (-strokes[i:i + 32][:, None] - label.at[left]).max(axis=-1)
                free[left[(gaps < AIR * scale).any(axis=0)]] = False
        return free

    def elsewhere(self, label):
        """The other plots of the figure, where a label of this one would say something about the wrong plot."""
        for ax in self.fig.axes:
            box = ax.bbox
            if ax is not label.ax and ax.get_visible() and not box.contains(*label.centre):
                yield reach(corners_of(box))

    # The check

    def run(self):
        """Moves the labels that need it, and says whether any of them changed."""
        fig = self.fig
        labels = [Label(t, ax) for ax in fig.axes if ax.get_visible() for t in ax.texts if t.get_visible() and t.get_text().strip()]
        if not labels:
            return False
        fig.set_dpi(DPI)
        # The picture as it is without its labels. The arrow of a label with one stays.
        kept = [(l.text, l.text.get_alpha(), l.text.get_bbox_patch()) for l in labels]
        shown = [box is not None and box.get_visible() for _, _, box in kept]
        for t, _, box in kept:
            t.set_alpha(0)
            if box is not None:
                box.set_visible(False)
        fig.canvas.draw()
        self.ground = np.asarray(fig.canvas.buffer_rgba()).copy()
        for (t, alpha, box), was in zip(kept, shown):
            t.set_alpha(alpha)
            if box is not None:
                box.set_visible(was)
        self.tick()
        # What is laid out stays: moving a label must not make the figure arrange its plots again.
        fig.set_layout_engine("none")
        h, w = self.ground.shape[:2]
        recorder = Recorder(w, h, DPI)
        self.fixed = self.read_fixed(recorder)
        self.labels = [l for l in labels if id(l.text) not in self.words and l.measure(recorder)]
        if plt.rcParams["savefig.bbox"] == "tight":
            box = fig.get_tightbbox(recorder)
            self.frame = np.array([box.x1, box.y1, -box.x0, -box.y0]) * DPI + EDGE
        else:
            self.frame = np.array([w, h, 0, 0], dtype=float)
        self.tick()
        self.read_strokes()
        for label in self.labels:
            self.find_home(label)
        touched = []
        for _ in range(2 * len(self.labels)):
            self.tick()
            bad = [l for l in self.labels if not l.settled and (self.touches_words(l) or self.touches_line(l) or self.cut(l))]
            touched += [l for l in bad if l not in touched]
            if not bad:
                break
            # With all the air it should have, then with half of it, and then over a line rather than over a word.
            for scale, lines in ((1, True), (0.5, True), (0.5, False)):
                among = bad if lines else [l for l in bad if self.touches_words(l) or self.cut(l)]
                # The label with the shortest way goes first, because that often frees the other one too.
                moves = [(at, i) for i, l in enumerate(among) if (at := self.place(l, scale, lines)) is not None]
                if moves:
                    at, i = min(moves)
                    label = among[i]
                    for other in self.near(label):
                        other.ways.clear()
                    label.shift(STEPS[at], recorder)
                    for other in self.near(label):
                        other.ways.clear()
                    label.ways, label.clear = {}, {}
                    label.settled = not lines
                    if isinstance(label.text, Annotation) and label.text.arrow_patch is not None:
                        label.text.draw(recorder)
                        self.read_strokes()
                        for other in self.labels:
                            other.ways, other.clear = {}, {}
                    break
            else:
                break
        for label in touched:
            # A border over the letters of another label would hide them.
            if not label.boxed and not label.text.get_path_effects() and not self.touches_words(label):
                label.text.set_path_effects([withStroke(linewidth=2.4, foreground=self.colour_under(label))])
                label.moved = True
        return any(l.moved for l in touched)

    def colour_under(self, label, step=(0, 0)):
        h, w = self.ground.shape[:2]
        x0, y0 = np.floor(label.centre + step - label.size / 2).astype(int)
        x1, y1 = np.ceil(label.centre + step + label.size / 2).astype(int)
        part = self.ground[max(0, h - y1):max(0, h - y0), max(0, x0):max(0, x1), :3].reshape(-1, 3)
        return tuple(common(part) / 255) if len(part) else to_rgba(self.fig.get_facecolor())[:3]


def drawn_at(owner):
    return (owner[0] if isinstance(owner, tuple) else owner).get_zorder()


def reach_each(points):
    return points @ DIRS.T


def common(colours):
    packed = colours.astype(int) @ (65536, 256, 1)
    values, counts = np.unique(packed, return_counts=True)
    value = int(values[counts.argmax()])
    return np.array([value >> 16, value >> 8 & 255, value & 255])


def luminance(colour):
    return float(np.dot([c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in colour], (0.2126, 0.7152, 0.0722)))


def clipped(a, b, box):
    """The parts of the segments a-b inside the box (x0, y0, x1, y1)."""
    d = b - a
    low, high = np.zeros(len(a)), np.ones(len(a))
    with np.errstate(divide="ignore", invalid="ignore"):
        for i in (0, 1):
            u, v = (box[i] - a[:, i]) / d[:, i], (box[i + 2] - a[:, i]) / d[:, i]
            still = d[:, i] == 0
            out = still & ((a[:, i] < box[i]) | (a[:, i] > box[i + 2]))
            low = np.maximum(low, np.where(still, np.where(out, 2, 0), np.minimum(u, v)))
            high = np.minimum(high, np.where(still, 1, np.maximum(u, v)))
    keep = low <= high
    a, d, low, high = a[keep], d[keep], low[keep], high[keep]
    return a + d * low[:, None], a + d * high[:, None]


def install():
    show = plt.show
    first = []

    def checked(*args, **kwargs):
        # A drawing is one figure, the first, so code that shows more of them adds nothing.
        if first:
            return plt.close("all")
        numbers = plt.get_fignums()
        if not numbers:
            return
        # Its picture goes out as it is, before anything measures it.
        first.append(plt.figure(numbers[0]))
        for number in numbers[1:]:
            plt.close(number)
        show(*args, **kwargs)
        print(STARTED, flush=True)
        try:
            if Check(first[0], time.perf_counter() + BUDGET).run():
                data = io.BytesIO()
                first[0].savefig(data, format="png", dpi=DPI)
                from _pyxis_output import image
                image("data:image/png;base64," + base64.b64encode(data.getvalue()).decode("ascii"))
        except Exception:
            # The picture that is already out is the drawing.
            pass

    plt.show = checked


install()
`;

/** One line of Python that puts the check around `plt.show()`, with names of its own that the drawing's code never meets. */
export const labelCheck = `exec(${JSON.stringify(PYTHON)}, {"__name__": "pyxis_labels", "STARTED": ${JSON.stringify(LABELS_STARTED)}})`;
