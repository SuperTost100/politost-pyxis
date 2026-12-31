import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { figureProgram } from "./figure-program";
import { LABELS_STARTED, labelCheck } from "./label-check";

// Runs the drawings' real program in the pinned local Pyodide (.tmp/pyodide), as the sandbox does.
const pack = join(process.cwd(), ".tmp/pyodide");
const available = existsSync(join(pack, "pyodide.js"));
type Python = {
  loadPackage: (names: string[]) => Promise<void>;
  runPython: (code: string) => unknown;
  registerJsModule: (name: string, module: unknown) => void;
  setStdout: (options: { batched: (text: string) => void }) => void;
};
let python: Python;
let images: string[] = [];
let printed = "";

/** Runs a program with a fresh `plt.show()`, the one of the sandbox's worker. */
function draw(program: string) {
  images = [];
  printed = "";
  python.runPython(
    "plt.show = _pyxis_show\nplt.close('all')\nmatplotlib.rcdefaults()\nmatplotlib.use('Agg')",
  );
  python.runPython(program);
  return { images, printed };
}
const plot = (code: string) =>
  figureProgram({ caption: "", code, figureKind: "plot" });
const without = (program: string) => program.replace(`${labelCheck}\n`, "");

/**
 * How the labels of the figure `fig` stand after a program ran, measured by matplotlib itself and not by the check: the
 * pairs whose boxes overlap or stand side by side with less than half a letter between them, and the ones cut by the
 * picture's edge.
 */
const MEASURE = `
def measure(fig):
    fig.set_dpi(120)
    fig.canvas.draw()
    r = fig.canvas.get_renderer()
    boxes = []
    for ax in fig.axes:
        for t in ax.texts:
            if t.get_text().strip():
                effects = t.get_path_effects()
                t.set_path_effects([])
                b = t.get_window_extent(r)
                t.set_path_effects(effects)
                boxes.append((t.get_text(), b, 0.73 * t.get_fontsize() * 120 / 72))
    close = 0
    for i, (_, a, one) in enumerate(boxes):
        for _, b, other in boxes[:i]:
            gap = 0.45 * min(one, other)
            if min(a.y1, b.y1) - max(a.y0, b.y0) > 0.4 * one and min(a.x1, b.x1) - max(a.x0, b.x0) > -gap:
                close += 1
    w, h = fig.canvas.get_width_height()
    cut = sum(1 for _, b, _ in boxes if b.x0 < -1 or b.y0 < -1 or b.x1 > w + 1 or b.y1 > h + 1)
    return [close, cut]
`;
const measure = () => {
  const value = python.runPython("measure(fig)") as {
    toJs: () => [number, number];
  };
  const [close, cut] = value.toJs();
  return { close, cut };
};

const plane = String.raw`
from matplotlib.patches import Arc, Polygon
fig, ax = plt.subplots()
ax.set_aspect('equal'); ax.axis('off')
a = np.radians(30)
ax.plot([0, 5], [0, 5 * np.tan(a)], 'k'); ax.plot([-0.6, 5.6], [0, 0], 'k')
u = np.array([np.cos(a), np.sin(a)]); n = np.array([-u[1], u[0]])
c = 2.2 / np.cos(a) * u + 0.5 * n
ax.add_patch(Polygon([c - 0.7 * u - 0.5 * n, c + 0.7 * u - 0.5 * n, c + 0.7 * u + 0.5 * n, c - 0.7 * u + 0.5 * n], fc='#ccc', ec='k'))
for v in (1.5 * n, 0.9 * u, np.array([0, -1.75])):
    ax.annotate('', xy=c + v, xytext=c, arrowprops=dict(arrowstyle='-|>'))
ax.add_patch(Arc((0, 0), 2.2, 2.2, theta1=0, theta2=30))
ax.text(*(c + 1.7 * n), '$N$'); ax.text(*(c + u), '$F_a$')
ax.text(c[0] - 0.3, c[1] - 1.75, '$mg$'); ax.text(1.2, 0.25, r'$\theta = 30^\circ$'); ax.text(1.5, 0.35, r'$mg\,\sin\theta$')
`;
const quiet = `
fig, ax = plt.subplots()
x = np.linspace(0, 6, 200)
ax.plot(x, np.sin(x)); ax.text(3.6, 0.5, 'seno'); ax.set_xlabel('t (s)'); ax.set_title('Moto')
`;

