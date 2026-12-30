import { rgb, white, withAlpha, Colors } from "../engine/color";
import type { Point } from "../engine/geometry";
import { CustomNode, Node, ShapeNode, renderNodeToTexture, type Texture } from "../engine/node";
import { Path } from "../engine/path";
import { C, boxesOverlap } from "./constants";

export enum Tile {
  Empty = 0,
  Brick,
  Steel,
  Water,
  Forest,
  Ice,
}

/** Something with a position and size that can stand on a tile (tanks) */
export interface MapOccupant {
  readonly isAlive: boolean;
  readonly position: Point;
  readonly tankSize: number;
}

/** Small seeded generator (sfc32): same seed, same map */
class SeededRandom {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number) {
    this.a = 0x9e3779b9;
    this.b = 0x243f6a88;
    this.c = 0xb7e15162;
    this.d = (seed ^ 0xdeadbeef) >>> 0;
    // Mix in the high bits too (session seeds are larger than 32 bits)
    this.c = (this.c ^ Math.floor(seed / 4294967296)) >>> 0;
    for (let i = 0; i < 15; i++) this.next();
  }

  next(): number {
    const t = (((this.a + this.b) >>> 0) + this.d) >>> 0;
    this.d = (this.d + 1) >>> 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) >>> 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) >>> 0;
    return t / 4294967296;
  }
}

/** Every level has a theme (see GameMap.themeForLevel) */
const THEMES = ["city", "river", "forest", "fortress", "winter", "maze", "islands"] as const;
type Theme = (typeof THEMES)[number];

/** Game map with tile-based terrain */
export class GameMap extends Node {
  private static textureCache = new Map<Tile, Texture>();

  private readonly mapWidth = C.mapWidth;
  private readonly mapHeight = C.mapHeight;
  private readonly tileSize = C.tileSize;
  private readonly tiles: Tile[][];
  private readonly random: SeededRandom;
  /** Two-player game: also keep player 2's spawn area (right of the base) clear */
  private readonly clearsPlayer2Spawn: boolean;

  get pixelSize(): { width: number; height: number } {
    return { width: this.mapWidth * this.tileSize, height: this.mapHeight * this.tileSize };
  }

  /** Seed of the whole game: shuffles the theme order from level 8 on */
  private readonly sessionSeed: number;

  constructor(level = 1, seed = 0, twoPlayers = false, sessionSeed = 0) {
    super();
    this.sessionSeed = sessionSeed;
    this.clearsPlayer2Spawn = twoPlayers;
    this.tiles = Array.from({ length: this.mapHeight }, () => new Array<Tile>(this.mapWidth).fill(Tile.Empty));
    this.random = new SeededRandom(seed !== 0 ? seed : Math.floor(Math.random() * 2 ** 52));

    GameMap.generateTexturesIfNeeded(this.tileSize);
    this.generateLevel(level);

    // Ground tiles under the tanks; forest above them (z 15)
    this.addChild(new CustomNode((ctx) => this.drawTiles(ctx, false)));
    const forest = new CustomNode((ctx) => this.drawTiles(ctx, true));
    forest.zPosition = 15;
    this.addChild(forest);
  }

  // MARK: Seeded random helpers

  /** Random integer in lo...hi (inclusive) */
  private randomInt(lo: number, hi: number): number {
    if (hi < lo) return lo;
    return lo + Math.floor(this.random.next() * (hi - lo + 1));
  }

  private randomDouble(): number {
    return this.random.next();
  }

  private randomBool(): boolean {
    return this.random.next() < 0.5;
  }

  // MARK: Level generation

  /** 0 on level 1, rising to 1 by level 13: more walls, and more of them steel */
  private toughness = 0;

