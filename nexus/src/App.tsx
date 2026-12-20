import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUpRight,
  ArrowRight,
  ArrowLeft,
  Box,
  ChevronDown,
  Menu,
  X,
  Plus,
  Play,
  Infinity as InfinityMark,
} from "lucide-react";
import Viewer, { Poster, projects, type View } from "./Viewer";

type Open = (view: View) => void;
const nav = {
  Product: [
    ["3D design studio", "/demo"],
    ["Design examples", "/product#examples"],
    ["Geometry comparison", "/product#compare"],
    ["Material studies", "/product#materials"],
  ],
  Solutions: [
    ["Propulsion", "/showcase/engine"],
    ["Transmission", "/showcase/drive"],
    ["Turbomachinery", "/showcase/turbine"],
    ["All solutions", "/solutions"],
  ],
};
function Logo() {
  return (
    <a href="/" className="logo" aria-label="NEXUS home">
      NEXUS
      <InfinityMark strokeWidth={2.45} />
    </a>
  );
}
function Start({ open, kind = 0 }: { open: Open; kind?: number }) {
  return (
    <button className="pill" onClick={() => open({ kind })}>
      Start designing <ArrowUpRight />
    </button>
  );
}
function Header({ open }: { open: Open }) {
  const [drop, set] = useState(""),
    [mobile, toggle] = useState(false),
    [stuck, scroll] = useState(false);
  const el = useRef<HTMLElement>(null);
  useEffect(() => {
    const move = () => scroll(scrollY > 20),
      out = (e: PointerEvent) => {
        if (!el.current?.contains(e.target as Node)) set("");
      },
      esc = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          toggle(false);
          set("");
        }
      };
    move();
    addEventListener("scroll", move);
    addEventListener("pointerdown", out);
    addEventListener("keydown", esc);
    return () => {
      removeEventListener("scroll", move);
      removeEventListener("pointerdown", out);
      removeEventListener("keydown", esc);
    };
  }, []);
  return (
    <header ref={el} className={stuck || mobile ? "stuck" : ""}>
      <Logo />
      <nav className={mobile ? "mobile" : ""}>
        {Object.entries(nav).map(([name, links]) => (
          <div
            key={name}
            className="navitem"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) set("");
            }}
          >
            <button
              aria-expanded={drop === name}
              onClick={() => set(drop === name ? "" : name)}
            >
              {name}
              <ChevronDown size={14} />
            </button>
            {drop === name && (
              <div className="drop">
                {links.map(([title, url]) => (
                  <a
                    onClick={() => {
                      toggle(false);
                      set("");
                    }}
                    href={url}
                    key={url}
                  >
                    {title}
                    <ArrowUpRight size={15} />
                  </a>
                ))}
              </div>
            )}
          </div>
        ))}
        <a href="/showcase">Showcase</a>
        <a href="/pricing">Pricing</a>
        <a className="mobileonly" href="/access">
          Early access
        </a>
      </nav>
      <div className="actions">
        <a href="/access">Get access</a>
        <Start
          open={(v) => {
            toggle(false);
            set("");
            open(v);
          }}
        />
        <button
          className="mobileonly"
          aria-expanded={mobile}
          aria-label="Menu"
          onClick={() => toggle(!mobile)}
        >
          {mobile ? <X /> : <Menu />}
        </button>
      </div>
    </header>
  );
}
function Hero({ open }: { open: Open }) {
  const [kind, set] = useState(0),
    p = projects[kind],
    hero = useRef<HTMLElement>(null);
  useEffect(() => {
    const move = () =>
      hero.current?.style.setProperty(
        "--shift",
        String(Math.min(1, scrollY / innerHeight)),
      );
    move();
    addEventListener("scroll", move);
    return () => removeEventListener("scroll", move);
  }, []);
  return (
    <section className="hero" ref={hero}>
      <div className="gridpaper" />
      <div className="visual" key={p.id}>
        <Poster kind={kind} eager />
        {p.points.map(([x, y], i) => {
          const focus = [0, Math.floor(p.parts.length / 2), p.parts.length - 1][
            i
          ];
          return (
            <button
              key={i}
              style={{ left: x + "%", top: y + "%" }}
              className="hot"
              aria-label={"Inspect " + p.parts[focus]}
              onClick={() => open({ kind, focus })}
            >
              <Plus size={16} strokeWidth={2.2} />
              <span>{p.parts[focus]}</span>
            </button>
          );
        })}
      </div>
      <div className="copy">
        <div className="eyebrow">AI-powered 3D engineering</div>
        <h1>
          Imagine it.
          <br />
          Enter it.
          <br />
          <em>Build it.</em>
        </h1>
        <p>
          From the first idea to the finest detail. Design, engineer, and
          experience your creations in one intelligent 3D workspace.
        </p>
        <div className="ctas">
          <Start kind={kind} open={open} />
          <button
            className="pill outline"
            onClick={() =>
              open({
                kind,
                mode: matchMedia("(prefers-reduced-motion: reduce)").matches
                  ? ""
                  : "Tour",
              })
            }
          >
            <Box />
            Explore in 3D
          </button>
        </div>
      </div>
      <div className="herobottom">
        <a href="#inside" className="scroll">
          <span className="circle">
            <ArrowDown />
          </span>
          Scroll to explore
        </a>
        <div className="pagination">
          <div className="caption" aria-live="polite">
            <strong>{p.name}</strong>
            <span>Exploded concept</span>
          </div>
          <div className="counter">
            0{kind + 1}
            <div className="track">
              <div style={{ transform: `translateX(${kind * 100}%)` }} />
            </div>
            <span>03</span>
          </div>
          {[-1, 1].map((d) => (
            <button
              className="circle"
              key={d}
              aria-label={d < 0 ? "Previous model" : "Next model"}
              onClick={() => set((kind + d + 3) % 3)}
            >
              {d < 0 ? <ArrowLeft /> : <ArrowRight />}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
function Story({ open }: { open: Open }) {
  const ref = useRef<HTMLElement>(null),
    [step, set] = useState(0);
  useEffect(() => {
    const move = () => {
      const r = ref.current!.getBoundingClientRect();
      set(
        Math.max(
          0,
          Math.min(
            2,
            Math.floor((-r.top * 3) / Math.max(1, r.height - innerHeight)),
          ),
        ),
      );
    };
    move();
    addEventListener("scroll", move);
    return () => removeEventListener("scroll", move);
  }, []);
  return (
    <section className="story" id="inside" ref={ref}>
      <div className="stickyScene">
        <div className={"zoom zoom" + step}>
          <Poster kind={0} />
        </div>
        <div className="storycopy">
          <div className="eyebrow">
            0{step + 1} / 03 · {["Assembly", "Interface", "Surface"][step]}
          </div>
          <h2>
            {
              [
                "Step inside the design.",
                "See how it fits.",
                "Down to the finest detail.",
              ][step]
            }
          </h2>
          <p>
            {
              [
                "A Raptor-inspired engine, separated along a single axis.",
                "Follow the rhythm of collars, flanges and fasteners.",
                "Trace each rib along the graphite nozzle bell.",
              ][step]
            }
          </p>
          <button
            className="pill white"
            onClick={() => open({ kind: 0, focus: [-1, 2, 0][step] })}
          >
            Inspect in 3D <Box />
          </button>
        </div>
        <a href="#examples" className="skip">
          Skip sequence <ArrowDown size={16} />
        </a>
      </div>
    </section>
  );
}
function Examples({ open }: { open: Open }) {
  const [kind, set] = useState(0);
  return (
    <section className="pad center" id="examples">
      <div className="eyebrow">Design intent · Preset examples</div>
      <h2>Just describe it.</h2>
      <p>Explore a design brief and its editable 3D study.</p>
      <div className="tabs">
        {projects.map((p, i) => (
          <button key={p.id} aria-pressed={i === kind} onClick={() => set(i)}>
            {p.category}
          </button>
        ))}
      </div>
      <div className="example" key={kind}>
        <Poster kind={kind} />
        <div>
          <small>Concept brief / 0{kind + 1}</small>
          <h3>
            “
            {
              [
                "Separate the engine stages and highlight the collars in cobalt.",
                "Stack the planetary gears between removable carrier plates.",
                "Taper a six-stage rotor and expose each row of blades.",
              ][kind]
            }
            ”
          </h3>
          <button className="pill" onClick={() => open({ kind })}>
            Edit example <ArrowUpRight />
          </button>
        </div>
      </div>
    </section>
  );
}
function Compare({ open }: { open: Open }) {
  const [val, set] = useState(46),
    [kind, choose] = useState(0);
  return (
    <section id="compare" className="pad duo">
      <div>
        <div className="eyebrow">Visual study</div>
        <h2>
          Precision
          <br />
          meets reality.
        </h2>
        <p>
          Slide from a contour tracing to the concept render. Open the 3D study
          to compare the actual mesh and shaded surfaces.
        </p>
        <div className="tabs">
          {["Engine", "Drive", "Rotor"].map((s, i) => (
            <button key={s} aria-pressed={kind === i} onClick={() => choose(i)}>
              {s}
            </button>
          ))}
        </div>
        <button
          className="textlink"
          onClick={() => open({ kind, mode: "Compare" })}
        >
          Compare in 3D <ArrowUpRight />
        </button>
      </div>
      <div className="compare">
        <Poster kind={kind} />
        <img
          style={{ clipPath: `inset(0 ${100 - val}% 0 0)` }}
          loading="lazy"
          src={`/${projects[kind].id}-lines.webp`}
          alt="Contour tracing"
        />
        <div className="divider" style={{ left: val + "%" }}>
          <span>↔</span>
        </div>
        <input
          type="range"
          aria-label="Contour comparison"
          value={val}
          onChange={(e) => set(+e.target.value)}
        />
      </div>
    </section>
  );
}
function Gallery({ open, page = false }: { open: Open; page?: boolean }) {
  const [kind, set] = useState(0),
    p = projects[kind];
  return (
    <section className="pad gallery" id="gallery">
      <div className="eyebrow">Engineering showcase</div>
      <h2>{page ? "Concept studies." : "Design beyond boundaries."}</h2>
      <div className="duo">
        <div>
          {projects.map((item, i) => (
            <button
              className="row"
              key={i}
              aria-pressed={kind === i}
              onClick={() => set(i)}
            >
              <small>0{i + 1}</small>
              {item.category}
              <ArrowRight />
            </button>
          ))}
          <p>{p.desc}</p>
          <div className="ctas">
            <a className="textlink" href={"/showcase/" + p.id}>
              View project <ArrowUpRight />
            </a>
            <button className="textlink" onClick={() => open({ kind })}>
              Open 3D <Box />
            </button>
          </div>
        </div>
        <a className="cover" href={"/showcase/" + p.id} key={kind}>
          <Poster kind={kind} />
          <small>{p.name} · Concept illustration</small>
        </a>
      </div>
    </section>
  );
}
function Materials({ open }: { open: Open }) {
  return (
    <section className="materials pad" id="materials">
      <div className="eyebrow">Interactive studio</div>
      <h2>
        Change the finish.
        <br />
        Change the feeling.
      </h2>
      <p>
        Choose a housing, flange or band. Test six colors under three lighting
        conditions in the browser studio.
      </p>
      <button
        className="pill white"
        onClick={() => open({ kind: 1, focus: 1 })}
      >
        Explore finishes <ArrowUpRight />
      </button>
    </section>
  );
}
function Final({ open }: { open: Open }) {
  return (
    <section className="pad center final">
      <h2>What will you create?</h2>
      <p>From your first idea to the finest detail.</p>
      <Start open={open} />
      <a href="/showcase" className="textlink">
        Explore showcase <ArrowRight />
      </a>
    </section>
  );
}
function Project({ kind, open }: { kind: number; open: Open }) {
  const p = projects[kind];
  return (
    <>
      <section className="pad duo">
        <div>
          <div className="eyebrow">{p.category} · Concept study</div>
          <h1>{p.name}.</h1>
          <p>{p.desc}</p>
          <div className="ctas">
            <Start open={open} kind={kind} />
            <button
              className="textlink"
              onClick={() => open({ kind, mode: "Tour" })}
            >
              <Play /> Orbit tour
            </button>
          </div>
        </div>
        <Poster kind={kind} eager />
      </section>
      <section className="pad gallery">
        <h2>Inside the assembly.</h2>
        <p>
          Choose a stage to inspect the simplified procedural model. The
          illustration and the 3D study are separate interpretations, not
          manufacturer data or functional specifications.
        </p>
        {p.parts.map((part, focus) => (
          <button
            className="row"
            key={part}
            onClick={() => open({ kind, focus })}
          >
            <small>0{focus + 1}</small>
            {part}
            <Box />
          </button>
        ))}
      </section>
      <Final open={open} />
    </>
  );
}
function Access({ contact = false }: { contact?: boolean }) {
  const [state, status] = useState("");
  return (
    <section className="pad duo formpage">
      <div>
        <div className="eyebrow">{contact ? "Contact" : "Early access"}</div>
        <h1>
          {contact ? "Talk to us." : "Be among the first to design with NEXUS."}
        </h1>
        <p>
          {contact
            ? "Ask about the platform or a project study."
            : "Pricing has not been announced. Request access to the full platform or try the public 3D studio now."}
        </p>
        <a href="/demo" className="textlink">
          Try the studio <ArrowRight />
        </a>
      </div>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget;
          status("Sending…");
          try {
            const r = await fetch("/api/requests", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...Object.fromEntries(new FormData(form)),
                contact,
              }),
            });
            if (!r.ok || !(await r.json()).accepted) throw Error();
            status("Request received. Thank you.");
            form.reset();
          } catch {
            status(
              "Request not sent. The service is unavailable or the details are invalid. Please try again later.",
            );
          }
        }}
      >
        {[
          "Name",
          "Email",
          ...(contact
            ? ["Message"]
            : ["Professional role", "Design interest", "Company (optional)"]),
        ].map((v, i) => (
          <label key={v}>
            {v}
            {v === "Message" ? (
              <textarea name={v} required maxLength={1500} />
            ) : (
              <input
                name={v}
                type={i === 1 ? "email" : "text"}
                required={i < 4}
                maxLength={150}
              />
            )}
          </label>
        ))}
        <label className="consent">
          <input type="checkbox" required name="consent" /> I agree to be
          contacted about this request.
        </label>
        <button disabled={state === "Sending…"} className="pill">
          {contact ? "Send message" : "Request access"}
          <ArrowUpRight />
        </button>
        <p role="status">{state}</p>
      </form>
    </section>
  );
}
const info: Record<string, string[]> = {
  about: [
    "About NEXUS",
    "NEXUS is a design and engineering platform concept exploring AI-assisted creation. This public preview focuses on assembly visualization, materials and interactive 3D.",
    "The studies are original visual interpretations. No affiliation with SpaceX is implied. AI generation, production CAD and private accounts are not part of this preview.",
  ],
  privacy: [
    "Privacy",
    "The studio runs in your browser. Model edits are temporary and snapshots download directly to your device. This preview uses no analytics or advertising cookies.",
    "Submitted contact details are stored on the site server for responses to your request. Use the contact page to request removal.",
  ],
  terms: [
    "Terms of use",
    "These illustrative studies are provided for visual exploration only. They are not validated engineering designs, measurements, manufacturing instructions or safety documentation.",
    "No access request creates a subscription or guarantees availability. Product names belong to their respective owners.",
  ],
  guide: [
    "Studio guide",
    "Drag to orbit, right-drag to pan and scroll or pinch to zoom. With the canvas focused, use arrow keys to orbit and + or − to zoom. Choose a stage in Focus to move closer. Adjust the first stage width, separation and wireframe sliders to inspect the model.",
    "Choose a component family and finish, then change the lighting. Download a PNG to keep your view. Reset restores the study; closing the studio discards edits.",
  ],
};
function Footer() {
  return (
    <footer>
      <div>
        <Logo />
        <p>Intelligence for design and engineering.</p>
      </div>
      {Object.entries({
        Product: ["Product", "Solutions", "Pricing"],
        Explore: ["Showcase", "Demo", "Guide"],
        Company: ["About", "Contact", "Access"],
        Legal: ["Privacy", "Terms"],
      }).map(([t, links]) => (
        <div key={t}>
          <small>{t}</small>
          {links.map((l) => (
            <a href={"/" + l.toLowerCase()} key={l}>
              {l}
            </a>
          ))}
        </div>
      ))}
      <div className="copyright">© {new Date().getFullYear()} NEXUS</div>
    </footer>
  );
}
export default function App() {
  const path = location.pathname.replace(/^\/|\/$/g, ""),
    kind = projects.findIndex((p) => path === "showcase/" + p.id),
    [view, open] = useState<View | null>(path === "demo" ? { kind: 0 } : null);
  useEffect(() => {
    if (path)
      document.title =
        (projects[kind]?.name ?? path.charAt(0).toUpperCase() + path.slice(1)) +
        " — NEXUS ∞";
    if (location.hash)
      document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }, [path, kind]);
  const props = { open },
    text = info[path] ?? [
      "Page not found",
      "The requested page is not available.",
    ];
  return (
    <>
      <a className="skiplink" href="#main">
        Skip navigation
      </a>
      <Header {...props} />
      <main id="main" className={path ? "inner" : ""}>
        {!path ? (
          <>
            <Hero {...props} />
            <Story {...props} />
            <Examples {...props} />
            <Compare {...props} />
            <Gallery {...props} />
            <Materials {...props} />
            <Final {...props} />
          </>
        ) : kind >= 0 ? (
          <Project {...props} kind={kind} />
        ) : ["access", "pricing", "contact"].includes(path) ? (
          <Access contact={path === "contact"} />
        ) : path === "product" ? (
          <>
            <Examples {...props} />
            <Compare {...props} />
            <Materials {...props} />
            <Final {...props} />
          </>
        ) : ["solutions", "showcase"].includes(path) ? (
          <>
            <Gallery {...props} page={path === "showcase"} />
            <Final {...props} />
          </>
        ) : path === "demo" ? (
          <Final {...props} />
        ) : (
          <section className="pad info">
            <h1>{text[0]}</h1>
            {text.slice(1).map((t) => (
              <p key={t}>{t}</p>
            ))}
            <a className="textlink" href={info[path] ? "/contact" : "/"}>
              {info[path] ? "Contact" : "Home"} <ArrowRight />
            </a>
          </section>
        )}
      </main>
      <Footer />
      {view && <Viewer view={view} close={() => open(null)} />}
    </>
  );
}
