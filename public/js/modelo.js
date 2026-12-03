// Modelo de la captura: recibe las notificaciones BLE en bruto, las descodifica con protocolo.js y las
// reparte en tareas y trazos. No toca el DOM ni el Bluetooth: lo usan la aplicación y las pruebas en Node.
import { StreamParser, decodeFrame, PenState, bytesToHex, inflate, parseOfflineStrokes } from "./protocolo.js";

// 1 unidad Ncode = 8 × 7 / 600 pulgadas (NCODE_SIZE_IN_INCH del SDK web) = 2,370666… mm nominales.
export const MM_POR_NCODE = (8 * 7 / 600) * 25.4;

const clavePagina = (e) => `${e.section}.${e.owner}.${e.note}.${e.page}`;

// Horas (reloj del bolígrafo) de bajada y subida de cada trazo con puntos, tal como se usan en el .svc y en
// los tiempos apoyado/levantado. El bolígrafo fecha la subida al detectarla, ~21 ms después del último
// punto; si el trazo siguiente empieza antes (se vio 2 veces en 101 trazos el 2-12-2026), la subida se
// pone en el punto medio entre el último punto y esa bajada, para que el tiempo no vaya hacia atrás.
export function horasTrazos(trazos) {
  const out = [];
  for (const s of trazos) {
    const pts = s.puntos.filter((p) => Number.isFinite(p.tPen) && Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!pts.length) continue;
    const a = pts[0].tPen, b = pts.at(-1).tPen;
    const ini = Number.isFinite(s.tDown) ? Math.min(s.tDown, a) : a;
    const fin = Number.isFinite(s.tUp) ? Math.max(s.tUp, b) : b;
    out.push({ s, pts, ini, fin, subidaCorregida: false });
  }
  for (let i = 0; i < out.length - 1; i++) {
    const A = out[i], B = out[i + 1];
    if (A.fin >= B.ini) {
      const ult = A.pts.at(-1).tPen;
      A.fin = B.ini - ult >= 2 ? Math.floor((ult + B.ini) / 2) : ult;
      A.subidaCorregida = true;
    }
  }
  return out;
}

// Desfase del reloj del bolígrafo respecto al ordenador (bolígrafo − ordenador), por bolígrafo (MAC).
// Cada respuesta de estado, bajada y subida trae la hora del bolígrafo; llega con algo de retraso, así que
// la mejor estimación es el máximo de (hora del bolígrafo − hora de llegada): la muestra que llegó antes.
// No se cambia la hora del bolígrafo: así lo guardado sin conexión mantiene el mismo desfase.
export class Reloj {
  constructor() { this.porBoli = new Map(); }
  muestra(mac, tBoli, tLlegada, fuente) {
    if (!Number.isFinite(tBoli) || !Number.isFinite(tLlegada) || tBoli <= 0) return;
    const k = mac || "desconocido";
    const d = tBoli - tLlegada;
    let r = this.porBoli.get(k);
    // Si el reloj del bolígrafo ha saltado (más de 10 min), empieza una estimación nueva.
    if (r && Math.abs(d - r.max) > 600000) { r = { ...nuevo(d), saltos: r.saltos + 1 }; this.porBoli.set(k, r); }
    if (!r) { r = nuevo(d); this.porBoli.set(k, r); }
    r.n++; r.max = Math.max(r.max, d); r.min = Math.min(r.min, d);
    r.fuentes[fuente] = (r.fuentes[fuente] || 0) + 1;
    function nuevo(v) { return { max: v, min: v, n: 0, fuentes: {}, saltos: 0 }; }
  }
  desfase(mac) {
    const r = this.porBoli.get(mac || "desconocido");
    return r ? { ms: r.max, muestras: r.n, rango_ms: +(r.max - r.min).toFixed(1), fuentes: { ...r.fuentes }, saltos: r.saltos } : null;
  }
}