  /**
   * Levels 1-7 show the themes in their fixed order, easiest first. From level 8 on,
   * every round of 7 levels uses each theme once in an order shuffled per game, and a
   * round never starts with the theme the previous round ended on.
   */
  private themeForLevel(level: number): Theme {
    const count = THEMES.length;
    if (level <= count) return THEMES[level - 1];
    let order = [...THEMES];
    let previousLast = THEMES[count - 1];
    const rounds = Math.floor((level - 1) / count);
    for (let round = 1; round <= rounds; round++) {
      const shuffler = new SeededRandom((this.sessionSeed + round * 7919) % 2 ** 52);
      order = [...THEMES];
      for (let i = count - 1; i > 0; i--) {
        const j = Math.floor(shuffler.next() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      if (order[0] === previousLast) [order[0], order[count - 1]] = [order[count - 1], order[0]];
      previousLast = order[count - 1];
    }
    return order[(level - 1) % count];
  }

  private generateLevel(levelNumber: number): void {
    // Empty field inside a steel border
    for (let row = 0; row < this.mapHeight; row++) {
      for (let col = 0; col < this.mapWidth; col++) {
        const border = row === 0 || row === this.mapHeight - 1 || col === 0 || col === this.mapWidth - 1;
        this.tiles[row][col] = border ? Tile.Steel : Tile.Empty;
      }
    }

    const level = Math.max(1, levelNumber);
    this.toughness = Math.min(1, (level - 1) / 12);
    switch (this.themeForLevel(level)) {
      case "city": this.generateCity(); break;
      case "river": this.generateRiver(); break;
      case "forest": this.generateForest(); break;
      case "fortress": this.generateFortress(); break;
      case "winter": this.generateWinter(); break;
      case "maze": this.generateMaze(); break;
      case "islands": this.generateIslands(); break;
    }

    // Not too bare: later levels have more to hide behind and shoot through
    this.fillUp(0.66 - 0.08 * this.toughness);

    // The themes are mirrored left/right; a little battle damage keeps them from looking sterile
    this.weather();

    // Spawn areas after every shape, so nothing is placed over them again
    this.clearSpawnAreas();
    // Base protection after the shapes so nothing overwrites it
    this.createBaseProtection();
    // Never lock anyone in: open a way through steel/water if a spawn is cut off
    this.ensureSpawnsReachable();
  }

  // MARK: Themes

  /** City: wall blocks on a regular street grid, the classic look */
  private generateCity(): void {
    // 2x2 blocks with one-tile streets between them, a wider avenue down the middle
    const blockRows = [4, 7, 10, 13, 16, 19];
    const blockCols = [1, 4, 7, 10];
    const skipChance = 0.12 - 0.08 * this.toughness;
    for (const row of blockRows) {
      blockCols.forEach((col, index) => {
        const roll = this.randomDouble();
        if (roll < skipChance) return;
        if (roll < skipChance + 0.1) {
          this.fillRect(row, col, 2, 2, Tile.Forest);
          return;
        }
        const type = this.wallType();
        const shape = this.randomInt(0, 9);
        if (shape <= 3) this.fillRect(row, col, 2, 2, type); // Square block
        else if (shape === 4) this.fillRect(row - 1, col, 3, 2, type); // Tower
        else if (shape === 5) this.fillRect(row, col, 1, 2, type); // Low wall
        else if (shape === 6) this.fillRect(row, col, 2, 1, type); // Post
        else {
          // Long wall joining this block to the next one across the street
          const width = index < blockCols.length - 1 ? 5 : 2;
          this.fillRect(row, col, 1, width, type);
        }
      });
    }
    // A frozen street or two
    const streets = this.randomInt(0, 2);
    for (let i = 0; i < streets; i++) {
      const row = this.pick([6, 9, 12, 15]);
      const start = this.randomInt(1, 6);
      this.fillRect(row, start, 1, this.randomInt(4, 8), Tile.Ice);
    }
  }

  /** River: a wide river across the middle with fords of ice; fortified banks */
  private generateRiver(): void {
    const top = 10 + this.randomInt(0, 3);
    let offset = 0;
    const riverRow = new Array<number>(this.mapWidth).fill(top);
    for (let col = 1; col <= this.mapWidth / 2 - 1; col++) {
      if (this.randomDouble() < 0.35) {
        offset = Math.max(-1, Math.min(1, offset + (this.randomBool() ? 1 : -1)));
      }
      riverRow[col] = top + offset;
      this.put(top + offset, col, Tile.Water);
      this.put(top + offset + 1, col, Tile.Water);
      // Wide stretches
      if (this.randomDouble() < 0.25) this.put(top + offset + 2, col, Tile.Water);
    }

    // Fords: 2 tiles wide, one in each outer third (mirrored), sometimes one in the middle
    const fords = [this.randomInt(2, 4), this.randomInt(7, 9)];
    if (this.randomBool()) fords.push(11);
    for (const ford of fords) {
      for (let col = ford; col <= ford + 1; col++) {
        const r = riverRow[Math.min(col, this.mapWidth / 2 - 1)];
        for (let row = r - 1; row <= r + 3; row++) {
          if (this.tiles[row][col] === Tile.Water) this.put(row, col, Tile.Ice);
        }
      }
      // Bridgehead cover on both banks
      const r = riverRow[ford];
      const cover = this.wallType();
      this.put(r - 2, ford - 1, cover);
      this.put(r - 2, ford + 2, cover);
      this.put(r + 4, ford - 1, this.wallType());
      this.put(r + 4, ford + 2, this.wallType());
    }

    // North bank: scattered blocks and woods; south bank: walls guarding the base
    this.scatterPieces(4, top - 3, 5 + Math.floor(4 * this.toughness));
    this.scatterPieces(top + 5, 21, 5 + Math.floor(4 * this.toughness));
    this.paintBlob(4, top - 2, 1, 12, 0.38, Tile.Forest);
  }

  /** Forest: big woods to hide in, with walls hidden inside them */
  private generateForest(): void {
    const woods = this.blob(3, 21, 1, 12, 0.5);
    for (let row = 3; row <= 21; row++) {
      for (let col = 1; col <= 12; col++) {
        if (!woods[row][col]) continue;
        this.put(row, col, this.randomDouble() < 0.1 + 0.08 * this.toughness ? this.wallType() : Tile.Forest);
      }
    }
    this.scatterPieces(4, 20, 4 + Math.floor(4 * this.toughness), true);
  }

  /** Fortress: the base sits inside a walled keep behind a moat; towers guard the field */
  private generateFortress(): void {
    // Keep: a double brick wall with gates in front and at the sides, steel corner towers
    const wallRow = 16;
    this.fillRect(wallRow, 4, 2, 9, Tile.Brick);
    this.fillRect(wallRow, 4, 6, 2, Tile.Brick);
    this.fillRect(wallRow, 8, 2, 2, Tile.Empty); // Front gate
    this.fillRect(19, 4, 2, 2, Tile.Empty); // Side gate
    this.fillRect(wallRow - 1, 3, 2, 2, this.steelOr(Tile.Brick)); // Corner towers
    this.put(wallRow, 7, this.steelOr(Tile.Brick)); // Gate posts
    this.put(wallRow, 10, this.steelOr(Tile.Brick));

    // Moat in front of the keep, crossed by bridges
    const moatRow = 12 + this.randomInt(0, 1);
    for (let col = 1; col <= 12; col++) {
      this.put(moatRow, col, Tile.Water);
      this.put(moatRow + 1, col, Tile.Water);
    }
    for (const bridge of [this.randomInt(2, 4), this.randomInt(7, 10)]) {
      this.fillRect(moatRow, bridge, 2, 2, Tile.Empty);
      this.put(moatRow - 1, bridge - 1, Tile.Brick); // Bridge guard posts
      this.put(moatRow - 1, bridge + 2, Tile.Brick);
    }

    // Watchtowers out in the field: steel core in brick
    const towers = 3 + Math.floor(2 * this.toughness);
    for (let i = 0; i < towers; i++) {
      const row = this.randomInt(4, moatRow - 4);
      const col = this.randomInt(1, 10);
      this.fillRect(row, col, 2, 2, Tile.Brick);
      this.put(row + this.randomInt(0, 1), col + this.randomInt(0, 1), this.steelOr(Tile.Brick));
    }
    // Palisade walls between the towers
    this.scatterPieces(4, moatRow - 2, 3 + Math.floor(3 * this.toughness), true);
    this.paintBlob(3, moatRow - 1, 1, 12, 0.4, Tile.Forest, true);
    // Courtyard: a little cover around the player's spawn
    this.scatterPieces(19, 21, 2);
  }

  /** Winter: ice fields, frozen ponds and steel posts to slide into */
  private generateWinter(): void {
    this.paintBlob(3, 21, 1, 12, 0.55, Tile.Ice);
    // Frozen ponds: open water with an icy rim
    const ponds = this.randomInt(1, 2);
    for (let i = 0; i < ponds; i++) {
      const row = this.randomInt(5, 16);
      const col = this.randomInt(2, 9);
      this.fillRect(row - 1, col - 1, 4, 4, Tile.Ice);
      this.fillRect(row, col, 2, 2, Tile.Water);
    }
    // Steel posts and snow walls
    const posts = 5 + Math.floor(5 * this.toughness);
    for (let i = 0; i < posts; i++) {
      const row = this.randomInt(4, 20);
      const col = this.randomInt(1, 12);
      this.put(row, col, this.randomDouble() < 0.4 + 0.3 * this.toughness ? Tile.Steel : Tile.Brick);
    }
    this.scatterPieces(4, 20, 2 + Math.floor(2 * this.toughness));
    // A few pine clusters
    const pines = this.randomInt(2, 3);
    for (let i = 0; i < pines; i++) {
      const row = this.randomInt(4, 19);
      const col = this.randomInt(1, 10);
      this.fillRect(row, col, 2, 2, Tile.Forest);
    }
  }

  /** Maze: rooms joined by passages, carved out of brick (shoot your own shortcuts) */
  private generateMaze(): void {
    const cellRows = [4, 7, 10, 13, 16, 19]; // Each room is 2x2 tiles, walls are 1 tile
    const cellCols = [1, 4, 7, 10];
    for (let row = 3; row <= 21; row++) {
      for (let col = 1; col <= 12; col++) {
        this.put(row, col, this.randomDouble() < this.steelChance * 0.6 ? Tile.Steel : Tile.Brick);
      }
    }
    const carveRoom = (r: number, c: number) => this.fillRect(cellRows[r], cellCols[c], 2, 2, Tile.Empty);
    const carveWall = (r: number, c: number, dr: number, dc: number) => {
      if (dr !== 0) this.fillRect(cellRows[r] + (dr > 0 ? 2 : -1), cellCols[c], 1, 2, Tile.Empty);
      else this.fillRect(cellRows[r], cellCols[c] + (dc > 0 ? 2 : -1), 2, 1, Tile.Empty);
    };
    // Random depth-first maze over the rooms
    const visited = cellRows.map(() => cellCols.map(() => false));
    const stack: [number, number][] = [[0, 0]];
    visited[0][0] = true;
    carveRoom(0, 0);
    while (stack.length > 0) {
      const [r, c] = stack[stack.length - 1];
      const options = ([[-1, 0], [1, 0], [0, -1], [0, 1]] as [number, number][]).filter(([dr, dc]) => {
        const nr = r + dr;
        const nc = c + dc;
        return nr >= 0 && nr < cellRows.length && nc >= 0 && nc < cellCols.length && !visited[nr][nc];
      });
      if (options.length === 0) {
        stack.pop();
        continue;
      }
      const [dr, dc] = this.pick(options);
      carveWall(r, c, dr, dc);
      carveRoom(r + dr, c + dc);
      visited[r + dr][c + dc] = true;
      stack.push([r + dr, c + dc]);
    }
    // Knock out extra walls so there are loops, not just dead ends
    for (let r = 0; r < cellRows.length; r++) {
      for (let c = 0; c < cellCols.length; c++) {
        if (r + 1 < cellRows.length && this.randomDouble() < 0.2) carveWall(r, c, 1, 0);
        if (c + 1 < cellCols.length && this.randomDouble() < 0.2) carveWall(r, c, 0, 1);
      }
    }
    // Doors: to the top, to the bottom and across the middle
    for (const c of new Set([this.randomInt(0, 3), this.randomInt(0, 3)])) carveWall(0, c, -1, 0);
    for (const c of new Set([this.randomInt(0, 3), this.randomInt(0, 3)])) carveWall(cellRows.length - 1, c, 1, 0);
    for (const r of new Set([this.randomInt(0, 5), this.randomInt(0, 5)])) carveWall(r, cellCols.length - 1, 0, 1);
    // Dark rooms (forest) and slippery rooms (ice)
    for (let r = 0; r < cellRows.length; r++) {
      for (let c = 0; c < cellCols.length; c++) {
        const roll = this.randomDouble();
        if (roll < 0.12) this.fillRect(cellRows[r], cellCols[c], 2, 2, Tile.Forest);
        else if (roll < 0.2) this.fillRect(cellRows[r], cellCols[c], 2, 2, Tile.Ice);
      }
    }
  }

  /** Islands: lakes with wooded shores; the land between them is fortified */
  private generateIslands(): void {
    const lakes = this.blob(4, 20, 1, 12, 0.52, 4);
    for (let row = 4; row <= 20; row++) {
      for (let col = 1; col <= 12; col++) if (lakes[row][col]) this.put(row, col, Tile.Water);
    }
    // Wooded shores
    for (let row = 3; row <= 20; row++) {
      for (let col = 1; col <= 12; col++) {
        if (this.tiles[row][col] !== Tile.Empty || this.randomDouble() >= 0.45) continue;
        const nearWater = [[-1, 0], [1, 0], [0, -1], [0, 1]].some(([dr, dc]) => this.tiles[row + dr][col + dc] === Tile.Water);
        if (nearWater) this.put(row, col, Tile.Forest);
      }
    }
    this.scatterPieces(4, 21, 8 + Math.floor(5 * this.toughness), true);
  }

  // MARK: Theme helpers

  private pick<T>(items: T[]): T {
    return items[this.randomInt(0, items.length - 1)];
  }

  /** Chance that a wall is steel: low on early levels, higher later */
  private get steelChance(): number {
    return 0.08 + 0.27 * this.toughness;
  }

  private wallType(): Tile {
    return this.randomDouble() < this.steelChance ? Tile.Steel : Tile.Brick;
  }

  /** Steel on later levels, otherwise the given type */
  private steelOr(type: Tile): Tile {
    return this.randomDouble() < 0.3 + 0.7 * this.toughness ? Tile.Steel : type;
  }

  /** Place a tile on the left half and its mirror image on the right */
  private put(row: number, col: number, type: Tile): void {
    this.placeTile(row, col, type);
    this.placeTile(row, this.mapWidth - 1 - col, type);
  }

  /** Mirrored rectangle (row, col = top-left corner on the left half) */
  private fillRect(row: number, col: number, height: number, width: number, type: Tile): void {
    for (let r = row; r < row + height; r++) {
      for (let c = col; c < col + width && c <= this.mapWidth / 2 - 1; c++) this.put(r, c, type);
    }
  }

  /** Small wall pieces (block, wall, post, single) at random spots, mirrored */
  private scatterPieces(rowLo: number, rowHi: number, count: number, onlyOnEmpty = false): void {
    if (rowLo > rowHi) return;
    const shapes: [number, number][] = [[2, 2], [1, 3], [3, 1], [1, 1], [1, 2], [2, 1]];
    for (let i = 0; i < count; i++) {
      const [h, w] = this.pick(shapes);
      const row = this.randomInt(rowLo, rowHi);
      const col = this.randomInt(1, this.mapWidth / 2 - 1);
      if (onlyOnEmpty && this.tiles[row][col] !== Tile.Empty) continue;
      this.fillRect(row, col, h, w, this.wallType());
    }
  }

  /** Organic patches: random noise smoothed by a cellular automaton (left half only) */
  private blob(rowLo: number, rowHi: number, colLo: number, colHi: number, fill: number, steps = 3): boolean[][] {
    let cells = Array.from({ length: this.mapHeight }, () => new Array<boolean>(this.mapWidth).fill(false));
    for (let r = rowLo; r <= rowHi; r++) for (let c = colLo; c <= colHi; c++) cells[r][c] = this.randomDouble() < fill;
    const inside = (r: number, c: number) => r >= rowLo && r <= rowHi && c >= colLo && c <= colHi;
    for (let step = 0; step < steps; step++) {
      const next = cells.map((row) => [...row]);
      for (let r = rowLo; r <= rowHi; r++) {
        for (let c = colLo; c <= colHi; c++) {
          let neighbours = 0;
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if ((dr !== 0 || dc !== 0) && inside(r + dr, c + dc) && cells[r + dr][c + dc]) neighbours++;
            }
          }
          next[r][c] = neighbours >= 5 || (cells[r][c] && neighbours >= 4);
        }
      }
      cells = next;
    }
    return cells;
  }

