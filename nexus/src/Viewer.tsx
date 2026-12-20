import { useEffect, useRef, useState } from "react";
import {
  Download,
  Expand,
  RotateCcw,
  X,
  Pause,
  Play,
  Layers3,
} from "lucide-react";
import { defaults, scene } from "./scene";
export const projects = [
  {
    id: "engine",
    name: "Raptor Engine",
    category: "Propulsion",
    desc: "A Raptor-inspired rocket engine study. Follow the central stack from the ribbed bell to the cluster of feed lines.",
    parts: [
      "Nozzle bell",
      "Throat collar",
      "Lower flange",
      "Chamber jacket",
      "Pipe manifold",
      "Pump housing",
      "Upper manifold",
      "Feed lines",
    ],
    points: [
      [27, 70],
      [51, 46],
      [75, 22],
    ],
  },
  {
    id: "drive",
    name: "Planetary Drive",
    category: "Transmission",
    desc: "An exploration of nested gears, alternating carrier plates and the repeated geometry of a compact drive.",
    parts: [
      "Input gears",
      "First carrier",
      "Planet gears",
      "Second carrier",
      "Output gears",
      "Cover",
    ],
    points: [
      [24, 66],
      [50, 49],
      [72, 28],
    ],
  },
  {
    id: "turbine",
    name: "Turbine Rotor",
    category: "Turbomachinery",
    desc: "Six stepped rows of blades reveal how a repeated profile creates a complex rotational form.",
    parts: [
      "Front fan",
      "Second stage",
      "Third stage",
      "Fourth stage",
      "Fifth stage",
      "Rear stage",
    ],
    points: [
      [27, 65],
      [49, 49],
      [70, 27],
    ],
  },
];
export type View = { kind: number; focus?: number; mode?: string };
export function Poster({
  kind,
  eager = false,
}: {
  kind: number;
  eager?: boolean;
}) {
  const p = projects[kind];
  return (
    <picture>
      <source media="(max-width:600px)" srcSet={`/${p.id}-small.webp`} />
      <img
        loading={eager ? "eager" : "lazy"}
        fetchPriority={eager ? "high" : "auto"}
        src={`/${p.id}.webp`}
        width="1024"
        height="1024"
        alt={`Exploded ${p.name} concept illustration`}
      />
    </picture>
  );
}
const palette = [
  "#135ee8",
  "#cd752a",
  "#b2b9c8",
  "#303238",
  "#b72326",
  "#3d897f",
];
export default function Viewer({
  view,
  close,
}: {
  view: View;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    engine = useRef<ReturnType<typeof scene> | null>(null);
  const [kind, setKind] = useState(view.kind),
    [opt, set] = useState({
      ...defaults,
      focus: view.focus ?? -1,
      tour: view.mode === "Tour",
      split: view.mode === "Compare" ? 50 : 0,
    }),
    [count, total] = useState(0),
    [error, fail] = useState(false);
  const p = projects[kind],
    change = (patch: Partial<typeof defaults>) =>
      set((v) => ({ ...v, ...patch }));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
      el.close();
    };
  }, []);
  useEffect(() => {
    const el = canvas.current!;
    el.addEventListener("webglcontextlost", () => fail(true), { once: true });
    try {
      const instance = scene(el, kind, (id) =>
        change({ focus: id, tour: false }),
      );
      engine.current = instance;
      total(instance.count);
      return () => {
        instance.dispose();
        engine.current = null;
      };
    } catch {
      fail(true);
    }
  }, [kind]);
  useEffect(() => engine.current?.update(opt), [opt, kind]);
  function save() {
    const a = document.createElement("a");
    a.download = `${p.id}-study.png`;
    a.href = canvas.current!.toDataURL();
    a.click();
  }
  return (
    <dialog
      ref={dialog}
      className="viewer"
      aria-label="3D design studio"
      onCancel={close}
    >
      <div className="viewerbar">
        <strong>NEXUS ∞</strong>
        <select
          aria-label="Assembly"
          value={kind}
          onChange={(e) => {
            setKind(+e.target.value);
            set(defaults);
          }}
        >
          {projects.map((item, i) => (
            <option key={i} value={i}>
              {item.name}
            </option>
          ))}
        </select>
        <div className="grow" />
        {!error && (
          <>
            <button
              aria-label="Download PNG"
              title="Download PNG"
              onClick={save}
            >
              <Download />
            </button>
            {document.fullscreenEnabled && (
              <button
                aria-label="Fullscreen"
                onClick={() =>
                  document.fullscreenElement
                    ? document.exitFullscreen()
                    : document.documentElement.requestFullscreen()
                }
              >
                <Expand />
              </button>
            )}
          </>
        )}
        <button
          aria-label="Close studio"
          onClick={() => {
            if (document.fullscreenElement) document.exitFullscreen();
            close();
          }}
        >
          <X />
        </button>
      </div>
      {error ? (
        <div className="fallback">
          <Poster kind={kind} eager />
          <p>3D requires WebGL 2. Showing the concept illustration instead.</p>
          <button className="pill" onClick={close}>
            Return to site
          </button>
        </div>
      ) : (
        <div className="work">
          <div className="canvas">
            <canvas
              ref={canvas}
              tabIndex={0}
              onKeyDown={() => change({ tour: false })}
              aria-label="Interactive concept assembly. Arrow keys orbit, plus and minus zoom."
              onPointerDown={() => change({ tour: false })}
            />
            {opt.split > 0 && opt.split < 100 && (
              <div className="splitline" style={{ left: opt.split + "%" }} />
            )}
            <small className="badge">
              {count.toLocaleString("en-US")} elements · Concept model
            </small>
            <div className="hint">
              Drag to orbit · Pinch or scroll to zoom · Select a part
            </div>
          </div>
          <aside>
            <h3>
              <Layers3 size={18} /> Assembly study
            </h3>
            <p>Illustrative geometry, not production CAD.</p>
            <label>
              Focus
              <select
                value={opt.focus}
                onChange={(e) =>
                  change({ focus: +e.target.value, tour: false })
                }
              >
                <option value={-1}>All stages</option>
                {p.parts.map((part, i) => (
                  <option key={part} value={i}>
                    {part}
                  </option>
                ))}
              </select>
            </label>
            {(["spread", "split", "scale"] as const).map((key, i) => (
              <label key={key}>
                {["Exploded view", "Wireframe split", p.parts[0] + " width"][i]}{" "}
                <b>{opt[key]}%</b>
                <input
                  type="range"
                  min={i === 2 ? 75 : 0}
                  max={i === 2 ? 125 : 100}
                  value={opt[key]}
                  onChange={(e) => change({ [key]: +e.target.value })}
                />
              </label>
            ))}
            <label>
              Finish
              <select
                value={opt.finish}
                onChange={(e) => {
                  const finish = e.target.value;
                  change({
                    finish,
                    color:
                      finish === "Bands"
                        ? palette[0]
                        : finish === "Housing"
                          ? "#232832"
                          : "#8b96a6",
                  });
                }}
              >
                {["Bands", "Housing", "Flanges"].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
            <div className="swatches">
              {palette.map((color, i) => (
                <button
                  key={color}
                  aria-label={
                    ["Cobalt", "Copper", "Silver", "Graphite", "Red", "Teal"][i]
                  }
                  aria-pressed={opt.color === color}
                  style={{ background: color }}
                  onClick={() => change({ color })}
                />
              ))}
            </div>
            <label>
              Lighting
              <select
                value={opt.light}
                onChange={(e) => change({ light: e.target.value })}
              >
                <option>Studio</option>
                <option>Warm</option>
                <option>Night</option>
              </select>
            </label>
            <div className="flex gap-4">
              <button
                className="pill"
                onClick={() => change({ tour: !opt.tour, focus: -1 })}
              >
                {opt.tour ? <Pause /> : <Play />} {opt.tour ? "Pause" : "Tour"}
              </button>
              <button
                onClick={() => {
                  set(defaults);
                  engine.current?.reset();
                }}
              >
                <RotateCcw size={16} />
                Reset
              </button>
            </div>
          </aside>
        </div>
      )}
    </dialog>
  );
}
