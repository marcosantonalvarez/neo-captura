// Guardado en el ordenador: con la API File System Access de Chrome (una carpeta elegida una vez y una
// subcarpeta por participante) o, si no está, descargando los ficheros. Nada sale del navegador.
import { crearZip } from "./zip.js";

const BD = "neo-captura", ALMACEN = "ajustes";

function abrirBd() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(BD, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ALMACEN);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function bdLeer(clave) {
  const db = await abrirBd();
  return new Promise((res, rej) => {
    const q = db.transaction(ALMACEN).objectStore(ALMACEN).get(clave);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  });
}
async function bdEscribir(clave, valor) {
  const db = await abrirBd();
  return new Promise((res, rej) => {
    const tx = db.transaction(ALMACEN, "readwrite");
    tx.objectStore(ALMACEN).put(valor, clave);
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}

const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

export class Guardado {
  constructor() {
    this.soportaCarpeta = typeof window.showDirectoryPicker === "function";
    this.dir = null;
    this.permiso = false;
    this.sesion = [];        // todo lo guardado en esta sesión, para el ZIP
    this.usados = new Set(); // nombres base ya usados en esta sesión
  }

  async recordar() {
    if (!this.soportaCarpeta) return;
    try {
      const h = await bdLeer("carpeta");
      if (!h) return;
      this.dir = h;
      this.permiso = (await h.queryPermission?.({ mode: "readwrite" })) === "granted";
    } catch { /* sin IndexedDB: se pedirá la carpeta */ }
  }

  async elegir() {
    const h = await window.showDirectoryPicker({ id: "neo-captura", mode: "readwrite" });
    this.dir = h;
    this.permiso = true;
    try { await bdEscribir("carpeta", h); } catch { /* solo comodidad */ }
  }

  // Llamar dentro de un clic: puede abrir el selector de carpeta o pedir permiso.
  async asegurarPermiso() {
    if (!this.soportaCarpeta) return true;
    if (!this.dir) { await this.elegir(); return true; }
    if (this.permiso) return true;
    try {
      if ((await this.dir.queryPermission?.({ mode: "readwrite" })) === "granted") return (this.permiso = true);
      this.permiso = (await this.dir.requestPermission?.({ mode: "readwrite" })) === "granted";
    } catch { this.permiso = false; }
    return this.permiso;
  }

  listo() { return !this.soportaCarpeta || (!!this.dir && this.permiso); }
  get nombreCarpeta() { return this.dir?.name ?? null; }

  async _existe(participante, nombre) {
    if (!this.dir || !this.permiso) return false;
    try {
      const d = await this.dir.getDirectoryHandle(participante);
      await d.getFileHandle(nombre);
      return true;
    } catch { return false; }
  }

  // Nombre base que no pise nada: P01_frase_20261203-1012, -2, -3…
  async baseLibre(participante, base) {
    let b = base, k = 2;
    while (this.usados.has(`${participante}/${b}`) || (await this._existe(participante, `${b}.svc`))) b = `${base}-${k++}`;
    this.usados.add(`${participante}/${b}`);
    return b;
  }

  // ficheros: [{nombre: "P01_….svc" | "crudo/…", contenido, tipo}]
  async guardar(participante, ficheros) {
    const fecha = new Date();
    for (const f of ficheros) this.sesion.push({ ruta: `${participante}/${f.nombre}`, contenido: f.contenido, fecha });
    if (this.soportaCarpeta && this.dir && this.permiso) {
      try {
        const raiz = await this.dir.getDirectoryHandle(participante, { create: true });
        for (const f of ficheros) {
          const partes = f.nombre.split("/");
          let d = raiz;
          for (const p of partes.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
          const fh = await d.getFileHandle(partes.at(-1), { create: true });
          const w = await fh.createWritable();
          await w.write(new Blob([f.contenido], { type: f.tipo || "text/plain" }));
          await w.close();
        }
        return { modo: "carpeta", donde: `${this.dir.name}/${participante}` };
      } catch (e) {
        await this.descargar(ficheros.filter((f) => !f.nombre.includes("/")));
        return { modo: "descarga", error: e };
      }
    }
    await this.descargar(ficheros.filter((f) => !f.nombre.includes("/")));
    return { modo: "descarga" };
  }

  async descargar(ficheros) {
    for (const f of ficheros) {
      descargarBlob(new Blob([f.contenido], { type: f.tipo || "text/plain" }), f.nombre.split("/").at(-1));
      await pausa(250);
    }
  }

  descargarZip(nombre) {
    const z = crearZip(this.sesion.map((e) => ({ ruta: e.ruta, datos: e.contenido, fecha: e.fecha })));
    descargarBlob(new Blob([z], { type: "application/zip" }), nombre);
  }
}

export function descargarBlob(blob, nombre) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = nombre;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