  private paintBlob(rowLo: number, rowHi: number, colLo: number, colHi: number, fill: number, type: Tile, onlyOnEmpty = false): void {
    if (rowLo > rowHi) return;
    const cells = this.blob(rowLo, rowHi, colLo, colHi, fill);
    for (let r = rowLo; r <= rowHi; r++) {
      for (let c = colLo; c <= colHi; c++) {
        if (cells[r][c] && (!onlyOnEmpty || this.tiles[r][c] === Tile.Empty)) this.put(r, c, type);
      }
    }
  }

  /** Add mirrored wall pieces on open ground until no more than `target` of the field is empty */
  private fillUp(target: number): void {
    const emptyShare = () => {
      let empty = 0;
      for (let row = 1; row <= this.mapHeight - 2; row++) {
        for (let col = 1; col <= this.mapWidth - 2; col++) if (this.tiles[row][col] === Tile.Empty) empty++;
      }
      return empty / ((this.mapHeight - 2) * (this.mapWidth - 2));
    };
    for (let attempts = 0; emptyShare() > target && attempts < 40; attempts++) {
      this.scatterPieces(4, 21, 1, true);
    }
  }

  /** Battle damage: knock out a few bricks and trees here and there (not mirrored) */
  private weather(): void {
    const chance = 0.02 + 0.05 * this.randomDouble();
    for (let row = 1; row <= this.mapHeight - 2; row++) {
      for (let col = 1; col <= this.mapWidth - 2; col++) {
        const tile = this.tiles[row][col];
        if ((tile === Tile.Brick || tile === Tile.Forest) && this.randomDouble() < chance) this.tiles[row][col] = Tile.Empty;
      }
    }
  }

