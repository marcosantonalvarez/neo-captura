// Lectura de la balanza: líneas partidas por CR, LF o CRLF (también entre dos trozos) y primer número seguido de «g».
import { test } from "node:test";
import assert from "node:assert/strict";
import { leerBalanza, generarCsvBalanza } from "../public/app.js";

const bytes = (s, paridad = false) => Uint8Array.from(s, (c) => { // paridad par en el bit alto, como una balanza a 7E1
  const b = c.charCodeAt(0);
  return paridad && b.toString(2).split("1").length % 2 === 0 ? b | 0x80 : b;
});

test("balanza: líneas y peso", () => {
  const a = leerBalanza("", bytes("SI ?     12.345 g\r\n   12.34 g\rSI   -     0,020 g\n\n  12.345  GS\r\nDate: 2026.12.09\r\n   1.234 kg\r\n  12 mg\n   1.5"));
  assert.deepEqual(a.lecturas.map((l) => l.gramos), [12.345, 12.34, -0.02, 12.345, null, null, null]);
  assert.deepEqual(a.lecturas.map((l) => l.numero), ["12.345", "12.34", "-0,020", "12.345", undefined, undefined, undefined]);
  assert.equal(a.lecturas[0].linea, "SI ?     12.345 g");
  assert.equal(a.resto, "   1.5");
  const b = leerBalanza(a.resto, bytes("0 g\r")), c = leerBalanza(b.resto, bytes("\n-3 g\r\n")); // CRLF partido entre dos trozos
  assert.deepEqual([...b.lecturas, ...c.lecturas].map((l) => l.gramos), [1.5, -3]);
  assert.equal(c.resto, "");
  assert.deepEqual(leerBalanza("", bytes("SI ?     12.345 g\r\n", true)).lecturas.map((l) => [l.gramos, l.linea]), [[12.345, "SI ?     12.345 g"]]);
  assert.equal(generarCsvBalanza([{ t: 1796301492098, gramos: 12.3, linea: 'ST,"GS",+0012.30 g' }, { t: 1796301492099, gramos: null, linea: "x" }]),
    't_ordenador_ms,gramos,linea\n1796301492098,12.3,"ST,""GS"",+0012.30 g"\n1796301492099,,"x"\n');
});
