#!/usr/bin/env python3
"""Packs level 2 Valhalla tiles out of a tile tar into a .vtiles routing package.

  python3 scripts/pack-vtiles.py valhalla_tiles.tar chartreuse.vtiles --bbox 5.76 45.26 5.99 45.49

A .vtiles file is SQLite in the MBTiles layout: tile_data is the gzipped .gph, zoom_level the Valhalla
level, tile_column and tile_row the tile's column and row on that level's grid (0.25 degree at level 2).
`--bbox west south east north` takes every level 2 tile it touches; `--tile` takes one by id.
"""

import argparse
import gzip
import os
import sqlite3
import sys
import tarfile

LEVEL = 2
COLUMNS = 1440  # 360 / 0.25
SIZE = 0.25

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('tar', help='tile tar with an index.bin, as valhalla_build_extract writes')
parser.add_argument('output', help='the .vtiles file to write')
parser.add_argument('--bbox', nargs=4, type=float, metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'))
parser.add_argument('--tile', type=int, action='append', default=[], help='a level 2 tile id: row * 1440 + column')
parser.add_argument('--name', default='')
parser.add_argument('--description', default='Valhalla routing package')
args = parser.parse_args()

wanted = set(args.tile)
if args.bbox:
  west, south, east, north = args.bbox
  for row in range(int((south + 90) / SIZE), int((north + 90) / SIZE) + 1):
    for column in range(int((west + 180) / SIZE), int((east + 180) / SIZE) + 1):
      wanted.add(row * COLUMNS + column)
if not wanted:
  sys.exit('nothing to pack: give --bbox or --tile')

if os.path.exists(args.output):
  os.remove(args.output)
database = sqlite3.connect(args.output)
database.executescript("""
CREATE TABLE metadata (name TEXT, value TEXT);
CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
CREATE UNIQUE INDEX tiles_index ON tiles (zoom_level, tile_column, tile_row);
""")
database.executemany('INSERT INTO metadata VALUES (?, ?)', [
  ('name', args.name or os.path.splitext(os.path.basename(args.output))[0]),
  ('type', 'routing'),
  ('version', '1.0'),
  ('description', args.description),
  ('format', 'gph3'),
])

packed = 0
with tarfile.open(args.tar) as tar:
  for member in tar:
    parts = member.name.split('/')
    if not member.isfile() or parts[0] != str(LEVEL) or not member.name.endswith('.gph'):
      continue
    # 2/000/779/783.gph is tile 779783: the path is the id in groups of three digits
    tile = int(''.join(parts[1:]).removesuffix('.gph'))
    if tile in wanted:
      database.execute('INSERT INTO tiles VALUES (?, ?, ?, ?)',
                       (LEVEL, tile % COLUMNS, tile // COLUMNS, gzip.compress(tar.extractfile(member).read(), 9)))
      packed += 1
database.commit()
database.execute('VACUUM')
database.close()
print('%d of %d tiles packed, %.2f MB' % (packed, len(wanted), os.path.getsize(args.output) / 1e6))