  // MARK: Reachability

  /** Tanks can drive through these, or shoot their way through (brick) */
  private static isPassable(tile: Tile): boolean {
    return tile !== Tile.Steel && tile !== Tile.Water;
  }

  /**
   * Every enemy spawn (and player 2's) must connect to player 1's spawn without crossing
   * steel or water. If one is cut off, the cheapest path is opened by clearing the few
   * steel/water tiles on it.
   */
  private ensureSpawnsReachable(): void {
    const start = { row: this.mapHeight - 2, col: 8 };
    const targets = [
      { row: 1, col: 2 },
      { row: 1, col: Math.floor(this.mapWidth / 2) },
      { row: 1, col: this.mapWidth - 3 },
    ];
    if (this.clearsPlayer2Spawn) targets.push({ row: this.mapHeight - 2, col: 18 });

    // Free if passable, 1 per steel/water tile to clear; the base walls are avoided
    const cost = (row: number, col: number) => {
      if (GameMap.isPassable(this.tiles[row][col])) return 0;
      const nearBase = col >= 12 && col <= 14 && row >= 18;
      return nearBase ? 1000 : 1;
    };
    const inner = (r: number, c: number) => r >= 1 && r <= this.mapHeight - 2 && c >= 1 && c <= this.mapWidth - 2;

    const dist = Array.from({ length: this.mapHeight }, () => new Array<number>(this.mapWidth).fill(Infinity));
    const previous = Array.from({ length: this.mapHeight }, () => new Array<[number, number]>(this.mapWidth).fill([-1, -1]));
    const frontier: [number, number, number][] = [[0, start.row, start.col]];
    dist[start.row][start.col] = 0;
    while (frontier.length) {
      let best = 0;
      for (let i = 1; i < frontier.length; i++) if (frontier[i][0] < frontier[best][0]) best = i;
      const [d, row, col] = frontier.splice(best, 1)[0];
      if (d !== dist[row][col]) continue;
      for (const [dr, dc] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const r = row + dr;
        const c = col + dc;
        if (!inner(r, c)) continue;
        const next = d + cost(r, c);
        if (next < dist[r][c]) {
          dist[r][c] = next;
          previous[r][c] = [row, col];
          frontier.push([next, r, c]);
        }
      }
    }

    for (const target of targets) {
      const d = dist[target.row][target.col];
      if (!(d > 0 && d !== Infinity)) continue;
      // Walk back from the spawn and clear what blocks the way
      let r = target.row;
      let c = target.col;
      while (!(r === start.row && c === start.col)) {
        if (!GameMap.isPassable(this.tiles[r][c])) this.tiles[r][c] = Tile.Empty;
        [r, c] = previous[r][c];
      }
    }
  }

