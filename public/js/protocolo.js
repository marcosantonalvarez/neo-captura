// Descodificador propio del protocolo 2.x del Neo smartpen (BLE), independiente del SDK.
// Copia de herramienta_medicion/protocolo.js (probada con el bolígrafo real el 2 y el 3-12-2026), con dos
// añadidos: la respuesta a la petición de memoria (0xA3) y los bloques de la memoria sin conexión (0x24).
// Sirve en el navegador y en Node (pruebas).
// Formato de trama: STX 0xC0 · CMD · [resultado, solo en respuestas] · LEN u16 LE · DATOS · ETX 0xC1,
// con escape DLE 0x7D (el byte siguiente va XOR 0x20). Igual que ProtocolParse del web_pen_sdk.

export const STX = 0xc0, ETX = 0xc1, DLE = 0x7d;

export const CMD = {
  VERSION_RESPONSE: 0x81,
  SETTING_INFO_RESPONSE: 0x84,
  SETTING_CHANGE_RESPONSE: 0x85,
  LOW_BATTERY_EVENT: 0x61,
  SHUTDOWN_EVENT: 0x62,
  PEN_UPDOWN_OLD: 0x63,
  PAPER_INFO_OLD: 0x64,
  DOT_OLD: 0x65,
  ERROR_OLD: 0x68,
  PEN_DOWN: 0x69,
  PEN_UP: 0x6a,
  PAPER_INFO: 0x6b,
  DOT: 0x6c,
  ERROR: 0x6d,
  HOVER: 0x6f,
  OFFLINE_DATA_RESPONSE: 0xa3,
  OFFLINE_PACKET: 0x24,
};

// Igual que el SDK: los eventos 0x6X (y 115, 36, 50) no llevan byte de resultado.
function hasResultByte(cmd) {
  return (cmd >> 4) !== 6 && cmd !== 115 && cmd !== 36 && cmd !== 50;
}

// Parser en flujo: una notificación BLE puede traer media trama o varias.
export class StreamParser {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = null;
    this.esc = false;
  }
  push(bytes) {
    for (const b of bytes) {
      if (b === STX) { this.buf = []; this.esc = false; continue; }
      if (this.buf === null) continue; // basura antes del primer STX
      if (b === ETX) {
        const raw = this.buf;
        this.buf = null; this.esc = false;
        if (raw.length < 3) continue;
        const cmd = raw[0];
        const hr = hasResultByte(cmd);
        const result = hr ? raw[1] : -1;
        const off = hr ? 2 : 1;
        const len = raw[off] | (raw[off + 1] << 8);
        const data = raw.slice(off + 2);
        this.onFrame({ cmd, result, len, data, lenOk: data.length === len });
        continue;
      }
      if (b === DLE && !this.esc) { this.esc = true; continue; }
      if (this.esc) { this.buf.push(b ^ 0x20); this.esc = false; continue; }
      this.buf.push(b);
    }
  }
}

const u16 = (d, i) => d[i] | (d[i + 1] << 8);
const i32 = (d, i) => (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24));
const u32 = (d, i) => i32(d, i) >>> 0;
const u64 = (d, i) => u32(d, i) + u32(d, i + 4) * 4294967296; // ms epoch cabe en un Number
const str = (d, i, n) => {
  let s = "";
  for (let k = i; k < i + n && k < d.length; k++) { if (d[k] === 0) break; s += String.fromCharCode(d[k]); }
  return s;
};
const hex = (d, i, n) => Array.from(d.slice(i, i + n), (b) => b.toString(16).padStart(2, "0")).join(":");

