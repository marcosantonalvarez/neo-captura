// El modelo de la aplicación debe dar exactamente los mismos puntos y trazos que la herramienta de
// medición (su protocolo.js y los CSV que escribió con el bolígrafo real).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { GRABACIONES, HERRAMIENTA, leerNdjson, leerCsv, reproducir } from "./util.mjs";
import { hexToBytes } from "../public/js/protocolo.js";

const Herr = await import(path.join(HERRAMIENTA, "protocolo.js"));

// Puntos según la herramienta: su StreamParser + decodeFrame + PenState sobre los mismos paquetes.
function puntosHerramienta(paquetes) {
  const st = new Herr.PenState();
  const dots = [], ups = [];
  const p = new Herr.StreamParser((f) => {
    const ev = st.apply(Herr.decodeFrame(f));
    if (ev.kind === "dot" && ev.type !== "huerfano") dots.push(ev);
    if (ev.kind === "pen_up") ups.push(ev);
  });
  for (const k of paquetes) p.push(Herr.hexToBytes(k.hex));
  return { dots, ups };
}

for (const [nombre, carpeta] of Object.entries(GRABACIONES)) {
  const fichero = path.join(carpeta, "paquetes_crudos.ndjson");
  const hay = fs.existsSync(fichero);

  test(`${nombre}: mismos puntos y trazos que el protocolo.js de la herramienta`, { skip: !hay }, () => {
    const paquetes = leerNdjson(fichero);
    const ref = puntosHerramienta(paquetes);
    const { tareas } = reproducir(paquetes, { porTareas: false });
    assert.equal(tareas.length, 1);
    const T = tareas[0];
    const mios = T.filas.filter((f) => f.tipo === "punto");
    assert.equal(mios.length, ref.dots.length, "número de puntos");
    for (let i = 0; i < mios.length; i++) {
      const a = mios[i], b = ref.dots[i];
      assert.deepEqual([a.x, a.y, a.f, a.tPen, a.tx, a.ty, a.tw], [b.x, b.y, b.force, b.tPen, b.tx, b.ty, b.twist], `punto ${i + 1}`);
    }
    assert.equal(T.trazos.length, ref.ups.length, "número de trazos");
    T.trazos.forEach((s, i) => {
      assert.equal(s.puntos.length, ref.ups[i].dotsReceived, `puntos del trazo ${i + 1}`);
      assert.equal(s.tUp, ref.ups[i].penTime, `subida del trazo ${i + 1}`);
    });
    assert.equal(T.filas.filter((f) => f.tipo === "punto_sin_bajada").length, 0);
  });

  test(`${nombre}: puntos iguales a los CSV de la herramienta, tarea a tarea`, { skip: !hay }, () => {
    // Los paquetes sin tarea son «libre» en la herramienta.
    const paquetes = leerNdjson(fichero).map((p) => ({ ...p, tarea: p.tarea ?? "libre" }));
    const { tareas } = reproducir(paquetes, { porTareas: true });
    const csvs = fs.readdirSync(carpeta).filter((f) => /^(tarea_\d+_.*|libre)\.csv$/.test(f));
    const ref = [];
    for (const c of csvs) for (const r of leerCsv(path.join(carpeta, c))) if (r.tipo === "down" || r.tipo === "move") ref.push(r);
    const clave = (tarea, x, y, f, t) => `${tarea}|${(+x).toFixed(2)}|${(+y).toFixed(2)}|${f}|${t}`;
    const esperado = ref.map((r) => clave(r.tarea, r.x, r.y, r.fuerza_bruta, r.t_boli_ms)).sort();
    const mios = [];
    for (const T of tareas) for (const f of T.filas) if (f.tipo === "punto") mios.push(clave(T.def.id, f.x, f.y, f.f, f.tPen));
    assert.deepEqual(mios.sort(), esperado, "puntos por tarea (x, y, presión, hora del bolígrafo)");
  });

  test(`${nombre}: trazos iguales a trazos.csv de la herramienta`, { skip: !hay || !fs.existsSync(path.join(carpeta, "trazos.csv")) }, () => {
    const paquetes = leerNdjson(fichero).map((p) => ({ ...p, tarea: p.tarea ?? "libre" }));
    const { tareas } = reproducir(paquetes, { porTareas: true });
    const ref = leerCsv(path.join(carpeta, "trazos.csv"));
    const mios = [];
    for (const T of tareas) for (const s of T.trazos) {
      const errores = T.filas.filter((f) => f.tipo === "error_camara" && f.s === s).length;
      mios.push([T.def.id, s.tDown, s.tUp, s.puntos.length, s.up.cam.dotCount, s.up.cam.imgTotal, s.up.cam.imgOk, errores, s.pagina].join("|"));
    }
    const esperado = ref.map((r) => [r.tarea, r.t_down_boli, r.t_up_boli, r.puntos_recibidos, r.puntos_declarados, r.img_total, r.img_ok, r.errores_camara, r.pagina].join("|"));
    assert.deepEqual(mios, esperado);
  });
}

test("el decodificador acepta notificaciones partidas en trozos arbitrarios", () => {
  const fichero = path.join(GRABACIONES["2026-12-03"], "paquetes_crudos.ndjson");
  const paquetes = leerNdjson(fichero);
  const todo = paquetes.flatMap((p) => [...hexToBytes(p.hex)]);
  const trozos = [];
  for (let i = 0, k = 1; i < todo.length; k = (k * 7 + 3) % 23 + 1) { trozos.push({ t: paquetes[0].t + i, hex: Buffer.from(todo.slice(i, i + k)).toString("hex") }); i += k; }
  const a = reproducir(paquetes).tareas[0], b = reproducir(trozos).tareas[0];
  assert.deepEqual(b.filas.filter((f) => f.tipo === "punto").map((f) => [f.x, f.y, f.f, f.tPen]),
    a.filas.filter((f) => f.tipo === "punto").map((f) => [f.x, f.y, f.f, f.tPen]));
});
