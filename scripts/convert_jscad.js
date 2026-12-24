#!/usr/bin/env node
/**
 * Convert Ergogen's JSCAD case scripts to binary STL
 *
 * Ergogen writes each case as a JSCAD v1 script. JSCAD's own boolean operations
 * leave the mesh open: where two parts share a face, it splits that face into
 * slivers whose vertices do not meet, and a print service rejects the result as
 * broken surfaces. So the script is run here with JSCAD only tracing the 2D
 * outlines (lines, arcs and circles into points), and every 2D and 3D boolean,
 * extrusion and transform done by Manifold, whose results are always closed,
 * consistently oriented solids. Only the JSCAD calls Ergogen emits are defined, so
 * a script that uses any other fails to convert rather than producing a mesh built
 * some other way.
 *
 * The default JSCAD arc resolution can produce visible facets on large arcs, so
 * segment counts are added to the arc commands first.
 *
 * Files ending in _m_right are mirrored to produce the right-hand STL.
 */

const fs = require('fs');
const path = require('path');
const { glob } = require('glob');
const { CSG, CAG } = require('@jscad/csg');

function getArcSegments(radius) {
  const arcSegmentsBase = 10;
  const arcSegmentsMult = 10;

  return arcSegmentsBase + Math.ceil(radius * arcSegmentsMult);
}

function addArcResolution(content) {
  return content
    // .appendArc() calls
    .replace(
      /\.appendArc\(\[([^\]]+)\],\{"radius":([^,]+),"clockwise":(true|false),"large":(true|false)\}\)/g,
      (match, endpoint, radius, clockwise, large) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `.appendArc([${endpoint}],{"radius":${radius},"clockwise":${clockwise},"large":${large},"resolution":${resolution}})`;
      }
    )
    // CSG.Path2D.arc() calls (initial arcs that start paths)
    .replace(
      /CSG\.Path2D\.arc\(\{"center":\[([^\]]+)\],"radius":([^,]+),"startangle":([^,]+),"endangle":([^}]+)\}\)/g,
      (match, center, radius, startangle, endangle) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `CSG.Path2D.arc({"center":[${center}],"radius":${radius},"startangle":${startangle},"endangle":${endangle},"resolution":${resolution}})`;
      }
    )
    // CAG.circle() calls
    .replace(
      /CAG\.circle\(\{"center":\[([^\]]+)\],"radius":([^}]+)\}\)/g,
      (match, center, radius) => {
        const resolution = getArcSegments(parseFloat(radius));
        return `CAG.circle({"center":[${center}],"radius":${radius},"resolution":${resolution}})`;
      }
    );
}

/**
 * The globals an Ergogen case script calls, with the geometry behind them in
 * Manifold. Manifold's fill rule counts only counter-clockwise contours, so each
 * traced outline is turned counter-clockwise before it becomes an area.
 */
function manifoldScope({ Manifold, CrossSection }) {
  class Solid {
    constructor(manifold) {
      this.manifold = manifold;
    }

    union(other) { return new Solid(this.manifold.add(other.manifold)); }
    subtract(other) { return new Solid(this.manifold.subtract(other.manifold)); }
    intersect(other) { return new Solid(this.manifold.intersect(other.manifold)); }
    translate(offset) { return new Solid(this.manifold.translate(offset)); }
    // JSCAD's rotate([x, y, z]) turns about X, then Y, then Z, as Manifold's does
    rotate(angles) { return new Solid(this.manifold.rotate(angles)); }

    getBounds() {
      const { min, max } = this.manifold.boundingBox();
      return [{ x: min[0], y: min[1], z: min[2] }, { x: max[0], y: max[1], z: max[2] }];
    }
  }

  class Area {
    constructor(crossSection) {
      this.crossSection = crossSection;
    }

    static fromPoints(points) {
      const contour = points.map((p) => [p.x, p.y]);
      return new Area(new CrossSection([signedArea(contour) < 0 ? contour.reverse() : contour], 'Positive'));
    }

    union(other) { return new Area(this.crossSection.add(other.crossSection)); }
    subtract(other) { return new Area(this.crossSection.subtract(other.crossSection)); }
    intersect(other) { return new Area(this.crossSection.intersect(other.crossSection)); }

    extrude({ offset: [x, y, height] }) {
      if (x !== 0 || y !== 0) {
        throw new Error(`extrude offset [${x}, ${y}, ${height}] is not straight up`);
      }
      return new Solid(Manifold.extrude(this.crossSection, height));
    }
  }

  // CSG.Path2D traces the lines and arcs into points; the area they enclose
  // becomes Manifold's instead of a JSCAD CAG.
  const { Path2D } = CSG;
  Path2D.prototype.innerToCAG = function () {
    if (!this.closed) throw new Error('innerToCAG needs a closed path');
    return Area.fromPoints(this.points);
  };

  return {
    CSG: { Path2D },
    CAG: { circle: (options) => Area.fromPoints(CAG.circle(options).getOutlinePaths()[0].points) },
    translate: (offset, solid) => solid.translate(offset),
    rotate: (angles, solid) => solid.rotate(angles)
  };
}