describe.skipIf(!available)("the label check of a drawing", () => {
  beforeAll(async () => {
    (globalThis as { require?: NodeJS.Require }).require = createRequire(
      import.meta.url,
    );
    vm.runInThisContext(readFileSync(join(pack, "pyodide.js"), "utf8"), {
      filename: "pyodide.js",
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    python = await (
      globalThis as unknown as {
        loadPyodide: (options: { indexURL: string }) => Promise<Python>;
      }
    ).loadPyodide({ indexURL: pack + "/" });
    await python.loadPackage(["numpy", "matplotlib"]);
    python.registerJsModule("_pyxis_output", {
      image: (image: string) => images.push(image),
    });
    python.setStdout({ batched: (text) => (printed += text) });
    // The worker's own set-up, so the picture is saved as it saves it.
    const setup = /python\.runPython\(`([^`]+)`\)/.exec(
      readFileSync("src/sandbox/python-worker.js", "utf8"),
    )![1]!;
    python.runPython(setup.replaceAll("\\n", "\n"));
    python.runPython(MEASURE);
    // The check's own time limit would make these depend on how busy the machine is, so its clock stands still.
    python.runPython("import time\ntime.perf_counter = lambda: 0");
  }, 90000);

  it("leaves a drawing with nothing to fix exactly as it was", () => {
    const before = draw(without(plot(quiet))).images;
    const after = draw(plot(quiet));
    expect(after.images).toEqual(before);
    expect(after.images).toHaveLength(1);
    expect(after.printed).toContain(LABELS_STARTED);
  }, 60000);

  it("moves the labels of an inclined plane apart, inside the picture, and hands over both pictures", () => {
    const before = draw(without(plot(plane))).images;
    expect(measure().close).toBeGreaterThan(0);
    const { images } = draw(plot(plane));
    expect(images).toHaveLength(2);
    expect(images[0]).toBe(before[0]);
    expect(images[1]).not.toBe(images[0]);
    expect(measure()).toEqual({ close: 0, cut: 0 });
  }, 60000);

  it("keeps the picture when the check fails or runs out of time", () => {
    const before = draw(without(plot(plane))).images;
    const broken = draw(plot(`${plane}\nfig.set_dpi = None`));
    expect(broken.images).toEqual(before);
    python.runPython(
      "import itertools, time\n_clock = time.perf_counter\n_seconds = itertools.count(0, 3)\ntime.perf_counter = lambda: next(_seconds)",
    );
    try {
      expect(draw(plot(plane)).images).toEqual(before);
    } finally {
      python.runPython("time.perf_counter = _clock");
    }
  }, 60000);

  it("moves the labels of a 3D drawing and of a circuit's kind of picture too", () => {
    const solid = `
fig = plt.figure(); ax = fig.add_subplot(projection='3d')
ax.plot([0, 1], [0, 1], [0, 1]); ax.text(1, 1, 1, 'v = (1, 1, 1)'); ax.text(1, 1, 1.02, 'punta')
`;
    expect(draw(plot(solid)).images).toHaveLength(2);
    // The numbers of a 3D axis stay where they are, and a label on one of them moves off it.
    const onNumber = `
fig = plt.figure(); ax = fig.add_subplot(projection='3d'); ax.set_zlim(0, 1)
fig.set_dpi(120); fig.canvas.draw()
box = ax.zaxis.get_major_ticks()[2].label1.get_window_extent()
label = ax.text2D(*fig.transFigure.inverted().transform((box.x0, box.y0)), 'quota', transform=fig.transFigure)
`;
    expect(draw(plot(onNumber)).images).toHaveLength(2);
    // A circuit is saved in a tight box around what it holds, which a moved label must not leave.
    const tight = `plt.rcParams.update({'savefig.bbox': 'tight', 'savefig.pad_inches': 0.15})\n${plane}`;
    expect(draw(plot(tight)).images).toHaveLength(2);
    expect(measure().close).toBe(0);
  }, 60000);

  it("hands over the first figure alone when the code shows several itself", () => {
    const one = draw(plot(quiet)).images;
    const several = draw(
      plot(
        `${quiet}\nplt.show()\nplt.plot([1, 2])\nplt.show()\nplt.plot([2, 1])`,
      ),
    );
    expect(several.images).toEqual(one);
  }, 60000);

  it("leaves a name in the middle of its shape and a label with a box of its own where they are", () => {
    const code = `
fig, ax = plt.subplots(); ax.axis('off'); ax.set_xlim(-1, 5); ax.set_ylim(-1, 1)
ax.plot([0, 4], [0, 0], 'k', zorder=1)
for x, name in ((0, 'A'), (4, 'nodo')):
    ax.scatter([x], [0], s=700, c='w', edgecolors='k', zorder=2); ax.text(x, 0, name, ha='center', va='center', zorder=3)
ax.text(2, 0, '3 m', ha='center', va='center', bbox=dict(fc='w', ec='none'))
`;
    expect(draw(plot(code)).images).toHaveLength(1);
  }, 60000);

  it("keeps a clipped label inside the part of the picture it shows in", () => {
    // Every corner of every label is in the shape of its axes, a rectangle or a polar plot's disc.
    const shownWhole = () =>
      python.runPython(`
shape = fig.axes[0].patch.get_path().transformed(fig.axes[0].patch.get_transform())
bool(all(shape.contains_points(t.get_window_extent(fig.canvas.get_renderer()).corners()).all() for t in fig.axes[0].texts))`);
    const code = `
fig, ax = plt.subplots(); ax.axis('off'); ax.set_xlim(0, 1); ax.set_ylim(0, 1)
for y, name in ((0.995, 'pressione'), (0.97, 'temperatura')):
    ax.text(0.5, y, name, ha='center', va='top', clip_on=True)
`;
    expect(draw(plot(code)).images).toHaveLength(2);
    expect(measure().close).toBe(0);
    expect(shownWhole()).toBe(true);
    // The disc of a polar plot is not its box: beside its top, a label is in the box and still cut.
    const round = `
fig, ax = plt.subplots(subplot_kw={'projection': 'polar'}); ax.axis('off'); ax.set_ylim(0, 1)
for r, name in ((0.93, 'pressione'), (0.9, 'temperatura')):
    ax.text(0.8, r, name, ha='center', va='center', clip_on=True)
`;
    expect(draw(plot(round)).images).toHaveLength(2);
    expect(measure().close).toBe(0);
    expect(shownWhole()).toBe(true);
    // A long name across the top of the disc is cut at both ends, with none of its corners in the disc.
    const across = `
fig, ax = plt.subplots(subplot_kw={'projection': 'polar'}); ax.axis('off'); ax.set_ylim(0, 1)
ax.text(np.pi / 2, 0.97, 'temperatura critica', ha='center', va='center', clip_on=True)
`;
    draw(without(plot(across)));
    expect(shownWhole()).toBe(false);
    expect(draw(plot(across)).images).toHaveLength(2);
    expect(shownWhole()).toBe(true);
    // One the axes already cut comes back inside them.
    const cut = `
fig, ax = plt.subplots(); ax.axis('off'); ax.set_xlim(0, 1); ax.set_ylim(0, 1)
ax.text(0.5, 0.98, 'pressione', ha='center', va='bottom', clip_on=True)
`;
    draw(without(plot(cut)));
    expect(shownWhole()).toBe(false);
    expect(draw(plot(cut)).images).toHaveLength(2);
    expect(shownWhole()).toBe(true);
  }, 60000);

  it("leaves a label where it is when it could be read nowhere else", () => {
    const code = `
fig, ax = plt.subplots(facecolor='k'); ax.axis('off'); ax.set_xlim(0, 1); ax.set_ylim(0, 1)
ax.add_patch(plt.Rectangle((0.42, 0.47), 0.16, 0.06, fc='w', ec='none'))
ax.text(0.5, 0.505, 'massa', ha='center', va='center', color='k'); ax.text(0.5, 0.495, 'forza', ha='center', va='center', color='k')
`;
    expect(draw(plot(code)).images).toHaveLength(1);
    expect(draw(plot(code.replace("facecolor='k'", ""))).images).toHaveLength(2);
  }, 60000);

  it("separates the labels of many layouts, turned, crowded and at the edge, and never makes one worse", () => {
    let fixed = 0;
    for (let seed = 0; seed < 10; seed++) {
      const code = String.raw`
rng = np.random.default_rng(${seed})
three = ${seed % 7 === 6 ? "True" : "False"}
fig, axes = plt.subplots(1, ${seed % 4 === 3 ? 2 : 1}, squeeze=False, subplot_kw=dict(projection='3d') if three else {})
for ax in axes.flat:
    ax.set_xlim(0, 10); ax.set_ylim(0, 10)
    x = np.linspace(0, 10, 200)
    ax.plot(x, 5 + 3 * np.sin(x + rng.random() * 6), label='curva')
    if not three:
        ax.annotate('', xy=rng.random(2) * 10, xytext=rng.random(2) * 10, arrowprops=dict(arrowstyle='->'))
        ax.legend()
    for i in range(rng.integers(3, 9)):
        at = rng.random(3 if three else 2) * (10, 10, 1)[:3 if three else 2]
        ax.text(*at, rng.choice(['$F_a$', 'punto P', r'$\theta = 30^\circ$', '12,5 cm', 'A']), rotation=0 if three else rng.choice([0, 0, 45, 90]))
`;
      const plain = draw(without(plot(code))).images;
      const before = three(seed) ? { close: 0, cut: 0 } : measure();
      const { images } = draw(plot(code));
      const after = three(seed) ? { close: 0, cut: 0 } : measure();
      expect(images[0], `layout ${seed}`).toBe(plain[0]);
      expect(after.close, `layout ${seed}`).toBeLessThanOrEqual(before.close);
      expect(after.cut, `layout ${seed}`).toBe(0);
      if (images.length === 2) fixed++;
    }
    expect(fixed).toBeGreaterThan(5);
  }, 120000);
});
/** The layouts drawn in 3D, whose labels matplotlib does not measure where it draws them. */
const three = (seed: number) => seed % 7 === 6;