  // MARK: Helpers

  private placeTile(row: number, col: number, type: Tile): void {
    if (!(row > 0 && row < this.mapHeight - 1 && col > 0 && col < this.mapWidth - 1)) return;
    // Don't overwrite the base area (rows 23-24, cols 12-14)
    if (row >= 23 && row <= 24 && col >= 12 && col <= 14) return;
    this.tiles[row][col] = type;
  }

  private clearSpawnAreas(): void {
    const clear = (r0: number, r1: number, c0: number, c1: number) => {
      for (let row = r0; row <= r1; row++) for (let col = c0; col <= c1; col++) this.tiles[row][col] = Tile.Empty;
    };
    clear(1, 3, 1, 4); // Enemy spawn 1 (left)
    clear(1, 3, 10, 15); // Enemy spawn 2 (center): the boss is tank-sized, so a small apron is enough
    clear(1, 3, this.mapWidth - 5, this.mapWidth - 2); // Enemy spawn 3 (right)
    clear(22, this.mapHeight - 2, 7, 9); // Player spawn
    if (this.clearsPlayer2Spawn) clear(22, this.mapHeight - 2, 17, 19); // Player 2 spawn
  }

  private createBaseProtection(): void {
    // Tight U-shaped brick protection around the eagle (base at col 13, row 24)
    this.tiles[23][12] = Tile.Brick;
    this.tiles[23][13] = Tile.Brick;
    this.tiles[23][14] = Tile.Brick;
    this.tiles[24][12] = Tile.Brick;
    this.tiles[24][14] = Tile.Brick;
    this.tiles[24][13] = Tile.Empty;
    // Steel barrier above the base - prevents shooting it directly from the top
    for (const row of [18, 19]) for (const col of [12, 13, 14]) this.tiles[row][col] = Tile.Steel;
  }

