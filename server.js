const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = 3000;

const pool = new Pool({
  user: 'postgres',
  host: 'localhost',
  database: 'dbkembaran',
  password: process.env.PGPASSWORD,
  port: 5432,
});

app.use(express.static(path.join(__dirname, 'public')));

// Daftar semua tabel spasial di skema public
app.get('/api/tables', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT f_table_name AS table_name, type, srid
      FROM geometry_columns
      WHERE f_table_schema = 'public'
      ORDER BY f_table_name;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Error /api/tables:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Ambil satu layer sebagai GeoJSON (+ opsional ?bbox=minX,minY,maxX,maxY biar ringan)
app.get('/api/layer/:table', async (req, res) => {
  try {
    const requestedTable = req.params.table;

    const meta = await pool.query(
      `SELECT f_table_name, f_geometry_column, srid
       FROM geometry_columns
       WHERE f_table_schema = 'public' AND f_table_name = $1
       LIMIT 1;`,
      [requestedTable]
    );

    if (meta.rows.length === 0) {
      return res.status(404).json({ error: `Tabel '${requestedTable}' tidak ditemukan.` });
    }

    const { f_table_name: tbl, f_geometry_column: geomCol, srid } = meta.rows[0];
    const safeTable = `"${tbl.replace(/"/g, '""')}"`;
    const safeGeom = `"${geomCol.replace(/"/g, '""')}"`;

    const geomExpr = `ST_Force2D(
      CASE
        WHEN ST_SRID(${safeGeom}) = 0 THEN ST_SetSRID(${safeGeom}, 4326)
        WHEN ST_SRID(${safeGeom}) = 4326 THEN ${safeGeom}
        ELSE ST_Transform(${safeGeom}, 4326)
      END
    )`;

    let whereBbox = '';
    let limitClause = '';
    const params = [geomCol];

    if (req.query.bbox) {
      const parts = req.query.bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite)) {
        const [minX, minY, maxX, maxY] = parts;
        params.push(minX, minY, maxX, maxY);
        whereBbox = Number(srid) === 4326
          ? `AND ${safeGeom} && ST_MakeEnvelope($2, $3, $4, $5, 4326)`
          : `AND ST_Intersects(${geomExpr}, ST_MakeEnvelope($2, $3, $4, $5, 4326))`;
        limitClause = 'LIMIT 4000';
      }
    }

    const query = `
      SELECT jsonb_build_object(
        'type', 'FeatureCollection',
        'features', COALESCE(jsonb_agg(
          jsonb_build_object(
            'type', 'Feature',
            'geometry', ST_AsGeoJSON(sub._geom_4326)::jsonb,
            'properties', sub._props
          )
        ), '[]'::jsonb)
      ) AS geojson
      FROM (
        SELECT ${geomExpr} AS _geom_4326,
               (to_jsonb(t) - $1::text) AS _props
        FROM public.${safeTable} AS t
        WHERE ${safeGeom} IS NOT NULL
          AND NOT ST_IsEmpty(${safeGeom})
          ${whereBbox}
        ${limitClause}
      ) AS sub;
    `;

    const result = await pool.query(query, params);
    res.json(result.rows[0].geojson);
  } catch (err) {
    console.error(`Error /api/layer/${req.params.table}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`WebGIS Kecamatan Kembaran berjalan di http://localhost:${PORT}`);
});