export class Tarea {
  constructor(def, participante, inicio, origen = "directo") {
    this.def = { id: def.id, nombre: def.nombre ?? def.id, pagina: def.pagina ?? null };
    this.participante = participante;
    this.inicio = inicio;
    this.fin = null;
    this.origen = origen;      // "directo" | "memoria"
    this.filas = [];           // todo lo recibido, en orden (para el CSV)
    this.trazos = [];          // {n, con, tDown, tUp, puntos[], pagina, errores, up}
    this.paquetes = [];        // notificaciones BLE crudas {t, tarea, uuid, hex}
    this.llegadas = [];        // horas de llegada de los últimos puntos (puntos por segundo)
    this.conexiones = new Set();
    this.avisos = [];
  }
  // Tiempos con la hora del bolígrafo: apoyado = bajada → subida de cada trazo; levantado = huecos
  // entre trazos (sin el tiempo antes del primero ni después del último, como en el .svc).
  tiempos() {
    let apoyado = 0, levantado = 0, corregidas = 0;
    const h = horasTrazos(this.trazos);
    h.forEach((x, i) => {
      apoyado += x.fin - x.ini;
      if (i > 0) levantado += x.ini - h[i - 1].fin;
      if (x.subidaCorregida) corregidas++;
    });
    return { apoyado, levantado, subidasCorregidas: corregidas };
  }
  resumen() {
    const r = { puntos: 0, trazos: this.trazos.length, trazos_con_puntos: 0, aire: 0, errores_camara: 0,
      puntos_sin_bajada: 0, saltos_contador: 0, img_total: 0, img_ok: 0, puntos_declarados: 0, puntos_recibidos: 0,
      longitud_mm: 0, tiempo_entre_puntos_ms: 0, presion_min: null, presion_max: null, paginas: {} };
    for (const f of this.filas) {
      if (f.salto) r.saltos_contador++;
      if (f.tipo === "punto") {
        r.puntos++;
        r.presion_min = r.presion_min == null ? f.f : Math.min(r.presion_min, f.f);
        r.presion_max = r.presion_max == null ? f.f : Math.max(r.presion_max, f.f);
      } else if (f.tipo === "aire") r.aire++;
      else if (f.tipo === "error_camara") r.errores_camara++;
      else if (f.tipo === "punto_sin_bajada") r.puntos_sin_bajada++;
      else if (f.tipo === "subida" && f.cam) {
        r.img_total += f.cam.imgTotal; r.img_ok += f.cam.imgOk;
        r.puntos_declarados += f.cam.dotCount; r.puntos_recibidos += f.cam.dotsReceived;
      }
    }
    for (const s of this.trazos) {
      if (s.puntos.length) r.trazos_con_puntos++;
      if (s.pagina) r.paginas[s.pagina] = (r.paginas[s.pagina] || 0) + 1;
      for (let i = 1; i < s.puntos.length; i++) {
        const a = s.puntos[i - 1], b = s.puntos[i];
        if (!Number.isFinite(a.tPen) || !Number.isFinite(b.tPen)) continue;
        r.longitud_mm += Math.hypot(b.x - a.x, b.y - a.y) * MM_POR_NCODE;
        r.tiempo_entre_puntos_ms += b.tPen - a.tPen;
      }
    }
    const t = this.tiempos();
    r.tiempo_apoyado_ms = t.apoyado;
    r.tiempo_levantado_ms = t.levantado;
    r.velocidad_media_mm_s = r.tiempo_entre_puntos_ms > 0 ? (1000 * r.longitud_mm) / r.tiempo_entre_puntos_ms : null;
    r.puntos_por_s_apoyado = t.apoyado > 0 ? (1000 * r.puntos) / t.apoyado : null;
    r.longitud_mm = +r.longitud_mm.toFixed(2);
    return r;
  }
}

