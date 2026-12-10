// Reproduce las grabaciones reales del bolígrafo y comprueba lo que guardaría la aplicación.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { crearLector, crearCaptura, generarSvc, generarCsv, generarJson, leerMemoria } from "../public/app.js";
import { leerSvc, tiempoSvcAnalytics } from "./lector_svc.mjs";

const MEDICION = `${process.env.HOME}/Shearn/boli_investigacion/medicion`;

function reproducir(sesion) {
  const c = crearCaptura();
  const lector = crearLector(c.evento);
  for (const linea of readFileSync(`${MEDICION}/${sesion}/paquetes_crudos.ndjson`, "utf8").split("\n")) {
    if (!linea.trim()) continue;
    const { t, hex } = JSON.parse(linea);
    lector(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), t);
  }
  return c;
}

const CASOS = [
  { sesion: "2026-12-02_130549", puntos: 5916, trazos: 101, desfase: [5000, 5600], errores: 298 },
  { sesion: "2026-12-03_133656", puntos: 1947, trazos: 1, desfase: [6500, 7500], errores: 179 },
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

    // .csv: los puntos y las tramas sin posición (la cámara no lee el patrón), con presión y sin x, y ni inclinación.
    const csv = generarCsv(c.trazos, c.desfase).trimEnd().split("\n");
    const sinPosicion = csv.filter((l) => /^\d+,[^,]*,,,\d+,\d+,\d+,,,$/.test(l));
    assert.equal(csv.length, puntos + caso.errores + 1);
    assert.equal(sinPosicion.length, caso.errores);
    assert.ok(sinPosicion.every((l) => +l.split(",")[4] >= 1 && +l.split(",")[4] <= 852));
    const t = csv.slice(1).map((l) => +l.split(",")[5]);
    assert.ok(t.every((x, k) => !k || x >= t[k - 1] || csv[k + 1].split(",")[0] !== csv[k].split(",")[0]), "en orden de hora dentro de cada trazo");
    const meta = JSON.parse(generarJson(c.trazos, c.desfase, "prueba.svc"));
    assert.equal(meta.puntos, puntos);
    assert.equal(meta.trazos, trazos.length);
  });
}

// Memoria sin conexión: bloque sintético con el formato que lee el SDK (ParseSDK2OfflinePenData), comprimido con
// zlib y enviado en una trama 0x24 con escape, como lo manda el bolígrafo.
test("memoria sin conexión: bloque comprimido", async () => {
  const { deflateSync } = await import("node:zlib");
  const le = (n, bytes) => Array.from({ length: bytes }, (_, k) => Number((BigInt(n) >> BigInt(8 * k)) & 0xffn));
  const trazos = [[1796315000000, [[0, 300, 20.46, 58.6], [12, 400, 20.5, 58.7], [11, 420, 20.6, 58.8]]],
    [1796315001000, [[0, 250, 30.01, 60.99], [12, 260, 30.2, 61]]]];
  let carga = [];
  for (const [bajada, puntos] of trazos) {
    const subida = bajada + puntos.reduce((s, q) => s + q[0], 0) + 20;
    carga.push(...le(22, 4), ...le(bajada, 8), ...le(subida, 8), 0, ...le(0, 4), ...le(puntos.length, 2));
    for (const [dt, p, x, y] of puntos) {
      carga.push(dt, ...le(p, 2), ...le(Math.floor(x), 2), ...le(Math.floor(y), 2), Math.round((x % 1) * 100), Math.round((y % 1) * 100), 50, 120, ...le(143, 2), 0, 0, 0);
    }
  }
  const z = [...deflateSync(Uint8Array.from(carga))];
  const datos = [...le(1, 2), 1, ...le(carga.length, 2), ...le(z.length, 2), 2, ...le(27, 3), 3, ...le(551, 4), ...le(trazos.length, 2), ...z];
  const cuerpo = [0x24, ...le(datos.length, 2), ...datos];
  const trama = [0xc0, ...cuerpo.flatMap((b) => (b === 0xc0 || b === 0xc1 || b === 0x7d ? [0x7d, b ^ 0x20] : [b])), 0xc1];
  const c = crearCaptura();
  crearLector(c.evento)(Uint8Array.from(trama), 0);
  const leidos = await leerMemoria(c.bloques);
  assert.equal(leidos.length, 2);
  assert.deepEqual(leidos[0].puntos.map((q) => [q.p, q.x, q.y, q.t - trazos[0][0]]), [[300, 20.46, 58.6, 0], [400, 20.5, 58.7, 12], [420, 20.6, 58.8, 23]]);
  assert.equal(leidos[1].pagina, "3.27.551.22");
  assert.equal(leidos[0].tSubida - leidos[0].tBajada, 43);
  const svc = generarSvc(leidos, 0).trimEnd().split("\n");
  assert.equal(Number(svc[0]), 5 + 2);
  assert.equal(generarCsv(leidos, 0).trimEnd().split("\n")[1].split(",")[1], "3.27.551.22");
  assert.deepEqual(JSON.parse(generarJson(leidos, 0, "m.svc")).paginas, [{ id: "3.27.551.22", trazos: 2, puntos: 5 }]);
});