function signedArea(contour) {
  let twiceArea = 0;
  contour.forEach(([x1, y1], i) => {
    const [x2, y2] = contour[(i + 1) % contour.length];
    twiceArea += x1 * y2 - x2 * y1;
  });
  return twiceArea / 2;
}

/** Run an Ergogen case script and return the Manifold its main() builds. */
function evaluateCase(source, scope) {
  const names = Object.keys(scope);
  const main = new Function(...names, `${source}\nreturn main;`)(...names.map((n) => scope[n]));
  return main().manifold;
}

function writeBinarySTL(manifold, outputPath) {
  const { numTri, numProp, triVerts, vertProperties } = manifold.getMesh();
  const buffer = Buffer.alloc(84 + 50 * numTri);
  buffer.writeUInt32LE(numTri, 80);

  const vertex = (i) => [0, 1, 2].map((axis) => vertProperties[i * numProp + axis]);

  for (let t = 0; t < numTri; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => vertex(triVerts[3 * t + k]));
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...n) || 1;

    let offset = 84 + 50 * t;
    for (const value of [...n.map((x) => x / length), ...a, ...b, ...c]) {
      buffer.writeFloatLE(value, offset);
      offset += 4;
    }
  }

  fs.writeFileSync(outputPath, buffer);
}

// Parts that fit either hand, so they are not foldered by key count
const SHARED_PARTS = new Set(['mcu_cover']);

/**
 * Where a case STL belongs under cases/. Half-cases are foldered by key count, which
 * with the kickstand choice is all that separates them. Shared parts stay at the top.
 */
function outputRelPath(baseName) {
  const variant = baseName.match(/^temporal_(38|42)_(?:(kickstand)_)?(left|m_right)$/);

  if (variant) {
    const [, count, kickstand, hand] = variant;
    const side = hand === 'm_right' ? 'right' : 'left';
    return path.join(count, `${kickstand ? 'kickstand_' : ''}${side}.stl`);
  }

  const plate = baseName.match(/^top_plate_(38|42)$/);

  if (plate) {
    return path.join(plate[1], 'top_plate.stl');
  }

  if (SHARED_PARTS.has(baseName)) {
    return `${baseName}.stl`;
  }

  console.error(`Error: no cases/ path for "${baseName}"`);
  console.error('Add it to outputRelPath in scripts/convert_jscad.js, or to SHARED_PARTS if it fits both hands.');
  process.exit(1);
}

async function main() {
  const casesDir = path.join(__dirname, '..', 'cases');
  const jscadDir = path.join(__dirname, '..', 'ergogen', 'output', 'cases');

  const jscadFiles = await glob('*.jscad', { cwd: jscadDir });

  if (jscadFiles.length === 0) {
    console.error(`No JSCAD files found in ${jscadDir}`);
    console.error("Run 'npm run gen' first to generate case files");
    process.exit(1);
  }

  const { default: Module } = await import('manifold-3d');
  const wasm = await Module();
  wasm.setup();
  const scope = manifoldScope(wasm);

  let failed = 0;

  for (const file of jscadFiles.sort()) {
    const baseName = file.replace('.jscad', '');
    const outputName = outputRelPath(baseName);
    const outputPath = path.join(casesDir, outputName);

    try {
      const source = addArcResolution(fs.readFileSync(path.join(jscadDir, file), 'utf8'));
      let manifold = evaluateCase(source, scope);

      if (baseName.endsWith('_m_right')) {
        manifold = manifold.mirror([1, 0, 0]);
      }

      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      writeBinarySTL(manifold, outputPath);
      console.log(`✓ Converted ${file} -> ${outputName}`);
    } catch (error) {
      console.error(`✗ Failed to convert ${file}:`, error.message);
      failed++;
    }
  }

  if (failed > 0) {
    console.error(`Error: ${failed} of ${jscadFiles.length} cases failed to convert`);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