// Convierte una trama en un evento con nombre. Los campos siguen el SDK web y NISDK3.
export function decodeFrame(f) {
  const { cmd, data: d, result } = f;
  try {
    switch (cmd) {
      case CMD.DOT: case CMD.DOT_OLD: {
        let i = 0, ec = null;
        if (cmd === CMD.DOT) ec = d[i++];
        const dt = d[i], force = u16(d, i + 1);
        const x = u16(d, i + 3) + d[i + 7] * 0.01;
        const y = u16(d, i + 5) + d[i + 8] * 0.01;
        return { kind: "dot", ec, dt, force, x: +x.toFixed(2), y: +y.toFixed(2),
          tx: d[i + 9], ty: d[i + 10], twist: u16(d, i + 11) };
      }
      case CMD.HOVER: {
        const x = u16(d, 1) + d[5] * 0.01, y = u16(d, 3) + d[6] * 0.01;
        return { kind: "hover", dt: d[0], x: +x.toFixed(2), y: +y.toFixed(2) };
      }
      case CMD.PEN_DOWN:
        return { kind: "pen_down", ec: d[0], penTime: u64(d, 1), tipType: d[9], color: u32(d, 10) };
      case CMD.PEN_UP:
        return { kind: "pen_up", ec: d[0], penTime: u64(d, 1), dotCount: u16(d, 9),
          imgTotal: u16(d, 11), imgProc: u16(d, 13), imgOk: u16(d, 15), imgSent: u16(d, 17) };
      case CMD.PAPER_INFO: case CMD.PAPER_INFO_OLD: {
        const i = cmd === CMD.PAPER_INFO ? 1 : 0;
        return { kind: "paper", ec: cmd === CMD.PAPER_INFO ? d[0] : null,
          section: d[i + 3], owner: d[i] | (d[i + 1] << 8) | (d[i + 2] << 16),
          note: i32(d, i + 4), page: i32(d, i + 8) };
      }
      case CMD.ERROR: case CMD.ERROR_OLD: {
        const i = cmd === CMD.ERROR ? 1 : 0;
        return { kind: "error", ec: cmd === CMD.ERROR ? d[0] : null, dt: d[i], force: u16(d, i + 1),
          brightness: d[i + 3], exposure: d[i + 4], ndacTime: d[i + 5], labelCount: u16(d, i + 6),
          ndacError: d[i + 8], classType: d[i + 9], errorCount: d[i + 10] };
      }
      case CMD.SETTING_INFO_RESPONSE: // mapa de bytes de NISDK3 PenSettingStruct
        return { kind: "status", result, locked: d[0] === 1, maxRetry: d[1], retry: d[2],
          penTime: u64(d, 3), autoPowerOffMin: u16(d, 11), maxPressure: u16(d, 13), memoryUsedPct: d[15],
          capOff: d[16], autoPowerOn: d[17], beep: d[18], hover: d[19],
          charging: d[20] >> 7, battery: d[20] & 0x7f, offlineSave: d[21], penPressureStep: d[22],
          usbMode: d[23], downSampling: d[24], localName: str(d, 25, 16),
          ndacErrorSave: d[42], systemSetting: d[43] };
      case CMD.VERSION_RESPONSE:
        return { kind: "version", result, deviceName: str(d, 0, 16), firmware: str(d, 16, 16),
          protocol: str(d, 32, 8), subName: str(d, 40, 16), deviceType: u16(d, 56),
          mac: hex(d, 58, 6), pressureSensorType: d[64], companyCode: u16(d, 65),
          productCode: d[67], colorCode: d[68], supportCompress: d.length > 69 ? d[69] : null };
      case CMD.SETTING_CHANGE_RESPONSE:
        return { kind: "setting_change", result, settingType: d[0], ok: d[1] === 0 && result === 0 };
      case CMD.LOW_BATTERY_EVENT:
        return { kind: "low_battery", battery: d[0] };
      case CMD.SHUTDOWN_EVENT:
        return { kind: "shutdown", reason: d[0] };
      case CMD.OFFLINE_DATA_RESPONSE: // SDK: GetInt trazos, GetInt bytes, GetByte comprimido
        return { kind: "offline_response", result, strokes: u32(d, 0), bytes: u32(d, 4), compressed: d[8] === 1 };
      case CMD.OFFLINE_PACKET: // SDK ResOfflineData
        return decodeOfflinePacket(d);
      default:
        return { kind: "other", cmd, result, len: d.length };
    }
  } catch (e) {
    return { kind: "decode_error", cmd, message: String(e) };
  }
}

// Cabecera de un bloque de la memoria sin conexión (orden de campos del SDK web, ResOfflineData).
export function decodeOfflinePacket(d) {
  const packetId = u16(d, 0);
  const compressed = d[2] === 1;
  const sizeBefore = u16(d, 3), sizeAfter = u16(d, 5);
  const position = d[7]; // 0 inicio, 1 medio, 2 último
  const section = d[11], owner = d[8] | (d[9] << 8) | (d[10] << 16);
  const note = i32(d, 12);
  const strokeCount = u16(d, 16);
  const size = compressed ? sizeAfter : sizeBefore;
  const payload = Uint8Array.from(d.slice(18, 18 + size));
  return { kind: "offline_packet", packetId, compressed, sizeBefore, sizeAfter, position, section, owner, note,
    strokeCount, payload, payloadOk: payload.length === size };
}

