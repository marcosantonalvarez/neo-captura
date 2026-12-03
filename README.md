# Neo Captura

Aplicación web estática para capturar escritura con el bolígrafo **Neo smartpen M1+** desde Google Chrome
(Web Bluetooth). Muestra en directo lo que capta y guarda cada tarea en el ordenador del usuario:

- `P01_frase_20261203-1012.svc`: formato de HandAQUS y SVC ANALYTICS (número de filas y `x y t estado azimut altitud presión`).
- `P01_frase_20261203-1012.csv`: todos los datos en bruto de cada punto.
- `P01_frase_20261203-1012.json`: metadatos (bolígrafo, firmware, desfase del reloj, escala, unidades…).
- `crudo/P01_frase_20261203-1012_paquetes.ndjson`: las notificaciones Bluetooth tal cual (se pueden reproducir en el modo de prueba).

No hay servidor: sin cookies, sin analítica y sin enviar datos a ningún sitio (la página lo impone con su CSP).

## Estructura

- `public/`: lo que se publica (HTML, CSS y módulos JS sin compilar).
  - `js/protocolo.js`: descodificador propio de las tramas BLE (copia del de `herramienta_medicion`, más la memoria sin conexión).
  - `js/modelo.js`: tareas, trazos, reloj; `js/exportar.js`: `.svc`, CSV y JSON.
  - `js/boligrafo.js`: conexión por Web Bluetooth con el SDK web de NeoLAB (`vendor/web_pen_sdk/`, sin modificar).
- `pruebas/`: pruebas en Node y en Chrome headless.

## Pruebas

```
npm test                          # Node: descodificador, .svc, lector de SVC ANALYTICS, memoria, ZIP
node pruebas/navegador.mjs [URL]  # Chrome headless: modo de prueba, guardado, bolígrafo falso por GATT
```

Las pruebas comparan con las grabaciones reales de `~/Shearn/boli_investigacion/medicion/` (no van en el repositorio).

## Despliegue

Render, «Static Site», sin comando de compilación y con `public` como directorio publicado.
