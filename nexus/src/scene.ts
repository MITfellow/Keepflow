import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

export type Options = {
  spread: number;
  split: number;
  color: string;
  finish: string;
  light: string;
  tour: boolean;
  focus: number;
  scale: number;
};
export const defaults: Options = {
  spread: 65,
  split: 0,
  color: "#135ee8",
  finish: "Bands",
  light: "Studio",
  tour: false,
  focus: -1,
  scale: 100,
};
export function scene(
  canvas: HTMLCanvasElement,
  kind: number,
  pick: (id: number) => void,
) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.7));
  renderer.toneMapping = T.ACESFilmicToneMapping;
  const pm = new T.PMREMGenerator(renderer),
    room = new RoomEnvironment(),
    env = pm.fromScene(room, 0.035);
  room.dispose();
  pm.dispose();
  const world = new T.Scene(),
    model = new T.Group(),
    camera = new T.PerspectiveCamera(32, 1, 0.02, 200);
  world.environment = env.texture;
  world.add(model);
  model.rotation.set(-0.42, 0, -0.84, "ZXY");
  const key = new T.DirectionalLight(0xffffff, 2.2);
  key.position.set(-5, 6, 3);
  world.add(key);
  const fill = new T.DirectionalLight(0xb9d6ff, 2);
  fill.position.set(4, 0, -3);
  world.add(fill);
  const colors = [
    "#8b96a6",
    "#232832",
    "#135ee8",
    "#e4e7ec",
    "#9e6944",
    "#171a20",
  ];
  const mats = colors.map(
    (c, i) =>
      new T.MeshStandardMaterial({
        color: c,
        metalness: i === 2 ? 0.56 : 0.86,
        roughness: i === 1 ? 0.34 : 0.18,
        side: T.DoubleSide,
      }),
  );
  const wire = new T.MeshBasicMaterial({ color: 0x315177, wireframe: true });
  const groups: T.Group[] = [],
    cache = new Map<string, T.BufferGeometry>(),
    dummy = new T.Object3D();
  let count = 0;
  function stage(y: number) {
    const g = new T.Group();
    model.add(g);
    g.userData.y = y;
    g.userData.id = groups.length;
    groups.push(g);
    const batch = new Map<
      string,
      { geo: T.BufferGeometry; m: number; matrices: T.Matrix4[] }
    >();
    function add(
      shape: string,
      m: number,
      x: number,
      h: number,
      z: number,
      w: number,
      d: number,
      l: number,
      ry = 0,
      rx = 0,
      rz = 0,
      geometry?: T.BufferGeometry,
    ) {
      const id = shape + ":" + m;
      if (!batch.has(id)) {
        if (!cache.has(shape))
          cache.set(
            shape,
            geometry ??
              (shape === "box"
                ? new T.BoxGeometry()
                : new T.CylinderGeometry(1, 1, 1, shape === "bolt" ? 6 : 48)),
          );
        batch.set(id, { geo: cache.get(shape)!, m, matrices: [] });
      }
      dummy.position.set(x, h, z);
      dummy.rotation.set(rx, ry, rz, "YXZ");
      dummy.scale.set(w, d, l);
      dummy.updateMatrix();
      batch.get(id)!.matrices.push(dummy.matrix.clone());
      count++;
    }
    function ring(h: number, r: number, t: number, m: number) {
      const id = `r${t / r}`;
      add(
        id,
        m,
        0,
        h,
        0,
        r,
        r,
        r,
        0,
        Math.PI / 2,
        0,
        cache.has(id) ? undefined : new T.TorusGeometry(1, t / r, 8, 64),
      );
    }
    function disk(h: number, r: number, t: number, m: number) {
      add("disc", m, 0, h, 0, r, t, r);
    }
    function around(
      n: number,
      r: number,
      f: (a: number, x: number, z: number, i: number) => void,
    ) {
      for (let i = 0; i < n; i++) {
        const a = (2 * Math.PI * i) / n;
        f(a, Math.sin(a) * r, Math.cos(a) * r, i);
      }
    }
    function flange(h: number, r: number, n = 30) {
      disk(h, r, 0.095, 0);
      ring(h, r, 0.018, 3);
      around(n, r - 0.066, (a, x, z) => {
        add("bolt", 1, x, h, z, 0.037, 0.15, 0.037, a);
        for (const dir of [-1, 1])
          add("bolt", 3, x, h + 0.085 * dir, z, 0.027, 0.035, 0.027, a);
      });
    }
    function tube(points: number[][], r: number, m: number, n: number) {
      const id = "tube" + count;
      const geo = new T.TubeGeometry(
        new T.CatmullRomCurve3(points.map((p) => new T.Vector3(...p))),
        24,
        r,
        8,
      );
      around(n, 0, (a) => add(id, m, 0, 0, 0, 1, 1, 1, a, 0, 0, geo));
    }
    function done() {
      for (const { geo, m, matrices } of batch.values()) {
        const mesh = new T.InstancedMesh(geo, mats[m], matrices.length);
        matrices.forEach((v, i) => mesh.setMatrixAt(i, v));
        g.add(mesh);
      }
    }
    return { ring, disk, flange, add, around, tube, done };
  }
  if (!kind) {
    const b = stage(-2.3),
      profile: number[][] = [];
    for (let i = 0; i <= 24; i++) {
      const h = i / 24,
        r = 0.46 + 1.14 * (1 - h) ** 0.78;
      profile.push([r, h * 2.05 - 1]);
      if (i % 3 === 0) b.ring(h * 2.05 - 1, r, 0.026, i === 24 ? 2 : 0);
    }
    b.add(
      "bell",
      1,
      0,
      0,
      0,
      1,
      1,
      1,
      0,
      0,
      0,
      new T.LatheGeometry(
        profile.map((p) => new T.Vector2(...p)),
        96,
      ),
    );
    b.ring(-1, 1.59, 0.06, 0);
    b.tube(
      profile.map(([r, h]) => [0, h, r + 0.009]),
      0.018,
      1,
      56,
    );
    b.flange(1.06, 0.62);
    b.done();
    for (let i = 0; i < 6; i++) {
      const s = stage(-0.93 + i * 0.64),
        r = [0.55, 0.72, 0.82, 0.65, 0.78, 0.6][i];
      s.disk(0, r, 0.54, i % 2);
      s.flange(-0.25, r + 0.14);
      s.flange(0.25, r + 0.14);
      for (let j = -3; j <= 3; j++)
        s.ring(j * 0.058, r, 0.025, j === 0 || i === 2 ? 2 : j % 2 ? 3 : 1);
      s.around(18, r + 0.048, (a, x, z, k) =>
        s.add("bolt", k % 3 === 0 ? 4 : 0, x, 0, z, 0.026, 0.43, 0.026, a),
      );
      if (i >= 2) {
        s.around(4, 1.14, (a, x, z, k) => {
          s.around(10, 0.196, (angle, dx, dz) => {
            s.add("bolt", 1, x + dx, 0, z + dz, 0.016, 0.65, 0.016, angle);
            for (const dir of [-1, 1])
              s.add(
                "bolt",
                3,
                x + dx,
                dir * 0.331,
                z + dz,
                0.021,
                0.02,
                0.021,
                angle,
              );
          });
          for (let j = -4; j <= 4; j++)
            s.add(
              "disc",
              j === 2 ? 2 : j % 2 ? 0 : 1,
              x,
              j * 0.07,
              z,
              0.22 + 0.02 * (j % 3),
              0.07,
              0.22 + 0.02 * (j % 3),
              a,
            );
          s.add("box", k % 2, x * 0.76, 0, z * 0.76, 0.18, 0.12, 0.6, a);
        });
        for (let j = 0; j < 4; j++)
          s.tube(
            [
              [0.1 * j, -0.32, 0.82],
              [0.28 + j * 0.05, -0.22, 1.16],
              [0.26 + j * 0.055, 0.14, 1.27],
              [0.14 * j, 0.32, 0.81],
            ],
            0.023,
            j === 1 ? 4 : 3,
            4,
          );
      }
      s.done();
    }
    const top = stage(2.96);
    for (let i = 0; i < 3; i++) {
      const d = i * 0.085;
      top.tube(
        [
          [0.3, 0.16, 0.44],
          [0.46 + d, 0.26, 0.63],
          [0.75 + d, 0.18, 0.93],
          [0.86 + d, -0.4, 1],
          [0.85 + d, -0.93, 1.1],
          [0.39, -1.42, 1.18],
          [0.1, -1.48, 1.12],
        ],
        0.035,
        i === 1 ? 2 : 0,
        3,
      );
    }
    top.disk(0, 0.67, 0.57, 1);
    top.flange(0.28, 0.83);
    top.flange(-0.28, 0.83);
    top.ring(0, 0.68, 0.08, 2);
    top.tube(
      [
        [0, 0, 0.7],
        [0, 0.5, 0.98],
        [0.3, 0.74, 0.66],
        [0.18, 0.29, 0.34],
      ],
      0.044,
      0,
      14,
    );
    top.done();
  } else {
    for (let j = 0; j < 6; j++) {
      const s = stage((j - 2.5) * 0.68),
        r = kind === 1 ? 1.45 : 1.95 - j * 0.18;
      s.disk(0, 0.46, 0.68, 1);
      s.flange(-0.24, 0.77);
      s.flange(0.24, 0.77);
      s.ring(0, 0.62, 0.12, 2);
      if (kind === 2) {
        s.around(42, 0.6, (a, x, z, k) => {
          for (let i = 0; i < 6; i++) {
            const len = r / 6,
              q = 1 + ((i + 0.5) * len) / 0.6;
            s.add(
              "box",
              k % 2 ? 0 : 3,
              x * q,
              i * 0.025,
              z * q,
              0.07,
              0.41,
              len * 1.08,
              a + i * 0.018,
              0,
              0.7 + i * 0.05,
            );
          }
        });
        s.ring(0.04, r + 0.61, 0.028, 1);
      } else {
        const gear = (x: number, z: number, size: number, n: number) => {
          s.add("disc", 0, x, 0, z, size, 0.42, size);
          s.add("disc", 1, x, 0, z, size * 0.67, 0.47, size * 0.67);
          s.add("bolt", 3, x, 0, z, size * 0.36, 0.57, size * 0.36);
          s.around(n, size, (a, dx, dz) =>
            s.add("box", 3, x + dx, 0, z + dz, 0.09, 0.4, 0.14, a),
          );
        };
        if (j % 2) {
          s.disk(0, 1.76, 0.37, j === 5 ? 2 : 1);
          s.flange(0.2, 1.82, 60);
          s.ring(-0.2, 1.7, 0.075, 2);
          s.around(80, 1.76, (a, x, z) =>
            s.add("box", 0, x, 0, z, 0.08, 0.33, 0.14, a),
          );
        } else {
          s.around(6, 1.16, (_, x, z) => gear(x, z, 0.49, 24));
          gear(0, 0, 0.59, 28);
          s.ring(0, 1.84, 0.14, 2);
        }
      }
      s.done();
    }
  }
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = 1;
  controls.maxDistance = 58;
  let opt = defaults,
    frame = 0,
    dirty = true,
    last = 0,
    phase = 0,
    dist = 20;
  function reset() {
    controls.target.set(0, 0, 0);
    camera.position.set(0, 0, dist);
    controls.update();
    dirty = true;
  }
  function resize() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    dist = (kind ? 14 : 18) / Math.min(1, camera.aspect * 1.12);
    camera.updateProjectionMatrix();
    reset();
  }
  const ro = new ResizeObserver(() => {
    if (
      Math.abs(canvas.clientWidth * renderer.getPixelRatio() - canvas.width) >
        1 ||
      Math.abs(canvas.clientHeight * renderer.getPixelRatio() - canvas.height) >
        1
    )
      resize();
  });
  ro.observe(canvas);
  resize();
  function update(o: Options) {
    const focusChanged = opt.focus !== o.focus;
    opt = o;
    dirty = true;
    groups.forEach((g, i) => {
      g.position.y =
        g.userData.y + (i - (groups.length - 1) / 2) * o.spread * 0.005;
      g.scale.set(1, 1, 1);
      if (i === 0) g.scale.set(o.scale / 100, 1, o.scale / 100);
    });
    mats.forEach((m, i) =>
      m.color.set(
        i ===
          ({ Bands: 2, Housing: 1, Flanges: 0 } as Record<string, number>)[
            o.finish
          ]
          ? o.color
          : colors[i],
      ),
    );
    if (focusChanged) {
      reset();
      if (o.focus >= 0) {
        const p = groups[o.focus].getWorldPosition(new T.Vector3());
        controls.target.copy(p);
        camera.position.copy(p).z += dist * 0.47;
        controls.update();
      }
    }
    key.color.set(o.light === "Warm" ? 0xffb075 : 0xffffff);
    world.environmentIntensity = o.light === "Night" ? 0.26 : 0.58;
    renderer.toneMappingExposure = o.light === "Night" ? 0.75 : 1.03;
  }
  controls.addEventListener("change", () => (dirty = true));
  function keyboard(e: KeyboardEvent) {
    if (
      ![
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "+",
        "=",
        "-",
      ].includes(e.key)
    )
      return;
    e.preventDefault();
    const offset = camera.position.clone().sub(controls.target);
    if (e.key.startsWith("Arrow")) {
      const s = new T.Spherical().setFromVector3(offset);
      s.theta +=
        e.key === "ArrowLeft" ? 0.12 : e.key === "ArrowRight" ? -0.12 : 0;
      s.phi += e.key === "ArrowUp" ? -0.12 : e.key === "ArrowDown" ? 0.12 : 0;
      s.makeSafe();
      offset.setFromSpherical(s);
    } else offset.multiplyScalar(e.key === "-" ? 1.1 : 0.9);
    camera.position.copy(controls.target).add(offset);
    controls.update();
  }
  canvas.addEventListener("keydown", keyboard);
  function render(t: number) {
    frame = requestAnimationFrame(render);
    if (document.hidden) return;
    if (opt.tour) {
      phase += Math.min(50, t - last) * 0.00035;
      camera.position.set(
        Math.sin(phase) * dist * 0.84,
        Math.sin(phase * 2) * 4,
        Math.cos(phase) * dist * 0.84,
      );
      controls.update();
      dirty = true;
    }
    last = t;
    if (!dirty) return;
    dirty = false;
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    renderer.setClearColor(opt.light === "Night" ? 0x161c26 : 0xeceef1);
    renderer.render(world, camera);
    if (opt.split) {
      renderer.setScissorTest(true);
      renderer.setScissor(0, 0, (w * opt.split) / 100, h);
      world.overrideMaterial = wire;
      renderer.setClearColor(0xf8faff);
      renderer.render(world, camera);
      world.overrideMaterial = null;
      renderer.setScissorTest(false);
    }
  }
  let down = [0, 0];
  canvas.onpointerdown = (e) => (down = [e.clientX, e.clientY]);
  canvas.onpointerup = (e) => {
    if (Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
    const ray = new T.Raycaster(),
      r = canvas.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2(
        (2 * (e.clientX - r.left)) / r.width - 1,
        1 - (2 * (e.clientY - r.top)) / r.height,
      ),
      camera,
    );
    const hit = ray.intersectObject(model)[0];
    pick(hit?.object.parent?.userData.id ?? -1);
  };
  frame = requestAnimationFrame(render);
  return {
    count,
    reset,
    update,
    dispose() {
      cancelAnimationFrame(frame);
      canvas.removeEventListener("keydown", keyboard);
      ro.disconnect();
      controls.dispose();
      model.traverse((obj) => {
        if (obj instanceof T.InstancedMesh) obj.dispose();
      });
      cache.forEach((g) => g.dispose());
      mats.forEach((m) => m.dispose());
      wire.dispose();
      env.dispose();
      renderer.dispose();
    },
  };
}
