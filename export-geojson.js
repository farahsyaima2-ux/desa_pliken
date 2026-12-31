const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        user: process.env.PGUSER || 'postgres',
        host: process.env.PGHOST || 'localhost',
        database: process.env.PGDATABASE || 'dbkembaran',
        password: process.env.PGPASSWORD,
        port: Number(process.env.PGPORT || 5432),
      }
);

const OUT_DIR = path.join(__dirname, 'public', 'data');

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('Mengambil daftar tabel spasial dari skema public...');
  const tablesRes = await pool.query(`
    SELECT f_table_name AS table_name, f_geometry_column, type, srid
    FROM geometry_columns
    WHERE f_table_schema = 'public'
    ORDER BY f_table_name;
  `);

  const tables = tablesRes.rows;
  if (tables.length === 0) {
    console.warn('Tidak ada tabel spasial yang ditemukan di skema public.');
    return;
  }

  // Simpan daftar layer dengan format yang sama seperti GET /api/tables
  const tablesManifest = tables.map(({ table_name, type, srid }) => ({
    table_name,
    type,
    srid,
  }));
  const tablesPath = path.join(OUT_DIR, 'tables.json');
  fs.writeFileSync(tablesPath, JSON.stringify(tablesManifest, null, 2), 'utf8');
  console.log(`Tersimpan: ${path.relative(__dirname, tablesPath)} (${tablesManifest.length} layer)`);

  for (const row of tables) {
    const tbl = row.table_name;
    const geomCol = row.f_geometry_column;
    const safeTable = `"${tbl.replace(/"/g, '""')}"`;
    const safeGeom = `"${geomCol.replace(/"/g, '""')}"`;

    const geomExpr = `ST_Force2D(
      CASE
        WHEN ST_SRID(${safeGeom}) = 0 THEN ST_SetSRID(${safeGeom}, 4326)
        WHEN ST_SRID(${safeGeom}) = 4326 THEN ${safeGeom}
        ELSE ST_Transform(${safeGeom}, 4326)
      END
    )`;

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
      ) AS sub;
    `;

    console.log(`Mengekspor layer "${tbl}"...`);
    const result = await pool.query(query, [geomCol]);
    const geojson = result.rows[0].geojson;
    const featureCount = Array.isArray(geojson.features) ? geojson.features.length : 0;

    const outPath = path.join(OUT_DIR, `${tbl}.geojson`);
    const jsonString = JSON.stringify(geojson);
    fs.writeFileSync(outPath, jsonString, 'utf8');

    const sizeBytes = Buffer.byteLength(jsonString, 'utf8');
    console.log(`  -> ${path.relative(__dirname, outPath)} (${featureCount} fitur, ${formatBytes(sizeBytes)})`);

    if (sizeBytes > 50 * 1024 * 1024) {
      console.warn(`  [PERINGATAN] Ukuran file ${tbl}.geojson sangat besar (${formatBytes(sizeBytes)}). GitHub membatasi file maks 100 MB dan browser bisa lambat.`);
    } else if (sizeBytes > 15 * 1024 * 1024) {
      console.warn(`  [CATATAN] Ukuran file ${tbl}.geojson cukup besar (${formatBytes(sizeBytes)}). Pertimbangkan penyederhanaan geometri (ST_Simplify) jika loading lambat.`);
    }
  }

  console.log('\nSelesai! Semua layer berhasil diekspor ke public/data/.');
}

main()
  .catch((err) => {
    console.error('Gagal mengekspor GeoJSON:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