  // MARK: Rendering

  private drawTiles(ctx: CanvasRenderingContext2D, forest: boolean): void {
    const ts = this.tileSize;
    ctx.scale(1, -1); // Textures are stored top row first
    for (let row = 0; row < this.mapHeight; row++) {
      const tilesRow = this.tiles[row];
      for (let col = 0; col < this.mapWidth; col++) {
        const tile = tilesRow[col];
        if (tile === Tile.Empty || (tile === Tile.Forest) !== forest) continue;
        const texture = GameMap.textureCache.get(tile);
        if (!texture) continue;
        // Tile top edge in the y-up world is (mapHeight - row) * ts; flipped: -(that)
        ctx.drawImage(texture, col * ts, -(this.mapHeight - row) * ts, ts, ts);
      }
    }
  }

  // MARK: Texture generation (called once)

  private static generateTexturesIfNeeded(tileSize: number): void {
    if (GameMap.textureCache.size) return;
    GameMap.textureCache.set(Tile.Brick, GameMap.render(GameMap.brickNode(tileSize), tileSize));
    GameMap.textureCache.set(Tile.Steel, GameMap.render(GameMap.steelNode(tileSize), tileSize));
    GameMap.textureCache.set(Tile.Water, GameMap.render(GameMap.waterNode(tileSize), tileSize));
    GameMap.textureCache.set(Tile.Forest, GameMap.render(GameMap.forestNode(tileSize), tileSize));
    GameMap.textureCache.set(Tile.Ice, GameMap.render(GameMap.iceNode(tileSize), tileSize));
  }

  private static render(node: Node, tileSize: number): Texture {
    return renderNodeToTexture(node, tileSize, tileSize);
  }

  private static shape(path: Path, fill = Colors.clear, stroke = Colors.clear, lineWidth = 1): ShapeNode {
    const node = new ShapeNode(path);
    node.fillColor = fill;
    node.strokeColor = stroke;
    node.lineWidth = lineWidth;
    return node;
  }

  private static at<T extends Node>(node: T, x: number, y: number): T {
    node.position = { x, y };
    return node;
  }

  private static brickNode(tileSize: number): Node {
    const node = new Node();
    const half = tileSize / 2;
    node.addChild(GameMap.shape(Path.rectCentered(tileSize, tileSize), rgb(0.35, 0.25, 0.15))); // Dark mortar

    const brickWidth = tileSize / 2 - 1;
    const brickHeight = tileSize / 4 - 1;
    const mortarGap = 1.5;
    const brickColors = [rgb(0.72, 0.32, 0.15), rgb(0.68, 0.28, 0.12), rgb(0.75, 0.35, 0.18), rgb(0.65, 0.3, 0.14)];

    // 4 rows of bricks (alternating offset pattern)
    for (let row = 0; row < 4; row++) {
      const yPos = -half + row * (brickHeight + mortarGap) + brickHeight / 2 + mortarGap / 2;
      const offset = row % 2 === 0 ? 0 : brickWidth / 2;
      for (let col = 0; col < 3; col++) {
        const xPos = -half + col * (brickWidth + mortarGap) + brickWidth / 2 + mortarGap / 2 + offset - brickWidth / 4;
        if (!(xPos > -half - brickWidth / 2 && xPos < half + brickWidth / 2)) continue;
        const brick = GameMap.at(
          GameMap.shape(Path.rectCentered(brickWidth, brickHeight, 1), brickColors[(row + col) % brickColors.length], rgb(0.5, 0.2, 0.1), 0.5),
          xPos,
          yPos,
        );
        // Subtle highlight on the top edge, shadow on the bottom edge
        brick.addChild(GameMap.at(GameMap.shape(Path.rectCentered(brickWidth - 2, 1), withAlpha(Colors.white, 0.15)), 0, brickHeight / 2 - 1.5));
        brick.addChild(GameMap.at(GameMap.shape(Path.rectCentered(brickWidth - 2, 1), withAlpha(Colors.black, 0.2)), 0, -brickHeight / 2 + 1.5));
        node.addChild(brick);
      }
    }
    return node;
  }

  private static steelNode(tileSize: number): Node {
    const node = new Node();
    const half = tileSize / 2;
    node.addChild(GameMap.shape(Path.rectCentered(tileSize, tileSize), rgb(0.45, 0.48, 0.52), rgb(0.25, 0.28, 0.32), 2));

    // Rivets in the corners
    for (const [x, y] of [
      [-half + 5, -half + 5],
      [half - 5, -half + 5],
      [-half + 5, half - 5],
      [half - 5, half - 5],
    ]) {
      node.addChild(GameMap.at(GameMap.shape(Path.circle(2), rgb(0.3, 0.32, 0.35), rgb(0.55, 0.58, 0.62), 0.5), x, y));
    }

    // Metallic shine (diagonal)
    const shine = new Path()
      .moveTo(-half + 4, half - 4)
      .lineTo(-half + 12, half - 4)
      .lineTo(-half + 4, half - 12)
      .close();
    node.addChild(GameMap.shape(shine, withAlpha(Colors.white, 0.25)));

    // Barbed wire across the top
    const wireY = half - 6;
    const wireColor = white(0.25);
    node.addChild(GameMap.shape(new Path().moveTo(-half, wireY).lineTo(half, wireY), Colors.clear, wireColor, 1.5));
    node.addChild(GameMap.shape(new Path().moveTo(-half, wireY - 4).lineTo(half, wireY - 4), Colors.clear, wireColor, 1));

    const barbSpacing = 8;
    const numBarbs = Math.floor(tileSize / barbSpacing);
    for (let i = 0; i < numBarbs; i++) {
      const barbX = -half + i * barbSpacing + barbSpacing / 2;
      const barb = new Path()
        .moveTo(barbX - 2, wireY + 3)
        .lineTo(barbX + 2, wireY - 3)
        .moveTo(barbX + 2, wireY + 3)
        .lineTo(barbX - 2, wireY - 3)
        .moveTo(barbX, wireY)
        .lineTo(barbX - 1.5, wireY + 4)
        .moveTo(barbX, wireY)
        .lineTo(barbX + 1.5, wireY - 5);
      const barbNode = GameMap.shape(barb, Colors.clear, wireColor, 1);
      barbNode.lineCap = "round";
      node.addChild(barbNode);
    }
    return node;
  }

