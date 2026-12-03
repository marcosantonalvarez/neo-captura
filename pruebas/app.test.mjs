// Reproduce las grabaciones reales del bolígrafo y comprueba lo que guardaría la aplicación.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { crearLector, crearCaptura, generarSvc, generarCsv, generarJson } from "../public/app.js";
import { leerSvc, tiempoSvcAnalytics } from "./lector_svc.mjs";

const MEDICION = `${process.env.HOME}/Shearn/boli_investigacion/medicion`;

function reproducir(sesion) {
  const c = crearCaptura();
  c.grabando = true;
  const lector = crearLector(c.evento);
  for (const linea of readFileSync(`${MEDICION}/${sesion}/paquetes_crudos.ndjson`, "utf8").split("\n")) {
    if (!linea.trim()) continue;
    const { t, hex } = JSON.parse(linea);
    lector(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), t);
  }
  return c;
}

const CASOS = [
  { sesion: "2026-12-02_130549", puntos: 5916, trazos: 101, desfase: [5000, 5600] },
  { sesion: "2026-12-03_133656", puntos: 1947, trazos: 1, desfase: [6500, 7500] },
];

for (const caso of CASOS) {
  test(`${caso.sesion}: puntos, trazos y ficheros`, () => {
    const c = reproducir(caso.sesion);
    const trazos = c.trazos.filter((tr) => tr.puntos.length);
    const puntos = trazos.reduce((n, tr) => n + tr.puntos.length, 0);
    assert.equal(puntos, caso.puntos);
    assert.equal(trazos.length, caso.trazos);
    assert.ok(c.desfase > caso.desfase[0] && c.desfase < caso.desfase[1], `desfase ${c.desfase}`); // reloj sin sincronizar

    const svc = generarSvc(c.trazos, c.desfase);
    const lineas = svc.trimEnd().split("\n");
    assert.equal(Number(lineas[0]), lineas.length - 1);
    assert.equal(lineas.length - 1, puntos + 2 * (trazos.length - 1));
    let tPrevio = -1;
    for (const l of lineas.slice(1)) {
      assert.match(l, /^-?\d+ -?\d+ \d+ [01] 0 0 \d+$/);
      const t = Number(l.split(" ")[2]);
      assert.ok(t >= tPrevio && t < 86400000);
      tPrevio = t;
    }

    // El lector de SVC ANALYTICS lo acepta como una sola señal, y el tiempo en el aire que calcula es la
    // suma de los huecos entre la subida de un trazo y la bajada del siguiente.
    const { n, lista } = leerSvc(svc);
    assert.equal(lista.length, 1);
    assert.equal(lista[0].totalLines, n);
    const aire = tiempoSvcAnalytics(lista[0], 0);
    let esperado = 0;
    for (let i = 0; i + 1 < trazos.length; i++) esperado += Math.max(0, trazos[i + 1].tBajada - trazos[i].tSubida);
    assert.ok(Math.abs(aire - esperado) <= 2 * trazos.length, `aire ${aire} frente a ${esperado}`);
    assert.ok(tiempoSvcAnalytics(lista[0], 1) > 0);

    const csv = generarCsv(c.trazos, c.desfase).trimEnd().split("\n");
    assert.equal(csv.length, puntos + 1);
    const meta = JSON.parse(generarJson(c.trazos, c.desfase, "prueba.svc"));
    assert.equal(meta.puntos, puntos);
    assert.equal(meta.trazos, trazos.length);
  });
}