export class Captura {
  constructor({ ahora } = {}) {
    this.ahora = ahora || (() => Date.now());
    this.reloj = new Reloj();
    this.con = null;
    this.conexiones = [];
    this.boli = { version: null, estado: null, mac: null, maxPresion: 852 };
    this.cabecera = { version: null, estado: null }; // últimas notificaciones con versión y estado
    this.tarea = null;
    this.memoria = null;
    this.trazo = null;       // trazo abierto (bolígrafo apoyado), esté o no en una tarea
    this.pagina = null;      // última página Ncode vista
    this.dibujo = new Map(); // página → [{trazo, pts: [[x, y, f]]}]
    this.version = 0;        // sube con cada cambio que haya que pintar
    this.fuera = { puntos: 0, ultimo: 0 }; // puntos escritos sin tarea en curso
    this.tareaParaPagina = null;     // (clave) → definición de tarea o null (cambio automático)
    this.participanteActual = null;  // () → código, para el cambio automático
    this.oyentes = new Set();
    this._registro = null;
    this._t = 0;
  }

  on(fn) { this.oyentes.add(fn); return () => this.oyentes.delete(fn); }
  emitir(ev) {
    for (const fn of [...this.oyentes]) {
      try { fn(ev); } catch (e) { console.error(e); }
    }
  }

  nuevaConexion(origen) {
    this._cerrarTrazoAbierto();
    const con = { id: this.conexiones.length + 1, origen, inicio: this.ahora(), pen: new PenState(), parser: null,
      mac: null, ajustesOriginales: null, ajustesFinales: null };
    con.parser = new StreamParser((f) => this._trama(f));
    this.conexiones.push(con);
    this.con = con;
    return con;
  }
  finConexion() {
    this._cerrarTrazoAbierto();
    if (this.con) this.con.fin = this.ahora();
  }

  // Una notificación BLE tal cual llega (bytes), con su hora de llegada en ms Unix.
  paquete(bytes, t = this.ahora(), uuid = "") {
    if (!this.con) this.nuevaConexion("desconocido");
    const reg = { t, tarea: this.tarea?.def.id ?? null, uuid, hex: bytesToHex(bytes) };
    if (this.tarea) this.tarea.paquetes.push(reg);
    if (this.memoria) this.memoria.paquetes.push(reg);
    this._registro = reg;
    this._t = t;
    this.con.parser.push(bytes);
  }

  _trama(f) {
    const ev = this.con.pen.apply(decodeFrame(f));
    ev.t = this._t;
    ev.con = this.con.id;
    if (!f.lenOk) ev.lenBad = true;
    this._evento(ev);
    this.emitir(ev);
  }

  _fila(ev, tipo) {
    return { tipo, t: ev.t, con: ev.con, tPen: Number.isFinite(ev.tPen) ? ev.tPen : null, dt: ev.dt ?? null,
      sec: ev.section ?? null, own: ev.owner ?? null, note: ev.note ?? null, page: ev.page ?? null,
      x: ev.x ?? null, y: ev.y ?? null, f: ev.force ?? null, tx: ev.tx ?? null, ty: ev.ty ?? null, tw: ev.twist ?? null,
      ec: ev.ec ?? null, salto: !!ev.ecGap, s: null };
  }

  // Dónde va una fila del trazo abierto: a su tarea si sigue en curso, a la espera si aún no tiene tarea.
  _filaDeTrazo(fila) {
    const s = this.trazo;
    fila.s = s;
    if (!s.tarea) s.pendientes.push(fila);
    else if (s.tarea === this.tarea) this.tarea.filas.push(fila);
  }

