import "dotenv/config";
import express from "express";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";
import { attachOpenWebRxRelay } from "./openwebrx-relay.js";

const app = express();
const port = Number(process.env.APP_PORT ?? 3000);
const rootDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const asyncRoute = (handler) => (request, response, next) => {
  Promise.resolve(handler(request, response, next)).catch(next);
};

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

app.get(
  "/api/health",
  asyncRoute(async (_request, response) => {
    const [rows] = await pool.query("SELECT DATABASE() AS database_name");
    response.json({ status: "ok", database: rows[0].database_name });
  }),
);

app.get(
  "/api/satellites",
  asyncRoute(async (_request, response) => {
    const [rows] = await pool.execute(
      `SELECT s.norad_id, s.nombre, s.tle_line1, s.tle_line2,
              s.tle_actualizado_en, s.doppler_habilitado,
              c.id AS canal_id, c.servicio, c.rx_hz, c.tx_hz, c.modo,
              c.tono_ctcss, c.estado, c.notas
       FROM satelites AS s
       LEFT JOIN canales_satelite AS c
         ON c.norad_id = s.norad_id
        AND c.estado IN ('ACTIVO', 'EVENTO')
       WHERE s.activo = 1
       ORDER BY s.nombre, c.id`,
    );
    const satellites = new Map();
    for (const row of rows) {
      let satellite = satellites.get(row.norad_id);
      if (!satellite) {
        satellite = {
          norad_id: row.norad_id,
          nombre: row.nombre,
          tle_line1: row.tle_line1,
          tle_line2: row.tle_line2,
          tle_actualizado_en: row.tle_actualizado_en,
          doppler_habilitado: row.doppler_habilitado,
          canales: [],
        };
        satellites.set(row.norad_id, satellite);
      }
      if (row.canal_id !== null) {
        satellite.canales.push({
          id: row.canal_id,
          servicio: row.servicio,
          rx_hz: row.rx_hz,
          tx_hz: row.tx_hz,
          modo: row.modo,
          tono_ctcss: row.tono_ctcss,
          estado: row.estado,
          notas: row.notas,
        });
      }
    }
    response.json([...satellites.values()]);
  }),
);

app.get(
  "/api/satellites/:noradId/channels",
  asyncRoute(async (request, response) => {
    const noradId = Number(request.params.noradId);
    if (!Number.isSafeInteger(noradId) || noradId < 1) {
      response.status(400).json({ message: "El NORAD ID no es válido" });
      return;
    }

    const [rows] = await pool.execute(
      `SELECT id, norad_id, servicio, rx_hz, tx_hz, modo, tono_ctcss,
              estado, notas
       FROM canales_satelite
       WHERE norad_id = ?
       ORDER BY servicio`,
      [noradId],
    );
    response.json(rows);
  }),
);

app.get(
  "/api/receivers",
  asyncRoute(async (_request, response) => {
    const [rows] = await pool.execute(
      `SELECT n.id, n.nombre, n.url_base, n.lat, n.lon, n.tipo_sdr_id,
              n.color_hex, n.soporta_tx, n.activo,
              t.nombre AS tipo_sdr, t.plantilla_url, t.mapa_modos,
              c.id AS canal_nodo_id, c.etiqueta, c.freq_min_hz,
              c.freq_max_hz, c.modo_defecto, c.param_url,
              b.id AS perfil_canal_id, b.nombre AS perfil_canal_nombre,
              b.freq_izq_hz, b.center_freq_hz, b.freq_der_hz,
              b.sample_rate_hz, b.sdr, b.profile_id, b.es_defecto
       FROM nodos_mapa AS n
       INNER JOIN tipos_sdr AS t ON t.id = n.tipo_sdr_id
       LEFT JOIN canales_nodo_sdr AS c
         ON c.nodo_id = n.id
        AND c.activo = 1
        AND n.tipo_sdr_id <> 1
       LEFT JOIN chanel_bar_satelite AS b
         ON b.nodo_id = n.id
        AND n.tipo_sdr_id = 1
       WHERE n.activo = 1
       ORDER BY n.nombre, b.es_defecto DESC, b.id, c.id`,
    );
    const receivers = new Map();
    for (const row of rows) {
      let receiver = receivers.get(row.id);
      if (!receiver) {
        receiver = {
          id: row.id,
          nombre: row.nombre,
          url_base: row.url_base,
          lat: row.lat,
          lon: row.lon,
          color_hex: row.color_hex,
          soporta_tx: row.soporta_tx,
          tipo_sdr_id: row.tipo_sdr_id,
          tipo_sdr: row.tipo_sdr,
          plantilla_url: row.plantilla_url,
          mapa_modos: row.mapa_modos,
          canales: [],
        };
        receivers.set(row.id, receiver);
      }
      if (row.perfil_canal_id !== null) {
        receiver.canales.push({
          id: row.perfil_canal_id,
          nombre: row.perfil_canal_nombre,
          freq_min_hz: row.freq_izq_hz,
          freq_max_hz: row.freq_der_hz,
          freq_izq_hz: row.freq_izq_hz,
          center_freq_hz: row.center_freq_hz,
          freq_der_hz: row.freq_der_hz,
          sample_rate_hz: row.sample_rate_hz,
          sdr: row.sdr,
          profile_id: row.profile_id,
          es_defecto: row.es_defecto,
        });
      } else if (row.canal_nodo_id !== null) {
        receiver.canales.push({
          id: row.canal_nodo_id,
          etiqueta: row.etiqueta,
          nombre: row.etiqueta,
          freq_min_hz: row.freq_min_hz,
          freq_max_hz: row.freq_max_hz,
          modo_defecto: row.modo_defecto,
          param_url: row.param_url,
        });
      }
    }
    response.json([...receivers.values()]);
  }),
);

app.use("/api", (_request, response) => {
  response.status(404).json({ message: "Endpoint API no encontrado" });
});

app.use((error, _request, response, _next) => {
  console.error("Error en API:", error);
  if (response.headersSent) return;
  response.status(503).json({
    message:
      "No se pudo consultar la base de datos. Revisa la conexión y que las tablas existan.",
  });
});

if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(rootDirectory, "dist")));
  app.get("*", (_request, response) => {
    response.sendFile(path.join(rootDirectory, "dist", "index.html"));
  });
} else {
  const { createServer } = await import("vite");
  const vite = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
  });
  app.use(vite.middlewares);
  app.get(
    "*",
    asyncRoute(async (request, response) => {
      const html = await readFile(path.join(rootDirectory, "index.html"), "utf8");
      const transformedHtml = await vite.transformIndexHtml(
        request.originalUrl,
        html,
      );
      response.status(200).type("html").send(transformedHtml);
    }),
  );
}

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`Aplicación disponible en http://localhost:${port}`);
});
const closeOpenWebRxRelay = attachOpenWebRxRelay(server, pool);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    closeOpenWebRxRelay();
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