  private static waterNode(tileSize: number): Node {
    const node = new Node();
    const half = tileSize / 2;
    node.addChild(GameMap.shape(Path.rectCentered(tileSize, tileSize), rgb(0.15, 0.4, 0.75), rgb(0.1, 0.25, 0.5), 1));

    for (const [x, y] of [
      [6, 5],
      [18, 8],
      [10, 20],
      [24, 15],
      [4, 26],
      [20, 25],
      [14, 12],
      [28, 6],
      [8, 14],
      [26, 22],
    ]) {
      node.addChild(GameMap.at(GameMap.shape(Path.circle(1.5), rgb(0.08, 0.25, 0.55, 0.8)), -half + x, -half + y));
    }

    // White wave lines
    const wave1 = new Path()
      .moveTo(-half, 6)
      .quadTo(-half + 8, 10, -half / 2, 6)
      .quadTo(-4, 2, 0, 6)
      .quadTo(half / 2, 10, half, 6);
    const w1 = GameMap.shape(wave1, Colors.clear, withAlpha(Colors.white, 0.5), 1.5);
    w1.lineCap = "round";
    node.addChild(w1);

    const wave2 = new Path()
      .moveTo(-half, -6)
      .quadTo(-half + 6, -2, -half / 2, -6)
      .quadTo(0, -10, 4, -6)
      .quadTo(half - 4, -2, half, -6);
    const w2 = GameMap.shape(wave2, Colors.clear, withAlpha(Colors.white, 0.4), 1);
    w2.lineCap = "round";
    node.addChild(w2);

    node.addChild(GameMap.at(GameMap.shape(Path.circle(2), withAlpha(Colors.white, 0.3)), -6, 10));
    node.addChild(GameMap.at(GameMap.shape(Path.circle(1.5), withAlpha(Colors.white, 0.25)), 8, -8));
    return node;
  }

  private static forestNode(tileSize: number): Node {
    const node = new Node();
    const half = tileSize / 2;
    node.addChild(GameMap.shape(Path.rectCentered(tileSize, tileSize), rgb(0.15, 0.4, 0.1, 0.6)));

    const foliage = [rgb(0.1, 0.5, 0.15, 0.95), rgb(0.05, 0.45, 0.1, 0.95), rgb(0.15, 0.55, 0.2, 0.95), rgb(0.0, 0.4, 0.1, 0.95)];
    const positions = [
      [-half / 2 + 2, -half / 2 + 2],
      [half / 2 - 2, -half / 2 + 2],
      [-half / 2 + 2, half / 2 - 2],
      [half / 2 - 2, half / 2 - 2],
    ];
    positions.forEach(([x, y], index) => {
      node.addChild(GameMap.at(GameMap.shape(Path.rectCentered(3, 8), rgb(0.4, 0.25, 0.1), rgb(0.3, 0.15, 0.05), 0.5), x, y - 3));
      node.addChild(
        GameMap.shape(
          new Path().moveTo(x, y + 8).lineTo(x - 7, y - 1).lineTo(x + 7, y - 1).close(),
          foliage[index % 4],
          rgb(0.0, 0.3, 0.05),
          0.5,
        ),
      );
      node.addChild(GameMap.shape(new Path().moveTo(x, y + 11).lineTo(x - 5, y + 3).lineTo(x + 5, y + 3).close(), withAlpha(foliage[(index + 1) % 4], 0.9)));
      node.addChild(GameMap.shape(new Path().moveTo(x, y + 13).lineTo(x - 3, y + 7).lineTo(x + 3, y + 7).close(), withAlpha(foliage[(index + 2) % 4], 0.85)));
    });
    return node;
  }

