# Evolution Task: Geo-Spatial Index Engine (Cycle 5)

Read `ARCHITECTURE.md` and `package.json`.

Implement a zero-dependency geospatial indexing subsystem in `src/geo/`:
- `src/geo/geohash.mjs`: Geohash encode/decode, bounding box, 8-neighbor lookup, prefix coverage for radius queries, and accurate Haversine / Vincenty-approx distance calculations.
- `src/geo/rtree.mjs`: dynamic bulk-loadable (STR-tree) & incremental R-Tree with quadratic split, bounding-box intersection, point-in-polygon (ray casting), radius search, and priority-queue exact kNN queries.
- `tests/geo.test.mjs`: brute-force oracle differential tests across 5,000 random points and rectangles verifying exact equality for bbox, radius, polygon, and kNN queries, plus polar/antimeridian edge cases.

Run `node --test tests/geo.test.mjs` until exit code 0.