// Trazos de un bloque ya descomprimido (SDK ParseSDK2OfflinePenData). A diferencia del SDK, conserva la
// hora de levantar y el incremento de cada punto. Hora del punto = bajada + suma de incrementos.
export function parseOfflineStrokes(u8, strokeCount) {
  const d = u8, out = [];
  let i = 0;
  for (let s = 0; s < strokeCount; s++) {
    if (i + 27 > d.length) throw new Error(`bloque corto en el trazo ${s + 1}`);
    const page = i32(d, i), downTime = u64(d, i + 4), upTime = u64(d, i + 12);
    const tipType = d[i + 20], color = u32(d, i + 21), dotCount = u16(d, i + 25);
    i += 27;
    const dots = [];
    let t = downTime;
    for (let j = 0; j < dotCount; j++) {
      if (i + 16 > d.length) throw new Error(`bloque corto en el punto ${j + 1} del trazo ${s + 1}`);
      const dt = d[i], force = u16(d, i + 1);
      const x = u16(d, i + 3) + d[i + 7] * 0.01, y = u16(d, i + 5) + d[i + 8] * 0.01;
      t += dt;
      dots.push({ dt, force, x: +x.toFixed(2), y: +y.toFixed(2), tx: d[i + 9], ty: d[i + 10],
        twist: u16(d, i + 11), extra16: u16(d, i + 13), extra8: d[i + 15], tPen: t });
      i += 16;
    }
    out.push({ page, downTime, upTime, tipType, color, dots });
  }
  return out;
}

// zlib (RFC 1950), que es lo que manda el bolígrafo; si no, prueba gzip y deflate sin cabecera.
export async function inflate(u8) {
  let ultimo = null;
  for (const fmt of ["deflate", "gzip", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(fmt);
      const buf = await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) { ultimo = e; }
  }
  throw ultimo || new Error("no se pudo descomprimir");
}

// Estado del bolígrafo entre tramas: página, reloj del bolígrafo por punto y tipo down/move.
// Reproduce la lógica del SDK (tiempo del punto = hora de pen_down + suma de deltas).
export class PenState {
  constructor() {
    this.page = null;      // {section, owner, note, page}
    this.penTime = null;   // ms en el reloj del bolígrafo
    this.inStroke = false;
    this.dotsInStroke = 0;
    this.strokeId = 0;
    this.lastEc = null;
    this.ecGaps = 0;       // saltos en el contador de eventos (paquetes perdidos)
  }
  // Devuelve el evento enriquecido con tipo, tiempo del bolígrafo, trazo y página.
  apply(ev) {
    if (ev.ec != null) {
      if (this.lastEc != null && ev.ec !== ((this.lastEc + 1) & 0xff)) { this.ecGaps++; ev.ecGap = true; }
      this.lastEc = ev.ec;
    }
    switch (ev.kind) {
      case "pen_down":
        this.inStroke = true; this.dotsInStroke = 0; this.strokeId++;
        this.penTime = ev.penTime;
        return { ...ev, type: "pen_down", stroke: this.strokeId, tPen: ev.penTime };
      case "paper":
        this.page = { section: ev.section, owner: ev.owner, note: ev.note, page: ev.page };
        return { ...ev, type: "paper", stroke: this.strokeId };
      case "dot": {
        if (this.penTime != null) this.penTime += ev.dt;
        const type = this.inStroke ? (this.dotsInStroke === 0 ? "down" : "move") : "huerfano";
        this.dotsInStroke++;
        return { ...ev, type, stroke: this.strokeId, tPen: this.penTime, ...this.pageFields() };
      }
      case "hover":
        if (this.penTime != null) this.penTime += ev.dt;
        return { ...ev, type: "hover", stroke: null, tPen: this.penTime, ...this.pageFields() };
      case "error":
        if (this.penTime != null) this.penTime += ev.dt;
        return { ...ev, type: "error", stroke: this.strokeId, tPen: this.penTime, ...this.pageFields() };
      case "pen_up": {
        const out = { ...ev, type: "up", stroke: this.strokeId, tPen: ev.penTime,
          dotsReceived: this.dotsInStroke, ...this.pageFields() };
        this.inStroke = false;
        if (ev.penTime) this.penTime = ev.penTime;
        return out;
      }
      default:
        return { ...ev, type: ev.kind };
    }
  }
  pageFields() {
    const p = this.page || {};
    return { section: p.section ?? null, owner: p.owner ?? null, note: p.note ?? null, page: p.page ?? null };
  }
}

export function bytesToHex(bytes) {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export function hexToBytes(h) {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}