  private static iceNode(tileSize: number): Node {
    const node = new Node();
    const half = tileSize / 2;
    node.addChild(GameMap.shape(Path.rectCentered(tileSize, tileSize), rgb(0.85, 0.88, 0.92), rgb(0.7, 0.75, 0.8), 1));

    for (const [x, y] of [
      [5, 7],
      [15, 4],
      [8, 18],
      [22, 12],
      [3, 28],
      [18, 24],
      [26, 8],
      [12, 14],
      [28, 20],
      [6, 22],
    ]) {
      node.addChild(GameMap.at(GameMap.shape(Path.circle(1.2), rgb(0.65, 0.68, 0.72, 0.7)), -half + x, -half + y));
    }

    const crack = (points: number[][], alpha: number, width: number) => {
      const path = new Path().moveTo(-half + points[0][0], -half + points[0][1]);
      for (const [x, y] of points.slice(1)) path.lineTo(-half + x, -half + y);
      const shape = GameMap.shape(path, Colors.clear, rgb(0.7, 0.73, 0.78, alpha), width);
      shape.lineCap = "round";
      node.addChild(shape);
    };
    crack(
      [
        [4, 6],
        [10, 12],
        [8, 18],
        [14, 22],
      ],
      0.8,
      1,
    );
    crack(
      [
        [20, 2],
        [18, 10],
        [24, 16],
      ],
      0.7,
      0.8,
    );
    crack(
      [
        [26, 24],
        [20, 28],
        [16, 26],
      ],
      0.6,
      0.8,
    );

    node.addChild(GameMap.at(GameMap.shape(Path.rectCentered(6, 3, 1), withAlpha(Colors.white, 0.5)), -6, 8));
    node.addChild(GameMap.at(GameMap.shape(Path.rectCentered(4, 2, 1), withAlpha(Colors.white, 0.4)), 7, -4));
    return node;
  }

  // MARK: Collision detection

  checkTankCollision(position: Point, size: number, canSwim = false): boolean {
    const halfSize = size / 2;
    if (
      position.x - halfSize < 0 ||
      position.x + halfSize > this.mapWidth * this.tileSize ||
      position.y - halfSize < 0 ||
      position.y + halfSize > this.mapHeight * this.tileSize
    ) {
      return true;
    }

    // Tile coordinates (y is flipped)
    const minCol = Math.max(0, Math.floor((position.x - halfSize) / this.tileSize));
    const maxCol = Math.min(this.mapWidth - 1, Math.floor((position.x + halfSize) / this.tileSize));
    const minRow = Math.max(0, this.mapHeight - 1 - Math.floor((position.y + halfSize) / this.tileSize));
    const maxRow = Math.min(this.mapHeight - 1, this.mapHeight - 1 - Math.floor((position.y - halfSize) / this.tileSize));
    if (minCol > maxCol || minRow > maxRow) return true;

    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const tile = this.tiles[row][col];
        if (tile === Tile.Brick || tile === Tile.Steel) return true;
        if (tile === Tile.Water && !canSwim) return true;
      }
    }
    return false;
  }

  private tileIndex(position: Point): { row: number; col: number } | null {
    const col = Math.trunc(position.x / this.tileSize);
    const row = this.mapHeight - 1 - Math.trunc(position.y / this.tileSize);
    if (row < 0 || row >= this.mapHeight || col < 0 || col >= this.mapWidth) return null;
    return { row, col };
  }

  checkBulletCollision(position: Point, power: number): { hit: boolean; tileDestroyed: boolean } {
    const index = this.tileIndex(position);
    if (!index) return { hit: true, tileDestroyed: false };
    const { row, col } = index;
    switch (this.tiles[row][col]) {
      case Tile.Brick:
        this.tiles[row][col] = Tile.Empty;
        return { hit: true, tileDestroyed: true };
      case Tile.Steel:
        if (power >= 2) {
          this.tiles[row][col] = Tile.Empty;
          return { hit: true, tileDestroyed: true };
        }
        return { hit: true, tileDestroyed: false };
      default:
        return { hit: false, tileDestroyed: false }; // Bullets pass water, ice, forest
    }
  }

  isIceTile(position: Point): boolean {
    return this.getTile(position) === Tile.Ice;
  }

  getTile(position: Point): Tile {
    const index = this.tileIndex(position);
    return index ? this.tiles[index.row][index.col] : Tile.Empty;
  }

  // MARK: Base protection

  /**
   * Set base protection tiles to steel or brick. A tile a tank is standing on is left
   * open (the wall would lock the tank in); it is filled on a later call once the tank has moved.
   */
  setBaseProtection(steel: boolean, avoiding: MapOccupant[] = []): void {
    const type = steel ? Tile.Steel : Tile.Brick;
    for (const [row, col] of [
      [23, 12],
      [23, 13],
      [23, 14],
      [24, 12],
      [24, 14],
    ]) {
      const center = { x: col * this.tileSize + this.tileSize / 2, y: (this.mapHeight - 1 - row) * this.tileSize + this.tileSize / 2 };
      const occupied = avoiding.some((tank) => tank.isAlive && boxesOverlap(center, this.tileSize, tank.position, tank.tankSize));
      if (!occupied) this.tiles[row][col] = type;
    }
  }

  /** Remove all base protection tiles */
  clearBaseProtection(): void {
    for (const [row, col] of [
      [23, 12],
      [23, 13],
      [23, 14],
      [24, 12],
      [24, 14],
    ]) {
      this.tiles[row][col] = Tile.Empty;
    }
  }

  /**
   * True while any destructible block (brick, steel incl. the border, forest) is left.
   * Water and ice can't be destroyed, so they don't count.
   */
  get hasBlocksLeft(): boolean {
    return this.tiles.some((row) => row.some((t) => t === Tile.Brick || t === Tile.Steel || t === Tile.Forest));
  }

  /** Destroy a forest tile (SAW power-up) */
  destroyForest(position: Point): boolean {
    const index = this.tileIndex(position);
    if (index && this.tiles[index.row][index.col] === Tile.Forest) {
      this.tiles[index.row][index.col] = Tile.Empty;
      return true;
    }
    return false;
  }
}