  _evento(ev) {
    const mac = this.boli.mac;
    switch (ev.kind) {
      case "version":
        this.boli.version = ev; this.boli.mac = ev.mac; this.con.mac = ev.mac;
        this.cabecera.version = this._registro;
        break;
      case "status":
        this.boli.estado = ev;
        if (!this.con.estadoInicial) this.con.estadoInicial = ev;
        if (ev.maxPressure > 0) this.boli.maxPresion = ev.maxPressure;
        this.reloj.muestra(mac, ev.penTime, ev.t, "estado");
        this.cabecera.estado = this._registro;
        break;
      case "pen_down": {
        this.reloj.muestra(mac, ev.penTime, ev.t, "bajada");
        this._cerrarTrazoAbierto();
        const s = { n: null, con: ev.con, tDown: ev.penTime, tUp: null, puntos: [], pagina: null, errores: 0,
          up: null, tarea: null, pendientes: [], dib: null, llegadaBajada: ev.t };
        this.trazo = s;
        if (this.tarea) this._adoptar(s, this.tarea);
        this._filaDeTrazo(this._fila(ev, "bajada"));
        break;
      }
      case "paper": {
        const clave = clavePagina(ev);
        this.pagina = clave;
        this.version++;
        if (this.trazo && this.trazo.puntos.length === 0) this._quizaCambiarTarea(clave);
        const fila = this._fila(ev, "pagina");
        if (this.trazo) {
          if (!this.trazo.pagina) this.trazo.pagina = clave;
          this._filaDeTrazo(fila);
        } else if (this.tarea) this.tarea.filas.push(fila);
        break;
      }
      case "dot": {
        if (ev.type === "huerfano" || !this.trazo) {
          const fila = this._fila(ev, "punto_sin_bajada");
          if (this.tarea) this.tarea.filas.push(fila);
          break;
        }
        const s = this.trazo;
        const fila = this._fila(ev, "punto");
        s.puntos.push(fila);
        this._filaDeTrazo(fila);
        if (!s.pagina) s.pagina = this.pagina;
        this._dibujar(s, ev);
        if (s.tarea && s.tarea === this.tarea) {
          const L = this.tarea.llegadas;
          L.push(ev.t);
          while (L.length && L[0] < ev.t - 3000) L.shift();
        } else if (!this.tarea) { this.fuera.puntos++; this.fuera.ultimo = ev.t; }
        break;
      }
      case "hover":
        if (this.tarea) this.tarea.filas.push(this._fila(ev, "aire"));
        break;
      case "error": {
        const fila = this._fila(ev, "error_camara");
        fila.err = { codigo: ev.ndacError, clase: ev.classType, brillo: ev.brightness, exposicion: ev.exposure, n: ev.errorCount };
        if (this.trazo) { this.trazo.errores++; this._filaDeTrazo(fila); } else if (this.tarea) this.tarea.filas.push(fila);
        break;
      }
      case "pen_up": {
        this.reloj.muestra(mac, ev.penTime, ev.t, "subida");
        const fila = this._fila(ev, "subida");
        fila.cam = { dotCount: ev.dotCount, dotsReceived: ev.dotsReceived, imgTotal: ev.imgTotal, imgProc: ev.imgProc,
          imgOk: ev.imgOk, imgSent: ev.imgSent };
        if (this.trazo) {
          this.trazo.tUp = ev.penTime;
          this.trazo.up = fila;
          this._filaDeTrazo(fila);
          this.trazo.pendientes = [];
          this.trazo = null;
        } else if (this.tarea) this.tarea.filas.push(fila);
        this.version++;
        break;
      }
      case "offline_packet":
        if (this.memoria) this.memoria.bloques.push(this._bloqueMemoria(ev));
        break;
      case "offline_response":
        if (this.memoria) this.memoria.respuestas.push(ev);
        break;
      default:
        break;
    }
  }

  _adoptar(s, tarea) {
    s.tarea = tarea;
    s.n = tarea.trazos.length + 1;
    tarea.trazos.push(s);
    tarea.conexiones.add(s.con);
    for (const f of s.pendientes) tarea.filas.push(f);
    s.pendientes = [];
    if (s.dib) s.dib.tarea = tarea;
  }

