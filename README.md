# Sat → SDR auto

Panel web para seguir satélites y mostrar receptores SDR cercanos, cobertura, traza, elevación/azimut y corrección Doppler.

## Requisitos

- Node.js 20 o posterior
- npm

## Conectar MySQL

1. Crea una base de datos MySQL y aplica en ella las tablas `satelites`,
   `canales_satelite`, `tipos_sdr`, `nodos_mapa`, `canales_nodo_sdr` y
   `chanel_bar_satelite`.
2. Ejecuta una vez esta migración para guardar el TLE y habilitar Doppler por
   satélite:

   ```sql
   USE sat_sdr_tracker;

   ALTER TABLE satelites
     ADD COLUMN tle_line1 VARCHAR(80) NULL AFTER nombre,
     ADD COLUMN tle_line2 VARCHAR(80) NULL AFTER tle_line1,
     ADD COLUMN tle_actualizado_en DATETIME NULL AFTER tle_line2,
     ADD COLUMN doppler_habilitado TINYINT(1) NOT NULL DEFAULT 1
       AFTER tle_actualizado_en;
   ```

   El selector carga desde MySQL los satélites y sus canales activos/evento;
   si hay TLE guardado, lo usa antes de consultar CelesTrak.
3. Copia `.env.example` a `.env`.
4. En `.env`, completa `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`,
   `MYSQL_PASSWORD` y `MYSQL_DATABASE` con los datos de tu servidor. Agrega
   también `VITE_CARTO_API_KEY` para las teselas del mapa. Si el proveedor
   MySQL exige TLS, establece `MYSQL_SSL=true`.
5. Asegúrate de que ese usuario tenga permiso para conectarse desde el equipo
   donde ejecutarás la app y para leer las tablas.

No compartas ni subas `.env`: está excluido de Git. La aplicación no muestra la
contraseña y el navegador habla con la API local, no directamente con MySQL.
La clave CARTO sí se entrega al navegador como parte del bundle: restríngela por
dominio desde CARTO y vuelve a ejecutar `npm run build` después de cambiarla
para una instalación de producción. CARTO aplica cuotas y condiciones distintas
según el uso comercial; revisa sus [planes de Basemaps](https://carto.com/basemaps/)
antes de publicar la app.

La API incluye:

- `GET /api/health`: verifica la conexión.
- `GET /api/satellites`: lista los satélites.
- `GET /api/satellites/:noradId/channels`: lista canales de un satélite.
- `GET /api/receivers`: lista nodos y sus rangos SDR configurados.

Al seleccionar un canal bajo el mapa, el mapa y las vistas SDR se filtran por
frecuencia RX. Los receptores que no son OpenWebRX usan sus rangos de
`canales_nodo_sdr`, la plantilla del tipo SDR y `param_url`. Los nodos con
`tipo_sdr_id = 1` leen los perfiles y límites de frecuencia de
`chanel_bar_satelite`; se conectan al WebSocket de OpenWebRX, cargan el perfil
configurado y sintonizan dentro de los límites del canal. Por nodo se elige un
solo perfil compatible: primero `es_defecto` y luego el centro más cercano a la
frecuencia RX. Los mensajes de configuración parciales se combinan antes de
validar el perfil; si cambia su identidad, se descartan los valores anteriores
para evitar reutilizar el centro de otro perfil. Los perfiles sin `sdr` o
`profile_id` se omiten. El audio se activa desde el botón de cada tarjeta por
las restricciones de reproducción automática del navegador. Los demás tipos
conservan una vista por rango compatible.
Para una instalación publicada bajo HTTPS, el proxy inverso debe permitir
WebSocket (Upgrade) en `/api/openwebrx/*`; la app retransmite esas conexiones
seguras únicamente a nodos OpenWebRX activos y perfiles existentes en MySQL.

## Ejecutar en desarrollo

```sh
npm install
npm run dev
```

Abre `http://localhost:3000`. El indicador de la cabecera muestra si MySQL está
conectado. Para generar una versión de producción:

```sh
npm test
npm run build
NODE_ENV=production npm start
```

## Estructura

- `index.html`: controles y estructura de la página.
- `src/main.js`: mapa, actualización periódica y coordinación de la interfaz.
- `src/orbit.js`: TLE, propagación orbital, cobertura, Doppler y distancias.
- `src/sdr.js`: compatibilidad de frecuencias y construcción de URLs SDR.
- `src/receiver-card.js`: ventanas SDR y paneles polares.
- `src/styles.css`: estilos de la aplicación.
- `test/orbit.test.js`: pruebas de cálculos y URLs.

Si el satélite no tiene TLE guardado, se consulta CelesTrak. Si esa consulta falla, solo la ISS dispone de un TLE de respaldo integrado; los datos orbitales pierden precisión con el tiempo. Los receptores son servicios remotos de terceros: su disponibilidad, compatibilidad con iframes y soporte de sintonía pueden variar. Algunos usan HTTP y los navegadores pueden bloquearlos cuando la aplicación se sirve por HTTPS.