  _cerrarTrazoAbierto() {
    if (!this.trazo) return;
    this.trazo.pendientes = [];
    this.trazo.sinSubida = true;
    this.trazo = null;
  }

  _dibujar(s, ev) {
    if (!s.dib) {
      const clave = s.pagina || this.pagina || "?";
      s.dib = { tarea: s.tarea, pts: [] };
      if (!this.dibujo.has(clave)) this.dibujo.set(clave, []);
      this.dibujo.get(clave).push(s.dib);
    }
    s.dib.pts.push([ev.x, ev.y, ev.force]);
    this.version++;
  }

  // Cambio automático: al apoyar en una página asociada a otra tarea, se cierra la actual y se abre esa.
  _quizaCambiarTarea(clave) {
    if (!this.tareaParaPagina || this.memoria) return;
    const def = this.tareaParaPagina(clave);
    if (!def || (this.tarea && this.tarea.def.id === def.id)) return;
    const participante = this.participanteActual?.();
    if (!participante) return;
    const s = this.trazo;
    let cerrada = null;
    if (this.tarea) {
      if (s && s.tarea === this.tarea) { // el trazo recién empezado pasa a la tarea nueva
        const T = this.tarea;
        T.trazos.pop();
        const mover = [];
        while (T.filas.length && T.filas.at(-1).s === s) mover.unshift(T.filas.pop());
        s.tarea = null; s.n = null; s.pendientes = mover;
      }
      cerrada = this.terminarTarea();
    }
    const nueva = this.empezarTarea(def, participante);
    if (this._registro && !nueva.paquetes.includes(this._registro)) nueva.paquetes.push(this._registro);
    this.emitir({ kind: "cambio_tarea", cerrada, nueva, pagina: clave });
  }

  empezarTarea(def, participante) {
    if (this.tarea) throw new Error("Ya hay una tarea en curso");
    const T = new Tarea(def, participante, this.ahora());
    for (const reg of [this.cabecera.version, this.cabecera.estado]) if (reg) T.paquetes.push(reg);
    this.tarea = T;
    if (this.trazo && !this.trazo.tarea) this._adoptar(this.trazo, T);
    this.fuera.puntos = 0;
    this.version++;
    this.emitir({ kind: "tarea_inicio", tarea: T });
    return T;
  }

  terminarTarea() {
    const T = this.tarea;
    if (!T) return null;
    T.fin = this.ahora();
    // Si se termina con el bolígrafo apoyado, el trazo se queda en la tarea tal como estaba (sin subida);
    // lo que llegue después ya no la modifica.
    if (this.trazo && this.trazo.tarea === T) { this.trazo.sinSubida = true; this.trazo = null; }
    this._instantanea(T);
    this.tarea = null;
    this.version++;
    this.emitir({ kind: "tarea_fin", tarea: T });
    return T;
  }

  _instantanea(T) {
    T.desfase = this.reloj.desfase(this.boli.mac);
    T.boli = { version: this.boli.version, estado: this.boli.estado, maxPresion: this.boli.maxPresion };
    T.conexionesInfo = this.conexiones.filter((c) => T.conexiones.has(c.id) || c === this.con)
      .map((c) => ({ id: c.id, origen: c.origen, inicio: c.inicio, fin: c.fin ?? null, mac: c.mac,
        ajustes_al_conectar: c.ajustesOriginales, ajustes_aplicados: c.ajustesFinales }));
  }

  // ───── Memoria sin conexión ─────
  empezarMemoria(participante) {
    this.memoria = { participante, inicio: this.ahora(), paquetes: [], bloques: [], respuestas: [], sdkTrazos: [] };
    for (const reg of [this.cabecera.version, this.cabecera.estado]) if (reg) this.memoria.paquetes.push(reg);
    return this.memoria;
  }

  _bloqueMemoria(ev) {
    const t = ev.t, con = ev.con;
    return (async () => {
      if (!ev.payloadOk) throw new Error(`bloque ${ev.packetId}: longitud incoherente`);
      const datos = ev.compressed ? await inflate(ev.payload) : ev.payload;
      const trazos = parseOfflineStrokes(datos, ev.strokeCount);
      return { t, con, packetId: ev.packetId, section: ev.section, owner: ev.owner, note: ev.note, trazos };
    })();
  }

  // Cierra la descarga y devuelve una Tarea «memoria» con los trazos ordenados por hora.
  async terminarMemoria() {
    const M = this.memoria;
    if (!M) return null;
    this.memoria = null;
    const T = new Tarea({ id: "memoria", nombre: "Memoria del bolígrafo" }, M.participante, M.inicio, "memoria");
    T.paquetes = M.paquetes;
    const res = await Promise.allSettled(M.bloques);
    const vistos = new Set();
    const lista = [];
    for (const r of res) {
      if (r.status !== "fulfilled") { T.avisos.push(`Bloque de memoria sin descodificar: ${r.reason?.message || r.reason}`); continue; }
      const b = r.value;
      const k = `${b.section}.${b.owner}.${b.note}#${b.packetId}`;
      if (vistos.has(k)) continue;
      vistos.add(k);
      for (const s of b.trazos) lista.push({ ...s, b });
    }
    let fuente = "tramas";
    const nTramas = lista.reduce((a, s) => a + s.dots.length, 0);
    const nSdk = M.sdkTrazos.reduce((a, s) => a + (s.Dots?.length || 0), 0);
    if (nTramas === 0 && nSdk > 0) {
      fuente = "sdk";
      T.avisos.push("Los bloques de la memoria no se pudieron leer de las tramas; se usan los puntos del SDK (sin hora de bajada ni de subida).");
      for (const st of M.sdkTrazos) {
        const D = st.Dots || [];
        if (!D.length) continue;
        const p = D[0].pageInfo || {};
        lista.push({ page: p.page, downTime: D[0].timeStamp, upTime: D.at(-1).timeStamp, sinHoras: true,
          b: { t: M.inicio, con: this.con?.id ?? null, section: p.section, owner: p.owner, note: p.book ?? p.note },
          dots: D.map((d) => ({ dt: null, force: d.f, x: d.x, y: d.y, tx: d.angle?.tx, ty: d.angle?.ty, twist: d.angle?.twist, tPen: d.timeStamp })) });
      }
    }
    lista.sort((a, b) => a.downTime - b.downTime);
    for (const s of lista) {
      const pag = { section: s.b.section, owner: s.b.owner, note: s.b.note, page: s.page };
      const base = { t: s.b.t, con: s.b.con, ...pag };
      const tr = { n: T.trazos.length + 1, con: s.b.con, tDown: s.sinHoras ? null : s.downTime, tUp: s.sinHoras ? null : s.upTime,
        puntos: [], pagina: clavePagina(pag), errores: 0, up: null, tarea: T, pendientes: [], dib: null };
      T.trazos.push(tr);
      if (s.b.con != null) T.conexiones.add(s.b.con);
      const fila = (tipo, extra) => { const f = this._fila({ ...base, ...extra }, tipo); f.s = tr; T.filas.push(f); return f; };
      if (!s.sinHoras) fila("bajada", { tPen: s.downTime });
      for (const d of s.dots) tr.puntos.push(fila("punto", { tPen: d.tPen, dt: d.dt, x: d.x, y: d.y, force: d.force, tx: d.tx, ty: d.ty, twist: d.twist }));
      if (!s.sinHoras) tr.up = fila("subida", { tPen: s.upTime });
    }
    T.fin = this.ahora();
    T.memoria = { fuente, puntos_tramas: nTramas, puntos_sdk: nSdk, bloques: M.bloques.length, respuestas: M.respuestas };
    this._instantanea(T);
    return T;
  }
}
